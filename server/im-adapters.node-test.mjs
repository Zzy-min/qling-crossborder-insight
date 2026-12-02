import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, createHmac } from 'node:crypto'
import {
  SignatureError,
  buildIdempotencyKey,
  normalizeAction,
  safeEqual,
  sha256Hex,
  verifyDingTalkSignature,
  verifyFeishuSignature,
} from './im/contract.mjs'
import { renderDingTalkCard, renderFeishuCard, renderFeishuUpdateCard } from './im/cards.mjs'
import { assertTransportShape, createDingTalkAdapter, createFeishuAdapter } from './im/adapters.mjs'
import { buildApprovalCard, CALLBACK_BUDGET_MS } from '../src/domain/approval-orchestrator.mjs'

const digest = (seed) => createHash('sha256').update(seed).digest('hex')

/** 内存编排依赖：与生产同构（连续哈希链、原子 claim）。 */
function makeDeps() {
  const events = []
  const digests = new Map()
  const receipts = new Map()
  const claimed = new Set()
  const jobs = []
  const ledger = {
    events,
    async lastDigest(tenantId) { return digests.get(tenantId) ?? 'genesis' },
    async append(event) {
      const previousDigest = digests.get(event.tenantId) ?? 'genesis'
      const sequence = events.filter((item) => item.tenantId === event.tenantId).length + 1
      const recordedAt = new Date().toISOString()
      const body = { ...event, sequence, previousDigest, recordedAt }
      const d = sha256Hex(JSON.stringify(body))
      events.push({ ...body, digest: d })
      digests.set(event.tenantId, d)
      return { ...body, digest: d }
    },
  }
  const idempotency = {
    async get(t, k) { return receipts.get(`${t}::${k}`) ?? null },
    async put(t, k, r) { receipts.set(`${t}::${k}`, r) },
    async claim(t, k) {
      const key = `${t}::${k}`
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    },
    // 真实实现里 claim 建的是最长 24 小时的锁，中途失败必须显式释放。
    // 夹具漏掉这个方法，会让「锁泄漏」在测试里完全看不见。
    async release(t, k) { claimed.delete(`${t}::${k}`) },
  }
  const queue = { jobs, async enqueue(job) { jobs.push(job) } }
  const proposals = { async status() { return 'pending' } }
  return { ledger, idempotency, queue, proposals, events, jobs }
}

function feishuSignedBody(encryptKey, payload) {
  const timestamp = String(Date.now())
  const nonce = 'nonce-1'
  const body = JSON.stringify(payload)
  const signature = createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${body}`).digest('hex')
  return { body, headers: { 'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce, 'x-lark-signature': signature } }
}

function dingTalkSignedPayload(appSecret, payload) {
  // 允许调用方指定平台时间戳；写死 Date.now() 会让「时钟偏差」类测试永远测不到东西。
  const timestamp = String(payload?.timestamp ?? Date.now())
  const sign = createHmac('sha256', appSecret).update(`${timestamp}\n`).digest('base64')
  return { body: JSON.stringify({ ...payload, timestamp, sign }) }
}

const sampleCard = buildApprovalCard({
  skuId: 'SKU-1',
  onHandQty: 20,
  inboundQty: 5,
  daysOfSupply: 3.5,
  suggestedOrderQty: 710,
  estimatedCapitalNeed: 8520,
  unitContributionMarginRate: 0.42,
  circuitBreakerTriggered: false,
  circuitBreakerReasons: [],
})

// ── 验签 ───────────────────────────────────────────────

test('飞书验签：签名正确通过，错误签名被拒', () => {
  const encryptKey = 'enc-key'
  const timestamp = '1700000000'
  const nonce = 'n1'
  const body = '{"a":1}'
  const signature = createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${body}`).digest('hex')
  assert.equal(verifyFeishuSignature({ timestamp, nonce, body, encryptKey, signature }), true)
  assert.throws(
    () => verifyFeishuSignature({ timestamp, nonce, body, encryptKey, signature: 'deadbeef' }),
    (error) => error instanceof SignatureError,
  )
})

