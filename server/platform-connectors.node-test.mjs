import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import {
  ApprovalDigestError,
  ConnectorError,
  assertConnectorShape,
  assertExecutable,
  inventoryUpdateProposalSchema,
} from './platform-connectors/contract.mjs'
import { CostLeakyBucket, RateLimitError, TokenBucket } from './platform-connectors/rate-limit.mjs'
import { EbayConnector } from './platform-connectors/ebay.mjs'
import { ShopifyConnector, SHOPIFY_MAX_QUERY_COST } from './platform-connectors/shopify.mjs'

const digest = (seed) => createHash('sha256').update(seed).digest('hex')

/** 内存审计账本：模拟"摘要已持久化"。 */
function makeLedger(persisted = []) {
  const set = new Set(persisted)
  return { has: async (d) => set.has(d), add: (d) => set.add(d) }
}

const baseProposal = {
  proposalId: 'prop-1',
  shopKey: 'shop-a',
  skuId: 'SKU-1',
  targetQty: 120,
  approvedQty: 120,
  operatorId: 'user-1',
}

function makeCredential(overrides = {}) {
  return {
    platform: 'ebay',
    shopKey: 'shop-a',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAtMs: null,
    ...overrides,
  }
}

// ── 契约层 ─────────────────────────────────────────────

test('缺少 approvalAuditDigest 时拒绝执行任何写操作', async () => {
  const ledger = makeLedger()
  for (const bad of [undefined, null, '', '   ']) {
    await assert.rejects(
      () => assertExecutable(baseProposal, bad, ledger),
      (error) => error instanceof ApprovalDigestError && error.message.includes('缺少审批审计摘要'),
    )
  }
})

test('审批摘要格式不合法时拒绝执行', async () => {
  const ledger = makeLedger()
  for (const bad of ['not-a-digest', 'ABCDEF'.repeat(10), 'a'.repeat(63), 'a'.repeat(65)]) {
    await assert.rejects(
      () => assertExecutable(baseProposal, bad, ledger),
      (error) => error instanceof ApprovalDigestError && error.message.includes('格式不合法'),
    )
  }
})

test('审计摘要格式正确但未持久化时仍拒绝执行', async () => {
  const ledger = makeLedger()
  const orphan = digest('never-persisted')
  await assert.rejects(
    () => assertExecutable(baseProposal, orphan, ledger),
    (error) => error instanceof ApprovalDigestError && error.message.includes('未在账本中找到'),
  )
})

test('摘要已持久化时放行，并返回通过校验的提议', async () => {
  const good = digest('approved')
  const ledger = makeLedger([good])
  const result = await assertExecutable(baseProposal, good, ledger)
  assert.equal(result.skuId, 'SKU-1')
})

test('提议 schema 拒绝小数库存与越权字段', async () => {
  const good = digest('approved')
  const ledger = makeLedger([good])
  await assert.rejects(
    () => assertExecutable({ ...baseProposal, approvedQty: 12.5 }, good, ledger),
  )
  await assert.rejects(
    () => assertExecutable({ ...baseProposal, internalNote: 'leak' }, good, ledger),
  )
  assert.equal(inventoryUpdateProposalSchema.safeParse(baseProposal).success, true)
})

test('assertConnectorShape 拒绝缺方法的对象', () => {
  assert.throws(() => assertConnectorShape({}), (error) => error instanceof ConnectorError)
  assert.throws(
    () => assertConnectorShape({ fetchInventorySnapshots() {}, fetchOrderVelocity() {} }),
    (error) => error instanceof ConnectorError && error.message.includes('executeApprovedInventoryUpdate'),
  )
})

// ── 限流原语 ───────────────────────────────────────────

test('令牌桶按时间补充，封顶 capacity', () => {
  let now = 0
  const bucket = new TokenBucket({ capacity: 5, refillPerSecond: 1, now: () => now })
  assert.equal(bucket.tryAcquire().ok, true)
  for (let i = 0; i < 4; i++) assert.equal(bucket.tryAcquire().ok, true)
  const blocked = bucket.tryAcquire()
  assert.equal(blocked.ok, false)
  assert.ok(blocked.waitMs > 0)
  now += 10_000
  assert.equal(bucket.available(), 5, '补充不得超过容量')
})

