import type { Page } from '@playwright/test'

// Bailian (百炼) mock for the swarm. By default no real server is started and
// no real network call leaves the browser: /health is answered locally and
// /api/analyze is fulfilled with a valid protocol-v2 (quote-anchored) payload
// built from the request dataset, matching the structure used by the existing
// tests/e2e/seller-workspace.spec.ts "mocked online and fallback runs…" case.
//
// Deliberate 5xx / aborts are registered in mockAllowance so the shared guard
// (guard.ts) can tell them apart from genuine failures.

export interface BailianMockState {
  /** 'normal' | 'fail500' | 'timeout' — read live per request so a test can
   *  mutate it between variants without re-registering routes. */
  mode?: 'normal' | 'fail500' | 'timeout'
  /** Extra delay before fulfilling an analyze response. */
  delayMs?: number
  /** Number of /api/analyze requests served (incremented by the mock). */
  calls?: number
}

export const mockAllowance = {
  fiveHundreds: new Map<string, number>(),
  aborts: new Map<string, number>(),
}

function allow500(url: string) {
  mockAllowance.fiveHundreds.set(url, (mockAllowance.fiveHundreds.get(url) ?? 0) + 1)
}

function allowAbort(url: string) {
  mockAllowance.aborts.set(url, (mockAllowance.aborts.get(url) ?? 0) + 1)
}

/** Guard-side helpers: consume a registered deliberate 500 / abort. */
export function consume500(url: string): boolean {
  const remaining = mockAllowance.fiveHundreds.get(url) ?? 0
  if (remaining <= 0) return false
  mockAllowance.fiveHundreds.set(url, remaining - 1)
  return true
}

export function consumeAbort(url: string): boolean {
  const remaining = mockAllowance.aborts.get(url) ?? 0
  if (remaining <= 0) return false
  mockAllowance.aborts.set(url, remaining - 1)
  return true
}

function protocolV2Content(dataset: { products?: Array<Record<string, unknown>>; reviews?: Array<Record<string, unknown>> }) {
  const product = dataset?.products?.[0] as { productId?: string; market?: string } | undefined
  const review = dataset?.reviews?.[0] as { reviewId?: string; body?: string } | undefined
  if (!product || !review || !review.body) return JSON.stringify({ themes: [], complianceRisks: [] })
  const n = Math.min(16, review.body.length)
  const quote = review.body.slice(0, n)
  return JSON.stringify({
    themes: [{
      id: `swarm-${product.productId}`,
      aspectId: 'thermal',
      productId: product.productId,
      market: product.market,
      label: '发热（swarm 模拟在线增强）',
      sentiment: 'mixed',
      quotes: [{ reviewId: review.reviewId, field: 'body', quote, start: 0, end: n }],
    }],
    complianceRisks: [],
  })
}

function protocolV1Content(dataset: { reviews?: Array<Record<string, unknown>> }) {
  const review = dataset?.reviews?.[0] as { reviewId?: string } | undefined
  return JSON.stringify({
    themes: review ? [{ id: 'swarm-thermal', label: 'AI 识别：高负载热管理', sentiment: 'negative', reviewIds: [review.reviewId] }] : [],
    complianceRisks: [],
  })
}

export async function installBailianMock(page: Page, state: BailianMockState = {}) {
  const mode = () => state.mode ?? 'normal'
  const delayMs = () => state.delayMs ?? 300

  await page.route('**/health', (route) => route.fulfill({
    json: { providerConfigured: true, providerEndpoint: 'http://127.0.0.1:8787', model: 'swarm-mock', promptVersion: 'swarm-prompt/2' },
    headers: { 'Access-Control-Allow-Origin': '*' },
  }))

  // Never let a stray concept-image request hit the (absent) real server.
  await page.route('**/api/images', (route) => route.fulfill({ status: 404, body: '{}', headers: { 'Access-Control-Allow-Origin': '*' } }))

  await page.route('**/api/analyze', async (route) => {
    const url = route.request().url()
    state.calls = (state.calls ?? 0) + 1
    if (mode() === 'fail500') {
      allow500(url)
      await route.fulfill({ status: 500, body: 'unavailable', headers: { 'Access-Control-Allow-Origin': '*' } })
      return
    }
    if (mode() === 'timeout') {
      allowAbort(url)
      await route.abort()
      return
    }
    if (delayMs() > 0) await new Promise((resolve) => setTimeout(resolve, delayMs()))
    const body = route.request().postDataJSON?.() ?? {}
    const protocolVersion = body.protocolVersion
    const dataset = body.dataset ?? body
    const content = protocolVersion === 2 ? protocolV2Content(dataset) : protocolV1Content(dataset)
    const envelope: Record<string, unknown> = { model: 'mocked-model-for-swarm', choices: [{ message: { content } }] }
    if (protocolVersion === 2) envelope.protocolVersion = 2
    await route.fulfill({
      json: envelope,
      headers: {
        'X-Qling-Prompt-Version': 'swarm-prompt/2',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'X-Qling-Prompt-Version',
      },
    })
  })
}
