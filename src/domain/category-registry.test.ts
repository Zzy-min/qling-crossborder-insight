import { describe, expect, it } from 'vitest'
import {
  ASPECT_IDS,
  CATEGORY_ASPECT_REGISTRY,
  CATEGORY_PROFILE_IDS,
  DEFAULT_CATEGORY_PROFILE_ID,
  aspectIdsFor,
  bindModelQuotes,
  resolveCategoryProfile,
  validateAnchoredOutput,
  validateQuoteAnchor,
} from './evidence-contract.mjs'
import { extractThemes } from './analysis'
import { sampleDataset } from '../fixtures/usbCChargers'
import type { DatasetBundle, ReviewRow } from './types'

const review = sampleDataset.reviews[0]
const product = sampleDataset.products.find((item) => item.productId === review.productId)!

/** 许昌假发评论样本：覆盖蕾丝隐形、掉发打结、发量长度、头套尺码与异味五个方面。 */
function wigDataset(): DatasetBundle {
  const rows: Array<Pick<ReviewRow, 'reviewId' | 'title' | 'body' | 'rating'>> = [
    { reviewId: 'W1', title: 'Lace does not melt', body: 'The HD lace will not blend into my scalp at all, very obvious hairline.', rating: 2 },
    { reviewId: 'W2', title: 'Shedding everywhere', body: 'It keeps shedding and tangling after two washes, matting is terrible.', rating: 1 },
    { reviewId: 'W3', title: 'Thin and short', body: 'Way thinner than density advertised and much shorter than the length stated.', rating: 2 },
    { reviewId: 'W4', title: 'Too small', body: 'The cap is too tight around my head size, ear tabs dig in.', rating: 2 },
    { reviewId: 'W5', title: 'Chemical smell', body: 'Horrible factory smell and chemical odor straight out of the bag.', rating: 1 },
    { reviewId: 'W6', title: 'Perfection', body: 'Beautiful unit, melts like skin and true to length.', rating: 5 },
  ]
  return {
    products: [{ productId: 'WIG-1', title: 'HD Lace Front Wig', brand: 'Xuchang', market: 'US', currency: 'USD', price: 129, rating: 4.1, reviewCount: 300, capturedAt: '2026-10-01', sourceUrl: null }],
    reviews: rows.map((row) => ({ productId: 'WIG-1', locale: 'en-US', reviewedAt: '2026-10-02', verifiedPurchase: null, sourceUrl: null, ...row })),
    policies: [],
  }
}

/** 郑州女装评论样本。 */
function apparelDataset(): DatasetBundle {
  const rows: Array<Pick<ReviewRow, 'reviewId' | 'title' | 'body' | 'rating'>> = [
    { reviewId: 'A1', title: 'Runs small', body: 'It runs small, I had to size up and it is still too tight around the shoulders.', rating: 2 },
    { reviewId: 'A2', title: 'See through', body: 'The fabric is see through and already pilling after one wear, very cheap material.', rating: 1 },
    { reviewId: 'A3', title: 'Bad stitching', body: 'Loose thread along the seam and the zipper broke the first time I used it.', rating: 1 },
    { reviewId: 'A4', title: 'Wrong color', body: 'The color is much darker than pictured and it faded in the wash.', rating: 2 },
    { reviewId: 'A5', title: 'Returned', body: 'I returned it and asked for a refund, the exchange process was slow.', rating: 2 },
  ]
  return {
    products: [{ productId: 'DRESS-1', title: 'Summer Midi Dress', brand: 'Zhengzhou', market: 'EU', currency: 'EUR', price: 34.9, rating: 3.8, reviewCount: 120, capturedAt: '2026-10-01', sourceUrl: null }],
    reviews: rows.map((row) => ({ productId: 'DRESS-1', locale: 'en-GB', reviewedAt: '2026-10-02', verifiedPurchase: null, sourceUrl: null, ...row })),
    policies: [],
  }
}