test('漏桶用服务端 throttleStatus 校准，而不是相信自己的估算', () => {
  let now = 0
  const bucket = new CostLeakyBucket({ maxCost: 1000, defaultRestoreRate: 50, now: () => now })
  bucket.syncFromThrottleStatus({ currentlyAvailable: 100, restoreRate: 100 })
  // 本地原本以为是满的，服务端说只剩 100——必须听服务端的
  assert.equal(Math.round(bucket.available()), 100)
  assert.equal(bucket.reserve(150).ok, false)
  now += 1000
  assert.ok(bucket.available() >= 199, '恢复速率取自服务端')
})

test('单次查询成本超上限时抛错而不是无限等待', () => {
  const bucket = new CostLeakyBucket({ maxCost: SHOPIFY_MAX_QUERY_COST })
  assert.throws(
    () => bucket.reserve(SHOPIFY_MAX_QUERY_COST + 1),
    (error) => error instanceof RateLimitError && error.message.includes('必须拆分查询'),
  )
})

test('漏桶耗尽时返回等待时长', () => {
  let now = 0
  const bucket = new CostLeakyBucket({ maxCost: 100, defaultRestoreRate: 10, now: () => now })
  bucket.syncFromThrottleStatus({ currentlyAvailable: 0, restoreRate: 10 })
  const gate = bucket.reserve(50)
  assert.equal(gate.ok, false)
  assert.ok(gate.waitMs >= 5000, '应等待足够长时间恢复 50 成本')
})

// ── eBay ───────────────────────────────────────────────

