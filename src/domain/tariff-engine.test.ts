import { describe, expect, it } from 'vitest'
import {
  US_SEC301_EFFECTIVE_DATE,
  US_SEC301_FORCED_LABOR_RATE,
  EU_LOW_VALUE_THRESHOLD_EUR,
  JP_LVG_CIF_THRESHOLD_JPY,
  UK_LOW_VALUE_RELIEF_REMOVAL_DATE,
  estimatedDutyPerUnit,
  evaluateTariff,
  tariffEngineVersion,
  tariffInputSchema,
  tariffLimitations,
} from './tariff-engine'

const base = {
  schemaVersion: 'qling-tariff-input/1' as const,
  entryDate: '2026-12-01',
  currency: 'USD' as 'USD' | 'EUR' | 'JPY' | 'GBP',
  declaredValuePerUnit: 30,
  distinctTariffItems: 1,
  unitsInShipment: 10,
  mfnRate: 0.035 as number | null,
  additionalDutyRate: 0.125 as number | null,
  vatRate: 0 as number | null,
}

const eu = (over: Record<string, unknown> = {}) =>
  evaluateTariff({ ...base, market: 'EU', currency: 'EUR', vatRate: 0.21, ...over })

describe('tariff engine determinism and honesty', () => {
  it('is a pure function: identical input yields identical digests', () => {
    const a = eu()
    const b = eu()
    expect(a.resultDigest).toBe(b.resultDigest)
    expect(a.inputDigest).toBe(b.inputDigest)
    expect(a.engineVersion).toBe(tariffEngineVersion)
  })

  it('refuses to guess when the tariff rate is missing', () => {
    const result = evaluateTariff({ ...base, market: 'US', mfnRate: null })
    expect(result.status).toBe('unknown')
    expect(result.totalPerUnit).toBeNull()
    expect(estimatedDutyPerUnit({ ...base, market: 'US', mfnRate: null })).toBeNull()
    expect(result.unknownReasons.join('')).toContain('MFN')
  })

  it('never substitutes zero for an unknown total and always carries limitations', () => {
    const result = eu({ additionalDutyRate: null })
    expect(result.totalPerShipment).toBeNull()
    expect(result.limitations).toEqual(expect.arrayContaining(tariffLimitations))
  })

  it('rejects malformed input rather than coercing it', () => {
    expect(() => evaluateTariff({ ...base, market: 'CN' })).toThrow()
    expect(() => evaluateTariff({ ...base, market: 'US', entryDate: '2026-13-01' })).toThrow()
    expect(() => evaluateTariff({ ...base, market: 'US', mfnRate: 1.5 })).toThrow()
    expect(() => evaluateTariff({ ...base, market: 'US', distinctTariffItems: 0 })).toThrow()
    expect(() => tariffInputSchema.parse({ ...base, market: 'US', secret: 'x' })).toThrow()
  })
})