test('飞书验签：body 被篡改会导致签名不匹配', () => {
  const encryptKey = 'enc-key'
  const timestamp = '1700000000'
  const nonce = 'n1'
  const original = '{"a":1}'
  const signature = createHash('sha256').update(`${timestamp}${nonce}${encryptKey}${original}`).digest('hex')
  assert.throws(
    () => verifyFeishuSignature({ timestamp, nonce, body: '{"a":2}', encryptKey, signature }),
    (error) => error instanceof SignatureError,
  )
})

test('飞书验签：缺少 encrypt key 时拒绝而不是跳过校验', () => {
  assert.throws(() => verifyFeishuSignature({ timestamp: '1', nonce: 'n', body: '{}', encryptKey: '', signature: 'x' }), SignatureError)
})

test('钉钉验签：HMAC 正确通过，错误签名被拒', () => {
  const appSecret = 'secret'
  const timestamp = '1700000000'
  const sign = createHmac('sha256', appSecret).update(`${timestamp}\n`).digest('base64')
  assert.equal(verifyDingTalkSignature({ timestamp, sign, appSecret }), true)
  assert.throws(() => verifyDingTalkSignature({ timestamp, sign: 'bogus', appSecret }), SignatureError)
})

test('常量时间比较对不同长度输入返回 false 而不是抛错', () => {
  assert.equal(safeEqual('abc', 'abcd'), false)
  assert.equal(safeEqual('abc', 'abc'), true)
  assert.equal(safeEqual(undefined, 'x'), false)
})

// ── 幂等键与动作归一 ────────────────────────────────────

test('幂等键包含租户/提议/操作人/动作，不同人各自留痕', () => {
  const base = { tenantId: 't1', proposalId: 'p1', action: 'approve' }
  assert.notEqual(
    buildIdempotencyKey({ ...base, operatorId: 'alice' }),
    buildIdempotencyKey({ ...base, operatorId: 'bob' }),
  )
  assert.equal(
    buildIdempotencyKey({ ...base, operatorId: 'alice' }),
    buildIdempotencyKey({ ...base, operatorId: 'alice' }),
  )
})

test('动作名归一支持英文、下划线与中文', () => {
  assert.equal(normalizeAction('approve'), 'approve')
  assert.equal(normalizeAction('approve_execute'), 'approve')
  assert.equal(normalizeAction('批准执行'), 'approve')
  assert.equal(normalizeAction('修改数量'), 'modify')
  assert.equal(normalizeAction('驳回'), 'reject')
  assert.equal(normalizeAction('delete_everything'), null)
  assert.equal(normalizeAction(undefined), null)
})

// ── 卡片渲染 ───────────────────────────────────────────

test('飞书卡片：三个动作齐全，value 携带 proposalId 与 actionKey', () => {
  const card = renderFeishuCard(sampleCard, { proposalId: 'prop-1', tenantId: 't1' })
  const actions = card.elements.find((e) => e.tag === 'action')
  assert.equal(actions.actions.length, 3)
  assert.deepEqual(actions.actions.map((a) => a.value.actionKey), ['approve', 'modify', 'reject'])
  assert.ok(actions.actions.every((a) => a.value.proposalId === 'prop-1'))
})

test('飞书卡片：熔断时用红色标题且显式警告', () => {
  const breaker = buildApprovalCard({
    skuId: 'SKU-2', onHandQty: 1, inboundQty: 0, daysOfSupply: 0.2,
    suggestedOrderQty: 710, estimatedCapitalNeed: 99999, unitContributionMarginRate: -0.1,
    circuitBreakerTriggered: true, circuitBreakerReasons: ['预计资金占用超过红线'],
  })
  const card = renderFeishuCard(breaker, { proposalId: 'p', tenantId: 't' })
  assert.equal(card.header.template, 'red')
  assert.ok(card.elements.some((e) => e.text?.content?.includes('已熔断')))
})

