import { describe, expect, it } from 'vitest'
import {
  actionProposalSchemaVersion,
  buildActionProposal,
  buildProposalGuard,
  isExecutableProposal,
  proposalIdFor,
} from './action-proposal'
import type { RestockEvaluation, RestockPolicy } from './restock-engine'

/**
 * 提议生成。
 *
 * 这里最关键的一条：guard 必须真的覆盖住建议量。
 * 如果 maxQty 算得比建议量还小，那么「按建议执行」都会被服务端拒绝——
 * 做一个永远批不下来的提议，比不做还糟。
 */

const policy: RestockPolicy = {
  schemaVersion: 'qling-restock-policy/1',
  targetDaysOfSupply: 60,
  leadTimeDays: 20,
  safetyBufferDays: 10,
  minimumOrderQty: 20,
  maxSingleRestockBudget: 5000,
  unitPurchaseCost: 12.5,
  surgeThreshold: 2,
  dropThreshold: 0.4,
}

function evaluation(overrides: Partial<RestockEvaluation> = {}): RestockEvaluation {
  return {
    schemaVersion: 'qling-restock-result/1',
    engineVersion: 'restock-engine/1' as RestockEvaluation['engineVersion'],
    skuId: 'SKU-1',
    market: 'US',
    onHandQty: 30,
    inboundQty: 0,
    unitRetailPrice: 39.9,
    verdict: 'restock',
    velocity: 2.5,
    daysOfSupply: 12,
    suggestedOrderQty: 120,
    estimatedCapitalNeed: 1500,
    unitContributionMargin: 22.4,
    unitContributionMarginRate: 0.56,
    surge: false,
    drop: false,
    circuitBreakerTriggered: false,
    circuitBreakerReasons: [],
    tariff: null,
    limitations: [],
    inputDigest: 'a'.repeat(64),
    resultDigest: 'b'.repeat(64),
    ...overrides,
  }
}

const base = { tenantId: 't1', platform: 'ebay', shopKey: 'shop-a' }

describe('buildProposalGuard', () => {
  it('搬运评估结果里的毛利，不重算', () => {
    const guard = buildProposalGuard(evaluation(), policy)
    expect(guard.unitContributionMargin).toBe(22.4)
    expect(guard.unitPurchaseCost).toBe(12.5)
    expect(guard.maxSingleRestockBudget).toBe(5000)
  })

  it('maxQty 必须覆盖建议量，否则按建议执行都会被拒', () => {
    const guard = buildProposalGuard(evaluation({ suggestedOrderQty: 120 }), policy)
    expect(guard.maxQty).toBeGreaterThanOrEqual(120)
  })

  it('maxQty 必须留出加大余量，不能正好卡在建议量上', () => {
    /**
     * 审批人常见的动作是「多补一点」。
     * 如果上界等于建议量，那个操作会立刻撞墙 —— 卡片能点，但改大就拒，
     * 用户会以为系统坏了。所以上界要严格大于建议量。
     */
    const guard = buildProposalGuard(evaluation({ suggestedOrderQty: 120 }), policy)
    expect(guard.maxQty).toBeGreaterThan(120)
  })

  it('建议量很小时 maxQty 不低于最小起订量', () => {
    const guard = buildProposalGuard(evaluation({ suggestedOrderQty: 3 }), policy)
    expect(guard.maxQty).toBeGreaterThanOrEqual(policy.minimumOrderQty)
  })

  it('建议量为 null 时不能算出 0 上界', () => {
    // 0 上界会把所有修改都拒掉
    const guard = buildProposalGuard(evaluation({ suggestedOrderQty: null }), policy)
    expect(guard.maxQty).toBeGreaterThan(0)
    expect(guard.maxQty).toBeGreaterThanOrEqual(policy.minimumOrderQty)
  })

  it('毛利为 null 时如实传递 null，不填 0', () => {
    const guard = buildProposalGuard(evaluation({ unitContributionMargin: null }), policy)
    expect(guard.unitContributionMargin).toBeNull()
  })
})

describe('buildActionProposal', () => {
  it('生成的提议带 guard', () => {
    const proposal = buildActionProposal({ ...base, evaluation: evaluation(), policy, nowMs: 1 })
    expect(proposal.guard).toBeDefined()
    expect(proposal.guard.maxQty).toBeGreaterThan(0)
  })

  it('新提议状态是 pending，不是 approved', () => {
    // 生成即批准等于绕过人工审批
    expect(buildActionProposal({ ...base, evaluation: evaluation(), policy }).status).toBe('pending')
  })

  it('建议量直接进 targetQty，revisedQty 为 null', () => {
    const p = buildActionProposal({ ...base, evaluation: evaluation({ suggestedOrderQty: 80 }), policy })
    expect(p.targetQty).toBe(80)
    expect(p.revisedQty).toBeNull()
  })

  it('建议量为 null 时 targetQty 记 0，而不是 null', () => {
    // targetQty 是 number 类型；null 会变成 NaN 流到下游
    const p = buildActionProposal({ ...base, evaluation: evaluation({ suggestedOrderQty: null }), policy })
    expect(p.targetQty).toBe(0)
  })

  it('同一租户同一 SKU 的提议标识稳定', () => {
    const a = buildActionProposal({ ...base, evaluation: evaluation(), policy })
    const b = buildActionProposal({ ...base, evaluation: evaluation(), policy })
    expect(a.proposalId).toBe(b.proposalId)
    expect(a.proposalId).toBe(proposalIdFor('t1', 'SKU-1'))
  })

  it('不同租户的同一 SKU 是不同的提议', () => {
    const a = buildActionProposal({ ...base, evaluation: evaluation(), policy })
    const b = buildActionProposal({ ...base, tenantId: 't2', evaluation: evaluation(), policy })
    expect(a.proposalId).not.toBe(b.proposalId)
  })

  it('带上评估摘要，便于事后核对依据', () => {
    const p = buildActionProposal({ ...base, evaluation: evaluation({ resultDigest: 'c'.repeat(64) }), policy })
    expect(p.evaluationDigest).toBe('c'.repeat(64))
  })

  it('schemaVersion 是字面量，可与服务端对账', () => {
    expect(buildActionProposal({ ...base, evaluation: evaluation(), policy }).schemaVersion).toBe(actionProposalSchemaVersion)
  })
})

describe('isExecutableProposal', () => {
  it('pending 不可执行', () => {
    expect(isExecutableProposal(buildActionProposal({ ...base, evaluation: evaluation(), policy }))).toBe(false)
  })

  it('approved 且数量为正才可执行', () => {
    const p = { ...buildActionProposal({ ...base, evaluation: evaluation(), policy }), status: 'approved' as const }
    expect(isExecutableProposal(p)).toBe(true)
  })

  it('approved 但 targetQty 为 0 不可执行', () => {
    const p = { ...buildActionProposal({ ...base, evaluation: evaluation({ suggestedOrderQty: null }), policy }), status: 'approved' as const }
    expect(isExecutableProposal(p)).toBe(false)
  })

  it('modify 后以 revisedQty 为准', () => {
    const p = { ...buildActionProposal({ ...base, evaluation: evaluation(), policy }), status: 'approved' as const, revisedQty: 50 }
    expect(isExecutableProposal(p)).toBe(true)
  })
})
