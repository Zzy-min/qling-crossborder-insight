import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { RedisClient, createRedisProposals, createRedisExecutionStore } from './im/redis-queue.mjs'
import { createExecutionService } from './im/execution-service.mjs'
import { EbayConnector } from './platform-connectors/ebay.mjs'
import { createFakeRedis } from './test-support/fake-redis.mjs'

/**
 * 凭据与店铺的对齐。
 *
 * 演练界面生成的提议带的是占位 shopKey（`local-shop` 之类）。
 * 这种提议在真实部署里会怎样，之前只是推断——「执行侧找不到凭据应该会拒」。
 * 推断不算数：真正的风险是某个分支悄悄回退到默认店铺，
 * 那就会用别人的凭据改别人的库存。
 *
 * 这里用真实的 eBay 连接器 + 真实 RESP 存储，把三个分支各验一遍，
 * 并对每个分支断言**零网络请求**。
 */

const DIGEST = createHash('sha256').update('approval').digest('hex')

function recordingFetcher() {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET' })
    return { status: 204, ok: true, text: async () => '' }
  }
  return { calls, fetcher }
}

async function chain({ credentials, proposalShopKey, requestShopKey }) {
  const fake = createFakeRedis()
  const url = await fake.listen()
  const client = await new RedisClient({ url }).connect()
  const proposals = createRedisProposals(client)
  const store = createRedisExecutionStore(client)
  const net = recordingFetcher()
  const connector = new EbayConnector({ fetcher: net.fetcher, now: () => 1_767_225_600_000 })
  for (const credential of credentials) connector.setCredential(credential)

  await client.command('SET', 'qling:proposal:t1:p1', JSON.stringify({
    proposalId: 'p1', status: 'approved', revisedQty: 120,
    shopKey: proposalShopKey, skuId: 'SKU-1',
    guard: { maxQty: 240, unitPurchaseCost: 12.5, maxSingleRestockBudget: 5000, unitContributionMargin: 22.4 },
  }))
  const service = createExecutionService({
    connectors: { ebay: connector },
    ledger: { async has() { return true }, async append() {} },
    store, proposals,
  })
  const result = await service.execute({
    tenantId: 't1', proposalId: 'p1', platform: 'ebay',
    shopKey: requestShopKey, skuId: 'SKU-1', targetQty: 120, approvedQty: 120,
    operatorId: 'u1', approvalAuditDigest: DIGEST,
  })
  client.quit()
  await fake.close()
  return { result, net }
}

const configured = [{ platform: 'ebay', shopKey: 'my-shop', accessToken: 'tok', refreshToken: null, expiresAtMs: null }]

test('凭据：shopKey 未配置时拒绝，且不发任何网络请求', async () => {
  // 这是演练界面生成的提议在真实部署里的处境：shopKey 是占位值
  const { result, net } = await chain({
    credentials: configured, proposalShopKey: 'local-shop', requestShopKey: 'local-shop',
  })
  assert.equal(result.status, 'failed')
  assert.match(result.reason, /尚未配置该店铺凭据/)
  assert.equal(net.calls.length, 0, '没配凭据却发出了请求')
})

test('凭据：配置正确时发出一次 PUT', async () => {
  const { result, net } = await chain({
    credentials: configured, proposalShopKey: 'my-shop', requestShopKey: 'my-shop',
  })
  assert.equal(result.status, 'executed')
  assert.equal(net.calls.length, 1)
  assert.equal(net.calls[0].method, 'PUT')
})

test('凭据：提议的 shopKey 与凭据不符时拒绝', async () => {
  // 提议写 A 店，凭据是 B 店 —— 不能拿 B 的令牌改 A 的货
  const { result, net } = await chain({
    credentials: configured, proposalShopKey: 'other-shop', requestShopKey: 'my-shop',
  })
  // 先被编排层的目标核对挡下（记录写 other-shop，请求指 my-shop）
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /执行目标与提议不一致/)
  assert.equal(net.calls.length, 0)
})

test('凭据：多店铺之间不串用令牌', async () => {
  const two = [...configured, { platform: 'ebay', shopKey: 'second-shop', accessToken: 'tok2', refreshToken: null, expiresAtMs: null }]
  const { result, net } = await chain({
    credentials: two, proposalShopKey: 'second-shop', requestShopKey: 'second-shop',
  })
  assert.equal(result.status, 'executed')
  assert.equal(net.calls.length, 1)
})

/**
 * 连接器自己的强制约束。
 *
 * 上面几条走的是完整编排链路，而不匹配的请求在编排层就被目标核对挡下了，
 * 根本摸不到连接器。于是连接器里那两道检查（凭据存在、shopKey 匹配）
 * 从未被任何测试打到过——它们看起来被覆盖了，其实没有。
 *
 * 这里绕过编排层直接调用连接器，单独验证这两道。
 * 理由：连接器是独立可复用的模块，将来别的调用方（定时任务、CLI）也会用它，
 * 那时没有编排层兜底，连接器必须自己守住。
 */
function directConnector() {
  const calls = []
  const connector = new EbayConnector({
    fetcher: async (url, init) => { calls.push({ url, method: init?.method ?? 'GET' }); return { status: 204, ok: true, text: async () => '' } },
    now: () => 1_767_225_600_000,
  })
  connector.setCredential({ platform: 'ebay', shopKey: 'my-shop', accessToken: 'tok', refreshToken: null, expiresAtMs: null })
  return { connector, calls }
}

const ledgerAlways = { async has() { return true }, async append() {} }

test('连接器：未配置的 shopKey 直接抛错，不发请求', async () => {
  const { connector, calls } = directConnector()
  await assert.rejects(
    () => connector.executeApprovedInventoryUpdate(
      { shopKey: 'other-shop' },
      { proposalId: 'p1', shopKey: 'other-shop', skuId: 'S', targetQty: 5, approvedQty: 5, operatorId: 'u1' },
      DIGEST, ledgerAlways,
    ),
    /尚未配置该店铺凭据/,
  )
  assert.equal(calls.length, 0, '没有凭据却发出了请求')
})

test('连接器：提议 shopKey 与凭据不符时抛错', async () => {
  const { connector, calls } = directConnector()
  // 凭据取 my-shop，但提议写的是 other-shop —— 不能拿 A 的令牌改 B 的货
  await assert.rejects(
    () => connector.executeApprovedInventoryUpdate(
      { shopKey: 'my-shop' },
      { proposalId: 'p1', shopKey: 'other-shop', skuId: 'S', targetQty: 5, approvedQty: 5, operatorId: 'u1' },
      DIGEST, ledgerAlways,
    ),
    /shopKey 与凭据不匹配/,
  )
  assert.equal(calls.length, 0)
})
