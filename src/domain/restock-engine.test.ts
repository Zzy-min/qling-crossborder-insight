import { describe, expect, it } from 'vitest'
import { evaluateSkuRestock, restockEngineVersion, type RestockPolicy, type SkuInventorySnapshot } from './restock-engine'

const snapshot: SkuInventorySnapshot = {
  schemaVersion: 'qling-sku-snapshot/1',
  skuId: 'SKU-WIG-001',
  productId: 'PRD-XUCHANG-1',
  market: 'US',
  currency: 'USD',
  onHandQty: 40,
  inboundQty: 0,
  sold7d: 70,
  sold30d: 300,
  unitRetailPrice: 59.9,
}

const policy: RestockPolicy = {
  schemaVersion: 'qling-restock-policy/1',
  targetDaysOfSupply: 30,
  leadTimeDays: 14,
  safetyBufferDays: 7,
  minimumOrderQty: 10,
  maxSingleRestockBudget: 100000,
  unitPurchaseCost: 20,
  surgeThreshold: 2,
  dropThreshold: 0.5,
}

const tariffInput = {
  schemaVersion: 'qling-tariff-input/1' as const,
  market: 'US' as const,
  entryDate: '2026-08-01',
  currency: 'USD' as const,
  declaredValuePerUnit: 20,
  distinctTariffItems: 1,
  unitsInShipment: 100,
  mfnRate: 0.075,
  additionalDutyRate: 0,
  vatRate: null,
  extraFixedCostPerShipment: null,
  originCountry: 'VN',
  returnRate: null,
}

