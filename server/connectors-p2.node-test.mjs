import test from 'node:test'
import assert from 'node:assert/strict'
import { ShopifyConnector, parseBulkInventoryJsonl } from './platform-connectors/shopify.mjs'
import { EbayConnector, EBAY_SANDBOX_URLS, EBAY_FULFILLMENT_MAX_LIMIT } from './platform-connectors/ebay.mjs'

test('ShopifyConnector.fetchInventoryBulk runs bulkOperationRunQuery, polls COMPLETED, and parses JSONL', async () => {
  let step = 0
  const shopify = new ShopifyConnector({
    sleep: async () => {},
    fetcher: async (url) => {
      step++
      if (step === 1) {
        return new Response(JSON.stringify({ data: { bulkOperationRunQuery: { bulkOperation: { id: 'gid://op/1', status: 'CREATED' }, userErrors: [] } } }), { status: 200 })
      }
      if (step === 2) {
        return new Response(JSON.stringify({ data: { currentBulkOperation: { id: 'gid://op/1', status: 'RUNNING' } } }), { status: 200 })
      }
      if (step === 3) {
        return new Response(JSON.stringify({ data: { currentBulkOperation: { id: 'gid://op/1', status: 'COMPLETED', url: 'https://storage.shopify.example/bulk.jsonl' } } }), { status: 200 })
      }
      assert.equal(url, 'https://storage.shopify.example/bulk.jsonl')
      return new Response(
        '{"id":"gid://v/1","sku":"SKU-BULK-1","inventoryQuantity":42,"price":"19.99","product":{"id":"gid://p/1"}}\n' +
        '{"id":"gid://v/2","sku":"SKU-BULK-2","inventoryQuantity":0,"price":"9.50","product":{"id":"gid://p/2"}}\n',
        { status: 200 },
      )
    },
  })
  shopify.setCredential({ shopKey: 'demo.myshopify.com', accessToken: 'shpat_test', refreshToken: 'na', expiresAtMs: 0 })
  const snaps = await shopify.fetchInventoryBulk({ shopKey: 'demo.myshopify.com' }, { pollIntervalMs: 1, maxPolls: 5 })
  assert.equal(snaps.length, 2)
  assert.equal(snaps[0].skuId, 'SKU-BULK-1')
  assert.equal(snaps[0].onHandQty, 42)
  assert.equal(parseBulkInventoryJsonl('').length, 0)
})

test('EbayConnector sandbox URLs, authorization code exchange, and limit=200 multi-page pagination', async () => {
  const calls = []
  const ebay = new EbayConnector({
    sandbox: true,
    oauth: { clientId: 'cid', clientSecret: 'csec', redirectUri: 'https://app.example/cb' },
    now: () => 1_796_000_000_000,
    fetcher: async (url) => {
      calls.push(url)
      if (url === EBAY_SANDBOX_URLS.oauthUrl) {
        return new Response(JSON.stringify({ access_token: 'tok-sbx', refresh_token: 'ref-sbx', expires_in: 7200 }), { status: 200 })
      }
      if (url.includes('offset=200') || url.includes('page=2')) {
        return new Response(
          JSON.stringify({
            orders: [{ orderPaymentStatus: 'PAID', lineItems: [{ sku: 'SKU-E1', quantity: 3 }] }],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          total: 201,
          next: `${EBAY_SANDBOX_URLS.fulfillmentBase}/order?limit=${EBAY_FULFILLMENT_MAX_LIMIT}&page=2`,
          orders: [{ orderPaymentStatus: 'PAID', lineItems: [{ sku: 'SKU-E1', quantity: 5 }] }],
        }),
        { status: 200 },
      )
    },
  })

  assert.equal(ebay.inventoryBase, EBAY_SANDBOX_URLS.inventoryBase)
  const cred = await ebay.exchangeAuthorizationCode({ shopKey: 'ebay-sbx', code: 'auth-code-1' })
  assert.equal(cred.accessToken, 'tok-sbx')

  const velocity = await ebay.fetchOrderVelocity({ shopKey: 'ebay-sbx' }, 7)
  assert.equal(velocity['SKU-E1'], 8)
  assert.ok(calls.some((u) => u.includes(`limit=${EBAY_FULFILLMENT_MAX_LIMIT}`)))
})
