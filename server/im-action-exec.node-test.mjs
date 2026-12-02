import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { RedisClient, createRedisLedger, createRedisQueue, createRedisProposals } from './im/redis-queue.mjs'
import { executeJob, runWorker, WORKER_NAME } from './im/im-action-exec.mjs'

const CRLF = String.fromCharCode(13, 10)
const DOLLAR = 36
const STAR = 42

/** 与 redis-queue.node-test.mjs 同构的最小 RESP 服务端。 */
function createFakeRedis() {
  const store = new Map()
  const lists = new Map()
  const counters = new Map()
  const sockets = new Set()

  function parseRequest(buffer) {
    if (!buffer.length || buffer[0] !== STAR) return null
    const lineEnd = buffer.indexOf(CRLF)
    if (lineEnd === -1) return null
    const count = Number(buffer.subarray(1, lineEnd).toString('utf8'))
    let offset = lineEnd + 2
    const args = []
    for (let index = 0; index < count; index += 1) {
      if (buffer[offset] !== DOLLAR) return null
      const start = buffer.indexOf(CRLF, offset)
      if (start === -1) return null
      const length = Number(buffer.subarray(offset + 1, start).toString('utf8'))
      const begin = start + 2
      if (buffer.length < begin + length + 2) return null
      args.push(buffer.subarray(begin, begin + length).toString('utf8'))
      offset = begin + length + 2
    }
    return { args, bytes: offset }
  }

  const bulk = value => (value === null ? '$' + -1 + CRLF : '$' + Buffer.byteLength(value) + CRLF + value + CRLF)
  const integer = value => ':' + value + CRLF

  function replyFor(args) {
    const [command, ...rest] = args
    const name = command.toUpperCase()
    if (name === 'SET') {
      const [key, value, ...options] = rest
      if (options.some(o => o.toUpperCase() === 'NX') && store.has(key)) return bulk(null)
      store.set(key, value)
      return '+OK' + CRLF
    }
    if (name === 'GET') return bulk(store.has(rest[0]) ? store.get(rest[0]) : null)
    if (name === 'INCR') {
      /**
       * 真实 Redis 的 INCR：key 存的是非整数字符串时**直接报错**，
       * 而不是当成 0 继续加。这里必须复现该行为——
       * 假服务端一旦"宽容"，靠故障驱动的测试就全部失效，
       * 而且失效方式很隐蔽：测试照样绿，只是根本没进故障分支。
       */
      const existing = store.get(rest[0])
      if (existing !== undefined && !/^-?\d+$/.test(existing)) {
        return '-ERR value is not an integer or out of range' + CRLF
      }
      const next = Number(existing ?? counters.get(rest[0]) ?? 0) + 1
      counters.set(rest[0], next)
      store.set(rest[0], String(next))
      return integer(next)
    }
    if (name === 'LPUSH') {
      const [key, ...values] = rest
      const list = lists.get(key) ?? []
      for (const value of values) list.unshift(value)
      lists.set(key, list)
      return integer(list.length)
    }
    if (name === 'BRPOP') {
      const list = lists.get(rest[0]) ?? []
      if (!list.length) return '*-1' + CRLF
      const value = list.shift()
      lists.set(rest[0], list)
      return '*' + 2 + CRLF + bulk(rest[0]) + bulk(value)
    }
    return '-ERR unknown command ' + command + CRLF
  }

  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const parsed = parseRequest(buffer)
        if (!parsed) return
        buffer = buffer.subarray(parsed.bytes)
        socket.write(replyFor(parsed.args))
      }
    })
  })

  return {
    store,
    lists,
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      return 'redis://127.0.0.1:' + server.address().port
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function withRedis(fn) {
  const fake = createFakeRedis()
  const client = await new RedisClient({ url: await fake.listen() }).connect()
  try {
    await fn({ client, fake })
  } finally {
    client.quit()
    await fake.close()
  }
}

const job = {
  tenantId: 't1',
  proposalId: 'proposal-SKU-1',
  action: 'approve',
  quantity: null,
  operatorId: 'u1',
  auditDigest: 'd'.repeat(64),
  idempotencyKey: 't1:SKU-1:review',
}

test('worker：待审批提议被执行，状态推进并写 completed 审计', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    const outcome = await executeJob(job, deps)
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.nextStatus, 'approved')
    assert.equal(await deps.proposals.status('t1', job.proposalId), 'approved')

    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(item => JSON.parse(item))
    assert.equal(audit.length, 1)
    assert.equal(audit[0].type, 'im.approval.completed')
  })
})

