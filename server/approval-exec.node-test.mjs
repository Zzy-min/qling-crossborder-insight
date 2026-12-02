import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { executeApproval, executionKey, receiptDigest } from './im/approval-exec.mjs'
import { ApprovalDigestError, ConnectorError } from './platform-connectors/contract.mjs'

/**
 * 执行一步：把「已批准」真正变成库存变更。
 *
 * 这一步之前根本不存在——连接器有能力执行，但没有调用方。
 * 这里守的是它的三条硬性质：幂等、不吞错、摘要不过闸门就不动手。
 */

const DIGEST = createHash('sha256').update('approval').digest('hex')

const executionKeyForTest = `qling:exec:${'t1'}:${'p1'}:${DIGEST}`

function fakeStore(initial = {}) {
  const map = new Map(Object.entries(initial))
  return { map, async get(k) { return map.get(k) ?? null }, async set(k, v) { map.set(k, v) } }
}

/** 记录调用次数的假连接器。 */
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
        platform: 'ebay',
        proposalId: proposal.proposalId,
        skuId: proposal.skuId,
        appliedQty: proposal.approvedQty,
        platformRef: null,
        approvalAuditDigest: digest,
        executedAtMs: 1_700_000_000_000,
      }
    },
  }
}

const job = {
  tenantId: 't1',
  proposalId: 'p1',
  platform: 'ebay',
  shopKey: 'shop-1',
  skuId: 'SKU-1',
  approvedQty: 7,
  operatorId: 'u1',
  approvalAuditDigest: DIGEST,
}

/** 摘要已在账本里的账本。 */
const okLedger = { async has(d) { return d === DIGEST } }

test('执行：成功时返回回执并存下来', async () => {
  const store = fakeStore()
  const connector = fakeConnector()
  const result = await executeApproval(job, { connector, ledger: okLedger, store })

  assert.equal(result.status, 'executed')
  assert.equal(result.receipt.appliedQty, 7)
  assert.equal(connector.calls.length, 1)
  // 连接器收到的提议必须是 schema 里那套字段
  assert.equal(connector.calls[0].proposal.approvedQty, 7)
  assert.equal(connector.calls[0].digest, DIGEST)

  const key = executionKey('t1', 'p1', DIGEST)
  assert.ok(store.map.has(key), '回执必须落库，否则重试会重复改库存')
})

test('执行：重复调用只打一次平台', async () => {
  const store = fakeStore()
  const connector = fakeConnector()

  const first = await executeApproval(job, { connector, ledger: okLedger, store })
  const second = await executeApproval(job, { connector, ledger: okLedger, store })

  assert.equal(first.status, 'executed')
  assert.equal(second.status, 'already-executed')
  assert.equal(connector.calls.length, 1, '第二次不该再打平台')
  assert.deepEqual(second.receipt, first.receipt)
})

test('执行：不同审批摘要互不干扰', async () => {
  const store = fakeStore()
  const connector = fakeConnector()
  await executeApproval(job, { connector, ledger: okLedger, store })

  const other = createHash('sha256').update('another').digest('hex')
  await executeApproval(
    { ...job, approvalAuditDigest: other },
    { connector, ledger: { async has(d) { return d === DIGEST || d === other } }, store },
  )
  assert.equal(connector.calls.length, 2)
})

test('执行：摘要没进账本 -> blocked，且一次都不打平台', async () => {
  const store = fakeStore()
  const connector = fakeConnector()
  const result = await executeApproval(job, {
    connector,
    ledger: { async has() { return false } },
    store,
  })

  assert.equal(result.status, 'blocked')
  assert.match(result.reason, /未在账本中找到/)
  assert.equal(connector.calls.length, 0, '闸门没过就不该碰平台')
})

test('执行：连接器报错如实传出，不写成已执行', async () => {
  const store = fakeStore()
  const connector = fakeConnector({ failWith: new ConnectorError('rate limited', { reason: 'rate_limited', retryable: true }) })
  const result = await executeApproval(job, { connector, ledger: okLedger, store })

  assert.equal(result.status, 'failed')
  assert.equal(result.retryable, true)
  assert.equal(result.receipt, undefined, '失败不能有回执')
  assert.equal(store.map.size, 0, '失败不能写回执——否则重试会被当成已执行')
})

test('执行：不可重试的错误也要标出来', async () => {
  const connector = fakeConnector({ failWith: new ConnectorError('bad sku', { reason: 'invalid_sku', retryable: false }) })
  const result = await executeApproval(job, { connector, ledger: okLedger, store: fakeStore() })
  assert.equal(result.status, 'failed')
  assert.equal(result.retryable, false)
})

test('执行：非连接器异常必须冒泡，不吞成 failed', async () => {
  const connector = fakeConnector({ failWith: new TypeError('代码 bug') })
  const store = fakeStore()
  await assert.rejects(
    () => executeApproval(job, { connector, ledger: okLedger, store }),
    TypeError,
  )
  // 冒泡出去的异常不该留下回执
  assert.equal(store.map.size, 0)
})

test('执行：缺少回执存储直接拒绝', async () => {
  await assert.rejects(
    () => executeApproval(job, { connector: fakeConnector(), ledger: okLedger }),
    /回执存储/,
  )
})

test('执行：连接器形状不对在调用前就失败', async () => {
  // 只给了部分方法：报的是第一个缺失的，不管顺序都一样要拦
  await assert.rejects(
    () => executeApproval(job, { connector: { fetchInventorySnapshots() {} }, ledger: okLedger, store: fakeStore() }),
    /连接器缺少必需方法/,
  )
})

