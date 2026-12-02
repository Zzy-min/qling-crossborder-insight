import { canonicalJson, sha256Hex } from '../../../src/domain/digest.mjs'

/**
 * 审计账本：连续哈希链（V2.0-A）。
 *
 * 每条的 `digest = sha256(canonicalJson(record + previousDigest))`。
 * 改任何一条历史记录，它之后的所有 digest 全部对不上——这就是"防篡改"的含义。
 *
 * 特意复用 `src/domain/digest.mjs` 的 `canonicalJson` 与 `sha256Hex`：
 * 浏览器、Node、Worker 三处必须算出**同一个**指纹，否则审计链跨端对不上。
 */

export const GENESIS_DIGEST = 'genesis'

export class AuditChainError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AuditChainError'
  }
}

/**
 * 计算单条审计记录的摘要。
 *
 * previousDigest 参与摘要计算是链条成立的前提——不参与就只是"每条各自哈希"，
 * 删掉中间一条不会被发现。
 */
export function computeAuditDigest(record, previousDigest) {
  return sha256Hex(canonicalJson({
    tenantId: record.tenantId,
    sequence: record.sequence,
    type: record.type,
    proposalId: record.proposalId ?? null,
    idempotencyKey: record.idempotencyKey ?? null,
    operatorId: record.operatorId ?? null,
    action: record.action ?? null,
    payloadDigest: record.payloadDigest ?? null,
    recordedAt: record.recordedAt,
    previousDigest,
  }))
}

/**
 * 构造一条待写入的审计记录。
 *
 * 不直接落库：调用方拿到的是一条完整记录，写不写由它决定。
 * 这样测试可以用内存账本，生产用 PG 账本，链逻辑只有一份。
 */
export function buildAuditRecord(event, previousDigest, sequence, nowMs) {
  if (!event?.tenantId) throw new AuditChainError('审计事件缺少 tenantId')
  if (!event?.type) throw new AuditChainError('审计事件缺少 type')
  const record = {
    tenantId: event.tenantId,
    sequence,
    type: event.type,
    proposalId: event.proposalId ?? null,
    idempotencyKey: event.idempotencyKey ?? null,
    operatorId: event.operatorId ?? null,
    action: event.action ?? null,
    payloadDigest: event.payloadDigest ?? null,
    recordedAt: new Date(nowMs).toISOString(),
    previousDigest,
  }
  return { ...record, digest: computeAuditDigest(record, previousDigest) }
}

/**
 * 校验整条链。
 *
 * 逐条重算 digest 并核对 previousDigest 是否指向前一条的 digest。
 * **不信任存储里的 digest**——如果信任它，篡改者只要把 digest 也改掉就通过了。
 *
 * @returns {{ ok: boolean, brokenAt?: number, reason?: string }}
 */
export function verifyAuditChain(records) {
  if (!Array.isArray(records)) throw new AuditChainError('审计链必须是数组')
  let previous = GENESIS_DIGEST
  for (let index = 0; index < records.length; index++) {
    const record = records[index]
    if (record.previousDigest !== previous) {
      return { ok: false, brokenAt: index, reason: `第 ${index + 1} 条的 previousDigest 与前一条 digest 不匹配` }
    }
    const expected = computeAuditDigest(record, previous)
    if (expected !== record.digest) {
      return { ok: false, brokenAt: index, reason: `第 ${index + 1} 条内容被篡改（摘要不匹配）` }
    }
    previous = record.digest
  }
  return { ok: true }
}

/**
 * 内存账本。与生产同构：同样的链规则、同样的并发保护。
 *
 * `append` 是串行的——虽然 JS 单线程，但 await 之间会交错，
 * 两条并发 append 可能拿到同一个 sequence 与 previousDigest，
 * 形成分叉链（两条记录都"合法"，但链断成两支）。用队列消除竞争。
 */
export function createMemoryLedger({ now = () => Date.now() } = {}) {
  /** @type {Map<string, Array<object>>} */
  const byTenant = new Map()
  let tail = Promise.resolve()

  async function doAppend(event) {
    const tenantId = event.tenantId
    if (!tenantId) throw new AuditChainError('审计事件缺少 tenantId')
    const existing = byTenant.get(tenantId) ?? []
    const previousDigest = existing.length === 0 ? GENESIS_DIGEST : existing[existing.length - 1].digest
    const record = buildAuditRecord(event, previousDigest, existing.length + 1, now())
    const next = [...existing, record]
    byTenant.set(tenantId, next)
    return record
  }

  return {
    async append(event) {
      // 排队：保证同一账本的 append 严格串行，不产生分叉链。
      const run = tail.then(() => doAppend(event))
      tail = run.then(() => undefined, () => undefined)
      return run
    },
    async list(tenantId) {
      return [...(byTenant.get(tenantId) ?? [])]
    },
    async lastDigest(tenantId) {
      const records = byTenant.get(tenantId) ?? []
      return records.length === 0 ? GENESIS_DIGEST : records[records.length - 1].digest
    },
  }
}