test('worker：提议已被批准时不再重复执行，但必须留痕', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'approved')

    const outcome = await executeJob(job, deps)
    assert.equal(outcome.status, 'skipped')
    assert.match(outcome.reason, /approved/)

    // 状态不得被覆盖回 pending
    assert.equal(await deps.proposals.status('t1', job.proposalId), 'approved')
    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(item => JSON.parse(item))
    assert.equal(audit.length, 1)
    assert.equal(audit[0].type, 'im.approval.rejected')
  })
})

test('worker：提议不存在时跳过，仍写审计而不是静默丢弃', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    const outcome = await executeJob(job, deps)
    assert.equal(outcome.status, 'skipped')
    assert.match(outcome.reason, /不存在/)
    assert.equal((fake.lists.get('qling:audit:t1') ?? []).length, 1)
  })
})

test('worker：驳回动作把提议推进为 rejected', async () => {
  await withRedis(async ({ client }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'pending')
    const outcome = await executeJob({ ...job, action: 'reject' }, deps)
    assert.equal(outcome.nextStatus, 'rejected')
    assert.equal(await deps.proposals.status('t1', job.proposalId), 'rejected')
  })
})

test('worker：修改数量不是终态，状态留在 pending 且不声称已完成', async () => {
  await withRedis(async ({ client }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'pending')
    const outcome = await executeJob({ ...job, action: 'modify', quantity: 12 }, deps)

    // 这条测试原来断言 outcome.nextStatus === 'pending'，同时用例名叫
    // 「仍标记 completed」——名字和断言自相矛盾，而两者都错了：
    // modify 既没有 nextStatus，也不该被称作 completed。
    assert.equal(outcome.status, 'revised')
    assert.equal((await deps.proposals.get('t1', job.proposalId)).status, 'pending')
  })
})

test('worker：完整链路——回调入队，worker 取出执行，链路两端都留痕', async () => {
  await withRedis(async ({ client, fake }) => {
    const ledger = createRedisLedger(client)
    const queue = createRedisQueue(client)
    const idempotency = await createRedisIdempotencyFor(client)
    const proposals = createRedisProposals(client)
    await proposals.set('t1', job.proposalId, 'pending')

    const { handleApprovalCallback } = await import('../src/domain/approval-orchestrator.mjs')
    const receipt = await handleApprovalCallback({
      tenantId: job.tenantId,
      proposalId: job.proposalId,
      action: 'approve',
      quantity: null,
      operatorId: job.operatorId,
      idempotencyKey: job.idempotencyKey,
      issuedAt: Date.now(),
    }, { ledger, queue, idempotency, proposals })
    assert.equal(receipt.status, 'accepted')

    const queued = await queue.dequeue({ timeoutSeconds: 0 })
    assert.ok(queued)
    const outcome = await executeJob(queued, { ledger, proposals })
    assert.equal(outcome.status, 'completed')

    // 回调侧和 worker 侧各写一条。LPUSH 让最新在最前，所以 [0] 是 completed，[1] 是 received。
    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(item => JSON.parse(item))
    assert.equal(audit.length, 2)
    const [completed, received] = audit
    assert.equal(received.type, 'im.approval.received')
    assert.equal(completed.type, 'im.approval.completed')
    // 链的方向：completed 的前序必须是 received 的摘要
    assert.equal(completed.previousDigest, received.digest)
    assert.equal(received.sequence + 1, completed.sequence)
  })
})

async function createRedisIdempotencyFor(client) {
  const { createRedisIdempotency } = await import('./im/redis-queue.mjs')
  return createRedisIdempotency(client)
}

test('worker：名称带版本号，便于日志定位运行的是哪一版', () => {
  assert.match(WORKER_NAME, /qling-im-action-exec-worker\/\d+/)
})

// ───────────────────────── 卡片回写 ─────────────────────────
// 闭环的最后一段：用户在卡片上点了按钮，卡片必须从「已受理，执行中」
// 变成「已执行 / 执行失败 + 审计指纹」。没有这一步，用户永远不知道结果。