test('飞书卡片：字段值原样来自模型，不做二次运算', () => {
  const card = renderFeishuCard(sampleCard, { proposalId: 'p', tenantId: 't' })
  const content = card.elements[0].text.content
  assert.ok(content.includes('710'), '建议补货量应原样呈现')
  assert.ok(content.includes('8520.00'), '资金占用应原样呈现')
})

test('钉钉卡片：最多三个按钮，且带完整跳转参数', () => {
  const card = renderDingTalkCard(sampleCard, { proposalId: 'prop-9', tenantId: 't1' })
  assert.equal(card.msgtype, 'actionCard')
  assert.equal(card.actionCard.btns.length, 3)
  assert.ok(card.actionCard.btns[0].actionURL.includes('proposalId=prop-9'))
  assert.ok(card.actionCard.btns[0].actionURL.includes('actionKey=approve'))
})

test('回写卡片必须带审计指纹，否则无法验证改动来源', () => {
  const auditDigest = digest('run-1')
  const card = renderFeishuUpdateCard({
    card: sampleCard,
    result: { status: 'executed', message: '已应用', appliedQty: 710, auditDigest },
  })
  const json = JSON.stringify(card)
  assert.ok(json.includes(auditDigest), '完整指纹必须在卡片内')
  assert.equal(card.header.template, 'green')
})

// ── 飞书适配器 ─────────────────────────────────────────

test('飞书：合法回调被受理并写入审计、投递队列', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve' } },
  })
  const result = await adapter.handleInbound({ ...signed, tenantId: 't1' })
  assert.equal(result.receipt.status, 'accepted')
  assert.equal(deps.events.length, 1)
  assert.equal(deps.jobs.length, 1)
  assert.equal(deps.jobs[0].action, 'approve')
})

test('飞书：签名错误的回调不落审计、不入队', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', { operator: { open_id: 'ou_1' }, action: { value: { proposalId: 'p', actionKey: 'approve' } } })
  signed.headers['x-lark-signature'] = '0'.repeat(64)
  await assert.rejects(() => adapter.handleInbound({ ...signed, tenantId: 't1' }), SignatureError)
  assert.equal(deps.events.length, 0)
  assert.equal(deps.jobs.length, 0)
})

test('飞书：重复点击只产生一条审计与一次入队', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const payload = {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve' } },
  }
  const first = await adapter.handleInbound({ ...feishuSignedBody('enc-key', payload), tenantId: 't1' })
  const second = await adapter.handleInbound({ ...feishuSignedBody('enc-key', payload), tenantId: 't1' })
  assert.equal(first.receipt.status, 'accepted')
  assert.equal(second.receipt.status, 'duplicate')
  assert.equal(deps.events.length, 1, '重复点击不得产生第二条审计')
  assert.equal(deps.jobs.length, 1, '重复点击不得重复入队')
})

test('飞书：未签名的未知动作被拒绝', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    action: { value: { proposalId: 'p', actionKey: 'nuke_database' } },
  })
  await assert.rejects(() => adapter.handleInbound({ ...signed, tenantId: 't1' }), SignatureError)
  assert.equal(deps.events.length, 0)
})

test('飞书：回调耗时必须低于 1.5 秒红线', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve' } },
  })
  const result = await adapter.handleInbound({ ...signed, tenantId: 't1' })
  assert.ok(result.elapsedMs < CALLBACK_BUDGET_MS, `耗时 ${result.elapsedMs}ms 超出 ${CALLBACK_BUDGET_MS}ms`)
})

test('飞书：超预算时触发告警回调而不是静默变慢', async () => {
  const deps = makeDeps()
  const alerts = []
  let tick = 0
  const adapter = createFeishuAdapter({
    deps,
    encryptKey: 'enc-key',
    budgetMs: 1,
    now: () => { tick += 100; return tick },
    onBudgetExceeded: (entry) => alerts.push(entry),
  })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve' } },
  })
  await adapter.handleInbound({ ...signed, tenantId: 't1' })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].platform, 'feishu')
})

// ── 钉钉适配器 ─────────────────────────────────────────