test('执行：摘要闸门不依赖连接器自己实现', async () => {
  /**
   * 假连接器故意不调 assertExecutable —— 真实的第三方 SDK 拼装也可能漏。
   * executeApproval 必须自己把这道关，否则换一个连接器就绕过去了。
   */
  const connector = fakeConnector()
  const store = fakeStore()
  const result = await executeApproval(job, { connector, ledger: { async has() { return false } }, store })

  assert.equal(result.status, 'blocked')
  assert.equal(connector.calls.length, 0, '闸门在前，连接器不该被调用')
})

test('执行：没有账本时直接拒绝，不是报错后放行', async () => {
  const connector = fakeConnector()
  const result = await executeApproval(job, { connector, ledger: undefined, store: fakeStore() })
  assert.equal(result.status, 'blocked')
  assert.match(result.reason, /缺少审计账本/)
  assert.equal(connector.calls.length, 0)
})

test('回执摘要：同样输入永远同样摘要', async () => {
  const receipt = {
    platform: 'ebay', proposalId: 'p1', skuId: 'SKU-1', appliedQty: 7,
    platformRef: null, approvalAuditDigest: DIGEST, executedAtMs: 1_700_000_000_000,
  }
  const a = await receiptDigest(receipt)
  const b = await receiptDigest({ ...receipt })
  assert.equal(a, b)
  assert.match(a, /^[a-f0-9]{64}$/)
})

/**
 * 带原子占位的存储。
 *
 * 生产环境用的是 Redis 版（SET NX），上面这一整组用例跑的都是**没有 claim** 的
 * 内存假存储——也就是说，真实运行时的分支从来没被验证过。
 *
 * 最坏的形态是：单测全绿，线上走 claim 分支，而 claim 分支写错了。
 * 这组用例把这个分支补上。
 */
function claimingStore({ map = new Map(), occupied = new Set(), claimTtlMs = 0 } = {}) {
  return {
    map,
    occupied,
    claims: [],
    releases: [],
    claimTtlMs,
    async get(k) { return map.get(k) ?? null },
    async set(k, v) { map.set(k, v) },
    async claim(k) {
      this.claims.push(k)
      // 与 Redis 的 SET NX 同义：已占位就返回 false，不覆盖
      if (occupied.has(k)) return false
      occupied.add(k)
      return true
    },
    async release(k) {
      this.releases.push(k)
      occupied.delete(k)
    },
  }
}

test('占位：执行成功后回执落库，且占位不被释放', async () => {
  const connector = fakeConnector()
  const store = claimingStore()
  const result = await executeApproval(job, { connector, ledger: okLedger, store })
  assert.equal(result.status, 'executed')
  assert.equal(connector.calls.length, 1)
  assert.equal(store.claims.length, 1, '必须占位')
  assert.equal(store.releases.length, 0, '成功不该释放占位')
})

test('占位：占位失败时返回已执行，绝不调用连接器', async () => {
  // 另一个请求正在跑同一单 —— 这是并发窗口的唯一防线
  const connector = fakeConnector()
  const store = claimingStore()
  await store.claim('whatever')  // 不占这个键，下面手动占用
  store.occupied.add(executionKeyForTest)
  const result = await executeApproval(job, { connector, ledger: okLedger, store })
  assert.equal(result.status, 'already-executed')
  assert.equal(connector.calls.length, 0, '占位失败就不能碰平台')
})

test('占位：摘要闸门在前，占位在其后', async () => {
  // 闸门都过不去的作业不该占锁，否则 TTL 内重试被自己挡住
  const connector = fakeConnector()
  const store = claimingStore()
  const result = await executeApproval(job, { connector, ledger: { async has() { return false } }, store })
  assert.equal(result.status, 'blocked')
  assert.equal(store.claims.length, 0, '闸门在前，不该占位')
})

test('占位：可重试的失败释放占位', async () => {
  const connector = fakeConnector({ failWith: new ConnectorError('限流', { retryable: true }) })
  const store = claimingStore()
  const result = await executeApproval(job, { connector, ledger: okLedger, store })
  assert.equal(result.status, 'failed')
  assert.equal(result.retryable, true)
  assert.equal(store.releases.length, 1, '可重试的失败必须放开占位，否则 TTL 内重试全被挡住')
})

test('占位：不可重试的失败也释放占位', async () => {
  // 放开让运维判定后手工重试；留着只会让状态更难理解
  const connector = fakeConnector({ failWith: new ConnectorError('凭据无效', { retryable: false }) })
  const store = claimingStore()
  const result = await executeApproval(job, { connector, ledger: okLedger, store })
  assert.equal(result.status, 'failed')
  assert.equal(store.releases.length, 1)
})

test('占位：并发两次只有一个真正执行', async () => {
  // 这是 §76 修复的核心断言。内存版本验证逻辑，真 Redis 版本验证原子性。
  let writes = 0
  const connector = {
    calls: [],
    async fetchInventorySnapshots() { return {} },
    async fetchOrderVelocity() { return {} },
    async executeApprovedInventoryUpdate(credential, proposal, digest) {
      await new Promise(resolve => setTimeout(resolve, 20))
      writes += 1
      return {
        platform: 'ebay', proposalId: proposal.proposalId, skuId: proposal.skuId,
        appliedQty: proposal.approvedQty, platformRef: null,
        approvalAuditDigest: digest, executedAtMs: 1_700_000_000_000,
      }
    },
  }
  const store = claimingStore()
  const results = await Promise.all([
    executeApproval(job, { connector, ledger: okLedger, store }),
    executeApproval(job, { connector, ledger: okLedger, store }),
  ])
  assert.equal(writes, 1, '平台只能被写一次')
  assert.deepEqual(results.map(r => r.status).sort(), ['already-executed', 'executed'])
})