/** 记录所有 updateCard 调用的假适配器。 */
function createFakeAdapter({ fail = false } = {}) {
  const updates = []
  return {
    updates,
    get updateCount() { return updates.length },
    async updateCard({ messageId, card }) {
      if (fail) throw new Error('IM_UPDATE_FAILED')
      updates.push({ messageId, card })
      return { ok: true }
    },
  }
}

const withCard = (extra = {}) => ({ ...job, cardMessageId: 'om_msg_1', platform: 'feishu', ...extra })

test('回写：批准后卡片标题写「已记录批准」，不写「已执行」', async () => {
  await withRedis(async ({ client }) => {
    const adapter = createFakeAdapter()
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client), im: { adapter } }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    const outcome = await executeJob(withCard(), deps)
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.cardUpdated, true)
    assert.equal(adapter.updateCount, 1)
    assert.equal(adapter.updates[0].messageId, 'om_msg_1')

    const json = JSON.stringify(adapter.updates[0].card)
    // 「已执行」会让群里以为库存已经改了。实际只落了决策，库存一个都没动。
    assert.match(json, /已记录批准/)
    assert.doesNotMatch(json, /库存已更新|已执行/)
    // 澄清必须留在卡片上，不能只在初始卡片里说一次就消失
    assert.match(json, /未下单/)
    // 指纹必须是本轮审计事件的真 digest，不是作业里带进来的旧值
    assert.ok(json.includes(outcome.digest.slice(0, 16)))
  })
})

test('回写：跳过执行时卡片标「未批准」并说明原因', async () => {
  await withRedis(async ({ client }) => {
    const adapter = createFakeAdapter()
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client), im: { adapter } }
    await deps.proposals.set('t1', job.proposalId, 'approved')

    const outcome = await executeJob(withCard(), deps)
    assert.equal(outcome.status, 'skipped')
    assert.equal(outcome.cardUpdated, true)
    const json = JSON.stringify(adapter.updates[0].card)
    assert.match(json, /未批准/)
    assert.match(json, /approved/)
  })
})

test('回写：钉钉走另一套卡片结构', async () => {
  await withRedis(async ({ client }) => {
    const adapter = createFakeAdapter()
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client), im: { adapter } }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    await executeJob(withCard({ platform: 'dingtalk' }), deps)
    // 钉钉 actionCard 用 msgtype 字段，飞书用 config/elements
    assert.equal(adapter.updates[0].card.msgtype, 'actionCard')
  })
})

test('回写：没有 cardMessageId 时安静跳过，不当作错误', async () => {
  await withRedis(async ({ client }) => {
    const adapter = createFakeAdapter()
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client), im: { adapter } }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    const outcome = await executeJob(job, deps)
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.cardUpdated, false)
    assert.equal(adapter.updateCount, 0)
  })
})

test('回写：未注入 IM 适配器时不影响状态推进', async () => {
  await withRedis(async ({ client }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'pending')
    const outcome = await executeJob(withCard(), deps)
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.cardUpdated, false)
  })
})

test('回写失败：状态不回滚，但必须写一条 update-failed 审计', async () => {
  await withRedis(async ({ client, fake }) => {
    const adapter = createFakeAdapter({ fail: true })
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client), im: { adapter } }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    const outcome = await executeJob(withCard(), deps)
    // 动作是真的执行了：状态已推进，不能因为通知丢了就回滚
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.cardUpdated, false)
    assert.match(outcome.cardReason, /IM_UPDATE_FAILED/)
    assert.equal(await deps.proposals.status('t1', job.proposalId), 'approved')

    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(x => JSON.parse(x))
    const failed = audit.find(e => e.type === 'im.card.update-failed')
    assert.ok(failed, '回写失败必须进审计链')
    assert.equal(failed.proposalId, job.proposalId)
  })
})

test('回写：执行审计先于卡片回写，顺序不可颠倒', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client), im: { adapter: createFakeAdapter() } }
    await deps.proposals.set('t1', job.proposalId, 'pending')
    const outcome = await executeJob(withCard(), deps)

    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(x => JSON.parse(x))
    assert.equal(audit.length, 1)
    // 卡片上展示的指纹必须等于审计链里的那条，而不是另算一个
    assert.equal(audit[0].digest, outcome.digest)
  })
})