test('钉钉：合法回调被受理，返回 status ok（否则会被重推）', async () => {
  const deps = makeDeps()
  const adapter = createDingTalkAdapter({ deps, appSecret: 'secret' })
  const signed = dingTalkSignedPayload('secret', {
    operatorId: 'u1', proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve', quantity: null,
  })
  const result = await adapter.handleInbound({ ...signed, tenantId: 't1' })
  assert.equal(result.body.status, 'ok')
  assert.equal(result.receipt.status, 'accepted')
  assert.equal(deps.events.length, 1)
})

test('钉钉：重复点击同样被幂等收敛', async () => {
  const deps = makeDeps()
  const adapter = createDingTalkAdapter({ deps, appSecret: 'secret' })
  const payload = { operatorId: 'u1', proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve' }
  await adapter.handleInbound({ ...dingTalkSignedPayload('secret', payload), tenantId: 't1' })
  const second = await adapter.handleInbound({ ...dingTalkSignedPayload('secret', payload), tenantId: 't1' })
  assert.equal(second.receipt.status, 'duplicate')
  assert.equal(deps.events.length, 1)
})

test('钉钉：错误签名被拒且不落审计', async () => {
  const deps = makeDeps()
  const adapter = createDingTalkAdapter({ deps, appSecret: 'secret' })
  const body = JSON.stringify({ timestamp: String(Date.now()), sign: 'bogus', operatorId: 'u1', proposalId: 'p', actionKey: 'approve' })
  await assert.rejects(() => adapter.handleInbound({ body, tenantId: 't1' }), SignatureError)
  assert.equal(deps.events.length, 0)
})

// ── 传输层形状 ─────────────────────────────────────────

test('传输实现缺方法时启动即失败，而不是运行时才炸', () => {
  assert.throws(() => assertTransportShape({}), /缺少方法/ )
  assert.throws(() => assertTransportShape({ send() {} }), /update/)
  assert.doesNotThrow(() => assertTransportShape({ send() {}, update() {} }))
})

test('未注入传输实现时推送给出明确错误', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'k' })
  await assert.rejects(() => adapter.pushCard({ chatId: 'c', card: sampleCard }), /缺少 IM 传输实现/)
})

// ── 端到端闭环 ─────────────────────────────────────────

test('端到端：飞书与钉钉同一提议重复点击，审计链连续且只执行一次', async () => {
  const deps = makeDeps()
  const feishu = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const dingtalk = createDingTalkAdapter({ deps, appSecret: 'secret' })

  const feishuPayload = {
    operator: { open_id: 'ou_1' }, event_time: Date.now(),
    action: { value: { proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve' } },
  }
  await feishu.handleInbound({ ...feishuSignedBody('enc-key', feishuPayload), tenantId: 't1' })
  // 同一人在钉钉上又点了一次同样的动作
  await dingtalk.handleInbound({
    ...dingTalkSignedPayload('secret', { operatorId: 'ou_1', proposalId: 'prop-1', tenantId: 't1', actionKey: 'approve' }),
    tenantId: 't1',
  })

  assert.equal(deps.events.length, 1, '跨平台重复点击必须收敛为一条审计')
  assert.equal(deps.jobs.length, 1, '只能执行一次')
  // 审计链连续性
  assert.equal(deps.events[0].previousDigest, 'genesis')
  assert.equal(deps.events[0].sequence, 1)
})


// ── 租户与提议标识必须明确 ───────────────────────────
//
// 两个适配器原来都有 `?? 'default'` 回落。看起来是"让流程更健壮"，
// 实际是把所有缺租户的回调全塞进同一个命名空间：
// 提议状态互相覆盖、审计链混在一起、幂等键跨租户相撞。
// 而且它不会报错——只在数据已经串了之后才被人发现。

test('飞书：缺少租户标识时拒绝，不回落 default', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { proposalId: 'prop-1', actionKey: 'approve' } },
  })
  await assert.rejects(() => adapter.handleInbound({ ...signed, tenantId: undefined }), /缺少租户标识/)
  // 拒绝就不能留下任何痕迹
  assert.equal(deps.events.length, 0)
  assert.equal(deps.jobs.length, 0)
})

