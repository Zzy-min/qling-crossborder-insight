import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import {
  RedisClient,
  createRedisIdempotency,
  createRedisLedger,
  createRedisQueue,
  createRedisProposals,
  createRedisExecutionStore,
} from './im/redis-queue.mjs'
import { handleApprovalCallback } from '../src/domain/approval-orchestrator.mjs'
import { executionKey } from './im/approval-exec.mjs'

/**
 * Redis 队列适配器的验证。
 *
 * 不假装连到了真 Redis——那需要外部基础设施，测试会变成"有 Redis 才跑"。
 * 取而代之的是一个极小的 RESP 服务端，实现本项目用到的六条命令。
 * 验证的是**真实协议往返**：编码、分帧、流水线、类型解析全都真跑一遍。
 *
 * 边界说清楚：这证明"协议实现正确 + 契约行为正确"，
 * 不证明"和某个特定 Redis 版本兼容"。后者属于部署期的集成测试。
 */

/** RESP 的分隔符必须用码点构造：写成字面量 \r\n 很容易被上层转义吃掉。 */
const CRLF = String.fromCharCode(13, 10)
const DOLLAR = 36
const STAR = 42
import { createFakeRedis, withRedis } from './test-support/fake-redis.mjs'

const baseEvent = {
  tenantId: 't1',
  type: 'im.approval.received',
  proposalId: 'p1',
  idempotencyKey: 'k1',
  operatorId: 'u1',
  action: 'approve',
  payloadDigest: 'a'.repeat(64),
}

test('RESP 客户端：SET NX 语义正确，第二次占用返回 nil', async () => {
  await withRedis(async ({ client }) => {
    assert.equal(await client.command('SET', 'k', 'v', 'NX'), 'OK')
    assert.equal(await client.command('SET', 'k', 'v2', 'NX'), null)
    assert.equal(await client.command('GET', 'k'), 'v')
  })
})

test('RESP 客户端：中文与换行必须原样往返', async () => {
  await withRedis(async ({ client }) => {
    // 审计摘要里会出现中文与转义换行；长度按字节算，任何按字符切的实现都会错。
    const payload = JSON.stringify({ 文本: '含\n换行', n: 1 })
    await client.command('SET', 'bin', payload)
    assert.equal(await client.command('GET', 'bin'), payload)
    assert.equal(await client.command('INCR', 'counter'), 1)
    assert.equal(await client.command('INCR', 'counter'), 2)
  })
})

test('幂等存储：claim 原子，同一键只有第一个赢，且租户隔离', async () => {
  await withRedis(async ({ client }) => {
    const idempotency = createRedisIdempotency(client)
    assert.equal(await idempotency.claim('t1', 'key-1'), true)
    assert.equal(await idempotency.claim('t1', 'key-1'), false)
    assert.equal(await idempotency.claim('t2', 'key-1'), true)
    assert.equal(await idempotency.get('t1', 'key-1'), null)
  })
})

test('审计链：序号连续且前序摘要逐条相接，租户之间不串链', async () => {
  await withRedis(async ({ client }) => {
    const ledger = createRedisLedger(client)
    const first = await ledger.append(baseEvent)
    const second = await ledger.append({ ...baseEvent, type: 'im.approval.enqueued' })

    assert.equal(first.sequence, 1)
    assert.equal(first.previousDigest, 'genesis')
    assert.equal(second.sequence, 2)
    assert.equal(second.previousDigest, first.digest)
    assert.equal(await ledger.lastDigest('t1'), second.digest)
    assert.equal(await ledger.lastDigest('t2'), 'genesis')
  })
})

test('队列：投递后可取出，取空返回 null 而不是抛错', async () => {
  await withRedis(async ({ client }) => {
    const queue = createRedisQueue(client)
    await queue.enqueue({ tenantId: 't1', proposalId: 'p1', action: 'approve', quantity: null, operatorId: 'u1', auditDigest: 'd'.repeat(64), idempotencyKey: 'k1' })
    const job = await queue.dequeue({ timeoutSeconds: 0 })
    assert.equal(job.proposalId, 'p1')
    assert.equal(job.action, 'approve')
    assert.equal(await queue.dequeue({ timeoutSeconds: 0 }), null)
  })
})

test('提议状态：未写过视为 missing，写过原样读回', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    assert.equal(await proposals.status('t1', 'p9'), 'missing')
    await proposals.set('t1', 'p1', 'approved')
    assert.equal(await proposals.status('t1', 'p1'), 'approved')
  })
})

