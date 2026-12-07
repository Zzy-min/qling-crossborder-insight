import { executeApproval } from './approval-exec.mjs'
import { assertConnectorShape } from '../platform-connectors/contract.mjs'
import { evaluateDoubleActionGuard } from '../action-guard.mjs'

/**
 * 执行编排：把「连接器 + 账本 + 回执存储 + 提议状态」拼在一起。
 *
 * ── 为什么凭据不经过这里 ──
 *
 * 店铺凭据就是 access token。它一旦进了 Redis 或日志就会跟着备份、
 * 导出、快照一路扩散。所以这个模块**只接受已经装配好凭据的连接器**，
 * 凭据怎么来、放哪里，是部署方的责任，不是业务代码的责任。
 *
 * ── 预检而不是包一层 ──
 *
 * 执行前要依次确认：提议存在、处于 approved、平台在支持范围内、
 * 连接器认识这个店铺。任何一条不满足都必须**在执行前**返回，
 * 而不是让连接器抛错后靠错误信息反推原因。
 */

/** 平台常量。与 executionReceiptSchema 的 enum 保持一致。 */
export const EXECUTABLE_PLATFORMS = Object.freeze(['ebay', 'shopify'])

/**
 * @param {object} options
 * @param {Record<string, object>} options.connectors  platform -> 已配好凭据的连接器
 * @param {object} options.ledger   审计账本（必须有 has）
 * @param {object} options.store    回执存储（get/set）
 * @param {object} options.proposals 提议存储（get）
 */