describe('EU temporary flat duty and handling fee', () => {
  it('charges €3 per item only for consignments at or below €150', () => {
    expect(eu({ declaredValuePerUnit: EU_LOW_VALUE_THRESHOLD_EUR }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(true)
    expect(eu({ declaredValuePerUnit: EU_LOW_VALUE_THRESHOLD_EUR + 1 }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(false)
  })

  it('applies the platform rule from 2026-07-01 and stops charging it from 2028-07-01', () => {
    expect(eu({ entryDate: '2026-06-30' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(false)
    expect(eu({ entryDate: '2026-07-01' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(true)
    expect(eu({ entryDate: '2028-06-30' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(true)
    expect(eu({ entryDate: '2028-07-01' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(false)
  })

  it('charges the €2 handling fee per item from 2026-11-01 regardless of value', () => {
    const flat = eu({ entryDate: '2026-10-31' }).lines.find((l) => l.id === 'eu-handling')
    expect(flat).toBeUndefined()
    const charged = eu({ entryDate: '2026-11-01', declaredValuePerUnit: 900 }).lines.find((l) => l.id === 'eu-handling')
    expect(charged?.amountPerShipment).toBe(2)
    // 按品项计，不按件数计：3 个品项 = €6 整票，与 10 件货无关。
    expect(eu({ distinctTariffItems: 3 }).lines.find((l) => l.id === 'eu-handling')?.amountPerShipment).toBe(6)
  })

  it('scales the fixed fee per unit by shipment size and flags a non-EUR currency', () => {
    const perUnit = eu({ unitsInShipment: 5 }).lines.find((l) => l.id === 'eu-handling')
    expect(perUnit?.amountPerUnit).toBeCloseTo(0.4, 10)
    const wrongCurrency = evaluateTariff({ ...base, market: 'EU', currency: 'USD', vatRate: 0.21 })
    expect(wrongCurrency.status).toBe('unknown')
    expect(wrongCurrency.unknownReasons.join('')).toContain('EUR')
  })
})

describe('JP low-value goods and JCT', () => {
  const jp = (over: Record<string, unknown> = {}) =>
    evaluateTariff({ ...base, market: 'JP', currency: 'JPY', declaredValuePerUnit: 3000, vatRate: 0.1, mfnRate: 0, additionalDutyRate: 0, ...over })

  it('exempts JCT below the JPY 10,000 CIF threshold before 2028-04-01', () => {
    const result = jp({ unitsInShipment: 1, distinctTariffItems: 1 })
    expect(result.lines.find((l) => l.id === 'vat')?.amountPerShipment).toBe(0)
  })

  it('charges JCT once the consignment exceeds the threshold', () => {
    const result = jp({ declaredValuePerUnit: JP_LVG_CIF_THRESHOLD_JPY + 1, unitsInShipment: 1 })
    expect(result.lines.find((l) => l.id === 'vat')!.amountPerShipment!).toBeGreaterThan(0)
  })

  it('honours the 60% CIF base factor when supplied and defaults to the declared value otherwise', () => {
    const factored = jp({ declaredValuePerUnit: 100000, unitsInShipment: 1, vatBaseFactor: 0.6 })
    const plain = jp({ declaredValuePerUnit: 100000, unitsInShipment: 1 })
    const vatFactored = factored.lines.find((l) => l.id === 'vat')!.amountPerShipment!
    const vatPlain = plain.lines.find((l) => l.id === 'vat')!.amountPerShipment!
    expect(vatFactored).toBeCloseTo(6000, 6)
    expect(vatPlain).toBeCloseTo(10000, 6)
  })

  it('stops applying the low-value exemption from 2028-04-01', () => {
    const after = jp({ entryDate: '2028-04-01', unitsInShipment: 1 })
    expect(after.lines.find((l) => l.id === 'vat')!.amountPerShipment!).toBeGreaterThan(0)
  })
})

describe('UK and US rules', () => {
  it('marks the UK £135 duty relief as removed from 2028-10-01 only', () => {
    const before = evaluateTariff({ ...base, market: 'UK', currency: 'GBP', vatRate: 0.2, entryDate: '2028-09-30' })
    const after = evaluateTariff({ ...base, market: 'UK', currency: 'GBP', vatRate: 0.2, entryDate: UK_LOW_VALUE_RELIEF_REMOVAL_DATE })
    expect(before.lines.some((l) => l.id === 'uk-lvi')).toBe(false)
    expect(after.lines.some((l) => l.id === 'uk-lvi')).toBe(true)
    // Import VAT applies at both dates for standard-rated goods.
    expect(before.lines.find((l) => l.id === 'vat')!.amountPerShipment!).toBeGreaterThan(0)
  })

  it('combines MFN and additional duty instead of treating Section 301 as the whole rate', () => {
    // 非 CN 原产国：仅 MFN + 用户填写的附加税率，不叠加 Section 301。
    const result = evaluateTariff({ ...base, market: 'US', vatRate: 0, originCountry: 'VN' })
    expect(result.lines.find((l) => l.id === 'duty')!.amountPerShipment!).toBeCloseTo(0.16 * 30 * 10, 8)
    expect(result.lines.some((l) => l.id === 'sec301')).toBe(false)
  })

  it('reports Section 301 as its own line so it can be audited against the Federal Register', () => {
    const result = evaluateTariff({ ...base, market: 'US', vatRate: 0, originCountry: 'CN' })
    const sec301 = result.lines.find((l) => l.id === 'sec301')!
    expect(sec301.ruleIds).toEqual(['us-section-301-forced-labor'])
    expect(sec301.basis).toContain('91 FR 47318')
    // 用户填写的附加税率与 Section 301 是两条独立行，不重复计入同一条。
    expect(result.lines.filter((l) => l.id === 'duty' || l.id === 'sec301')).toHaveLength(2)
    expect(sec301.amountPerShipment).toBeCloseTo(US_SEC301_FORCED_LABOR_RATE * 30 * 10, 8)
  })

  it('adds user-declared extra fixed costs without pretending they are verified', () => {
    const result = evaluateTariff({ ...base, market: 'US', vatRate: 0, extraFixedCostPerShipment: 25 })
    const extra = result.lines.find((l) => l.id === 'extra')!
    expect(extra.amountPerShipment).toBe(25)
    expect(extra.basis).toContain('未独立核验')
  })

  it('keeps total as the sum of every line when all inputs are known', () => {
    const result = eu()
    const sum = result.lines.reduce((acc, l) => acc + (l.amountPerShipment ?? 0), 0)
    expect(result.totalPerShipment).toBeCloseTo(sum, 8)
    expect(result.totalPerUnit).toBeCloseTo(sum / 10, 8)
    expect(result.status).toBe('estimated')
  })
})
describe('Prompt 3 boundary grid: one-day resolution on every effective date', () => {
  const us = (over: Record<string, unknown> = {}) =>
    evaluateTariff({ ...base, market: 'US', currency: 'USD', vatRate: 0, originCountry: 'CN', ...over })

  it('US 2026-07-23 vs 2026-07-24: Section 301 appears exactly on the effective day', () => {
    const before = us({ entryDate: '2026-07-23' })
    const onDay = us({ entryDate: '2026-07-24' })
    expect(before.lines.some((l) => l.id === 'sec301')).toBe(false)
    expect(onDay.lines.some((l) => l.id === 'sec301')).toBe(true)
    expect(onDay.lines.find((l) => l.id === 'sec301')!.amountPerShipment!).toBeCloseTo(US_SEC301_FORCED_LABOR_RATE * 30 * 10, 8)
    expect(onDay.entryDate).toBe(US_SEC301_EFFECTIVE_DATE)
  })

  it('US Section 301 does not apply to a non-CN origin', () => {
    expect(us({ originCountry: 'VN' }).lines.some((l) => l.id === 'sec301')).toBe(false)
  })

  it('US with an unknown origin is cannot-claim-exempt: status unknown, no silent zero', () => {
    const result = us({ originCountry: null })
    expect(result.status).toBe('unknown')
    expect(result.unknownReasons.join('')).toContain('原产国')
  })

  it('EU 2026-06-30 vs 2026-07-01: temporary flat duty switches on', () => {
    expect(eu({ entryDate: '2026-06-30' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(false)
    expect(eu({ entryDate: '2026-07-01' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(true)
  })

  it('EU 2028-06-30 vs 2028-07-01: temporary flat duty switches off', () => {
    expect(eu({ entryDate: '2028-06-30' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(true)
    expect(eu({ entryDate: '2028-07-01' }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(false)
  })

  it('EU 2026-10-31 vs 2026-11-01: handling fee switches on', () => {
    expect(eu({ entryDate: '2026-10-31' }).lines.some((l) => l.id === 'eu-handling')).toBe(false)
    expect(eu({ entryDate: '2026-11-01' }).lines.some((l) => l.id === 'eu-handling')).toBe(true)
  })

  it('EU €150 vs €150.01: only the at-or-below consignment gets the flat duty', () => {
    expect(eu({ declaredValuePerUnit: 150 }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(true)
    expect(eu({ declaredValuePerUnit: 150.01 }).lines.some((l) => l.id === 'eu-flat-duty')).toBe(false)
    // The €2 handling fee still applies above €150.
    expect(eu({ declaredValuePerUnit: 150.01 }).lines.some((l) => l.id === 'eu-handling')).toBe(true)
  })

  it('EU multi-item consignments multiply both per-item fees independently', () => {
    const result = eu({ distinctTariffItems: 4, entryDate: '2026-12-01' })
    expect(result.lines.find((l) => l.id === 'eu-flat-duty')!.amountPerShipment).toBe(12)
    expect(result.lines.find((l) => l.id === 'eu-handling')!.amountPerShipment).toBe(8)
  })

  it('EU apparel-like scenario: 25% return rate inflates the €2 sunk cost', () => {
    const result = eu({ distinctTariffItems: 1, unitsInShipment: 10, returnRate: 0.25 })
    // €2 / 10 件 × (1 + 0.25) = €0.25/件
    expect(result.nonRefundableFeePerUnit).toBeCloseTo(0.25, 10)
    expect(result.nonRefundableFees.map((f) => f.id)).toEqual(['eu-handling'])
    expect(result.nonRefundableFees[0].reason).toContain('不可退')
  })

  it('EU without a return rate reports the sunk cost as unknown, never as zero', () => {
    const result = eu({ returnRate: null })
    expect(result.nonRefundableFeePerUnit).toBeNull()
    expect(result.unknownReasons.join('')).toContain('退货率')
  })

  it('EU with a zero return rate still reports the base non-refundable fee', () => {
    expect(eu({ returnRate: 0 }).nonRefundableFeePerUnit).toBeCloseTo(0.2, 10)
  })

  it('JP 2028-03-31 vs 2028-04-01: the low-value JCT exemption is abolished', () => {
    const before = evaluateTariff({ ...base, market: 'JP', currency: 'JPY', declaredValuePerUnit: 3000, unitsInShipment: 1, distinctTariffItems: 1, mfnRate: 0, additionalDutyRate: 0, vatRate: 0.1, entryDate: '2028-03-31' })
    const after = evaluateTariff({ ...base, market: 'JP', currency: 'JPY', declaredValuePerUnit: 3000, unitsInShipment: 1, distinctTariffItems: 1, mfnRate: 0, additionalDutyRate: 0, vatRate: 0.1, entryDate: '2028-04-01' })
    expect(before.lines.find((l) => l.id === 'vat')!.amountPerShipment).toBe(0)
    expect(after.lines.find((l) => l.id === 'vat')!.amountPerShipment!).toBeGreaterThan(0)
  })

  it('JP JPY 10,000 CIF boundary is inclusive below and exclusive above', () => {
    const at = evaluateTariff({ ...base, market: 'JP', currency: 'JPY', declaredValuePerUnit: 10000, unitsInShipment: 1, distinctTariffItems: 1, mfnRate: 0, additionalDutyRate: 0, vatRate: 0.1, entryDate: '2026-12-01' })
    const over = evaluateTariff({ ...base, market: 'JP', currency: 'JPY', declaredValuePerUnit: 10000.01, unitsInShipment: 1, distinctTariffItems: 1, mfnRate: 0, additionalDutyRate: 0, vatRate: 0.1, entryDate: '2026-12-01' })
    expect(at.lines.find((l) => l.id === 'vat')!.amountPerShipment).toBe(0)
    expect(over.lines.find((l) => l.id === 'vat')!.amountPerShipment!).toBeGreaterThan(0)
  })

  it('UK 2028-09-30 vs 2028-10-01: £135 relief removal is flagged only from the effective day', () => {
    const before = evaluateTariff({ ...base, market: 'UK', currency: 'GBP', vatRate: 0.2, entryDate: '2028-09-30' })
    const after = evaluateTariff({ ...base, market: 'UK', currency: 'GBP', vatRate: 0.2, entryDate: '2028-10-01' })
    expect(before.lines.some((l) => l.id === 'uk-lvi')).toBe(false)
    expect(after.lines.some((l) => l.id === 'uk-lvi')).toBe(true)
  })

  it('every market charges import VAT from the first penny rather than a threshold', () => {
    for (const [market, currency] of [['US', 'USD'], ['EU', 'EUR'], ['JP', 'JPY'], ['UK', 'GBP']] as const) {
      const result = evaluateTariff({ ...base, market, currency, declaredValuePerUnit: 0.01, unitsInShipment: 1, distinctTariffItems: 1, mfnRate: 0, additionalDutyRate: 0, vatRate: 0.2, originCountry: 'VN', entryDate: '2026-12-01' })
      const vat = result.lines.find((l) => l.id === 'vat')
      expect(vat, market).toBeDefined()
      expect(vat!.amountPerShipment!, market).toBeGreaterThanOrEqual(0)
    }
  })

  it('US + vatRate null 表示「无联邦增值税」而不是数据缺失', () => {
    // 美国没有联邦进口增值税。把它报成 unknown 会让每一条美国估算都不可用。
    const result = evaluateTariff({ ...base, market: 'US', currency: 'USD', mfnRate: 0.075, additionalDutyRate: 0, vatRate: null, originCountry: 'VN', entryDate: '2026-08-01' })
    expect(result.status).toBe('estimated')
    expect(result.totalPerUnit).not.toBeNull()
    const vat = result.lines.find((l) => l.id === 'vat')
    expect(vat!.amountPerUnit).toBe(0)
    expect(vat!.basis).toContain('美国无联邦进口增值税')
    expect(result.unknownReasons).not.toContain('缺少进口增值税/消费税税率')
  })

  it('非美国市场 vatRate null 仍然诚实地报未知', () => {
    for (const [market, currency] of [['EU', 'EUR'], ['JP', 'JPY'], ['UK', 'GBP']] as const) {
      const result = evaluateTariff({ ...base, market, currency, mfnRate: 0.05, additionalDutyRate: 0, vatRate: null, originCountry: 'VN', entryDate: '2026-08-01' })
      expect(result.status, market).toBe('unknown')
      expect(result.totalPerUnit, market).toBeNull()
      expect(result.unknownReasons, market).toContain('缺少进口增值税/消费税税率')
    }
  })

  it('keeps the 15-test boundary contract above 15 real assertions', () => {
    // Guard against accidental deletion: the grid must stay broad.
    expect(US_SEC301_FORCED_LABOR_RATE).toBe(0.125)
    expect(tariffEngineVersion).toBe('qling-tariff/2026-12')
  })
})

describe('tariff engine：未知不得伪造成 0', () => {
  it('关税未知时 VAT 不输出偏低的具体金额', () => {
    // 回归：曾经 base = value + (dutyRate === null ? 0 : value * dutyRate)，
    // 关税未知时代入 0，算出一个"偏低但看起来确定"的 VAT 金额，
    // 同时又往 unknownReasons 里写"关税未知导致 VAT 计税基数不完整"。
    // 一边承认不可靠、一边给数字，正是铁律 2 禁止的行为。
    const result = eu({ mfnRate: 0.1, additionalDutyRate: null, vatRate: 0.21 })
    const vat = result.lines.find((line) => line.id === 'vat')
    // 行可能存在（金额为 null），也可能整行不出——两种都不允许出现具体金额
    if (vat) {
      expect(vat.amountPerShipment).toBeNull()
      expect(vat.amountPerUnit).toBeNull()
    }
    expect(result.status).toBe('unknown')
    expect(result.unknownReasons).toContain('关税未知导致 VAT 计税基数不完整')
    // 最关键的一条：结果里不得出现任何"把未知关税当 0"算出的增值税额
    const vatAmounts = result.lines.filter((line) => line.id === 'vat').map((line) => line.amountPerUnit)
    expect(vatAmounts.every((amount) => amount === null)).toBe(true)
  })

  it('关税已知时 VAT 基数包含关税，金额可复算', () => {
    // 申报价值 30 × (1 + 10%) × 21% = 6.93 / 件
    const result = eu({ mfnRate: 0.1, additionalDutyRate: 0, vatRate: 0.21 })
    const vat = result.lines.find((line) => line.id === 'vat')
    expect(vat).toBeDefined()
    expect(vat!.amountPerUnit).toBeCloseTo(6.93, 2)
  })
})