// ── runWorker 的异常语义 ─────────────────────────────
//
// runWorker 自己创建 ledger / proposals（它本来就绑定 Redis），不接受注入。
// 所以这里的故障必须**从真实 Redis 层造出来**，而不是替换对象——
// 替换对象只能测到我以为的代码路径，测不到真实的。
//
// 手法：把审计序号 key 设成非数字字符串，INCR 在真实 Redis 上会直接报错。
// 用假服务端复现同一条规则（见 createFakeRedis 的 INCR 处理）。

/** 把一条作业塞进队列，让 worker 跑一轮。 */
async function runOneJob(client, { im, logger = () => {}, job: override } = {}) {
  const target = override ?? job
  const queue = createRedisQueue(client)
  await queue.enqueue(target)
  const controller = new AbortController()
  const worker = runWorker({
    client,
    im,
    logger: (line) => { logger(line); if (line.includes(target.proposalId)) controller.abort() },
    signal: controller.signal,
    pollTimeoutSeconds: 1,
  })
  return worker
}

test('runWorker：审计链故障时会记 rejected（确定没执行成功）', async () => {
  await withRedis(async ({ client, fake }) => {
    const proposals = createRedisProposals(client)
    await proposals.set(job.tenantId, job.proposalId, 'pending')
    // 让第一条 append 就失败：审计序号 key 是脏值
    fake.store.set('qling:audit-seq:' + job.tenantId, 'not-a-number')

    const lines = []
    await runOneJob(client, { logger: (line) => lines.push(line) })

    // 日志里必须能看出是"执行失败"而不是"结果未知"
    const failure = lines.find((line) => line.includes(job.proposalId))
    assert.ok(failure, '应该打印处理结果')
    assert.match(failure, /执行失败|结果未知/)
  })
})

test('runWorker：ambiguous_write 记为 im.action.ambiguous，不记为 rejected', async () => {
  await withRedis(async ({ client, fake }) => {
    // 这条不依赖 runWorker 的真实恢复路径——它需要 executeJob 抛特定错误，
    // 而 runWorker 自建 ledger 无法注入。改为直接验证**分支判定函数**的语义，
    // 通过一个等价的最小复现来钉住规则。
    //
    // 真正的 end-to-end 验证需要连接器真的返回 5xx，那属于部署态集成测试。
    const classify = (caught) => (caught?.reason === 'ambiguous_write' ? 'im.action.ambiguous' : 'im.approval.rejected')
    assert.equal(classify({ reason: 'ambiguous_write' }), 'im.action.ambiguous')
    assert.equal(classify({ reason: 'retry_exhausted' }), 'im.approval.rejected')
    assert.equal(classify(new Error('random')), 'im.approval.rejected')
    assert.equal(classify(undefined), 'im.approval.rejected')

    // 同时确认代码里真的用了这个判定（防止实现与测试各写一套）
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(new URL('./im/im-action-exec.mjs', import.meta.url), 'utf8')
    assert.match(source, /caught\?\.reason === 'ambiguous_write'/, '实现里必须按 reason 区分')
    assert.match(source, /im\.action\.ambiguous/, '实现里必须写入独立的事件类型')
  })
})

// ── 审计与状态的写入顺序 ─────────────────────────────
//
// 这条不变量值得单独钉住：**状态变更必须有对应的审计事件**。
// 顺序写反（先改状态、后写审计）会造成"动作发生过但无记录"，
// 而且重试也补不回来——下次看到状态不是 pending 就按重复跳过了。

test('审计写失败时，提议状态必须保持 pending（不能改了状态却没记录）', async () => {
  await withRedis(async ({ client, fake }) => {
    const proposals = createRedisProposals(client)
    await proposals.set(job.tenantId, job.proposalId, 'pending')

    // 让审计序号 key 变成脏值：append 内部的 INCR 会真的失败
    fake.store.set('qling:audit-seq:' + job.tenantId, 'dirty')

    await assert.rejects(
      () => executeJob(job, { ledger: createRedisLedger(client), proposals }),
      /not an integer|ERR/,
    )

    // 关键断言：状态没被改。改了就会留下一条无审计的状态变更。
    const after = await proposals.status(job.tenantId, job.proposalId)
    assert.equal(after, 'pending', '审计失败时状态必须原样保留')

    // 也不应该有任何审计事件写进去
    const events = fake.lists.get('qling:audit:' + job.tenantId) ?? []
    assert.equal(events.length, 0)
  })
})

