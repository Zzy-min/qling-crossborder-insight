import { z } from 'zod'

/**
 * 平台连接器统一契约（V2.0-B）。
 *
 * 硬性红线（对应 Prompt 6 第 1 条）：
 * - **只用官方 API**，本目录下任何实现都不得出现浏览器自动化、DOM 解析或抓包重放。
 * - 写操作必须携带已持久化的审批审计摘要；缺失即拒绝，没有「默认放行」分支。
 *
 * 这里刻意只放契约与纯校验，不放具体平台逻辑，
 * 这样新增平台时不需要改动调用方。
 */

/** 连接凭据。refreshToken 与 accessToken 分离，便于独立刷新。 */
export const connectorCredentialSchema = z.object({
  platform: z.enum(['ebay', 'shopify']),
  /** 店铺/租户标识。用于幂等与审计隔离。 */
  shopKey: z.string().trim().min(1).max(200),
  accessToken: z.string().trim().min(1).max(4000),
  /** eBay 用 refresh_token；Shopify 通常是长期 Admin API token，可为 null。 */
  refreshToken: z.string().trim().min(1).max(4000).nullable(),
  /** 令牌绝对过期时间（毫秒）。null 表示不适用（如 Shopify 长期 token）。 */
  expiresAtMs: z.number().int().nonnegative().nullable(),
}).strict()

/** 库存快照。与 src/domain/restock-engine.ts 的 SkuInventorySnapshot 对齐。 */
export const inventorySnapshotSchema = z.object({
  skuId: z.string().trim().min(1).max(200),
  productId: z.string().trim().min(1).max(200),
  market: z.enum(['US', 'EU', 'JP', 'UK']),
  currency: z.enum(['USD', 'EUR', 'JPY', 'GBP']),
  onHandQty: z.number().int().nonnegative(),
  inboundQty: z.number().int().nonnegative(),
  sold7d: z.number().int().nonnegative(),
  sold30d: z.number().int().nonnegative(),
  unitRetailPrice: z.number().finite().nonnegative(),
}).strict()

/** 待执行的库存修改提议。 */
export const inventoryUpdateProposalSchema = z.object({
  proposalId: z.string().trim().min(1).max(200),
  shopKey: z.string().trim().min(1).max(200),
  skuId: z.string().trim().min(1).max(200),
  /** 目标可售数量。必须是非负整数——平台不接受小数库存。 */
  targetQty: z.number().int().nonnegative(),
  /** 人工在 IM 卡片上确认的最终数量（modify 动作会改这个值）。 */
  approvedQty: z.number().int().nonnegative(),
  operatorId: z.string().trim().min(1).max(200),
}).strict()

/**
 * 审计摘要格式：64 位小写十六进制。
 *
 * 只校验格式是不够的——调用方还必须证明它**确实被持久化**，
 * 这正是 ApprovalLedger 端口存在的理由。
 */
export const AUDIT_DIGEST_PATTERN = /^[a-f0-9]{64}$/

export class ApprovalDigestError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ApprovalDigestError'
  }
}

export class ConnectorError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'ConnectorError'
    this.reason = options.reason ?? 'unknown'
    this.status = options.status ?? null
    this.retryable = options.retryable ?? false
  }
}

/**
 * 写操作前的统一闸门。
 *
 * 顺序有讲究：先查格式再查持久化。格式错误是本端 bug（可以立即失败），
 * 未持久化是数据问题（需要提示人工补审批），两者的错误语义不同。
 */
export async function assertExecutable(proposal, approvalAuditDigest, ledger) {
  if (typeof approvalAuditDigest !== 'string' || approvalAuditDigest.trim() === '') {
    throw new ApprovalDigestError('缺少审批审计摘要，拒绝执行任何写操作')
  }
  if (!AUDIT_DIGEST_PATTERN.test(approvalAuditDigest)) {
    throw new ApprovalDigestError('审批审计摘要格式不合法（应为 64 位十六进制）')
  }
  if (!ledger || typeof ledger.has !== 'function') {
    throw new ApprovalDigestError('缺少审计账本，无法确认审批摘要已持久化')
  }
  const persisted = await ledger.has(approvalAuditDigest)
  if (!persisted) {
    throw new ApprovalDigestError('审批审计摘要未在账本中找到，拒绝执行')
  }
  // 提议本身也要过一遍 schema：宁可在这里失败，也不要把脏数据发到平台。
  return inventoryUpdateProposalSchema.parse(proposal)
}

/** 执行回执。 */
export const executionReceiptSchema = z.object({
  platform: z.enum(['ebay', 'shopify']),
  proposalId: z.string().min(1),
  skuId: z.string().min(1),
  appliedQty: z.number().int().nonnegative(),
  /** 平台返回的确认标识（eBay 的 offerId / Shopify 的 inventoryLevel id）。 */
  platformRef: z.string().min(1).nullable(),
  approvalAuditDigest: z.string().regex(AUDIT_DIGEST_PATTERN),
  executedAtMs: z.number().int().nonnegative(),
}).strict()

/** 连接器方法签名说明（JS 无类型，用 JSDoc 供编辑器提示）。 */
export const PLATFORM_CONNECTOR_METHODS = [
  'fetchInventorySnapshots',
  'fetchOrderVelocity',
  'executeApprovedInventoryUpdate',
]

/**
 * 断言对象满足 PlatformConnector 契约。
 *
 * 放在运行时而不是只写文档：连接器由第三方 SDK 拼装，
 * 少一个方法在调用时才炸，代价是生产事故而不是启动失败。
 */
export function assertConnectorShape(connector) {
  for (const method of PLATFORM_CONNECTOR_METHODS) {
    if (typeof connector?.[method] !== 'function') {
      throw new ConnectorError(`连接器缺少必需方法：${method}`, { reason: 'invalid_connector' })
    }
  }
  return connector
}
