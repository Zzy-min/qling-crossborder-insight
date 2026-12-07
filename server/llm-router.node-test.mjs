import test from 'node:test'
import assert from 'node:assert/strict'
import { createLlmRouter } from './llm-router.mjs'
import { createApiServer } from './app.mjs'
import { issueToken } from './cloud/security/tokens.mjs'

async function startServer(app) {
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve))
  const { port } = app.address()
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => app.close(resolve)) }
}

test('createLlmRouter routes extract vs reasoning models and records TaskCostLedger USD/CNY + cache savings', async () => {
  const auditEvents = []
  const router = createLlmRouter({
    apiKey: 'test-key',
    extractModel: 'deepseek-v4.1-flash',
    reasoningModel: 'claude-sonnet-4-5',
    auditLedger: { append: async (ev) => auditEvents.push(ev) },
  })

  const extractRoute = router.resolveRoute('extract')
  const reasoningRoute = router.resolveRoute('reasoning')
  assert.equal(extractRoute.model, 'deepseek-v4.1-flash')
  assert.equal(reasoningRoute.model, 'claude-sonnet-4-5')
  assert.ok(router.listPresets().length > 0)

  const rec = await router.recordUsage({
    taskId: 'task-1',
    tenantId: 'tenant-a',
    model: 'deepseek-v4.1-flash',
    usage: { prompt_tokens: 10000, completion_tokens: 2000, prompt_tokens_details: { cached_tokens: 6000 } },
  })
  assert.ok(rec.costUsd > 0)
  assert.ok(rec.costCny > rec.costUsd)
  assert.ok(rec.cacheSavingsUsd > 0)
  assert.equal(auditEvents.length, 1)
  assert.equal(auditEvents[0].type, 'cost_recorded')

  const sum = router.getSummary({ tenantId: 'tenant-a' })
  assert.equal(sum.calls, 1)
  assert.equal(sum.cacheReadTokens, 6000)
  assert.equal(router.getSummary({ tenantId: 'tenant-b' }).calls, 0)
})

test('GET /api/cost-ledger records upstream explain usage and enforces tenant isolation when tokenSecret is set', async () => {
  const tokenSecret = '0123456789abcdef0123456789abcdef'
  const adminSecret = 'admin-secret-value-12345'
  const app = createApiServer({
    apiKey: 'test-key',
    extractModel: 'deepseek-v4.1-flash',
    reasoningModel: 'deepseek-chat',
    tokenSecret,
    adminSecret,
    fetcher: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ headline: '补货建议', rationale: '库存低', riskNotice: null }) } }],
          usage: { prompt_tokens: 4000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 1000 } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  })
  const { base, close } = await startServer(app)
  try {
    const unauth = await fetch(`${base}/api/cost-ledger`)
    assert.equal(unauth.status, 401)

    const tokenA = issueToken({ tenantId: 'tenant-a', secret: tokenSecret, dailyQuota: 50 })
    const explainRes = await fetch(`${base}/api/explain-restock`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({
        payload: { skuId: 'SKU-1', onHandQty: 5, suggestedOrderQty: 50 },
      }),
    })
    assert.equal(explainRes.status, 200)

    const ledgerA = await (await fetch(`${base}/api/cost-ledger`, {
      headers: { authorization: `Bearer ${tokenA}` },
    })).json()
    assert.equal(ledgerA.ok, true)
    assert.equal(ledgerA.summary.calls, 1)

    const tokenB = issueToken({ tenantId: 'tenant-b', secret: tokenSecret, dailyQuota: 50 })
    const ledgerB = await (await fetch(`${base}/api/cost-ledger?tenantId=tenant-a`, {
      headers: { authorization: `Bearer ${tokenB}` },
    })).json()
    // Non-admin token B cannot query tenant A; forced back to tenant B (0 calls)
    assert.equal(ledgerB.summary.calls, 0)
  } finally {
    await close()
  }
})