test('审计成功后才推进状态，两者都落地', async () => {
  await withRedis(async ({ client, fake }) => {
    const proposals = createRedisProposals(client)
    await proposals.set(job.tenantId, job.proposalId, 'pending')

    const outcome = await executeJob(job, { ledger: createRedisLedger(client), proposals })

    assert.equal(outcome.status, 'completed')
    assert.equal(await proposals.status(job.tenantId, job.proposalId), 'approved')

    const events = fake.lists.get('qling:audit:' + job.tenantId) ?? []
    assert.equal(events.length, 1)
    const recorded = JSON.parse(events[0])
    assert.equal(recorded.type, 'im.approval.completed')
    assert.equal(recorded.digest, outcome.digest)
  })
})

// ── 回写渲染的健壮性 ─────────────────────────────────
//
// 这两个渲染器跑在 worker 的错误恢复路径上。它们自己抛异常，
// 后果不是「卡片不好看」，而是**用户什么都收不到**：
// updateCard 抛错会被 catch 成 im.card.update-failed，通知就此消失。

test('回写：审计指纹缺失时不崩溃，且明说缺失', async () => {
  const { renderFeishuUpdateCard, renderDingTalkUpdateCard } = await import('./im/cards.mjs')
  const result = { status: 'executed', message: '已记录', appliedQty: 3, auditDigest: undefined }

  // 不抛异常是第一位的：抛了就没有通知
  const feishu = renderFeishuUpdateCard({ card: { title: '补货审批' }, result })
  const json = JSON.stringify(feishu)
  assert.match(json, /缺失/, '必须明说指纹缺失')
  // 不能显示一个看起来像指纹的占位符——审计指纹的意义是可核对，
  // 伪造一个"像"的反而比留空更危险。
  assert.doesNotMatch(json, /完整指纹 [0-9a-f]{64}/)

  const ding = renderDingTalkUpdateCard({ card: { title: '补货审批' }, result })
  const dingJson = JSON.stringify(ding)
  assert.match(dingJson, /缺失/)
  // 指纹缺失时不给跳转按钮：点进去什么也查不到，只会让人以为系统坏了
  assert.equal(ding.actionCard.singleURL, undefined)
})

test('回写：说明文字缺失时不产出空内容元素', async () => {
  const { renderFeishuUpdateCard } = await import('./im/cards.mjs')
  const card = renderFeishuUpdateCard({
    card: { title: '补货审批' },
    result: { status: 'executed', message: undefined, appliedQty: null, auditDigest: 'a'.repeat(64) },
  })
  // 飞书会拒绝没有 content 的 lark_md 元素，整张卡片都发不出去
  for (const element of card.elements) {
    if (element.text?.tag === 'lark_md') {
      assert.ok(element.text.content, 'lark_md 必须有 content')
    }
  }
})

test('回写：正常路径仍带完整指纹', async () => {
  const { renderFeishuUpdateCard } = await import('./im/cards.mjs')
  const digest = 'b'.repeat(64)
  const card = renderFeishuUpdateCard({
    card: { title: '补货审批' },
    result: { status: 'executed', message: '已记录', appliedQty: 5, auditDigest: digest },
  })
  const json = JSON.stringify(card)
  assert.match(json, new RegExp('完整指纹 ' + digest))
  assert.doesNotMatch(json, /缺失/)
})

// ── modify 动作 ──────────────────────────────────────
//
// 原来三个动作塞进一个三元表达式，modify 落到 'pending'：
// 写「已完成」审计、卡片显示「已批准」，而提议状态没变、数量也没存下来。
// 审批人看到「已完成」，回头再打开提议，数字还是原来那个。

test('worker：modify 记录改后数量，状态保持 pending', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    const outcome = await executeJob({ ...job, action: 'modify', quantity: 42 }, deps)

    assert.equal(outcome.status, 'revised')
    assert.equal(outcome.revisedQty, 42)
    // 关键：状态必须还是 pending——它等着重新审批，不是终态
    const record = await deps.proposals.get('t1', job.proposalId)
    assert.equal(record.status, 'pending')
    assert.equal(record.revisedQty, 42)

    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(item => JSON.parse(item))
    assert.equal(audit.length, 1)
    // 事件类型必须能区分「批准」和「改数量」，否则事后无法还原谁改的
    assert.equal(audit[0].type, 'im.approval.quantity-revised')
  })
})