test('端到端：真实编排跑在 Redis 实现上，重复点击只产生一条作业与一条审计', async () => {
  await withRedis(async ({ client, fake }) => {
    const ledger = createRedisLedger(client)
    const queue = createRedisQueue(client)
    const idempotency = createRedisIdempotency(client)
    const proposals = createRedisProposals(client)
    await proposals.set('t1', 'proposal-SKU-1', 'pending')

    const deps = { ledger, queue, idempotency, proposals }
    const input = {
      tenantId: 't1',
      proposalId: 'proposal-SKU-1',
      action: 'approve',
      quantity: null,
      operatorId: 'u1',
      idempotencyKey: 't1:SKU-1:review',
      issuedAt: Date.now(),
    }

    const first = await handleApprovalCallback(input, deps)
    assert.equal(first.status, 'accepted')

    const second = await handleApprovalCallback(input, deps)
    assert.equal(second.status, 'duplicate')

    const job = await queue.dequeue({ timeoutSeconds: 0 })
    assert.equal(job.proposalId, 'proposal-SKU-1')
    assert.equal(await queue.dequeue({ timeoutSeconds: 0 }), null)

    // 审计事件走的是 LPUSH（链是列表），不是 SET。
    const auditList = fake.lists.get('qling:audit:t1') ?? []
    assert.equal(auditList.length, 1, '重复点击不得产生第二条审计')
    const event = JSON.parse(auditList[0])
    assert.equal(event.idempotencyKey, 't1:SKU-1:review')
    assert.equal(event.previousDigest, 'genesis')
    assert.equal(event.sequence, 1)
    // 链头必须指向这条事件，否则下一次 append 会从创世重来
    assert.equal(fake.store.get('qling:audit-head:t1'), event.digest)
  })
})

test('RedisClient：未连接时 command 不会静默挂起，而是一个明确的拒绝', async () => {
  const client = new RedisClient({ url: 'redis://127.0.0.1:1' })
  await assert.rejects(() => client.connect(), /ECONNREFUSED|connect/)
})

// ── 提议存储：revisedQty ─────────────────────────────
//
// 原来 proposals 只存一个裸状态字符串。modify 动作没有地方记录改后的数量，
// 于是它写了「已完成」审计、卡片显示「已批准」，而数字其实没动过。

test('提议：缺省时返回 missing', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    assert.equal(await proposals.status('t1', 'nope'), 'missing')
    assert.deepEqual(await proposals.get('t1', 'nope'), { status: 'missing', revisedQty: null })
  })
})

test('提议：旧版裸状态字符串仍能读，不需要数据迁移', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    // 直接写一个历史形态的值，模拟存量数据
    await client.command('SET', 'qling:proposal:t1:legacy', 'approved')
    assert.equal(await proposals.status('t1', 'legacy'), 'approved')
    assert.deepEqual(await proposals.get('t1', 'legacy'), { status: 'approved', revisedQty: null })
  })
})

test('提议：写入数量后能读回，状态保持 pending', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    await proposals.set('t1', 'p1', 'pending', 42)
    assert.equal(await proposals.status('t1', 'p1'), 'pending')
    assert.deepEqual(await proposals.get('t1', 'p1'), { status: 'pending', revisedQty: 42 })
  })
})

test('提议：批准时不清掉已记录的数量', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    await proposals.set('t1', 'p1', 'pending', 42)
    // 不传第四个参数 = 保持原样
    await proposals.set('t1', 'p1', 'approved')
    assert.deepEqual(await proposals.get('t1', 'p1'), { status: 'approved', revisedQty: 42 })
  })
})

test('提议：坏数据明确报错，不当成 missing 吞掉', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    await client.command('SET', 'qling:proposal:t1:bad', '{not-json')
    // 当成 missing 会让审批人收到「提议不存在」，却永远查不出为什么
    await assert.rejects(() => proposals.status('t1', 'bad'), /无法解析/)
  })
})

// ── ledger.has：连接器写操作的唯一闸门 ──────────────
//
// assertExecutable 会问「这个审批摘要真的被持久化了吗」，
// 而生产账本原来根本没有 has —— 它抛「缺少审计账本」，
// 于是连接器一次都执行不了。这一组守的就是这道闸。