test('飞书：缺少提议标识时拒绝', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { tenantId: 't1', actionKey: 'approve' } },
  })
  await assert.rejects(() => adapter.handleInbound({ ...signed, tenantId: 't1' }), /缺少提议标识/)
  assert.equal(deps.jobs.length, 0)
})

test('飞书：空字符串提议标识同样拒绝', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { proposalId: '', actionKey: 'approve' } },
  })
  // 空串会被拼成 "qling:proposal:t1:"，成为一个谁都能命中的假提议
  await assert.rejects(() => adapter.handleInbound({ ...signed, tenantId: 't1' }), /缺少提议标识/)
})

test('飞书：整改数量为非数字时，编排层拒绝且不进队列', async () => {
  const deps = makeDeps()
  const adapter = createFeishuAdapter({ deps, encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'ou_1' },
    event_time: Date.now(),
    action: { value: { proposalId: 'prop-1', actionKey: 'modify', quantity: 'abc' } },
  })
  const result = await adapter.handleInbound({ ...signed, tenantId: 't1' })
  assert.equal(result.receipt.status, 'rejected_invalid_quantity')
  assert.equal(deps.jobs.length, 0)
})

// ── 验签错误的分类 ──────────────────────────────────
//
// 原来「我方漏配密钥」和「对方签名不对」抛的是同一个 SignatureError，
// 调用方看两者一模一样。部署时漏配 encryptKey，所有回调都会被当成
// 伪造签名拒掉，而运维只看到一串「签名不匹配」，会往对方身上找原因。

test('验签错误：漏配 encryptKey 是配置问题，不是签名不匹配', () => {
  try {
    verifyFeishuSignature({ timestamp: '1', nonce: 'n', body: '{}', encryptKey: '', signature: 'abc' })
    assert.fail('应当抛错')
  } catch (error) {
    assert.ok(error instanceof SignatureError)
    // 这一条决定了运维该去改配置还是去查对方
    assert.equal(error.code, 'missing_config')
  }
})

test('验签错误：漏配钉钉加签密钥同样是配置问题', () => {
  try {
    verifyDingTalkSignature({ timestamp: '1', sign: 'abc', appSecret: '' })
    assert.fail('应当抛错')
  } catch (error) {
    assert.equal(error.code, 'missing_config')
  }
})

test('验签错误：签名对不上标为 signature_mismatch', () => {
  try {
    verifyFeishuSignature({ timestamp: '1', nonce: 'n', body: '{}', encryptKey: 'k', signature: 'deadbeef' })
    assert.fail('应当抛错')
  } catch (error) {
    assert.equal(error.code, 'signature_mismatch')
  }
  try {
    verifyDingTalkSignature({ timestamp: '1', sign: 'bogus', appSecret: 'secret' })
    assert.fail('应当抛错')
  } catch (error) {
    assert.equal(error.code, 'signature_mismatch')
  }
})

test('验签错误：回调字段缺失标为 malformed_callback', async () => {
  const feishu = createFeishuAdapter({ deps: makeDeps(), encryptKey: 'enc-key' })
  const signed = feishuSignedBody('enc-key', {
    event: { operator: { open_id: 'u1' }, action: { value: { actionKey: 'approve', proposalId: 'p1' } } },
  })
  // 故意不给 tenantId：这是回调本身不完整，不是签名问题
  await assert.rejects(
    () => feishu.handleInbound({ ...signed, tenantId: undefined }),
    (error) => error instanceof SignatureError && error.code === 'malformed_callback',
  )
})

// ── 传输层形状必须在构造时就校验 ────────────────────
//
// assertTransportShape 原来只在测试里被直接调用，生产路径一次都没用过。
// sendCard / updateCard 各自在运行时检查，于是漏配 update 时：
// 卡片能发出去，点完审批按钮却永远停在「执行中」——
// 错误在回写时才抛，还被 writeBackCard 的 catch 吞成一条审计。

