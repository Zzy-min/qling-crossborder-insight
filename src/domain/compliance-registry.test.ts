import { describe, expect, it } from 'vitest'
import {
  BUILTIN_POLICIES,
  BUILTIN_POLICY_IDS,
  POLICY_ROW_LIMIT,
  complianceLimitation,
  policyImportSchema,
  resolveBuiltinPolicies,
} from './compliance-registry'
import { readImportTable, suggestMapping, previewDataset, productFields, reviewFields } from './dataset-import'

const productCsv = (markets: string) => 'productId,title,market,currency,price,capturedAt\n' +
  markets.split(' ').map((market, index) => `P${index},Item ${index},${market},${{ US: 'USD', EU: 'EUR', JP: 'JPY', UK: 'GBP' }[market]},10,2026-10-01`).join('\n')
const reviewCsv = 'reviewId,productId,locale,rating,body,reviewedAt\nR0,P0,en-US,1,broken,2026-10-02'

function preview(markets: string, options = {}) {
  const products = readImportTable(productCsv(markets), 'products')
  const reviews = readImportTable(reviewCsv, 'reviews')
  return previewDataset(products, reviews, suggestMapping(products.headers, productFields), suggestMapping(reviews.headers, reviewFields), options)
}

describe('builtin compliance registry', () => {
  it('ships only verified https sources with valid effective dates', () => {
    expect(BUILTIN_POLICIES.length).toBeGreaterThanOrEqual(9)
    for (const policy of BUILTIN_POLICIES) {
      const { markets: _m, verifiedAt: _v, sourceTitle: _s, ...row } = policy
      expect(() => policyImportSchema.parse({ ...row, market: policy.markets[0] })).not.toThrow()
      expect(policy.sourceUrl.startsWith('https://')).toBe(true)
      expect(Date.parse(`${policy.effectiveAt}T00:00:00Z`)).toBeGreaterThan(0)
      expect(policy.summary.length).toBeGreaterThan(20)
      expect(policy.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })

  it('resolves exactly the markets requested and stays deterministic', () => {
    expect(resolveBuiltinPolicies([])).toEqual([])
    const us = resolveBuiltinPolicies(['US'])
    expect(us.every((policy) => policy.market === 'US')).toBe(true)
    expect(us.length).toBeGreaterThan(0)
    const both = resolveBuiltinPolicies(['US', 'EU'])
    expect(new Set(both.map((policy) => policy.market))).toEqual(new Set(['US', 'EU']))
    // 顺序稳定，便于生成稳定指纹。
    expect(resolveBuiltinPolicies(['EU', 'US'])).toEqual(both)
    const ids = both.map((policy) => policy.policyId)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('covers all four markets with the documented fee rules', () => {
    const all = resolveBuiltinPolicies(['US', 'EU', 'JP', 'UK'])
    expect(new Set(all.map((policy) => policy.market))).toEqual(new Set(['US', 'EU', 'JP', 'UK']))
    const handling = all.find((policy) => policy.policyId === 'eu-union-handling-fee')!
    expect(handling.summary).toContain('€2')
    expect(handling.effectiveAt).toBe('2026-11-01')
    expect(all.find((policy) => policy.policyId === 'eu-temporary-flat-duty-low-value')!.summary).toContain('€3')
    expect(all.find((policy) => policy.policyId === 'us-et86-de-minimis-suspension')!.effectiveAt).toBe('2026-06-24')
    expect(BUILTIN_POLICY_IDS.has('uk-low-value-imports-duty-relief-removal')).toBe(true)
  })
})

describe('dataset import mounts builtin policies', () => {
  it('mounts US policies and flags provenance as official', () => {
    const result = preview('US')
    expect(result.dataset.policies.length).toBeGreaterThan(0)
    expect(result.dataset.provenance?.policies).toBe('official')
    expect(result.warnings.join('')).toContain(complianceLimitation)
  })

  it('mounts only the markets present in the imported products', () => {
    const eu = preview('EU')
    expect(eu.dataset.policies.every((policy) => policy.market === 'EU')).toBe(true)
    const mixed = preview('US EU')
    expect(new Set(mixed.dataset.policies.map((policy) => policy.market))).toEqual(new Set(['US', 'EU']))
    expect(mixed.dataset.policies.some((policy) => policy.market === 'JP')).toBe(false)
  })

  it('can be switched off and then reports unknown policies', () => {
    const raw = preview('US', { autoMountPolicies: false })
    expect(raw.dataset.policies).toEqual([])
    expect(raw.dataset.provenance?.policies).toBe('unknown')
    expect(raw.warnings.join('')).toContain('未导入政策')
  })

  it('keeps the human-review red line intact: mounted policies never assert compliance', () => {
    const result = preview('US EU JP UK')
    for (const policy of result.dataset.policies) {
      expect(policy.summary).not.toMatch(/已合规|合规通过|已获准入|guaranteed compliant/i)
    }
    expect(complianceLimitation).toContain('不替代人工合规复核')
    expect(result.dataset.policies.length).toBeLessThanOrEqual(POLICY_ROW_LIMIT)
  })

  it('builds compliance risks from mounted policies and keeps them human-review gated', async () => {
    const { buildInsightReport } = await import('./analysis')
    const report = buildInsightReport(preview('US').dataset, '2026-12-01T00:00:00.000Z')
    expect(report.complianceRisks.length).toBeGreaterThan(0)
    expect(report.complianceRisks.every((risk) => risk.humanReviewRequired === true)).toBe(true)
    expect(report.complianceRisks.every((risk) => risk.evidence.length > 0)).toBe(true)
    expect(report.complianceRisks.every((risk) => risk.market === 'US')).toBe(true)
  })
})