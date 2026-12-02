import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createExecutionService } from './im/execution-service.mjs'
import { ConnectorError } from './platform-connectors/contract.mjs'

/**
 * 执行编排。
 *
 * approval-exec 管「怎么安全地执行一次」，这里管「什么时候该执行」。
 * 后者才是真正容易出错的地方：状态没批就动手、平台名字打错、
 * modify 之后执行了旧数量——这些都发生在连接器被调用之前。
 */

const DIGEST = createHash('sha256').update('approval').digest('hex')

function fakeConnector({ failWith } = {}) {
  const calls = []
  return {
    calls,
    async fetchInventorySnapshots() { return {} },
    async fetchOrderVelocity() { return {} },
    async executeApprovedInventoryUpdate(credential, proposal, digest) {
      calls.push({ credential, proposal, digest })
      if (failWith) throw failWith
      return {
        platform: 'ebay', proposalId: proposal.proposalId, skuId: proposal.skuId,
        appliedQty: proposal.approvedQty, platformRef: null,
        approvalAuditDigest: digest, executedAtMs: 1_700_000_000_000,
      }
    },
  }
}

/**
 * 默认策略快照。
 *
 * 真实提议一定带 guard —— 它是提议生成时算好并写进记录的。
 * 夹具不带的话，「正常执行」类用例会被红线拦成 blocked，
 * 而那并不是被测行为。（这一条是加入红线后跑出来的真实现象：
 * 3 条原有用例立刻变红，正好反证红线确实接进了执行路径。）
 */
const OK_GUARD = { maxQty: 1000, unitPurchaseCost: 1, maxSingleRestockBudget: 100000, unitContributionMargin: 5 }

function harness({ status = 'approved', revisedQty = null, failWith, guard = OK_GUARD } = {}) {
  const connector = fakeConnector({ failWith })
  const receipts = new Map()
  const store = {
    async get(k) { return receipts.get(k) ?? null },
    async set(k, v) { receipts.set(k, v) },
  }
  // 记录必须带 shopKey/skuId：执行侧要核对目标与提议是否一致
  const proposals = { async get() { return { status, revisedQty, guard, shopKey: SHOP_KEY, skuId: SKU_ID } } }
  const ledger = { async has(d) { return d === DIGEST } }
  const service = createExecutionService({ connectors: { ebay: connector }, ledger, store, proposals })
  return { service, connector, receipts }
}

/** 提议记录里批准的店铺与商品；请求体必须与之一致。 */
const SHOP_KEY = 'shop-1'
const SKU_ID = 'SKU-1'

const baseInput = {
  tenantId: 't1', proposalId: 'p1', platform: 'ebay', shopKey: 'shop-1',
  skuId: 'SKU-1', targetQty: 5, approvedQty: 5, operatorId: 'u1',
  approvalAuditDigest: DIGEST,
}

test('编排：approved 状态正常执行', async () => {
  const { service, connector } = harness()
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'executed')
  assert.equal(connector.calls.length, 1)
})

test('编排：pending 状态拒绝执行，且不碰连接器', async () => {
  const { service, connector } = harness({ status: 'pending' })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /pending/)
  assert.equal(connector.calls.length, 0, '没批准就改库存是事故')
})

test('编排：rejected 状态拒绝执行', async () => {
  const { service, connector } = harness({ status: 'rejected' })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'rejected')
  assert.equal(connector.calls.length, 0)
})

test('编排：missing 状态拒绝执行', async () => {
  const { service } = harness({ status: 'missing' })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /missing/)
})

test('编排：modify 之后的 revisedQty 才是真正要执行的数量', async () => {
  const { service, connector } = harness({ revisedQty: 9 })
  await service.execute({ ...baseInput, approvedQty: undefined, targetQty: 5 })
  // 执行旧的 5 会让审批人改过的数字白改
  assert.equal(connector.calls[0].proposal.approvedQty, 9)
})

test('编排：不支持的平台在预检就拒绝', async () => {
  const { service } = harness()
  const result = await service.execute({ ...baseInput, platform: 'amazon' })
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /不支持的平台/)
})

test('编排：平台合法但没装配连接器，说清楚是没接而不是打错名', async () => {
  const { service } = harness()
  const result = await service.execute({ ...baseInput, platform: 'shopify' })
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /未装配连接器/)
  assert.ok(!result.reason.includes('不支持'), '两种原因混在一起，排查会跑偏')
})

test('编排：缺租户或提议标识就拒绝', async () => {
  const { service } = harness()
  assert.equal((await service.execute({ ...baseInput, tenantId: '' })).status, 'rejected')
  assert.equal((await service.execute({ ...baseInput, proposalId: '' })).status, 'rejected')
})

test('编排：数量不合法就拒绝', async () => {
  const { service, connector } = harness()
  const result = await service.execute({ ...baseInput, approvedQty: -1 })
  assert.equal(result.status, 'rejected')
  assert.equal(connector.calls.length, 0)
})

test('编排：连接器失败如实传出', async () => {
  const { service } = harness({ failWith: new ConnectorError('boom', { reason: 'server_error', retryable: true }) })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'failed')
  assert.equal(result.retryable, true)
})

test('编排：装配时检查连接器形状，缺方法当场失败', async () => {
  assert.throws(
    () => createExecutionService({
      connectors: { ebay: { fetchInventorySnapshots() {} } },
      ledger: {}, store: { get() {}, set() {} }, proposals: { get() {} },
    }),
    /连接器不合格/,
  )
})