const quotedTheme = (aspectId: string) => ({
  id: `t-${aspectId}`,
  aspectId,
  productId: product.productId,
  market: product.market,
  label: 'x',
  sentiment: 'negative' as const,
  quotes: [{ reviewId: review.reviewId, field: 'body' as const, quote: review.body, start: 0, end: review.body.length }],
})

describe('category aspect registry', () => {
  it('keeps the legacy ASPECT_IDS export intact for every existing caller', () => {
    expect(ASPECT_IDS).toEqual(['thermal', 'port-reset', 'food-jam', 'app-wifi', 'cleaning-corner', 'fan-noise', 'cold-attenuation', 'solar-throttle', 'durability', 'usability', 'capacity', 'charging', 'packaging', 'value', 'other'])
    expect(aspectIdsFor(undefined)).toEqual(ASPECT_IDS)
    expect(aspectIdsFor('legacy-hardware-3c')).toEqual(ASPECT_IDS)
    expect(DEFAULT_CATEGORY_PROFILE_ID).toBe('legacy-hardware-3c')
  })

  it('registers the five documented profiles with an other fallback', () => {
    expect(CATEGORY_PROFILE_IDS).toEqual(['legacy-hardware-3c', 'xuchang-wigs', 'zhengzhou-apparel', 'luohe-food', 'general-crossborder'])
    for (const id of CATEGORY_PROFILE_IDS) {
      const ids = CATEGORY_ASPECT_REGISTRY[id].map((aspect) => aspect.id)
      expect(new Set(ids).size).toBe(ids.length)
      expect(ids.at(-1)).toBe('other')
      expect(ids.length).toBeGreaterThan(1)
    }
    expect(aspectIdsFor('xuchang-wigs')).toEqual(['lace-melt', 'shedding-tangling', 'density-length', 'cap-fit', 'odor-chemical', 'other'])
    expect(aspectIdsFor('zhengzhou-apparel')).toEqual(['sizing-fit', 'fabric-sheer', 'stitching-zipper', 'color-drift', 'return-reason', 'other'])
    expect(aspectIdsFor('luohe-food')).toEqual(['shelf-life-damage', 'taste-texture', 'allergen-label', 'fda-customs-hold', 'other'])
    expect(aspectIdsFor('general-crossborder')).toEqual(['durability', 'usability', 'packaging', 'value', 'other'])
  })

  it('refuses an unregistered profile instead of silently collapsing back to legacy', () => {
    expect(() => resolveCategoryProfile('xuchang')).toThrow('unknown_category_profile')
    expect(() => extractThemes(sampleDataset, { categoryProfileId: 'not-a-profile' as never })).toThrow('unknown_category_profile')
  })
})

describe('contract default behaviour is unchanged', () => {
  const legacyOutput = () => ({ themes: [quotedTheme('thermal')], complianceRisks: [] })

  it('accepts the same output with or without an explicit legacy profile', () => {
    const implicit = validateAnchoredOutput(legacyOutput(), sampleDataset)
    const explicit = validateAnchoredOutput(legacyOutput(), sampleDataset, { categoryProfileId: 'legacy-hardware-3c' })
    expect(explicit).toEqual(implicit)
    expect(implicit.themes[0].aspectId).toBe('thermal')
  })

  it('still rejects an aspect that is outside the legacy set', () => {
    expect(() => validateAnchoredOutput({ themes: [quotedTheme('lace-melt')], complianceRisks: [] }, sampleDataset)).toThrow()
  })
})

