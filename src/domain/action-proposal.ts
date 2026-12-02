/**
 * 动作提议的构造。
 *
 * ── 这个模块解决的问题 ──
 *
 * 服务端执行前要校验确定性红线（server/platform-connectors/guard.mjs），
 * 校验依据是提议记录上的 `guard` 快照。但在此之前，**没有任何地方生成过它**：
 * 提议只存在于浏览器状态里，字段是 `{status, revisedQty}`。
 * 结果是执行链路装好了闸门却没有水源——真实提议全部被阻断。
 *
 * ── 为什么 guard 从评估结果派生，而不是重新算一遍 ──
 *
 * 补货量、资金占用、单位毛利都是 evaluateSkuRestock 的输出。如果这里
 * 再写一遍算式，两边迟早分叉——而分叉的表现是「卡片上说超红线了，
 * 服务端却放行」或者反过来。所以 guard 只搬运评估结果里的既有字段，
 * 唯一的例外是 maxQty：它是策略上的「单次最多批多少」，评估结果里没有，
 * 从 policy 取。
 *
 * ── 提议不是指令 ──
 *
 * 按设计文档不变量 3，LLM 只能输出结构化提议，不能下单。
 * 这里生成的记录同样只是「一份待审批的申请」，executed 与否由人决定。
 */

import type { RestockEvaluation, RestockPolicy } from './restock-engine'

export const actionProposalSchemaVersion = 'qling-action-proposal/1' as const

/** 执行侧红线校验所需的策略快照。字段名与服务端 guard.mjs 一一对应。 */
export interface ProposalGuard {
  /** 单次可批准的数量上限。 */
  maxQty: number
  /** 单位采购成本；null 表示未知，服务端会按「无法评估风险」处理部分场景。 */
  unitPurchaseCost: number | null
  /** 单次补货资金红线。 */
  maxSingleRestockBudget: number
  /** 单位贡献毛利；null 表示未知。 */
  unitContributionMargin: number | null
}

export interface ActionProposal {
  schemaVersion: typeof actionProposalSchemaVersion
  proposalId: string
  tenantId: string
  /** 平台与店铺：执行时用它定位凭据。 */
  platform: string
  shopKey: string
  skuId: string
  status: 'pending' | 'approved' | 'rejected'
  /** 引擎建议的数量。 */
  targetQty: number
  /** modify 之后的新数量；未改过为 null。 */
  revisedQty: number | null
  /** 执行侧红线校验依据。缺了它就执行不了——这是刻意的。 */
  guard: ProposalGuard
  /** 评估结果的摘要，便于事后核对提议是基于哪次计算生成的。 */
  evaluationDigest: string
  createdAtMs: number
}

/** 提议标识由租户 + SKU 决定：同一个 SKU 在同一个租户下只该有一份待审批提议。 */
export function proposalIdFor(tenantId: string, skuId: string): string {
  return 'proposal-' + tenantId + '-' + skuId
}

/**
 * 从策略与评估结果生成 guard 快照。
 *
 * maxQty 取「建议补货量向上取整后的两倍」与策略目标量之间的较大值——
 * 这是为了防止审批人想加大一点量时立刻撞墙，同时仍然给出一个明确上界。
 * 取两倍而不是无限，是因为「无限」从来不是红线。
 */
export function buildProposalGuard(evaluation: RestockEvaluation, policy: RestockPolicy): ProposalGuard {
  const suggested = evaluation.suggestedOrderQty ?? 0
  /**
   * 上界的来源。
   *
   * 建议量为 null（数据不足）时不能算出一个 0 上界——那会把所有修改都拒掉。
   * 退回到 minimumOrderQty，至少与策略保持一致。
   */
  const baseline = evaluation.suggestedOrderQty === null
    ? policy.minimumOrderQty
    : Math.max(policy.minimumOrderQty, suggested)
  const maxQty = Math.max(baseline, baseline * 2)

  return {
    maxQty,
    unitPurchaseCost: policy.unitPurchaseCost,
    maxSingleRestockBudget: policy.maxSingleRestockBudget,
    unitContributionMargin: evaluation.unitContributionMargin,
  }
}

export interface BuildProposalInput {
  tenantId: string
  platform: string
  shopKey: string
  evaluation: RestockEvaluation
  policy: RestockPolicy
  /** 覆盖生成时间，便于测试确定性。 */
  nowMs?: number
}

/**
 * 生成一份待审批提议。
 *
 * 建议量为 0 或 null 时仍然生成记录——「不建议补货」本身是一个需要留痕的结论，
 * 而不是「什么都不做」。执行侧会因为 targetQty 不合法而拒绝，那是对的。
 */
export function buildActionProposal(input: BuildProposalInput): ActionProposal {
  const { tenantId, platform, shopKey, evaluation, policy, nowMs } = input
  const guard = buildProposalGuard(evaluation, policy)

  return {
    schemaVersion: actionProposalSchemaVersion,
    proposalId: proposalIdFor(tenantId, evaluation.skuId),
    tenantId,
    platform,
    shopKey,
    skuId: evaluation.skuId,
    status: 'pending',
    targetQty: evaluation.suggestedOrderQty ?? 0,
    revisedQty: null,
    guard,
    evaluationDigest: evaluation.resultDigest,
    createdAtMs: nowMs ?? Date.now(),
  }
}

/**
 * 审批后的提议是否可执行。
 *
 * 与执行侧的判据保持一致（status === 'approved' 且数量为正整数），
 * 但这里只用于界面提示，真正的闸门在服务端。
 */
export function isExecutableProposal(proposal: ActionProposal): boolean {
  const qty = proposal.revisedQty ?? proposal.targetQty
  return proposal.status === 'approved' && Number.isInteger(qty) && qty > 0
}
