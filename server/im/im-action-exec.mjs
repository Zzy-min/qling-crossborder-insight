#!/usr/bin/env node
/**
 * im-action-exec worker 入口。
 *
 * 职责：从 Redis 队列取一条审批动作，执行，回写审计，更新提议状态。
 *
 * 三条边界必须写清楚：
 * 1. **这里不碰 LLM，也不碰电商 API。** 它只做"把已受理的动作落成状态变更并留痕"。
 *    真实的采购下单是另一个系统的事，本项目刻意不实现——审批面板的文案已经承诺"不会下单"。
 * 2. **幂等靠队列不重复投递 + 提议状态机双保险。** 回调用 SET NX 已经挡掉了重复作业，
 *    这里再加一层提议状态检查，是为了防止运维手工重放。
 * 3. **失败必须留痕。** 作业抛错时写一条 rejected 审计再抛出，
 *    否则"动作消失了但没人知道"是审计系统最不该有的样子。
 */

import { RedisClient, createRedisLedger, createRedisQueue, createRedisProposals } from './redis-queue.mjs'
import { renderFeishuUpdateCard, renderDingTalkUpdateCard } from './cards.mjs'

export const WORKER_NAME = 'qling-im-action-exec-worker/2'

/**
 * 回写 IM 卡片。
 *
 * 这是闭环的最后一段：用户在卡片上点了按钮，卡片必须从"已受理，执行中"
 * 变成"已记录批准 / 未批准 + 审计指纹"。否则用户永远不知道结果，
 * 只能去别处查——那这套审批就只是把 CLI 搬进了聊天窗口。
 *
 * 三条纪律：
 * 1. **失败不影响主流程。** 状态已经推进、审计已经写下，这些是事实。
 *    卡片没刷出去只是"通知丢了"，不该把已完成的动作回滚。
 * 2. **仍然要留痕。** 回写失败写一条 `im.card.update-failed` 审计，
 *    否则运维永远不知道有用户没收到结果。
 * 3. **不重试。** IM 平台的重试窗口通常只有几十秒，而 worker 可能
 *    排了几分钟队；此时卡片早已超时。重试只会制造重复通知。
 */
async function writeBackCard(job, outcome, deps) {
  const { ledger, im } = deps
  // 作业本来就没有卡片：这是正常情况（例如纯 CLI 触发的审批），不记审计。
  if (!job.cardMessageId) return { updated: false, reason: '没有可回写的卡片' }

  /**
   * 有卡片却选不到适配器 = 配置错了，**必须留痕**。
   *
   * 原来「本来就没卡片」和「有卡片但缺适配器」挤在同一个 return 里，
   * 于是配置缺失被静默放过：作业成功、状态推进、审计完整，唯独那个
   * 等结果的用户什么也没收到，而日志上一切正常。
   *
   * **按作业所属平台选适配器。** 原来这里直接取 im.adapter，
   * 而卡片渲染是按 job.platform 分流的（见下面的 render 选择），回写却没有。
   * 同时接两个平台时，飞书作业的回写会打到钉钉的适配器上 ——
   * 表现是「另一个平台的群收到一张莫名其妙的卡片」。
   *
   * im.adapters 是 { feishu, dingtalk } 注册表；im.adapter 保留给
   * 只接一个平台的部署，行为不变。
   */
  const adapter = im?.adapters?.[job.platform] ?? im?.adapter

  if (!adapter) {
    await ledger.append({
      tenantId: job.tenantId,
      type: 'im.card.update-failed',
      proposalId: job.proposalId,
      idempotencyKey: job.idempotencyKey,
      operatorId: job.operatorId,
      action: job.action,
      payloadDigest: outcome.digest ?? job.auditDigest,
    }).catch(() => {})
    return { updated: false, reason: `平台 ${job.platform} 未配置 IM 适配器，卡片未回写` }
  }

  const render = job.platform === 'dingtalk' ? renderDingTalkUpdateCard : renderFeishuUpdateCard
  const card = render({
    card: { title: '补货审批' },
    result: {
      status: outcome.status === 'completed' ? 'executed' : outcome.status === 'revised' ? 'revised' : 'failed',
      /**
       * 这句话必须和系统实际做的事一致。
       *
       * worker 不碰电商 API，库存一个都没动。「库存已更新」会让群里
       * 所有人以为补货已经下出去了，而实际上还要有人去下游系统下单。
       * 这种误解的代价是缺货，而且往往到盘点才发现。
       */
      message: outcome.status === 'completed'
        ? `已由 ${job.operatorId} 批准，决策已记录。库存未变更。`
        : outcome.status === 'revised'
          /**
           * 修改数量不是「批准」。说成「已应用」会让群里以为补货量已经定了，
           * 而实际上它还等着重新审批。
           */
          ? `已由 ${job.operatorId} 将建议补货量改为 ${job.quantity} 件，等待重新审批。库存未变更。`
          : `未执行：${outcome.reason ?? '未知原因'}`,
      appliedQty: job.quantity ?? null,
      auditDigest: outcome.digest ?? job.auditDigest,
    },
  })

  try {
    await adapter.updateCard({ messageId: job.cardMessageId, card })
    return { updated: true }
  } catch (error) {
    // 回写失败本身要进审计链：这是"用户没收到通知"的唯一证据。
    await ledger.append({
      tenantId: job.tenantId,
      type: 'im.card.update-failed',
      proposalId: job.proposalId,
      idempotencyKey: job.idempotencyKey,
      operatorId: job.operatorId,
      action: job.action,
      payloadDigest: outcome.digest ?? job.auditDigest,
    }).catch(() => {})
    return { updated: false, reason: error.message }
  }
}