describe('profile-scoped aspect validation', () => {
  it('accepts lace-melt for xuchang-wigs and rejects an out-of-profile id', () => {
    const bound = bindModelQuotes({ themes: [quotedTheme('lace-melt')], complianceRisks: [] }, sampleDataset, { categoryProfileId: 'xuchang-wigs' })
    expect(bound.themes[0].aspectId).toBe('lace-melt')
    expect(() => bindModelQuotes({ themes: [quotedTheme('food-jam')], complianceRisks: [] }, sampleDataset, { categoryProfileId: 'xuchang-wigs' })).toThrow()
    expect(() => bindModelQuotes({ themes: [quotedTheme('lace-melt')], complianceRisks: [] }, sampleDataset, { categoryProfileId: 'luohe-food' })).toThrow()
  })

  it('still enforces quote anchoring and scope inside a non-legacy profile', () => {
    const invented = { themes: [{ ...quotedTheme('sizing-fit'), quotes: [{ reviewId: review.reviewId, field: 'body', quote: 'not in the review' }] }], complianceRisks: [] }
    expect(() => bindModelQuotes(invented, sampleDataset, { categoryProfileId: 'zhengzhou-apparel' })).toThrow()
    const wrongMarket = { themes: [{ ...quotedTheme('sizing-fit'), market: product.market === 'US' ? 'EU' : 'US' }], complianceRisks: [] }
    expect(() => validateAnchoredOutput(wrongMarket, sampleDataset, { categoryProfileId: 'zhengzhou-apparel' })).toThrow('invalid_theme_scope')
  })
})

describe('offline deterministic extractThemes per profile', () => {
  it('matches the legacy themes exactly when no profile is supplied', () => {
    expect(extractThemes(sampleDataset)).toEqual(extractThemes(sampleDataset, { categoryProfileId: 'legacy-hardware-3c' }))
  })

  it('finds wig aspects in Xuchang reviews with valid UTF-16 quote anchors', () => {
    const dataset = wigDataset()
    const themes = extractThemes(dataset, { categoryProfileId: 'xuchang-wigs' })
    expect(themes.map((item) => item.aspectId).sort()).toEqual(['cap-fit', 'density-length', 'lace-melt', 'odor-chemical', 'shedding-tangling'])

    for (const theme of themes) {
      expect(theme.sentiment).toBe('negative')
      expect(theme.evidenceLevel).toBe('quote-anchored/2')
      expect(theme.mentions).toBe(theme.evidence.length)
      for (const reference of theme.evidence) {
        const anchor = validateQuoteAnchor(reference.quoteAnchor, dataset)
        const source = dataset.reviews.find((row) => row.reviewId === anchor.reviewId)!
        // 偏移必须切回完全一致的原文子串，且命中该方面的关键词。
        expect(source[anchor.field].slice(anchor.start, anchor.end)).toBe(anchor.quote)
        const aspect = CATEGORY_ASPECT_REGISTRY['xuchang-wigs'].find((item) => item.id === theme.aspectId)!
        expect(aspect.keywords.some((keyword) => anchor.quote.toLowerCase().includes(keyword.toLowerCase()))).toBe(true)
      }
    }
    // 五星好评不应被拉成负向主题。
    expect(themes.flatMap((theme) => theme.evidence.map((item) => item.recordId))).not.toContain('W6')
  })

  it('finds apparel aspects in Zhengzhou reviews with valid quote anchors', () => {
    const dataset = apparelDataset()
    const themes = extractThemes(dataset, { categoryProfileId: 'zhengzhou-apparel' })
    const aspects = themes.map((item) => item.aspectId)
    expect(aspects).toEqual(expect.arrayContaining(['sizing-fit', 'fabric-sheer', 'stitching-zipper', 'color-drift', 'return-reason']))
    for (const theme of themes) {
      for (const reference of theme.evidence) expect(() => validateQuoteAnchor(reference.quoteAnchor, dataset)).not.toThrow()
    }
  })

  it('does not classify a wig review as 3C hardware when the wig profile is used', () => {
    const dataset = wigDataset()
    const legacy = extractThemes(dataset).map((item) => item.aspectId)
    expect(legacy).not.toContain('lace-melt')
    const wig = extractThemes(dataset, { categoryProfileId: 'xuchang-wigs' }).map((item) => item.aspectId)
    expect(wig).not.toContain('thermal')
  })

  it('returns nothing rather than inventing an aspect when no keyword matches', () => {
    const dataset = wigDataset()
    dataset.reviews = [{ ...dataset.reviews[0], reviewId: 'W9', rating: 1, title: '', body: 'Arrived quickly, thank you seller.' }]
    expect(extractThemes(dataset, { categoryProfileId: 'xuchang-wigs' })).toEqual([])
  })
})
