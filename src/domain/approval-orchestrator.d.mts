/**
 * IM 审批回调编排（V2.0-C 的核心闭环入口）。
 *
 * 设计红线（对应 Prompt 7 第 2 条）：
 * 1. 回调必须在 1.5 秒内返回——飞书/钉钉对慢回调会重推并最终放弃，
 *    因此这里只做「验签 + 幂等 + 落审计 + 投递队列」四件事。
 * 2. 绝不在回调内同步调用 LLM 或电商 API。执行交给 Worker。
 * 3. 幂等键在落审计之前检查：重复点击必须返回首次受理结果，不能产生第二条审计。
 *
 * 本模块是纯编排逻辑（依赖全部注入），因此可以脱离 Redis/BullMQ/飞书 SDK 单测。
 */

/** 审批动作。修改数量走 modify，避免把数量塞进批准语义里。 */
export type ApprovalAction = 'approve' | 'modify' | 'reject'

export interface ApprovalCallbackInput {
  /** 平台租户，用于隔离。 */
  tenantId: string
  /** 审批卡片的提议 ID。 */
  proposalId: string
  action: ApprovalAction
  /** modify 时的目标数量；其他动作为 null。 */
  quantity?: number | null
  /** 点击人（IM open_id）。 */
  operatorId: string
  /** 幂等键：同一卡片同一用户同一次点击的重放必须收敛。 */
  idempotencyKey: string
  /** 入站时间戳（毫秒），用于防重放窗口判定。 */
  issuedAt: number
}

export interface AuditEvent {
  tenantId: string
  /** 连续哈希链位置。 */
  sequence: number
  type: 'im.approval.received' | 'im.approval.rejected' | 'im.approval.enqueued' | 'im.approval.completed' | 'im.approval.circuit_broken'
  proposalId: string
  idempotencyKey: string
  operatorId: string
  action: ApprovalAction
  payloadDigest: string
  previousDigest: string
  digest: string
  recordedAt: string
}

export interface AuditLedger {
  append(event: Omit<AuditEvent, 'sequence' | 'previousDigest' | 'digest' | 'recordedAt'>): Promise<AuditEvent>
  lastDigest(tenantId: string): Promise<string>
}

export interface QueuePort {
  enqueue(job: { tenantId: string; proposalId: string; action: ApprovalAction; quantity: number | null; operatorId: string; auditDigest: string; idempotencyKey: string }): Promise<void>
}

export interface IdempotencyStore {
  /** 返回首次受理的结果；未见过返回 null。 */
  get(tenantId: string, key: string): Promise<ApprovalReceipt | null>
  put(tenantId: string, key: string, receipt: ApprovalReceipt): Promise<void>
  /**
   * 原子占用幂等键。返回 true 表示本次调用赢得该键，false 表示已被占用。
   *
   * 连点是 IM 卡片的常态操作（用户狂点、客户端重推、平台重试），而
   * get-then-put 天生有竞态窗口。生产实现应使用 Redis SET NX 或
   * 数据库唯一索引；缺失它就只能靠运气。
   */
  claim(tenantId: string, key: string): Promise<boolean>
}

export interface ApprovalReceipt {
  /**
   * `rejected_invalid_quantity` 是 modify 动作的入参校验失败。
   *
   * 它必须在这里列出来：漏掉时 TypeScript 会以为联集是完备的，
   * 于是 `Record<ApprovalReceipt['status'], string>` 的查表不会报错，
   * 实际运行时却取到 undefined——界面上会出现一片空白。
   */
  status: 'accepted' | 'duplicate' | 'rejected_expired' | 'rejected_unknown_proposal' | 'rejected_invalid_quantity'
  proposalId: string
  message: string
  /** 首次受理时写入的审计摘要；重复点击复用它，不生成新审计。 */
  auditDigest: string | null
  receivedAtMs: number
}

export interface ProposeLookup {
  /** 该提议是否仍待审批（已批准/已驳回的不再接受回调）。 */
  status(tenantId: string, proposalId: string): Promise<'pending' | 'approved' | 'rejected' | 'missing'>
}

export declare const CALLBACK_BUDGET_MS: number
/** 防重放窗口：超过这个时长的回调视为过期，不再受理。 */
/** 允许的时钟正向漂移。超出这个量说明时间戳不可信，不是漂移。 */
export declare const CLOCK_SKEW_MS: number
export declare const REPLAY_WINDOW_MS: number

export interface CallbackDeps {
  ledger: AuditLedger
  queue: QueuePort
  idempotency: IdempotencyStore
  proposals: ProposeLookup
  /** 注入时钟，便于测试确定性与防重放判定。 */
  now?: () => number
  /** 同步动作计时器，用于在测试中断言未超红线。 */
  clock?: () => number
}

/**
 * 处理一次 IM 审批回调。
 *
 * 重要：本函数返回值必须在 1.5 秒内产生。它不等待队列作业完成，
 * 也不触碰 LLM / 平台 API。任何超出该预算的外部 IO 都属于设计缺陷。
 */
export declare function handleApprovalCallback(input: ApprovalCallbackInput, deps: CallbackDeps): Promise<ApprovalReceipt>

/** 卡片的确定性渲染数据：所有数字直接来自引擎，本函数绝不做第二次运算。 */
export interface ApprovalCardModel {
  title: string
  fields: Array<{ label: string; value: string }>
  circuitBreakerTriggered: boolean
  actions: Array<{ key: ApprovalAction; label: string }>
}

export declare function buildApprovalCard(evaluation: {
  skuId: string
  onHandQty: number
  inboundQty: number
  daysOfSupply: number | null
  suggestedOrderQty: number | null
  estimatedCapitalNeed: number | null
  unitContributionMarginRate: number | null
  circuitBreakerTriggered: boolean
  circuitBreakerReasons: string[]
}): ApprovalCardModel