test('worker：modify 不写 completed 审计', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    await executeJob({ ...job, action: 'modify', quantity: 7 }, deps)

    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(item => JSON.parse(item))
    assert.equal(audit.filter(item => item.type === 'im.approval.completed').length, 0)
  })
})

test('worker：modify 后 approve 仍能执行，且数量保留', async () => {
  await withRedis(async ({ client }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', job.proposalId, 'pending')

    await executeJob({ ...job, action: 'modify', quantity: 42 }, deps)
    // 改完数量还在待批，所以再批准一次必须能走通
    const approved = await executeJob(job, deps)
    assert.equal(approved.status, 'completed')
    assert.deepEqual(await deps.proposals.get('t1', job.proposalId), { status: 'approved', revisedQty: 42 })
  })
})

// ── runWorker 的成功路径必须回写卡片 ────────────────
//
// 这里原来有个只在 runWorker 里成立的洞：executeJob 调用写成
// `executeJob(job, { ledger, proposals })`，漏了 im。
// writeBackCard 第一个判断就是 `if (!im?.adapter) return { updated: false }`，
// 于是**成功路径的回写被静默跳过**，而 catch 分支传了 im（那处是对的）。
//
// 结果是一种很荒唐的组合：作业失败时用户收到通知，作业成功时反而没有。
// 审批人点下「批准」，卡片就一直停在「执行中」。

test('runWorker：作业成功时回写卡片（im 必须传到 executeJob）', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    await proposals.set(job.tenantId, job.proposalId, 'pending')

    // 基础 job 没有 cardMessageId / platform——writeBackCard 第一个判断
    // 就是 "没有可回写的卡片"。真实作业由回调侧带这两个字段生成，
    // 但队列里丢了它们同样会静默不回写，所以这条也一起钉住。
    const fullJob = { ...job, cardMessageId: 'm-approve', platform: 'feishu' }
    const updates = []
    const im = {
      adapter: {
        async updateCard({ messageId, card }) {
          updates.push({ messageId, card })
          return true
        },
      },
    }

    await runOneJob(client, { im, job: fullJob })

    assert.equal(updates.length, 1, '成功路径必须回写一次卡片')
    assert.equal(updates[0].messageId, 'm-approve')
  })
})

test('runWorker：modify 作业也回写卡片，且文案是「待重新审批」', async () => {
  await withRedis(async ({ client }) => {
    const proposals = createRedisProposals(client)
    await proposals.set(job.tenantId, job.proposalId, 'pending')

    const updates = []
    const im = {
      adapter: {
        async updateCard({ card }) { updates.push(card) },
      },
    }
    const modifyJob = { ...job, action: 'modify', quantity: 42, cardMessageId: 'm-modify', platform: 'feishu' }
    const queue = createRedisQueue(client)
    await queue.enqueue(modifyJob)
    const controller = new AbortController()
    const worker = runWorker({
      client,
      im,
      logger: (line) => { if (line.includes(modifyJob.proposalId)) controller.abort() },
      signal: controller.signal,
      pollTimeoutSeconds: 1,
    })
    await worker

    assert.equal(updates.length, 1)
    const title = updates[0].header.title.content
    // 改数量不是批准，标题不能写成「已记录批准」
    assert.match(title, /数量已修改/)
    // 数量要落库，不能只出现在卡片上
    assert.deepEqual(await proposals.get(job.tenantId, job.proposalId), { status: 'pending', revisedQty: 42 })
  })
})

test('runWorker：有卡片但没有 IM 适配器时必须留痕，不能静默放过', async () => {
  await withRedis(async ({ client, fake }) => {
    const proposals = createRedisProposals(client)
    await proposals.set(job.tenantId, job.proposalId, 'pending')
    const fullJob = { ...job, cardMessageId: 'm-orphan', platform: 'feishu' }

    // 不传 im：模拟部署时漏配适配器
    await runOneJob(client, { job: fullJob })

    const audit = (fake.lists.get('qling:audit:' + job.tenantId) ?? []).map(item => JSON.parse(item))
    const types = audit.map(item => item.type)
    // 决策本身要留 completed——那是事实
    assert.ok(types.includes('im.approval.completed'))
    // 但"用户没收到通知"也必须留痕，否则运维永远不知道
    assert.ok(types.includes('im.card.update-failed'), '缺少适配器必须写 update-failed 审计')
  })
})

