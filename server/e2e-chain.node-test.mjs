import { test } from 'node:test'
import { RedisClient } from './im/redis-queue.mjs'
import { createFakeRedis } from './test-support/fake-redis.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRedisProposals, createRedisExecutionStore } from './im/redis-queue.mjs'
import { createExecutionService } from './im/execution-service.mjs'

/**
 * 端到端链路：提议生成 → 落库 → 审批 → 执行 → 回执。
 *
 * 前面几轮每一环都单独测过，但**从来没有人把整条链跑通过一次**。
 * 单元测试用内存桩，绕过了存储层；存储层测试用假 client，绕过了执行编排。
 * 两段测试的交界处正好是这条链路唯一可能断的地方。
 *
 * 这个文件用真实的 Redis 提议存储 + 执行存储，只把平台连接器换成桩，
 * 走一遍真实的读写路径。
 */

/** 真实 RESP 客户端 + 假服务端。协议层真跑，不经内存桩。 */
async function connect() {
  const fake = createFakeRedis()
  const url = await fake.listen()
  const client = await new RedisClient({ url }).connect()
  return { client, fake }
}

/** 记录每一次真实的平台写操作。 */
function recordingConnector() {
  const writes = []
  return {
    writes,
    async fetchInventorySnapshots() { return {} },
    async fetchOrderVelocity() { return {} },
    async executeApprovedInventoryUpdate(credential, proposal, digest) {
      writes.push({ shopKey: credential.shopKey, skuId: proposal.skuId, qty: proposal.approvedQty })
      return {
        platform: 'ebay', proposalId: proposal.proposalId, skuId: proposal.skuId,
        appliedQty: proposal.approvedQty, platformRef: 'ref-1',
        approvalAuditDigest: digest, executedAtMs: 1_767_225_600_000,
      }
    },
  }
}

const DIGEST = createHash('sha256').update('approval-1').digest('hex')

/** 模拟一次完整的准备：提议落库 → 审批通过 → 审计留痕。 */
async function prepared({ ledgerHasDigest = true, guard = { maxQty: 240, unitPurchaseCost: 12.5, maxSingleRestockBudget: 5000, unitContributionMargin: 22.4 }, omitGuard = false } = {}) {
  const { client, fake } = await connect()
  const proposals = createRedisProposals(client)
  const store = createRedisExecutionStore(client)
  const connector = recordingConnector()

  // 1) 提议生成时写入完整记录（buildActionProposal 的产物）
  await client.command('SET', 'qling:proposal:t1:p1', JSON.stringify({
    proposalId: 'p1', tenantId: 't1', platform: 'ebay', shopKey: 'my-shop', skuId: 'SKU-1',
    status: 'pending', revisedQty: null, targetQty: 120,
    evaluationDigest: 'e'.repeat(64), createdAtMs: 1_767_225_600_000,
    // omitGuard 时不写 guard：解构默认值对 undefined 生效，传 undefined 测不到缺失
    ...(omitGuard ? {} : { guard }),
  }))
  // 2) 审批
  await proposals.set('t1', 'p1', 'approved', 120)

  const audited = new Set(ledgerHasDigest ? [DIGEST] : [])
  const ledger = {
    async has(d) { return audited.has(d) },
    async append(d) { audited.add(d) },
  }
  const service = createExecutionService({ connectors: { ebay: connector }, ledger, store, proposals })
  return { service, connector, store, client, proposals, fake }
}

/**
 * 跑一条链并在结束时收尾。
 *
 * 假服务端不关会把进程挂住（server.close() 只管停止接受新连接，
 * 已建立的 socket 会让它一直等着）。每个用例都手工收尾迟早会漏一个。
 */
async function withChain(options, fn) {
  const harness = await prepared(options)
  try {
    return await fn(harness)
  } finally {
    harness.client.quit()
    await harness.fake.close()
  }
}

const request = {
  tenantId: 't1', proposalId: 'p1', platform: 'ebay', shopKey: 'my-shop', skuId: 'SKU-1',
  targetQty: 120, approvedQty: 120, operatorId: 'u1', approvalAuditDigest: DIGEST,
}

test('端到端：整条链走通一次，且只写一次库存', async () => {
  return withChain({}, async ({ service, connector, fake }) => {
  const result = await service.execute(request)
  assert.equal(result.status, 'executed')
  assert.deepEqual(connector.writes, [{ shopKey: 'my-shop', skuId: 'SKU-1', qty: 120 }])
  /**
   * 证明这一轮真的走了协议层，而不是内存桩。
   *
   * 假服务端会记录收到的每一条命令。没有这个断言，
   * 「端到端跑通了」可能只是两边都用了同一个内存 Map。
   */
  const commands = fake.received.map(args => args[0].toUpperCase())
  assert.ok(commands.includes('SET'), '没有发出过 SET：链路没走到存储层')
  assert.ok(commands.includes('GET'), '没有发出过 GET：回执没有从 Redis 读回')
  })
})

test('端到端：重试拿回同一份回执，不会再写一次库存', async () => {
  // 客户端重试、worker 重启、消息重投，都不该让数量被写两遍
  return withChain({}, async ({ service, connector }) => {
  const first = await service.execute(request)
  const second = await service.execute(request)
  assert.equal(first.status, 'executed')
  assert.equal(second.status, 'already-executed')
  assert.equal(connector.writes.length, 1)
  assert.deepEqual(second.receipt, first.receipt)
  })
})

test('端到端：回执落在 Redis 里，能读回', async () => {
  return withChain({}, async ({ service, store }) => {
  await service.execute(request)
  const receipt = await store.get('qling:exec:t1:p1:' + DIGEST)
  assert.equal(receipt.appliedQty, 120)
  assert.equal(receipt.approvalAuditDigest, DIGEST)
  })
})

test('端到端：三闸齐全才执行 —— 缺审计就拦', async () => {
  return withChain({ ledgerHasDigest: false }, async ({ service, connector }) => {
  const result = await service.execute(request)
  assert.equal(result.status, 'blocked')
  assert.match(result.reason, /审计/)
  assert.equal(connector.writes.length, 0)
  })
})

test('端到端：缺 guard 拦在审计之前', async () => {
  return withChain({ omitGuard: true }, async ({ service, connector }) => {
  const result = await service.execute(request)
  // 红线在编排层，审计在执行层 —— 红线先挡，不能让请求摸到平台
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /策略快照/)
  assert.equal(connector.writes.length, 0)
  })
})

test('端到端：提议未审批时不执行', async () => {
  return withChain({}, async ({ service, connector, proposals }) => {
  await proposals.set('t1', 'p1', 'pending', 120)
  const result = await service.execute(request)
  assert.equal(result.status, 'rejected')
  assert.match(result.reason, /只有 approved/)
  assert.equal(connector.writes.length, 0)
  })
})

test('端到端：审批改的数量比请求体优先', async () => {
  return withChain({}, async ({ service, connector, proposals }) => {
  await proposals.set('t1', 'p1', 'approved', 80)
  const result = await service.execute({ ...request, approvedQty: undefined })
  assert.equal(result.status, 'executed')
  assert.equal(connector.writes[0].qty, 80)
  })
})