test('构造飞书适配器：transport 缺 update 时立即报错', () => {
  assert.throws(
    () => createFeishuAdapter({ deps: makeDeps(), encryptKey: 'k', transport: { send() {} } }),
    /缺少方法：update/,
  )
})

test('构造钉钉适配器：transport 缺 send 时立即报错', () => {
  assert.throws(
    () => createDingTalkAdapter({ deps: makeDeps(), appSecret: 's', transport: { update() {} } }),
    /缺少方法：send/,
  )
})

test('构造适配器：完全不传 transport 时不报错（由调用方在发送时决定）', () => {
  // 不传 transport 是合法用法：有人只用 handleInbound，不发送卡片。
  assert.doesNotThrow(() => createFeishuAdapter({ deps: makeDeps(), encryptKey: 'k' }))
  assert.doesNotThrow(() => createDingTalkAdapter({ deps: makeDeps(), appSecret: 's' }))
})

// ── 平台时钟比本机快，不能把合法回调全判成过期 ──────
//
// 编排器的防重放窗口拿 issuedAt 与 now() 比较，而 issuedAt 来自平台时间戳。
// 两个独立时钟必然有偏差：实测平台快 2 分钟时，**所有合法回调**都被判
// rejected_expired，用户点一次审批，卡片一动不动。
//
// 修法是把平台时间跑到未来的部分按「就是现在」处理，极旧的仍然拒绝。

test('飞书：平台时间比本机快 2 分钟，回调仍被受理', async () => {
  const deps = makeDeps()
  const NOW = Date.now()
  const feishu = createFeishuAdapter({ deps, encryptKey: 'enc-key', now: () => NOW })
  const signed = feishuSignedBody('enc-key', {
    event_time: NOW + 120_000,
    operator: { open_id: 'u1' },
    action: { value: { actionKey: 'approve', proposalId: 'p1', tenantId: 't1' } },
  })
  const result = await feishu.handleInbound({ ...signed, tenantId: 't1' })
  assert.equal(result.receipt.status, 'accepted')
})

test('钉钉：平台时间比本机快 2 分钟，回调仍被受理', async () => {
  const deps = makeDeps()
  const NOW = Date.now()
  const dingtalk = createDingTalkAdapter({ deps, appSecret: 'secret', now: () => NOW })
  const signed = dingTalkSignedPayload('secret', {
    timestamp: NOW + 120_000,
    operatorId: 'u1',
    actionKey: 'approve',
    proposalId: 'p1',
    tenantId: 't1',
  })
  const result = await dingtalk.handleInbound({ ...signed, tenantId: 't1' })
  assert.equal(result.receipt.status, 'accepted')
})

test('极旧的消息仍然被拒不——防重放没有被削弱', async () => {
  const deps = makeDeps()
  const NOW = Date.now()
  const feishu = createFeishuAdapter({ deps, encryptKey: 'enc-key', now: () => NOW })
  const signed = feishuSignedBody('enc-key', {
    event_time: NOW - 10 * 60 * 1000,
    operator: { open_id: 'u1' },
    action: { value: { actionKey: 'approve', proposalId: 'p1', tenantId: 't1' } },
  })
  const result = await feishu.handleInbound({ ...signed, tenantId: 't1' })
  assert.equal(result.receipt.status, 'rejected_expired')
})

test('平台时间戳缺失时回落到本机时间，不倒填 NaN', async () => {
  const deps = makeDeps()
  const NOW = Date.now()
  const feishu = createFeishuAdapter({ deps, encryptKey: 'enc-key', now: () => NOW })
  const signed = feishuSignedBody('enc-key', {
    operator: { open_id: 'u1' },
    action: { value: { actionKey: 'approve', proposalId: 'p1', tenantId: 't1' } },
  })
  const result = await feishu.handleInbound({ ...signed, tenantId: 't1' })
  // NaN 会被编排器判成 expired，正常回落的应当受理
  assert.equal(result.receipt.status, 'accepted')
})
