import { describe, expect, it } from 'vitest'
import { describeTariffEstimate, initialCostScenario } from './cost-scenario'

const target = { productId: 'SKU', market: 'EU' as const, currency: 'EUR' as const }
const base = {
  schemaVersion: 'qling-tariff-input/1' as const,
  market: 'EU' as const,
  entryDate: '2026-12-01',
  currency: 'EUR' as const,
  declaredValuePerUnit: 40,
  distinctTariffItems: 1,
  unitsInShipment: 20,
  mfnRate: 0.12,
  additionalDutyRate: 0,
  vatRate: 0.21,
}

describe('tariff estimate is advisory only', () => {
  it('returns a per-unit figure with an explicit advisory note', () => {
    const estimate = describeTariffEstimate(initialCostScenario(target, 'baseline'), base)
    expect(estimate.perUnit).toBeGreaterThan(0)
    expect(estimate.note).toContain('仅供核对')
    expect(estimate.note).toContain('不替代报关行归类')
  })

  it('never mutates the user-entered freightDuty cost', () => {
    const scenario = initialCostScenario(target, 'baseline')
    const before = JSON.stringify(scenario)
    describeTariffEstimate(scenario, base)
    expect(JSON.stringify(scenario)).toBe(before)
  })

  it('refuses to produce a figure when the estimate is unknown', () => {
    const estimate = describeTariffEstimate(initialCostScenario(target, 'baseline'), { ...base, mfnRate: null })
    expect(estimate.perUnit).toBeNull()
    expect(estimate.note).toContain('不可用')
  })

  it('survives invalid or missing tariff input without throwing', () => {
    expect(describeTariffEstimate(initialCostScenario(target, 'baseline'), null).perUnit).toBeNull()
    expect(describeTariffEstimate(initialCostScenario(target, 'baseline'), { market: 'CN' }).perUnit).toBeNull()
  })

  it('warns when the estimate market or currency does not match the scenario', () => {
    const usNote = describeTariffEstimate(initialCostScenario(target, 'baseline'), { ...base, market: 'US', currency: 'USD', originCountry: 'VN' })
    expect(usNote.note).toContain('不一致')
  })
})