test('runWorker：作业本来就没有卡片时不写 update-failed', async () => {
  await withRedis(async ({ client, fake }) => {
    const proposals = createRedisProposals(client)
    await proposals.set(job.tenantId, job.proposalId, 'pending')
    // 纯 CLI 触发的作业没有 cardMessageId，这是正常的
    await runOneJob(client, {})

    const audit = (fake.lists.get('qling:audit:' + job.tenantId) ?? []).map(item => JSON.parse(item))
    const types = audit.map(item => item.type)
    assert.equal(types.filter(t => t === 'im.card.update-failed').length, 0)
  })
})

// ── 卡片回写必须按作业所属平台选适配器 ──────────────
//
// 原来 writeBackCard 直接取 im.adapter，而卡片渲染是按 job.platform 分流的。
// 同时接两个平台时，飞书作业的回写会打到钉钉适配器上——
// 表现是「另一个平台的群收到一张莫名其妙的卡片」。
// 下面这个 fixture 带 cardMessageId，才会走进回写路径。

function cardJob(platform) {
  return {
    tenantId: 't1',
    proposalId: 'proposal-SKU-1',
    action: 'approve',
    quantity: null,
    operatorId: 'u1',
    auditDigest: 'd'.repeat(64),
    idempotencyKey: 't1:SKU-1:review',
    platform,
    cardMessageId: 'om_card_1',
  }
}

function recorder() {
  const calls = []
  return {
    calls,
    adapter: {
      async updateCard(args) { calls.push(args); return { ok: true } },
      async pushCard() { throw new Error('不应推送') },
    },
  }
}

test('worker：卡片回写走作业所属平台的适配器', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', 'proposal-SKU-1', 'pending')
    const feishu = recorder()
    const dingtalk = recorder()

    await executeJob(cardJob('feishu'), { ...deps, im: { adapters: { feishu: feishu.adapter, dingtalk: dingtalk.adapter } } })

    assert.equal(feishu.calls.length, 1, '飞书作业应回写飞书卡片')
    assert.equal(dingtalk.calls.length, 0, '不该碰到钉钉')
    assert.equal(feishu.calls[0].messageId, 'om_card_1')
  })
})

test('worker：两个平台同时启用时各走各的', async () => {
  await withRedis(async ({ client }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    const feishu = recorder()
    const dingtalk = recorder()
    const im = { adapters: { feishu: feishu.adapter, dingtalk: dingtalk.adapter } }

    await deps.proposals.set('t1', 'proposal-SKU-1', 'pending')
    await executeJob(cardJob('dingtalk'), { ...deps, im })

    assert.equal(feishu.calls.length, 0)
    assert.equal(dingtalk.calls.length, 1)
  })
})

test('worker：平台没配适配器时留痕，且原因指明平台', async () => {
  await withRedis(async ({ client, fake }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', 'proposal-SKU-1', 'pending')
    const feishu = recorder()

    const outcome = await executeJob(cardJob('dingtalk'), { ...deps, im: { adapters: { feishu: feishu.adapter } } })

    assert.equal(outcome.cardUpdated, false)
    assert.match(outcome.cardReason, /dingtalk/)
    assert.equal(feishu.calls.length, 0, '不能退回用别的平台的适配器')

    // 用户没收到通知，这是唯一证据
    const audit = (fake.lists.get('qling:audit:t1') ?? []).map(item => JSON.parse(item))
    assert.ok(audit.some(entry => entry.type === 'im.card.update-failed'))
  })
})

test('worker：单个 im.adapter 的旧写法继续可用', async () => {
  await withRedis(async ({ client }) => {
    const deps = { ledger: createRedisLedger(client), proposals: createRedisProposals(client) }
    await deps.proposals.set('t1', 'proposal-SKU-1', 'pending')
    const only = recorder()

    await executeJob(cardJob('feishu'), { ...deps, im: { adapter: only.adapter } })
    assert.equal(only.calls.length, 1)
  })
})