export function createExecutionService({
  connectors,
  ledger,
  store,
  proposals,
  killSwitch,
  tenantKillSwitches,
  maxTier,
}) {
  if (!connectors || typeof connectors !== 'object') {
    throw new Error('缺少连接器注册表（connectors）')
  }
  /**
   * 空注册表也当作错误。
   *
   * 一个平台都装配不了的时候，这个服务唯一的产出就是
   * 「未装配连接器」——而那是每次请求才发现的。启动时就该炸。
   */
  if (Object.keys(connectors).length === 0) {
    throw new Error('连接器注册表为空：至少需要一个平台才能创建执行服务')
  }
  // 装配阶段就把形状检查做完：少一个方法应该在启动时炸，不是等到有人点执行。
  for (const [platform, connector] of Object.entries(connectors)) {
    try {
      assertConnectorShape(connector)
    } catch (error) {
      throw new Error(`平台 ${platform} 的连接器不合格：${error.message}`)
    }
  }
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('缺少回执存储（store.get / store.set）')
  }
  if (!proposals || typeof proposals.get !== 'function') {
    throw new Error('缺少提议存储（proposals.get）')
  }

  return {
    /** 已注册的平台。供健康检查与前端判断可用性。 */
    platforms: () => Object.keys(connectors),

    /**
     * 执行一条已批准的提议。
     *
     * @returns {{ status: string, reason?: string, receipt?: object, retryable?: boolean }}
     */
    async execute(input) {
      const platform = typeof input?.platform === 'string' ? input.platform : ''
      const proposalId = typeof input?.proposalId === 'string' ? input.proposalId : ''
      const tenantId = typeof input?.tenantId === 'string' ? input.tenantId : ''

      if (!tenantId) return { status: 'rejected', reason: '缺少租户标识' }
      if (!proposalId) return { status: 'rejected', reason: '缺少提议标识' }
      if (!EXECUTABLE_PLATFORMS.includes(platform)) {
        return { status: 'rejected', reason: `不支持的平台：${platform || '(空)'}` }
      }
      const connector = connectors[platform]
      if (!connector) {
        // 平台合法但这次部署没接 —— 与「平台名字打错」是两回事，得分开说。
        return { status: 'rejected', reason: `平台 ${platform} 未装配连接器` }
      }

      /**
       * 只有 approved 才能执行。
       *
       * pending 意味着还没批；rejected 意味着明确否掉。
       * 这两种情况下执行都会让审计链与真实库存对不上——
       * 链上写着「没批准」，货却续上了。
       */
      const record = await proposals.get(tenantId, proposalId)
      /**
       * 查不到提议不能靠下一行去接。
       *
       * 之前直接取 record.status，提议不存在时抛 TypeError，
       * 一路冒到路由层变成 500「内部错误」——调用方看不出是自己传错了 ID。
       * 更糟的是它看起来像服务端 bug，会被当成「偶发故障」重试，
       * 而真实原因是提议根本没进来过。
       */
      if (!record) {
        return { status: 'rejected', reason: '提议不存在：' + proposalId }
      }
      if (record.status !== 'approved') {
        return { status: 'rejected', reason: `提议状态为 ${record.status}，只有 approved 可以执行` }
      }

      /**
       * 数量取「改后数量」优先。
       *
       * modify 动作会把新数量记在 revisedQty 上而状态回到 pending，
       * 再次审批通过后，真正该执行的是 revisedQty 而不是原始 targetQty。
       */
      const approvedQty = Number.isInteger(input.approvedQty)
        ? input.approvedQty
        : (Number.isInteger(record.revisedQty) ? record.revisedQty : input.targetQty)
      if (!Number.isInteger(approvedQty) || approvedQty < 0) {
        return { status: 'rejected', reason: '执行数量必须是合法的非负整数' }
      }

      /**
       * 确定性红线校验。放在这里是因为**这是最后一个还没有副作用的时刻**：
       * 再往下就会调平台写库存，而写出去的量要么撤回一次真实扣减，
       * 要么就永远留在那儿。
       *
       * 校验依据只来自 record.guard —— 提议生成时算好并写进记录的策略快照。
       * 不从请求体里读：调用方能改的东西就不能当红线。
       */
      /**
       * 执行目标必须与提议记录一致。
       *
       * 之前 shopKey / skuId 完全取自请求体，记录里的值根本没被读。
       * 后果：一份为 A 店铺 A 商品批准的提议，可以把库存写到 B 店铺 B 商品——
       * 审批人看到的是 A 的卡片，机器执行的是 B 的动作。
       * 三道闸里的「人工审批」就这样被绕过去了：人批的和机器做的不是同一件事。
       *
       * 记录里没有 shopKey/skuId 时同样拒绝：拿不到批准过的目标，就等于没有批准过。
       */
      if (typeof record.shopKey === 'string' && record.shopKey.length > 0) {
        if (input.shopKey !== record.shopKey) {
          return { status: 'rejected', reason: `执行目标与提议不一致：提议批准的是店铺 ${record.shopKey}，请求指向 ${input.shopKey ?? '（空）'}` }
        }
      } else {
        return { status: 'rejected', reason: '提议缺少店铺标识（shopKey）：无法确认执行目标' }
      }
      if (typeof record.skuId === 'string' && record.skuId.length > 0) {
        if (input.skuId !== record.skuId) {
          return { status: 'rejected', reason: `执行目标与提议不一致：提议批准的是商品 ${record.skuId}，请求指向 ${input.skuId ?? '（空）'}` }
        }
      } else {
        return { status: 'rejected', reason: '提议缺少商品标识（skuId）：无法确认执行目标' }
      }

      const guardResult = evaluateDoubleActionGuard({
        tenantId,
        toolName: 'inventory_write',
        approvedQty,
        guard: record.guard,
        killSwitch,
        tenantKillSwitches,
        maxTier,
      })
      if (guardResult.verdict === 'blocked') {
        if (guardResult.stage === 'kill_switch' && typeof ledger?.append === 'function') {
          await ledger.append({
            type: 'execution_blocked_by_kill_switch',
            tenantId,
            proposalId,
            platform,
            shopKey: record.shopKey,
            skuId: record.skuId,
            reasons: guardResult.reasons,
          })
        }
        return {
          status: 'rejected',
          ...(guardResult.stage === 'kill_switch' ? { stage: 'kill_switch' } : {}),
          reason: guardResult.reasons.join('；'),
        }
      }

      return executeApproval(
        {
          tenantId,
          proposalId,
          platform,
          shopKey: input.shopKey,
          skuId: input.skuId,
          targetQty: input.targetQty ?? approvedQty,
          approvedQty,
          operatorId: input.operatorId,
          approvalAuditDigest: input.approvalAuditDigest,
        },
        { connector, ledger, store },
      )
    },
  }
}
