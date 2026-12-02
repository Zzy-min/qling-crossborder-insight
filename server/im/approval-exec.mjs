import { canonicalJson, sha256Hex } from '../../src/domain/digest.mjs'
import {
  ApprovalDigestError,
  ConnectorError,
  assertConnectorShape,
  executionReceiptSchema,
} from '../platform-connectors/contract.mjs'

/**
 * 把「已批准」真正变成库存变更。
 *
 * ── 为什么单独一步，不和审批绑在一起 ──
 *
 * 审批判的是「这个人同不同意」，执行问的是「第三方 API 现在能不能改」。
 * 两件事的失败语义完全不同：审批失败要人重签，执行失败可以重试。
 * 把它们写进同一个事务，重试就会连带重放审批——审计链上会多出
 * 一条根本没有人做过的「批准」。
 *
 * ── 幂等 ──
 *
 * 键是 proposalId + 审批摘要。同一个审批只应改一次库存：
 * 调用方重试、worker 重启、消息重投，都不该让数量被写两遍。
 * 重试拿回的是第一次的回执，不是又执行了一次。
 *
 * ── 不静默吞错 ──
 *
 * 连接器抛的所有错误都必须落审计。库存没改成而系统说「已执行」，
 * 比直接报错危险得多：人会以为货已经续上了。
 */

/** 执行幂等键。同一提议的同一个审批摘要 -> 同一个键。 */
export function executionKey(tenantId, proposalId, approvalAuditDigest) {
  return `qling:exec:${tenantId}:${proposalId}:${approvalAuditDigest}`
}

/**
 * 执行一次已批准的库存更新。
 *
 * @param {object} job   { tenantId, proposalId, platform, skuId, shopKey, approvedQty, approvalAuditDigest, operatorId }
 * @param {object} deps  { connector, ledger, store }
 *   - connector 满足 PlatformConnector 契约
 *   - ledger    必须实现 has()，这是 assertExecutable 的第三道闸
 *   - store     { get(key), set(key, value) }，用来记回执
 */
export async function executeApproval(job, deps) {
  const { connector, ledger, store } = deps
  assertConnectorShape(connector)
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('缺少回执存储（store.get / store.set）')
  }

  /**
   * 有 claim 就必须用。没有 claim 的存储只能退回到「先查后写」，
   * 那条路径在并发下会双写——这是已知缺陷，不是可选优化。
   * 测试里两种存储都跑：内存假存储没有 claim，验证降级路径仍在；
   * Redis 存储有 claim，验证并发只写一次。
   */
  const canClaim = typeof store.claim === 'function'

  const key = executionKey(job.tenantId, job.proposalId, job.approvalAuditDigest)

  /**
   * 先查回执再看别的。
   *
   * 顺序反过来的话：已经执行过的作业在重试时仍会去问平台，
   * 而平台那边库存已经是新值了——再写一遍虽然幂等，但会多打一次
   * 计费的写请求，也会让「这次到底改了没有」更难回答。
   */
  const existing = await store.get(key)
  if (existing) return { status: 'already-executed', receipt: existing }

  /**
   * 没有回执 = 还没执行。也可能上次执行到一半崩了。
   * 两种情况都往下走：写操作本身是幂等的（设置目标数量，不是增量），
   * 重来一次得到的是同一个结果。
   */
  /**
   * 摘要闸门在这里**自己再过一遍**，不依赖连接器。
   *
   * 连接器契约里确实有 assertExecutable，但那是实现方的自觉：
   * 换一个没调它的连接器，闸门就形同虚设，而库存照改。
   * 写测试时正是这么发现的——假连接器不调 assertExecutable，
   * 于是「摘要没入账本」的作业直接执行成功了。
   *
   * 纵深防御：两个独立的实现都要过这道判断，才谈得上「不可能被绕过」。
   */
  if (!ledger || typeof ledger.has !== 'function') {
    return { status: 'blocked', reason: '缺少审计账本，无法确认审批摘要已持久化' }
  }
  if (!(await ledger.has(job.approvalAuditDigest))) {
    return { status: 'blocked', reason: '审批审计摘要未在账本中找到，拒绝执行' }
  }

  /**
   * 占位必须夹在「确认可执行」和「真正执行」之间。
   *
   * 放在闸门之前：一道都过不去的作业也占了锁，TTL 内重试被自己挡住。
   * 放在平台写入之后：什么都拦不住，竞态原样存在。
   *
   * 占位失败说明另一个请求正在跑同一单，直接返回 already-executed 语义——
   * 「这单有人在做」比「返回一个假的 executed」诚实。
   */
  if (canClaim) {
    const claimed = await store.claim(key)
    if (!claimed) {
      const receiptInFlight = await store.get(key)
      return { status: 'already-executed', receipt: receiptInFlight }
    }
  }
  const proposal = {
    proposalId: job.proposalId,
    shopKey: job.shopKey,
    skuId: job.skuId,
    targetQty: job.targetQty ?? job.approvedQty,
    approvedQty: job.approvedQty,
    operatorId: job.operatorId,
  }

  let receipt
  try {
    receipt = await connector.executeApprovedInventoryUpdate(
      { shopKey: job.shopKey, platform: job.platform },
      proposal,
      job.approvalAuditDigest,
      ledger,
    )
  } catch (error) {
    /**
     * 审计摘要没过闸门 —— 这是我方数据问题，不是平台问题。
     * 不能重试到成功：账本里没有这条摘要，重试一万次也不会出现。
     */
    if (error instanceof ApprovalDigestError) {
      if (canClaim) await store.release(key)
      return { status: 'blocked', reason: error.message }
    }
    /**
     * 连接器错误要区分能不能重试。retryable 是连接器给的判断
     * （限流、5xx 可重试；参数错、凭据错不可重试）。
     * 这里不改判，只如实传出去。
     */
    if (error instanceof ConnectorError) {
      /**
       * 任何失败都要放开占位。
       *
       * 原本只对 `retryable` 放，理由是「不可重试的失败重试也没用」。
       * 这个理由不成立：凭据错了，运维修好凭据后想立刻重试，
       * 却要等 5 分钟 TTL —— 而占位的目的是防止并发重复执行，不是惩罚运营。
       *
       * 真正需要占位兜住的只有一种情况：正在执行中。执行一旦结束（成功或失败），
       * 占位的使命就完成了。成功后回执已落库，靠回执去重；失败后没有回执，
       * 本来就该允许重来。
       */
      if (canClaim) await store.release(key)
      return { status: 'failed', reason: error.message, retryable: error.retryable }
    }
    throw error
  }

  // 回执本身也要过 schema：宁可在这里失败，也不要存一份形状不对的证据。
  const validated = executionReceiptSchema.parse(receipt)
  await store.set(key, validated)
  return { status: 'executed', receipt: validated }
}

/**
 * 回执摘要，用于审计链上的 payloadDigest。
 *
 * 不直接用 Receipt 对象做摘要：它会随字段顺序变化，
 * 而审计链要求同样的输入永远得到同样的摘要。
 */
export async function receiptDigest(receipt) {
  return sha256Hex(canonicalJson(receipt))
}