test('编排：缺少必需的依赖在装配期就报错', async () => {
  assert.throws(() => createExecutionService({ connectors: {}, store: { get() {}, set() {} }, proposals: { get() {} }, ledger: {} }) , Error)
  assert.throws(() => createExecutionService({ connectors: { ebay: fakeConnector() }, proposals: { get() {} }, ledger: {} }), /回执存储/)
  assert.throws(() => createExecutionService({ connectors: { ebay: fakeConnector() }, store: { get() {}, set() {} }, ledger: {} }), /提议存储/)
})

test('编排：platforms() 反映实际装配的平台', async () => {
  const { service } = harness()
  assert.deepEqual(service.platforms(), ['ebay'])
})

test('红线：超上限时连接器一次都不被调用', async () => {
  // 只断言「返回 rejected」不够 —— 副作用必须证明没发生
  const { service, connector, receipts } = harness()
  const result = await service.execute({ ...baseInput, approvedQty: 5000 })
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /超过单次上限/)
  assert.equal(connector.calls.length, 0, '红线拦住了却仍然写了平台库存')
  assert.equal(receipts.size, 0, '被拒绝的执行不该留下回执')
})

test('红线：超资金红线时连接器一次都不被调用', async () => {
  const { service, connector } = harness({ guard: { ...OK_GUARD, maxQty: 10000, maxSingleRestockBudget: 50 } })
  const result = await service.execute({ ...baseInput, approvedQty: 100 })
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /资金占用/)
  assert.equal(connector.calls.length, 0)
})

test('红线：毛利为负时连接器一次都不被调用', async () => {
  const { service, connector } = harness({ guard: { ...OK_GUARD, unitContributionMargin: -2 } })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /毛利/)
  assert.equal(connector.calls.length, 0)
})

test('红线：提议没有策略快照时拒绝执行', async () => {
  // guard 缺失意味着这个提议从未经过策略评估，执行未知风险正是要人工介入的场景
  // 传 null 而不是 undefined：解构默认值对 undefined 生效，那样测不到缺失场景
  const { service, connector } = harness({ guard: null })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /缺少策略快照/)
  assert.equal(connector.calls.length, 0)
})

test('红线：调用方传更大的 approvedQty 也过不了（红线不可被请求体绕过）', async () => {
  // 这正是加入红线的原因：approvedQty 完全由请求体决定
  const { service, connector } = harness()
  const result = await service.execute({ ...baseInput, approvedQty: 5000, targetQty: 1 })
  assert.equal(result.status, 'rejected')
  assert.equal(connector.calls.length, 0)
})

test('红线：提议记录里的 guard 不可被请求体覆盖', async () => {
  const { service, connector } = harness({ guard: { ...OK_GUARD, maxQty: 10 } })
  const result = await service.execute({ ...baseInput, approvedQty: 50, guard: { maxQty: 99999 } })
  // 调用方自带 guard 必须被忽略，否则红线形同虚设
  assert.equal(result.status, 'rejected')
  /**
   * 必须断言**原因**，不能只看 status。
   *
   * 之前这里只断言 rejected，于是「请求体 guard 生效」这个注入没有被抓到：
   * 那时候 guard 被替换成 {maxQty:99999}，其他字段全丢，
   * 结果仍然是 rejected —— 只不过原因是「采购成本未知」。
   * 状态相同、原因不同，测试就骗过了自己。
   */
  assert.match(result.reason, /超过单次上限 10/)
  assert.equal(connector.calls.length, 0)
})

test('红线：边界值仍可执行（不误伤正常路径）', async () => {
  const { service, connector } = harness({ guard: { ...OK_GUARD, maxQty: 100 } })
  const result = await service.execute({ ...baseInput, approvedQty: 100 })
  assert.equal(result.status, 'executed')
  assert.equal(connector.calls.length, 1)
})
test('目标：店铺与提议不一致时拒绝，且不写库存', async () => {
  // 审批人看到的是 shop-1 的卡片，请求却指向 victim-shop
  const { service, connector } = harness()
  const result = await service.execute({ ...baseInput, shopKey: 'victim-shop' })
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /店铺 shop-1/)
  assert.equal(connector.calls.length, 0)
})

test('目标：商品与提议不一致时拒绝，且不写库存', async () => {
  const { service, connector } = harness()
  const result = await service.execute({ ...baseInput, skuId: 'SKU-OTHER' })
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /商品 SKU-1/)
  assert.equal(connector.calls.length, 0)
})

test('目标：提议记录缺店铺标识时拒绝', async () => {
  // 拿不到批准过的目标，就等于没有批准过
  const connector = fakeConnector()
  const proposals = { async get() { return { status: 'approved', revisedQty: null, guard: OK_GUARD, skuId: SKU_ID } } }
  const service = createExecutionService({
    connectors: { ebay: connector }, ledger: { async has(d) { return d === DIGEST } },
    store: { async get() { return null }, async set() {} }, proposals,
  })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /缺少店铺标识/)
  assert.equal(connector.calls.length, 0)
})

test('目标：提议记录缺商品标识时拒绝', async () => {
  const connector = fakeConnector()
  const proposals = { async get() { return { status: 'approved', revisedQty: null, guard: OK_GUARD, shopKey: SHOP_KEY } } }
  const service = createExecutionService({
    connectors: { ebay: connector }, ledger: { async has(d) { return d === DIGEST } },
    store: { async get() { return null }, async set() {} }, proposals,
  })
  const result = await service.execute(baseInput)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /缺少商品标识/)
  assert.equal(connector.calls.length, 0)
})

test('目标：请求体省略 shopKey 也算不一致', async () => {
  const { service, connector } = harness()
  const input = { ...baseInput }
  delete input.shopKey
  const result = await service.execute(input)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /（空）/)
  assert.equal(connector.calls.length, 0)
})
