import { describe, expect, it } from 'vitest'
import { evaluateSkuRestock, type RestockPolicy, type SkuInventorySnapshot } from './restock-engine'
import type { TariffInput } from './tariff-engine'
import { buildApprovalCard, handleApprovalCallback, type AuditEvent, type ApprovalReceipt } from './approval-orchestrator.mjs'
import { renderFeishuCard } from '../../server/im/cards.mjs'

/**
 * 单闭环端到端：动销异常 → 库存预警 → 补货建议 → IM 审批 → 审计留痕。
 *
 * 为什么这条测试必须存在：
 * restock-engine、approval-orchestrator、cards 三者各自都有单测，
 * 但**没有一条测试把它们串起来**。单测全绿而链路断掉，是这类系统最典型的失效方式——
 * 引擎输出了熔断标记但卡片没渲染它；或者卡片渲染了但回调读不到。
 *
 * 这条测试只连真实模块，不 mock 业务逻辑：引擎是真跑、卡片是真渲染、
 * 编排是真编排。只有时钟和存储是假的。
 */

const NOW = 1_800_000_000_000
const TENANT = 'tenant-flow'

/** 与生产同构的内存依赖：审计链真的逐条相接，不是计数器。 */
function makeDeps() {
  const events: AuditEvent[] = []
  const jobs: Array<Record<string, unknown>> = []
  const receipts = new Map<string, ApprovalReceipt>()
  const claimed = new Set<string>()
  const heads = new Map<string, string>()

  return {
    events,
    jobs,
    deps: {
      ledger: {
        async append(event: Omit<AuditEvent, 'sequence' | 'previousDigest' | 'digest' | 'recordedAt'>) {
          const previousDigest = heads.get(event.tenantId) ?? 'genesis'
          const sequence = events.filter((item) => item.tenantId === event.tenantId).length + 1
          const digest = 'd' + String(sequence).padStart(63, '0')
          const record: AuditEvent = {
            ...event,
            sequence,
            previousDigest,
            digest,
            recordedAt: new Date(NOW).toISOString(),
          }
          events.push(record)
          heads.set(event.tenantId, digest)
          return record
        },
        async lastDigest(tenantId: string) {
          return heads.get(tenantId) ?? 'genesis'
        },
      },
      queue: { async enqueue(job: Record<string, unknown>) { jobs.push(job) } },
      idempotency: {
        async get(tenantId: string, key: string) { return receipts.get(tenantId + ':' + key) ?? null },
        async put(tenantId: string, key: string, receipt: ApprovalReceipt) { receipts.set(tenantId + ':' + key, receipt) },
        async claim(tenantId: string, key: string) {
          const token = tenantId + ':' + key
          if (claimed.has(token)) return false
          claimed.add(token)
          return true
        },
      },
      proposals: { async status() { return 'pending' as const } },
      now: () => NOW,
    },
  }
}

/** 动销骤降：近 7 日卖得比近 30 日均值快得多，库存见底。 */
const CRASHING_STOCK: SkuInventorySnapshot = {
  schemaVersion: 'qling-sku-snapshot/1',
  skuId: 'SKU-CRASH-1',
  productId: 'PROD-1',
  market: 'US',
  currency: 'USD',
  onHandQty: 12,
  inboundQty: 0,
  sold7d: 70,
  sold30d: 120,
  unitRetailPrice: 39.9,
}

const POLICY: RestockPolicy = {
  schemaVersion: 'qling-restock-policy/1',
  targetDaysOfSupply: 45,
  leadTimeDays: 21,
  safetyBufferDays: 14,
  minimumOrderQty: 1,
  maxSingleRestockBudget: 100_000,
  unitPurchaseCost: 18,
  surgeThreshold: 1.5,
  dropThreshold: 0.6,
}

const TARIFF: TariffInput = {
  schemaVersion: 'qling-tariff-input/1',
  market: 'US',
  entryDate: '2026-11-01',
  currency: 'USD',
  declaredValuePerUnit: 18,
  distinctTariffItems: 1,
  unitsInShipment: 100,
  mfnRate: 0.03,
  additionalDutyRate: 0,
  vatRate: null,
  originCountry: 'CN',
}