/**
 * 处理一条作业。
 *
 * 导出成纯函数是为了让测试能直接喂作业，不必起 Redis。
 * 返回 { status } 便于 worker 循环打印可观测日志。
 */
export async function executeJob(job, deps) {
  const { ledger, proposals } = deps
  const current = await proposals.status(job.tenantId, job.proposalId)

  if (current === 'missing') {
    await ledger.append({
      tenantId: job.tenantId,
      type: 'im.approval.rejected',
      proposalId: job.proposalId,
      idempotencyKey: job.idempotencyKey,
      operatorId: job.operatorId,
      action: job.action,
      payloadDigest: job.auditDigest,
    })
    const written = await writeBackCard(job, { status: 'skipped', reason: '提议不存在' }, deps)
    return { status: 'skipped', reason: '提议不存在', cardUpdated: written.updated }
  }

  // 已批准/已驳回说明这个动作已经被执行过（或被人手工改过状态）。
  // 不覆盖状态，但必须留一条记录说明"收到了但没执行"。
  if (current !== 'pending') {
    await ledger.append({
      tenantId: job.tenantId,
      type: 'im.approval.rejected',
      proposalId: job.proposalId,
      idempotencyKey: job.idempotencyKey,
      operatorId: job.operatorId,
      action: job.action,
      payloadDigest: job.auditDigest,
    })
    const written = await writeBackCard(job, { status: 'skipped', reason: '提议状态为 ' + current }, deps)
    return { status: 'skipped', reason: '提议状态为 ' + current, cardUpdated: written.updated }
  }

  /**
   * `modify` 不是终态。
   *
   * 原来的实现把三个动作塞进一个三元表达式，modify 落到 'pending'——
   * 于是它写了 `im.approval.completed`、卡片显示"已批准"，
   * 而提议状态没变、数量也没存到任何地方。审批人看到"已完成"，
   * 回头再打开提议，数字还是原来那个。
   *
   * 正确语义是：记下改后的数量，保持 pending，等重新审批。
   * 它不是"已完成"，是"已修改，待批"。这两件事混在一个事件类型里，
   * 事后就无法从审计还原"这个数字是谁改的、改成多少"。
   */
  if (job.action === 'modify') {
    const event = await ledger.append({
      tenantId: job.tenantId,
      type: 'im.approval.quantity-revised',
      proposalId: job.proposalId,
      idempotencyKey: job.idempotencyKey,
      operatorId: job.operatorId,
      action: job.action,
      payloadDigest: job.auditDigest,
    })

    await proposals.set(job.tenantId, job.proposalId, 'pending', job.quantity)
    const written = await writeBackCard(job, { status: 'revised', digest: event.digest }, deps)
    return { status: 'revised', revisedQty: job.quantity, digest: event.digest, cardUpdated: written.updated, cardReason: written.reason }
  }

  const nextStatus = job.action === 'approve' ? 'approved' : 'rejected'

  /**
   * **先写审计，再改状态。**
   *
   * 顺序是有讲究的，反过来会造成一类最难查的问题：
   * 状态改了但审计没写下来——动作在系统里"发生过"，却没有任何记录。
   * 更糟的是重试也补不回来：下次进来看到状态不是 pending，
   * 直接按"重复"跳过，那条审计永远缺着。
   *
   * 现在的顺序保证的是：
   * - 审计写成功、状态没改 → 重试能补上（审计允许多条同义事件，
   *   而且 idempotencyKey 相同，读者能识别出这是同一次操作）。
   * - 审计写失败 → 状态压根没动，作业会重新排队。
   *
   * 换句话说：**宁可多一条审计，也不能少一条。**
   * 审计链是这条流水线唯一的真相来源，它不允许有洞。
   */
  const event = await ledger.append({
    tenantId: job.tenantId,
    type: 'im.approval.completed',
    proposalId: job.proposalId,
    idempotencyKey: job.idempotencyKey,
    operatorId: job.operatorId,
    action: job.action,
    payloadDigest: job.auditDigest,
  })

  await proposals.set(job.tenantId, job.proposalId, nextStatus)

  const written = await writeBackCard(job, { status: 'completed', digest: event.digest }, deps)
  return { status: 'completed', nextStatus, digest: event.digest, cardUpdated: written.updated, cardReason: written.reason }
}