test('ledger.has：写过的摘要返回 true，没写过的返回 false', async () => {
  await withRedis(async ({ client }) => {
    const ledger = createRedisLedger(client)
    const entry = await ledger.append(baseEvent)
    assert.equal(await ledger.has(entry.digest), true)
    assert.equal(await ledger.has('b'.repeat(64)), false)
  })
})

test('ledger.has：空值与非法入参一律 false，不抛错', async () => {
  await withRedis(async ({ client }) => {
    const ledger = createRedisLedger(client)
    assert.equal(await ledger.has(''), false)
    assert.equal(await ledger.has(undefined), false)
    assert.equal(await ledger.has(null), false)
  })
})

test('ledger.has：不同租户的摘要都能查到（闸门不区分租户）', async () => {
  await withRedis(async ({ client }) => {
    const ledger = createRedisLedger(client)
    const a = await ledger.append(baseEvent)
    const b = await ledger.append({ ...baseEvent, tenantId: 't2', idempotencyKey: 'k2' })
    // 连接器只拿到 digest，不知道 tenantId，所以索引必须是全局的
    assert.equal(await ledger.has(a.digest), true)
    assert.equal(await ledger.has(b.digest), true)
  })
})

test('assertExecutable 能配合真实账本放行', async () => {
  await withRedis(async ({ client }) => {
    const { assertExecutable } = await import('./platform-connectors/contract.mjs')
    const ledger = createRedisLedger(client)
    const entry = await ledger.append(baseEvent)
    const proposal = {
      proposalId: 'p1', shopKey: 'shop-1', skuId: 'SKU-1',
      targetQty: 10, approvedQty: 10, operatorId: 'u1',
    }
    const parsed = await assertExecutable(proposal, entry.digest, ledger)
    assert.equal(parsed.approvedQty, 10)
  })
})

test('assertExecutable 拒绝没写进账本的摘要', async () => {
  await withRedis(async ({ client }) => {
    const { assertExecutable, ApprovalDigestError } = await import('./platform-connectors/contract.mjs')
    const ledger = createRedisLedger(client)
    await assert.rejects(
      () => assertExecutable(
        { proposalId: 'p1', shopKey: 'shop-1', skuId: 'SKU-1', targetQty: 1, approvedQty: 1, operatorId: 'u1' },
        'c'.repeat(64),
        ledger,
      ),
      (error) => error instanceof ApprovalDigestError && /未在账本中找到/.test(error.message),
    )
  })
})

/**
 * 提议记录的往返完整性。
 *
 * 这一层是读写之间的关口。之前它只挑 status 和 revisedQty 两个字段出去，
 * 于是 guard / shopKey / skuId 在写和读之间消失——执行侧读到 undefined，
 * 每一条真实提议都被红线挡下。整条链路「看起来实现了」，线上一条都不生效。
 */
function memoryClient() {
  const mem = new Map()
  return {
    mem,
    async command(...args) {
      if (args[0] === 'GET') return mem.has(args[1]) ? mem.get(args[1]) : null
      if (args[0] === 'SET') { mem.set(args[1], args[2]); return 'OK' }
      throw new Error('unsupported ' + args[0])
    },
  }
}

test('提议存储：guard 能读写往返', async () => {
  const client = memoryClient()
  const store = createRedisProposals(client)
  const guard = { maxQty: 240, unitPurchaseCost: 12.5, maxSingleRestockBudget: 5000, unitContributionMargin: 22.4 }
  await client.command('SET', 'qling:proposal:t1:p1', JSON.stringify({ status: 'pending', revisedQty: null, guard }))
  const record = await store.get('t1', 'p1')
  assert.deepEqual(record.guard, guard)
})

test('提议存储：shopKey 与 skuId 能读写往返', async () => {
  const client = memoryClient()
  const store = createRedisProposals(client)
  await client.command('SET', 'qling:proposal:t1:p1', JSON.stringify({
    status: 'pending', revisedQty: null, shopKey: 'my-shop', skuId: 'SKU-1',
  }))
  const record = await store.get('t1', 'p1')
  assert.equal(record.shopKey, 'my-shop')
  assert.equal(record.skuId, 'SKU-1')
})

