import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApiServer } from './app.mjs'

const wigDataset = {
  products: [{ productId: 'W1', title: 'Lace wig', brand: 'X', market: 'US', currency: 'USD', price: 99, rating: 4.1, reviewCount: 10, capturedAt: '2026-10-01', sourceUrl: null }],
  reviews: [{ reviewId: 'R1', productId: 'W1', locale: 'en-US', rating: 2, title: 'Sheds', body: 'the lace melts badly and it sheds a lot', reviewedAt: '2026-10-02', verifiedPurchase: true, sourceUrl: null }],
  policies: [],
}

function fakeUpstream(content) {
  return async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

async function withServer(fetcher, run) {
  const server = createApiServer({ fetcher, apiKey: 'synthetic-key', endpoint: 'https://example.invalid/v1', model: 'qwen3.7-plus', logger: () => {} })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try { await run(port) } finally { await new Promise((resolve) => server.close(resolve)) }
}

test('wig profile accepts wig aspects end to end', async () => {
  const output = { themes: [{ id: 't1', aspectId: 'shedding-tangling', productId: 'W1', market: 'US', label: 'shedding', sentiment: 'negative', quotes: [{ reviewId: 'R1', field: 'body', quote: 'it sheds a lot' }] }], complianceRisks: [] }
  await withServer(fakeUpstream(output), async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 2, categoryProfileId: 'xuchang-wigs', dataset: wigDataset }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-qling-category-profile'), 'xuchang-wigs')
    const body = await response.json()
    const theme = body.choices ? JSON.parse(body.choices[0].message.content).themes[0] : body.themes[0]
    assert.equal(theme.aspectId, 'shedding-tangling')
  })
})

test('a 3C aspectId is rejected under the wig profile', async () => {
  const output = { themes: [{ id: 't1', aspectId: 'compatibility', productId: 'W1', market: 'US', label: 'x', sentiment: 'negative', quotes: [{ reviewId: 'R1', field: 'body', quote: 'it sheds a lot' }] }], complianceRisks: [] }
  await withServer(fakeUpstream(output), async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 2, categoryProfileId: 'xuchang-wigs', dataset: wigDataset }),
    })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).reason, 'invalid_evidence_contract')
  })
})

test('an unknown category profile fails loudly instead of falling back', async () => {
  await withServer(fakeUpstream({ themes: [], complianceRisks: [] }), async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 2, categoryProfileId: 'nope', dataset: wigDataset }),
    })
    assert.ok(response.status >= 400)
  })
})

test('omitting the profile keeps legacy-hardware-3c behaviour', async () => {
  const output = { themes: [], complianceRisks: [] }
  await withServer(fakeUpstream(output), async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 2, dataset: wigDataset }),
    })
    assert.equal(response.headers.get('x-qling-category-profile'), 'legacy-hardware-3c')
  })
})