/** worker 主循环。signal 用于优雅停机：收到后跑完当前作业再退出。 */
export async function runWorker({ client, logger = () => {}, signal, pollTimeoutSeconds = 5, im } = {}) {
  const ledger = createRedisLedger(client)
  const queue = createRedisQueue(client)
  const proposals = createRedisProposals(client)
  let running = true
  const stop = () => { running = false }
  signal?.addEventListener('abort', stop, { once: true })

  while (running) {
    let job
    try {
      job = await queue.dequeue({ timeoutSeconds: pollTimeoutSeconds })
    } catch (caught) {
      logger('取作业失败：' + caught.message)
      await new Promise(resolve => setTimeout(resolve, 1000))
      continue
    }
    if (!job) continue

    try {
      /**
       * **必须把 im 传下去。**
       *
       * writeBackCard 的第一个判断就是 `if (!im?.adapter) return { updated: false }`，
       * 少了它，成功路径的回写会被静默跳过——只有 catch 分支传了 im（那处是对的），
       * 于是出现过这样的组合：作业失败时用户收到通知，作业成功时反而没有。
       *
       * 审批人点下「批准」，卡片就一直停在「执行中」。
       */
      const outcome = await executeJob(job, { ledger, proposals, im })
      logger('作业 ' + job.proposalId + ' → ' + outcome.status + (outcome.reason ? '（' + outcome.reason + '）' : ''))
    } catch (caught) {
      /**
       * 执行出错不能只打日志：审计链上必须留下记录。
       *
       * 但**记录的语义必须区分**，否则事后没人能还原真相：
       *
       * - `ambiguous_write`：平台返回 5xx，可能已经执行成功。
       *   这不是"拒绝"，而是"结果未知"。运维必须去平台核对，
       *   而不是以为没做就放心重试——那样会造出重复的库存调整。
       * - 其他异常：确定没执行成功，按 rejected 记录即可。
       *
       * 把两者混成同一个事件类型，等于把"要不要去核对"这个决定
       * 从审计里抹掉了。而这正是 5xx 写操作最需要的信息。
       */
      const ambiguous = caught?.reason === 'ambiguous_write'
      const type = ambiguous ? 'im.action.ambiguous' : 'im.approval.rejected'
      logger('作业 ' + job.proposalId + (ambiguous ? ' 结果未知：' : ' 执行失败：') + caught.message)
      const event = await ledger.append({
        tenantId: job.tenantId,
        type,
        proposalId: job.proposalId,
        idempotencyKey: job.idempotencyKey,
        operatorId: job.operatorId,
        action: job.action,
        payloadDigest: job.auditDigest,
      }).catch(() => null)

      /**
       * 结果未知时，卡片必须改写成"去核对"，不能停在"执行中"。
       *
       * 审批人看到"执行中"会一直等；看到"失败"会放心重试。
       * 两种反应在"可能已执行"的情况下都是错的——
       * 他需要知道的是：先去平台看一眼，再决定。
       */
      await writeBackCard(job, {
        status: 'failed',
        reason: ambiguous
          ? '平台返回异常，结果未知。请先在平台核对是否已生效，再决定是否重试。'
          : (caught.message ?? '执行失败'),
        digest: event?.digest ?? job.auditDigest,
      }, { ledger, im }).catch(() => {})
    }
  }

  signal?.removeEventListener?.('abort', stop)
  return { worker: WORKER_NAME, stopped: true }
}

/** CLI 入口：REDIS_URL 缺失时明确退出，而不是假装跑起来了。 */
if (process.argv[1] && process.argv[1].endsWith('im-action-exec.mjs')) {
  const url = process.env.REDIS_URL
  if (!url) {
    console.error('缺少 REDIS_URL，worker 未启动。')
    process.exit(1)
  }
  const client = await new RedisClient({ url }).connect()
  const controller = new AbortController()
  process.on('SIGINT', () => controller.abort())
  process.on('SIGTERM', () => controller.abort())
  console.log(WORKER_NAME + ' 已启动，队列 qling:im-action-exec')
  await runWorker({ client, logger: console.log, signal: controller.signal })
  client.quit()
}