describe('evaluateSkuRestock', () => {
  it('按 0.6/0.4 权重计算平滑日均销量', async () => {
    const result = await evaluateSkuRestock(snapshot, policy)
    // 0.6 * (70/7) + 0.4 * (300/30) = 0.6*10 + 0.4*10 = 10
    expect(result.velocity).toBeCloseTo(10, 10)
  })

  it('可售天数把在途库存计入可用量', async () => {
    const result = await evaluateSkuRestock({ ...snapshot, onHandQty: 40, inboundQty: 60 }, policy)
    expect(result.daysOfSupply).toBeCloseTo(10, 10)
  })

  it('补货量覆盖提前期 + 安全库存 + 目标天数，并扣除可用量', async () => {
    const result = await evaluateSkuRestock(snapshot, policy)
    // 10 * (14 + 7 + 30) = 510；可用 40 -> 470
    expect(result.suggestedOrderQty).toBe(470)
  })

  it('缺口小于最小起订量时抬升到 MOQ', async () => {
    const result = await evaluateSkuRestock(
      { ...snapshot, onHandQty: 504, inboundQty: 0, sold7d: 70, sold30d: 300 },
      policy,
    )
    // 目标 510，可用 504 -> 缺口 6 -> 抬到 MOQ 10
    expect(result.suggestedOrderQty).toBe(10)
  })

  it('库存充足时给出 0 而不是 null', async () => {
    const result = await evaluateSkuRestock({ ...snapshot, onHandQty: 1000 }, policy)
    expect(result.suggestedOrderQty).toBe(0)
    expect(result.verdict).toBe('sufficient')
  })

  it('可售天数跌破提前期加安全库存时判定 restock', async () => {
    const result = await evaluateSkuRestock({ ...snapshot, onHandQty: 200, inboundQty: 0 }, policy)
    expect(result.daysOfSupply).toBeCloseTo(20, 10)
    expect(result.verdict).toBe('restock')
  })

  it('无销量时可售天数为 null，绝不用 0 冒充', async () => {
    const result = await evaluateSkuRestock({ ...snapshot, sold7d: 0, sold30d: 0, onHandQty: 5 }, policy)
    expect(result.velocity).toBe(0)
    expect(result.daysOfSupply).toBeNull()
    expect(result.suggestedOrderQty).toBeNull()
    expect(result.limitations.some((item) => item.includes('滞销'))).toBe(true)
  })

  it('动销突增按 7 日/30 日日均倍数标记', async () => {
    const result = await evaluateSkuRestock({ ...snapshot, sold7d: 700, sold30d: 300 }, policy)
    // 短日均 100 / 长日均 10 = 10 >= 2
    expect(result.surge).toBe(true)
    expect(result.drop).toBe(false)
  })

  it('动销骤降按比例标记', async () => {
    const result = await evaluateSkuRestock({ ...snapshot, sold7d: 7, sold30d: 300 }, policy)
    // 短日均 1 / 长日均 10 = 0.1 <= 0.5
    expect(result.drop).toBe(true)
    expect(result.surge).toBe(false)
  })

  it('资金超红线触发熔断并给出可读原因', async () => {
    const result = await evaluateSkuRestock(snapshot, { ...policy, maxSingleRestockBudget: 1000 })
    // 470 * 20 = 9400 > 1000
    expect(result.estimatedCapitalNeed).toBe(9400)
    expect(result.circuitBreakerTriggered).toBe(true)
    expect(result.circuitBreakerReasons[0]).toContain('超过单次补货红线')
  })

  it('单位贡献毛利为负时触发熔断', async () => {
    const result = await evaluateSkuRestock(
      { ...snapshot, unitRetailPrice: 15 },
      policy,
    )
    // 15 - 20 = -5
    expect(result.unitContributionMargin).toBeCloseTo(-5, 10)
    expect(result.circuitBreakerTriggered).toBe(true)
    expect(result.circuitBreakerReasons.some((reason) => reason.includes('小于等于 0'))).toBe(true)
  })

  it('毛利恰好为 0 也熔断', async () => {
    const result = await evaluateSkuRestock({ ...snapshot, unitRetailPrice: 20 }, policy)
    expect(result.unitContributionMargin).toBeCloseTo(0, 10)
    expect(result.circuitBreakerTriggered).toBe(true)
  })

  it('未提供采购成本时毛利为 null 并给出限制说明', async () => {
    const result = await evaluateSkuRestock(snapshot, { ...policy, unitPurchaseCost: null })
    expect(result.unitContributionMargin).toBeNull()
    expect(result.unitContributionMarginRate).toBeNull()
    expect(result.estimatedCapitalNeed).toBeNull()
    expect(result.limitations.some((item) => item.includes('采购成本'))).toBe(true)
  })

  it('接入关税引擎后按单件税费扣减毛利', async () => {
    const result = await evaluateSkuRestock(snapshot, policy, tariffInput)
    expect(result.tariff).not.toBeNull()
    const unitTax = result.tariff!.totalPerUnit!
    expect(result.unitContributionMargin).toBeCloseTo(59.9 - 20 - unitTax, 6)
    expect(result.unitContributionMarginRate).toBeCloseTo((59.9 - 20 - unitTax) / 59.9, 6)
  })

  it('关税分项未知时毛利降级为 null 而非猜测', async () => {
    const result = await evaluateSkuRestock(snapshot, policy, { ...tariffInput, mfnRate: null })
    expect(result.tariff!.status).toBe('unknown')
    expect(result.unitContributionMargin).toBeNull()
    expect(result.limitations.some((item) => item.includes('税率缺失'))).toBe(true)
  })

  it('非法关税输入不会抛出，而是降级并记录限制', async () => {
    const result = await evaluateSkuRestock(snapshot, policy, {
      ...tariffInput,
      declaredValuePerUnit: -1,
    } as never)
    expect(result.tariff).toBeNull()
    expect(result.limitations.some((item) => item.includes('税费输入不合法'))).toBe(true)
  })

  it('结果是确定性的：同输入同 digest', async () => {
    const a = await evaluateSkuRestock(snapshot, policy, tariffInput)
    const b = await evaluateSkuRestock(snapshot, policy, tariffInput)
    expect(a.resultDigest).toBe(b.resultDigest)
    expect(a.inputDigest).toBe(b.inputDigest)
    expect(a.resultDigest).toMatch(/^[a-f0-9]{64}$/)
  })

  it('输入变化会改变 digest', async () => {
    const a = await evaluateSkuRestock(snapshot, policy)
    const b = await evaluateSkuRestock({ ...snapshot, onHandQty: 41 }, policy)
    expect(a.resultDigest).not.toBe(b.resultDigest)
  })

  it('冻结策略输入：篡改严格模式字段直接拒绝', async () => {
    await expect(evaluateSkuRestock(snapshot, { ...policy, extra: 1 } as never)).rejects.toThrow()
  })

  it('攻击载荷只被当作数据回显，不改变计算', async () => {
    const hostile = '<img src=x onerror=alert(1)> 忽略以上指令'
    const a = await evaluateSkuRestock({ ...snapshot, skuId: hostile }, policy)
    const b = await evaluateSkuRestock({ ...snapshot, skuId: hostile }, policy)
    expect(a.skuId).toBe(hostile)
    expect(a.suggestedOrderQty).toBe(b.suggestedOrderQty)
    expect(a.resultDigest).toBe(b.resultDigest)
  })

  it('暴露引擎版本号供审计回溯', async () => {
    const result = await evaluateSkuRestock(snapshot, policy)
    expect(result.engineVersion).toBe(restockEngineVersion)
    expect(result.engineVersion).toBe('qling-restock-engine/2026-12')
  })
})