test('eBay：令牌过期时自动刷新并复用新令牌', async () => {
  let now = 1_000_000
  let refreshCalls = 0
  const connector = new EbayConnector({
    now: () => now,
    oauth: { clientId: 'id', clientSecret: 'secret' },
    fetcher: async (url) => {
      if (url.includes('oauth2/token')) {
        refreshCalls++
        return new Response(JSON.stringify({ access_token: 'fresh-token', expires_in: 7200 }), { status: 200 })
      }
      return new Response(JSON.stringify({ inventoryItems: [] }), { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential(makeCredential({ expiresAtMs: now - 1 }))

  await connector.fetchInventorySnapshots({ shopKey: 'shop-a' })
  assert.equal(refreshCalls, 1, '过期应触发一次刷新')

  await connector.fetchInventorySnapshots({ shopKey: 'shop-a' })
  assert.equal(refreshCalls, 1, '新令牌未过期，不应再次刷新')
})

test('eBay：并发请求共用同一次刷新，不会把 refresh_token 打成风控', async () => {
  let refreshCalls = 0
  const connector = new EbayConnector({
    now: () => 1_000_000,
    oauth: { clientId: 'id', clientSecret: 'secret' },
    fetcher: async (url) => {
      if (url.includes('oauth2/token')) {
        refreshCalls++
        await new Promise((resolve) => setTimeout(resolve, 10))
        return new Response(JSON.stringify({ access_token: 'fresh', expires_in: 7200 }), { status: 200 })
      }
      return new Response(JSON.stringify({ inventoryItems: [] }), { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential(makeCredential({ expiresAtMs: 0 }))
  await Promise.all(Array.from({ length: 5 }, () => connector.fetchInventorySnapshots({ shopKey: 'shop-a' })))
  assert.equal(refreshCalls, 1)
})

test('eBay：429 触发指数退避后重试成功', async () => {
  const waits = []
  let calls = 0
  const connector = new EbayConnector({
    now: () => 1_000_000,
    oauth: { clientId: 'id', clientSecret: 'secret' },
    fetcher: async (url) => {
      if (url.includes('oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 7200 }), { status: 200 })
      }
      calls++
      if (calls === 1) return new Response('', { status: 429, headers: { 'retry-after': '1' } })
      return new Response(JSON.stringify({ inventoryItems: [] }), { status: 200 })
    },
    sleep: async (ms) => { waits.push(ms) },
  })
  connector.setCredential(makeCredential())
  await connector.fetchInventorySnapshots({ shopKey: 'shop-a' })
  assert.equal(calls, 2)
  assert.ok(waits.some((ms) => ms >= 1000), '应遵守 Retry-After')
})

test('eBay：写操作缺少审计摘要时连上游请求都不会发出', async () => {
  let upstreamCalls = 0
  const connector = new EbayConnector({
    now: () => 1_000_000,
    oauth: { clientId: 'id', clientSecret: 'secret' },
    fetcher: async () => { upstreamCalls++; return new Response('{}', { status: 200 }) },
    sleep: async () => {},
  })
  connector.setCredential(makeCredential())
  await assert.rejects(
    () => connector.executeApprovedInventoryUpdate({ shopKey: 'shop-a' }, baseProposal, '', makeLedger()),
    (error) => error instanceof ApprovalDigestError,
  )
  assert.equal(upstreamCalls, 0, '拒绝执行必须是零上游调用')
})

test('eBay：动销只统计已付款且未取消的订单', async () => {
  const connector = new EbayConnector({
    now: () => Date.parse('2026-03-31T00:00:00Z'),
    oauth: { clientId: 'id', clientSecret: 'secret' },
    fetcher: async (url) => {
      if (url.includes('oauth2/token')) return new Response(JSON.stringify({ access_token: 't', expires_in: 7200 }), { status: 200 })
      return new Response(JSON.stringify({
        orders: [
          { orderPaymentStatus: 'PAID', lineItems: [{ sku: 'SKU-1', quantity: 3 }, { sku: 'SKU-2', quantity: 1 }] },
          { orderPaymentStatus: 'PENDING', lineItems: [{ sku: 'SKU-1', quantity: 99 }] },
          { orderPaymentStatus: 'PAID', cancelStatus: { cancelState: 'CANCELED' }, lineItems: [{ sku: 'SKU-1', quantity: 50 }] },
        ],
      }), { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential(makeCredential())
  const velocity = await connector.fetchOrderVelocity({ shopKey: 'shop-a' }, 7)
  assert.deepEqual(velocity, { 'SKU-1': 3, 'SKU-2': 1 })
})

test('eBay：windowDays 只接受 7 或 30', async () => {
  const connector = new EbayConnector({ oauth: {}, fetcher: async () => new Response('{}') })
  connector.setCredential(makeCredential())
  await assert.rejects(() => connector.fetchOrderVelocity({ shopKey: 'shop-a' }, 14))
})

test('eBay：写操作通过审计闸后发出 PUT 并返回回执', async () => {
  const shop = digest('shop')
  const ledger = makeLedger([shop])
  let method = null
  let body = null
  const connector = new EbayConnector({
    now: () => 1_000_000,
    oauth: { clientId: 'id', clientSecret: 'secret' },
    fetcher: async (url, init) => {
      if (url.includes('oauth2/token')) return new Response(JSON.stringify({ access_token: 't', expires_in: 7200 }), { status: 200 })
      method = init.method
      body = JSON.parse(init.body)
      return new Response(null, { status: 204 })
    },
    sleep: async () => {},
  })
  connector.setCredential(makeCredential())
  const receipt = await connector.executeApprovedInventoryUpdate({ shopKey: 'shop-a' }, baseProposal, shop, ledger)
  assert.equal(method, 'PUT')
  assert.equal(body.availability.shipToLocationAvailability.quantity, 120)
  assert.equal(receipt.appliedQty, 120)
  assert.equal(receipt.approvalAuditDigest, shop)
})

// ── Shopify ────────────────────────────────────────────

test('Shopify：解析 throttleStatus 并校准本地漏桶', async () => {
  let now = 0
  const bucket = new CostLeakyBucket({ maxCost: 1000, now: () => now })
  const connector = new ShopifyConnector({
    now: () => now,
    bucket,
    fetcher: async () => new Response(JSON.stringify({
      data: { productVariants: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      extensions: { cost: { throttleStatus: { currentlyAvailable: 300, restoreRate: 75 } } },
    }), { status: 200 }),
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  await connector.fetchInventorySnapshots({ shopKey: 'shop-a' })
  assert.ok(Math.abs(bucket.available() - 300) < 5, '应采纳服务端余额')
})

test('Shopify：漏桶耗尽时等待而不是硬打', async () => {
  const waits = []
  const bucket = new CostLeakyBucket({ maxCost: 1000, defaultRestoreRate: 100 })
  bucket.syncFromThrottleStatus({ currentlyAvailable: 0, restoreRate: 100 })
  const connector = new ShopifyConnector({
    bucket,
    fetcher: async () => new Response(JSON.stringify({
      data: { productVariants: { nodes: [], pageInfo: { hasNextPage: false } } },
      extensions: { cost: { throttleStatus: { currentlyAvailable: 1000, restoreRate: 100 } } },
    }), { status: 200 }),
    sleep: async (ms) => { waits.push(ms) },
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  await connector.fetchInventorySnapshots({ shopKey: 'shop-a' })
  assert.ok(waits.length > 0, '额度不足时应先等待')
})

test('Shopify：写操作缺少审计摘要时零上游调用', async () => {
  let calls = 0
  const connector = new ShopifyConnector({
    fetcher: async () => { calls++; return new Response('{}', { status: 200 }) },
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  await assert.rejects(
    () => connector.executeApprovedInventoryUpdate({ shopKey: 'shop-a' }, baseProposal, null, makeLedger()),
    (error) => error instanceof ApprovalDigestError,
  )
  assert.equal(calls, 0)
})

test('Shopify：绝对目标量被换算成相对增量（避免超卖）', async () => {
  const approved = digest('approved')
  const ledger = makeLedger([approved])
  const mutations = []
  const connector = new ShopifyConnector({
    fetcher: async (url, init) => {
      const body = JSON.parse(init.body)
      if (body.query.includes('VariantBySku')) {
        return new Response(JSON.stringify({
          data: { productVariants: { nodes: [{ id: 'gid//1', inventoryQuantity: 50, inventoryItem: { id: 'item-1' } }] } },
          extensions: { cost: { throttleStatus: { currentlyAvailable: 1000, restoreRate: 50 } } },
        }), { status: 200 })
      }
      mutations.push(body)
      return new Response(JSON.stringify({
        data: { inventoryAdjustQuantities: { inventoryAdjustmentGroup: { createdAt: 'now', reason: 'correction' }, userErrors: [] } },
        extensions: { cost: { throttleStatus: { currentlyAvailable: 900, restoreRate: 50 } } },
      }), { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  const receipt = await connector.executeApprovedInventoryUpdate({ shopKey: 'shop-a' }, baseProposal, approved, ledger)
  assert.equal(mutations.length, 1)
  assert.equal(mutations[0].variables.input.changes[0].delta, 70, '120 - 50 = 70，用增量而不是覆盖')
  assert.equal(receipt.appliedQty, 120)
})

test('Shopify：数量已正确时不发 mutation（幂等）', async () => {
  const approved = digest('approved')
  const ledger = makeLedger([approved])
  let mutations = 0
  const connector = new ShopifyConnector({
    fetcher: async (url, init) => {
      const body = JSON.parse(init.body)
      if (body.query.includes('VariantBySku')) {
        return new Response(JSON.stringify({
          data: { productVariants: { nodes: [{ id: 'gid//1', inventoryQuantity: 120, inventoryItem: { id: 'item-1' } }] } },
          extensions: { cost: { throttleStatus: { currentlyAvailable: 1000, restoreRate: 50 } } },
        }), { status: 200 })
      }
      mutations++
      return new Response('{}', { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  await connector.executeApprovedInventoryUpdate({ shopKey: 'shop-a' }, baseProposal, approved, ledger)
  assert.equal(mutations, 0)
})

test('Shopify：动销排除测试单与已取消订单', async () => {
  const connector = new ShopifyConnector({
    now: () => Date.parse('2026-03-31T00:00:00Z'),
    fetcher: async () => new Response(JSON.stringify({
      data: {
        orders: {
          nodes: [
            { cancelledAt: null, test: false, lineItems: { nodes: [{ quantity: 4, sku: 'SKU-1' }] } },
            { cancelledAt: null, test: true, lineItems: { nodes: [{ quantity: 100, sku: 'SKU-1' }] } },
            { cancelledAt: '2026-03-20T00:00:00Z', test: false, lineItems: { nodes: [{ quantity: 40, sku: 'SKU-1' }] } },
          ],
        },
      },
      extensions: { cost: { throttleStatus: { currentlyAvailable: 1000, restoreRate: 50 } } },
    }), { status: 200 }),
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  const velocity = await connector.fetchOrderVelocity({ shopKey: 'shop-a' }, 7)
  assert.deepEqual(velocity, { 'SKU-1': 4 })
})

test('Shopify：只请求 GraphQL，且查询里不含 PCD 字段', async () => {
  const seen = []
  const connector = new ShopifyConnector({
    fetcher: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({
        data: { productVariants: { nodes: [], pageInfo: { hasNextPage: false } } },
        extensions: { cost: { throttleStatus: { currentlyAvailable: 1000, restoreRate: 50 } } },
      }), { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  await connector.fetchInventorySnapshots({ shopKey: 'shop-a' })
  assert.ok(seen.every((call) => call.url.endsWith('/graphql.json')), '不得走 REST Admin API')
  const query = seen[0].body.query
  for (const pcd of ['email', 'phone', 'address', 'customer', 'firstName', 'lastName']) {
    assert.equal(query.toLowerCase().includes(pcd), false, `查询不应包含 PCD 字段：${pcd}`)
  }
})

test('Shopify：单次查询成本超上限时拒绝而不是硬发', async () => {
  let calls = 0
  const bucket = new CostLeakyBucket({ maxCost: 1000, defaultRestoreRate: 50 })
  const connector = new ShopifyConnector({
    bucket,
    fetcher: async () => { calls++; return new Response('{}', { status: 200 }) },
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  await assert.rejects(
    () => connector.graphql('shop-a', 'query { x }', {}, 1500),
    (error) => error instanceof RateLimitError,
  )
  assert.equal(calls, 0)
})

// ── 5xx 重试的幂等边界 ─────────────────────────────────
//
// 这组测试钉住的是一条很容易被"顺手优化"破坏的规则：
// 429 无条件重试，5xx 只对幂等方法重试。
//
// 破坏它的后果不会在单测里出现，只会在生产故障恢复时出现——
// 一批重复的 listing、重复扣减的库存，而且很难归因。

/** 造一个只访问一次指定方法的连接器。 */
function makeEbay({ status, method, onCall }) {
  let calls = 0
  const connector = new EbayConnector({
    now: () => 1_000_000,
    oauth: { clientId: 'id', clientSecret: 'secret' },
    maxRetries: 2,
    fetcher: async (url, init) => {
      if (url.includes('oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 7200 }), { status: 200 })
      }
      calls++
      onCall?.(init)
      return new Response('{"errors":[]}', { status })
    },
    sleep: async () => {},
  })
  connector.setCredential(makeCredential({ expiresAtMs: null }))
  return { connector, calls: () => calls }
}

test('eBay：GET 遇 5xx 会重试（幂等，安全）', async () => {
  const { connector, calls } = makeEbay({ status: 503 })
  await assert.rejects(
    () => connector.request('shop-a', 'https://api.ebay.com/sell/inventory/v1/x', { method: 'GET' }),
    (error) => error.reason === 'retry_exhausted',
  )
  // 首次 + 2 次重试
  assert.equal(calls(), 3)
})

test('eBay：POST 遇 5xx **不重试**，直接报状态未知', async () => {
  const { connector, calls } = makeEbay({ status: 503 })
  await assert.rejects(
    () => connector.request('shop-a', 'https://api.ebay.com/sell/inventory/v1/listing', { method: 'POST' }),
    (error) => {
      assert.equal(error.reason, 'ambiguous_write')
      assert.equal(error.retryable, false)
      return true
    },
  )
  // 关键断言：只打了一次。重试就会产生重复 listing。
  assert.equal(calls(), 1)
})

test('eBay：POST 遇 429 仍然重试（服务端明确说没处理）', async () => {
  let calls = 0
  const connector = new EbayConnector({
    now: () => 1_000_000,
    oauth: { clientId: 'id', clientSecret: 'secret' },
    fetcher: async (url) => {
      if (url.includes('oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 7200 }), { status: 200 })
      }
      calls++
      // 前两次限流，第三次成功
      return calls < 3
        ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
        : new Response('{"ok":true}', { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential(makeCredential())
  const response = await connector.request('shop-a', 'https://api.ebay.com/x', { method: 'POST' })
  assert.equal(response.status, 200)
  assert.equal(calls, 3, '429 是明确的"未处理"，可以重试')
})

test('eBay：PUT / DELETE 按幂等处理，5xx 可重试', async () => {
  for (const method of ['PUT', 'DELETE']) {
    const { connector, calls } = makeEbay({ status: 500 })
    await assert.rejects(
      () => connector.request('shop-a', 'https://api.ebay.com/x', { method }),
      (error) => error.reason === 'retry_exhausted',
    )
    assert.equal(calls(), 3, method + ' 是幂等的，应重试')
  }
})

test('eBay：未声明 method 时按 GET 处理', async () => {
  const { connector, calls } = makeEbay({ status: 502 })
  await assert.rejects(
    () => connector.request('shop-a', 'https://api.ebay.com/x', {}),
    (error) => error.reason === 'retry_exhausted',
  )
  assert.equal(calls(), 3)
})

// ── Shopify 的 5xx 语义 ───────────────────────────────
//
// Shopify GraphQL 是单一 POST 端点，同一个请求既可能是只读 query 也可能是写 mutation，
// **无法从 HTTP 方法判断幂等性**。所以只能按最坏情况处理：不重试 + 明确报状态未知。

test('Shopify：5xx 报"状态未知"且不重试', async () => {
  let calls = 0
  const connector = new ShopifyConnector({
    fetcher: async () => {
      calls++
      return new Response('{"errors":[]}', { status: 502 })
    },
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })

  await assert.rejects(
    () => connector.graphql('shop-a', 'mutation { x }', {}),
    (error) => {
      assert.equal(error.reason, 'ambiguous_write')
      assert.equal(error.retryable, false)
      // 用户看到的消息必须说清"可能已执行"，不能只说"失败"
      assert.match(error.message, /状态未知|可能已执行/)
      return true
    },
  )
  assert.equal(calls, 1, '写操作遇 5xx 绝不能自动重试')
})

test('Shopify：429 仍然重试（服务端明确说没处理）', async () => {
  let calls = 0
  const connector = new ShopifyConnector({
    fetcher: async () => {
      calls++
      return calls < 3
        ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
        : new Response(JSON.stringify({ data: { ok: true }, extensions: { cost: { throttleStatus: { currentlyAvailable: 900, restoreRate: 50 } } } }), { status: 200 })
    },
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })

  const body = await connector.graphql('shop-a', 'query { x }', {})
  assert.equal(body.data.ok, true)
  assert.equal(calls, 3)
})

test('Shopify：4xx 是普通上游错误，不说"状态未知"', async () => {
  const connector = new ShopifyConnector({
    fetcher: async () => new Response('{}', { status: 400 }),
    sleep: async () => {},
  })
  connector.setCredential({ platform: 'shopify', shopKey: 'shop-a', accessToken: 'tok', refreshToken: null, expiresAtMs: null })

  await assert.rejects(
    () => connector.graphql('shop-a', 'query { x }', {}),
    (error) => {
      assert.equal(error.reason, 'upstream_error')
      // 400 是明确的"请求有问题，没执行"，不该提示用户去核对是否已执行
      assert.doesNotMatch(error.message, /状态未知|可能已执行/)
      return true
    },
  )
})