test('提议存储：改状态不会抹掉 guard', async () => {
  // 审批只该改 status / revisedQty，其余字段是生成时写的，不能顺手清掉
  const client = memoryClient()
  const store = createRedisProposals(client)
  const guard = { maxQty: 240, unitPurchaseCost: 1, maxSingleRestockBudget: 5000, unitContributionMargin: 5 }
  await client.command('SET', 'qling:proposal:t1:p1', JSON.stringify({ status: 'pending', revisedQty: null, guard, shopKey: 's' }))
  await store.set('t1', 'p1', 'approved', 20)
  const record = await store.get('t1', 'p1')
  assert.equal(record.status, 'approved')
  assert.equal(record.revisedQty, 20)
  assert.deepEqual(record.guard, guard)
  assert.equal(record.shopKey, 's')
})

test('提议存储：改状态时不传数量则保留原数量', async () => {
  const client = memoryClient()
  const store = createRedisProposals(client)
  await client.command('SET', 'qling:proposal:t1:p1', JSON.stringify({ status: 'pending', revisedQty: 30, guard: { maxQty: 100 } }))
  await store.set('t1', 'p1', 'approved', undefined)
  const record = await store.get('t1', 'p1')
  assert.equal(record.revisedQty, 30)
})

test('提议存储：旧格式裸状态串仍可读', async () => {
  // 存量数据不能要求迁移：线上一旦有提议卡在中途，迁移跑错就是流水线停摆
  const client = memoryClient()
  const store = createRedisProposals(client)
  await client.command('SET', 'qling:proposal:t1:p1', 'approved')
  const record = await store.get('t1', 'p1')
  assert.equal(record.status, 'approved')
  assert.equal(record.revisedQty, null)
})

/**
 * 执行回执的键空间。
 *
 * 回执是「这单货到底改没改」的唯一证据，而且是极少数读不到就必须重写的依据：
 * 读不到回执 = 认为还没执行 = 再打一次真实的库存写请求。
 * 所以键的形状必须稳定，且租户之间不能撞。
 */
test('回执存储：键不再被重复加前缀', async () => {
  const client = memoryClient()
  const store = createRedisExecutionStore(client)
  await store.set('qling:exec:t1:p1:' + 'a'.repeat(64), { marker: 1 })
  const keys = [...client.mem.keys()]
  assert.equal(keys.length, 1)
  // 曾经是 qling:exec:qling:exec:...
  assert.ok(!keys[0].startsWith('qling:exec:qling:exec:'), '前缀被加了两次：' + keys[0])
})

test('回执存储：不同租户的同名提议互不覆盖', async () => {
  const client = memoryClient()
  const store = createRedisExecutionStore(client)
  const digest = 'a'.repeat(64)
  await store.set(executionKey('t1', 'p1', digest), { tenantId: 't1' })
  await store.set(executionKey('t2', 'p1', digest), { tenantId: 't2' })
  // 覆盖的后果是 t1 回执读到 t2 的，进而认为 t1 已执行或未执行，两种都错
  assert.equal((await store.get(executionKey('t1', 'p1', digest))).tenantId, 't1')
  assert.equal((await store.get(executionKey('t2', 'p1', digest))).tenantId, 't2')
})

test('回执存储：同一提议不同审批摘要互不覆盖', async () => {
  // 重新审批会产生新摘要，不该复用上一次的回执
  const client = memoryClient()
  const store = createRedisExecutionStore(client)
  await store.set(executionKey('t1', 'p1', 'a'.repeat(64)), { round: 1 })
  await store.set(executionKey('t1', 'p1', 'b'.repeat(64)), { round: 2 })
  assert.equal((await store.get(executionKey('t1', 'p1', 'a'.repeat(64)))).round, 1)
  assert.equal((await store.get(executionKey('t1', 'p1', 'b'.repeat(64)))).round, 2)
})

test('回执存储：写入的键与读取的键是同一条', async () => {
  /**
   * 前缀重复本身不致命（两套键空间各自自洽），真正致命的是「写用一个键、读用另一个」。
   * 那意味着回执永远读不到，而读不到回执的含义是「还没执行」——
   * 同一单会被真的再写一次库存。这条用同一个 key 走一遍写读来锁住。
   */
  const client = memoryClient()
  const store = createRedisExecutionStore(client)
  const key = executionKey('t1', 'p1', 'c'.repeat(64))
  await store.set(key, { marker: 'written' })
  assert.equal([...client.mem.keys()].length, 1, '写入了多条键，说明写侧自己派生了一次')
  const back = await store.get(key)
  assert.deepEqual(back, { marker: 'written' })
})
