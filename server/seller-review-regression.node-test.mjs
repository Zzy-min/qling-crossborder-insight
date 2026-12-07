import test from 'node:test'
import assert from 'node:assert/strict'
import { bindModelQuotes, validateAnchoredOutput } from '../src/domain/evidence-contract.mjs'
import { SELLER_REVIEWS_120 } from '../tests/fixtures/seller-reviews-120.mjs'

function extractUniqueQuote(text) {
  // Choose a slice inside the body excluding the trailing batch tag? Actually full body is unique and preserves surrogates cleanly.
  return text
}

test('120-review multi-category regression: deterministic UTF-16 anchors, zero surrogate splits, strict profile isolation', () => {
  assert.equal(SELLER_REVIEWS_120.length, 120)

  const byProfile = new Map()
  for (const item of SELLER_REVIEWS_120) {
    if (!byProfile.has(item.profileId)) byProfile.set(item.profileId, [])
    byProfile.get(item.profileId).push(item)
  }
  assert.equal(byProfile.size, 5)

  for (const [profileId, items] of byProfile) {
    assert.equal(items.length, 24)
    const sample = items[0]
    const dataset = {
      products: [
        {
          productId: sample.productId,
          title: `Product ${sample.productId}`,
          market: sample.market,
          currency: sample.currency,
          price: 29.99,
          capturedAt: '2026-11-15',
        },
      ],
      reviews: items.map((i) => i.review),
      policies: [],
    }

    const themeMap = new Map()
    for (const item of items) {
      const key = `${item.aspectId}:${item.sentiment}`
      if (!themeMap.has(key)) {
        themeMap.set(key, {
          id: `t-${profileId}-${item.aspectId}-${item.sentiment}`,
          aspectId: item.aspectId,
          productId: item.productId,
          market: item.market,
          label: `${item.aspectId} (${item.sentiment})`,
          sentiment: item.sentiment,
          quotes: [],
        })
      }
      themeMap.get(key).quotes.push({
        reviewId: item.review.reviewId,
        field: 'body',
        quote: extractUniqueQuote(item.review.body),
      })
    }

    const rawModelOutput = {
      themes: [...themeMap.values()],
      complianceRisks: [],
    }

    const bound = bindModelQuotes(rawModelOutput, dataset, { categoryProfileId: profileId })
    const validated = validateAnchoredOutput(bound, dataset, { categoryProfileId: profileId })

    let quoteCount = 0
    for (const theme of validated.themes) {
      for (const q of theme.quotes) {
        quoteCount++
        const rev = dataset.reviews.find((r) => r.reviewId === q.reviewId)
        assert.ok(rev, `unknown reviewId ${q.reviewId}`)
        assert.equal(rev.body.slice(q.start, q.end), q.quote)
        // Ensure UTF-16 slice never splits a surrogate pair
        const firstCode = rev.body.charCodeAt(q.start)
        const lastCode = rev.body.charCodeAt(q.end - 1)
        assert.ok(!(firstCode >= 0xDC00 && firstCode <= 0xDFFF), 'start split surrogate pair')
        assert.ok(!(lastCode >= 0xD800 && lastCode <= 0xDBFF), 'end split surrogate pair')
      }
    }
    assert.equal(quoteCount, 24, `expected all 24 reviews anchored for ${profileId}`)
  }
})

test('120-review regression rejects cross-profile aspect leakage and invented reviewId', () => {
  const wigItems = SELLER_REVIEWS_120.filter((i) => i.profileId === 'xuchang-wigs').slice(0, 2)
  const dataset = {
    products: [{ productId: wigItems[0].productId, title: 'Wig', market: 'US', currency: 'USD', price: 99, capturedAt: '2026-11-15' }],
    reviews: wigItems.map((i) => i.review),
    policies: [],
  }

  assert.throws(() => {
    bindModelQuotes(
      {
        themes: [
          {
            id: 'bad-aspect',
            aspectId: 'fda-customs-hold', // belongs to luohe-food, not xuchang-wigs
            productId: wigItems[0].productId,
            market: 'US',
            label: 'Bad aspect',
            sentiment: 'negative',
            quotes: [{ reviewId: wigItems[0].review.reviewId, field: 'body', quote: wigItems[0].review.body }],
          },
        ],
        complianceRisks: [],
      },
      dataset,
      { categoryProfileId: 'xuchang-wigs' },
    )
  })

  assert.throws(() => {
    bindModelQuotes(
      {
        themes: [
          {
            id: 'bad-rev',
            aspectId: 'lace-melt',
            productId: wigItems[0].productId,
            market: 'US',
            label: 'Fabricated reviewId',
            sentiment: 'positive',
            quotes: [{ reviewId: 'non-existent-review', field: 'body', quote: 'anything' }],
          },
        ],
        complianceRisks: [],
      },
      dataset,
      { categoryProfileId: 'xuchang-wigs' },
    )
  })
})