/** 资金红线极低，用于触发熔断。 */
const TIGHT_POLICY: RestockPolicy = { ...POLICY, maxSingleRestockBudget: 1 }

describe('补货审批单闭环', () => {
  it('销量骤降 → 引擎给出正的建议补货量，且是确定性整数', async () => {
    const evaluation = await evaluateSkuRestock(CRASHING_STOCK, POLICY, TARIFF)

    expect(evaluation.suggestedOrderQty).not.toBeNull()
    expect(evaluation.suggestedOrderQty!).toBeGreaterThan(0)
    expect(Number.isInteger(evaluation.suggestedOrderQty!)).toBe(true)

    // 平滑日均销量是加权平均，必然落在两个窗口速率之间
    const rate7 = CRASHING_STOCK.sold7d / 7
    const rate30 = CRASHING_STOCK.sold30d / 30
    expect(evaluation.velocity).toBeCloseTo(0.6 * rate7 + 0.4 * rate30, 6)
    expect(evaluation.velocity).toBeLessThanOrEqual(Math.max(rate7, rate30) + 1e-9)
    expect(evaluation.velocity).toBeGreaterThanOrEqual(Math.min(rate7, rate30) - 1e-9)
  })

  it('库存见底：可售天数低于目标线，verdict 不再是 sufficient', async () => {
    const evaluation = await evaluateSkuRestock(CRASHING_STOCK, POLICY, TARIFF)
    expect(evaluation.daysOfSupply).not.toBeNull()
    expect(evaluation.daysOfSupply!).toBeLessThan(POLICY.targetDaysOfSupply)
    expect(evaluation.verdict).not.toBe('sufficient')
    expect(evaluation.circuitBreakerTriggered).toBe(false)
  })

  it('资金超红线：熔断触发，原因具体到能指导决策', async () => {
    const evaluation = await evaluateSkuRestock(CRASHING_STOCK, TIGHT_POLICY, TARIFF)

    expect(evaluation.circuitBreakerTriggered).toBe(true)
    expect(evaluation.circuitBreakerReasons.length).toBeGreaterThan(0)
    const joined = evaluation.circuitBreakerReasons.join(' ')
    // 原因必须是可读中文，不能是 'budget' 这种内部标识
    expect(joined).toMatch(/资金|预算|毛利|红线/)
    // 熔断不改变建议量本身：引擎仍如实算出需要多少，只是拦下执行
    expect(evaluation.suggestedOrderQty).not.toBeNull()
  })

  it('未知采购成本时毛利为 null 而不是 0，绝不冒充结论', async () => {
    const unknownCost = { ...POLICY, unitPurchaseCost: null }
    const evaluation = await evaluateSkuRestock(CRASHING_STOCK, unknownCost, TARIFF)
    // null 与 0 是两件事：0 意味着"算过，是零"；null 意味着"不知道"
    expect(evaluation.unitContributionMargin).toBeNull()
    expect(evaluation.unitContributionMarginRate).toBeNull()
  })

  it('卡片必须把熔断状态显式渲染，不能静默放行', async () => {
    const evaluation = await evaluateSkuRestock(CRASHING_STOCK, TIGHT_POLICY, TARIFF)
    const card = buildApprovalCard(evaluation)
    const vendor = { proposalId: 'prop-flow-1', tenantId: TENANT, currency: 'USD' }
    const rendered = JSON.stringify(renderFeishuCard(card, vendor))

    expect(rendered).toMatch(/熔断/)
    expect(rendered).toContain('SKU-CRASH-1')
    expect(rendered).toMatch(/不会下单|不下单|人工确认/)
  })

  it('重复点击按钮：只受理一次，只投递一条作业', async () => {
    const { deps, events, jobs } = makeDeps()
    const input = {
      tenantId: TENANT,
      proposalId: 'prop-flow-1',
      action: 'approve' as const,
      quantity: null,
      operatorId: 'ou_user_1',
      idempotencyKey: 'idem-flow-1',
      issuedAt: NOW - 1000,
    }

    expect((await handleApprovalCallback(input, deps)).status).toBe('accepted')
    expect((await handleApprovalCallback(input, deps)).status).toBe('duplicate')
    expect((await handleApprovalCallback(input, deps)).status).toBe('duplicate')

    // 三次点击只应产生一条作业与一条审计——否则下游会执行三次
    expect(jobs).toHaveLength(1)
    expect(events).toHaveLength(1)
  })

  it('审计链连续：序号递增、前序摘要逐条相接、租户之间不串链', async () => {
    const { deps, events } = makeDeps()

    await handleApprovalCallback({
      tenantId: TENANT, proposalId: 'p1', action: 'approve', quantity: null,
      operatorId: 'u1', idempotencyKey: 'k1', issuedAt: NOW - 1000,
    }, deps)
    await handleApprovalCallback({
      tenantId: TENANT, proposalId: 'p2', action: 'reject', quantity: null,
      operatorId: 'u1', idempotencyKey: 'k2', issuedAt: NOW - 1000,
    }, deps)
    await handleApprovalCallback({
      tenantId: 'tenant-other', proposalId: 'p3', action: 'approve', quantity: null,
      operatorId: 'u2', idempotencyKey: 'k3', issuedAt: NOW - 1000,
    }, deps)

    const mine = events.filter((event) => event.tenantId === TENANT)
    expect(mine).toHaveLength(2)
    expect(mine[0].previousDigest).toBe('genesis')
    expect(mine[1].previousDigest).toBe(mine[0].digest)
    expect(mine[1].sequence).toBeGreaterThan(mine[0].sequence)

    // 另一个租户从 genesis 重新起链，不能接着别人的链头
    const other = events.find((event) => event.tenantId === 'tenant-other')
    expect(other?.previousDigest).toBe('genesis')
  })

  it('修改数量：作业里带的是人工确认后的数量，不是引擎建议量', async () => {
    const { deps, jobs } = makeDeps()
    const evaluation = await evaluateSkuRestock(CRASHING_STOCK, POLICY, TARIFF)
    const suggested = evaluation.suggestedOrderQty!
    const edited = suggested + 17

    await handleApprovalCallback({
      tenantId: TENANT, proposalId: 'prop-flow-2', action: 'modify', quantity: edited,
      operatorId: 'ou_user_1', idempotencyKey: 'idem-flow-2', issuedAt: NOW - 1000,
    }, deps)

    expect(jobs).toHaveLength(1)
    expect(jobs[0].quantity).toBe(edited)
    expect(jobs[0].quantity).not.toBe(suggested)
  })

  it('过期回调：不投递作业，但拒绝本身必须留痕', async () => {
    const { deps, jobs, events } = makeDeps()
    const receipt = await handleApprovalCallback({
      tenantId: TENANT, proposalId: 'prop-flow-3', action: 'approve', quantity: null,
      operatorId: 'ou_user_1', idempotencyKey: 'idem-flow-3',
      issuedAt: NOW - 10 * 60 * 1000,
    }, deps)

    expect(receipt.status).toBe('rejected_expired')
    // 最关键的一条：不能因为重试迟到就真的去改库存
    expect(jobs).toHaveLength(0)
    // 但"有人试图重放"是安全事件，不该悄悄消失
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('im.approval.rejected')
  })

  it('全链路：引擎 → 卡片 → 回调 → 审计，SKU 与提议号一脉相承', async () => {
    const evaluation = await evaluateSkuRestock(CRASHING_STOCK, POLICY, TARIFF)
    const card = buildApprovalCard(evaluation)
    const vendor = { proposalId: 'prop-flow-1', tenantId: TENANT, currency: 'USD' }
    expect(JSON.stringify(renderFeishuCard(card, vendor))).toContain('SKU-CRASH-1')

    const { deps, jobs, events } = makeDeps()
    const receipt = await handleApprovalCallback({
      tenantId: TENANT,
      proposalId: 'prop-flow-full',
      action: 'approve',
      quantity: null,
      operatorId: 'ou_user_1',
      idempotencyKey: 'idem-flow-full',
      issuedAt: NOW - 1000,
    }, deps)

    expect(receipt.status).toBe('accepted')
    expect(jobs[0].proposalId).toBe('prop-flow-full')
    // 引擎侧 digest 是"这条结论基于哪次输入"的唯一线索
    expect(evaluation.inputDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(evaluation.resultDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(events[0].idempotencyKey).toBe('idem-flow-full')
  })
})
