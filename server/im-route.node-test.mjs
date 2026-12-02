import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApiServer } from './app.mjs'
import { SignatureError } from './im/contract.mjs'

/**
 * /api/im/:platform/callback 必须真的接在 HTTP 上。
 *
 * 上一轮建了 handleInboundRequest、建了 adapter，但 createApiServer 里没有路由，
 * index.mjs 里也没有装配 —— 整条 IM 审批链路在真实启动路径上是断开的。
 * 这一组测的是真实请求。
 */

async function start(options = {}) {
  const server = createApiServer({
    apiKey: 'provider-key',
    fetcher: async () => { throw new Error('SHOULD_NOT_CALL_UPSTREAM') },
    logger: () => {},
    ...options,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { base: 'http://127.0.0.1:' + server.address().port, server }
}

const post = (body, headers = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body,
})

test('未装配适配器时返回 404，而不是 200 空响应', async () => {
  const { base, server } = await start()
  try {
    const response = await fetch(base + '/api/im/feishu/callback', post('{}'))
    // 200 会让平台认为已送达，重推停止，审批永远卡住
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error, 'unknown_platform')
  } finally { server.close() }
})

test('未知平台返回 404', async () => {
  const { base, server } = await start()
  try {
    const response = await fetch(base + '/api/im/wechat/callback', post('{}'))
    assert.equal(response.status, 404)
  } finally { server.close() }
})

test('回调不走 Origin 检查：平台网关带上 Origin 也不能被 403', async () => {
  const seen = []
  const adapter = { async handleInbound(event) { seen.push(event); return { ok: true } } }
  const { base, server } = await start({ imAdapters: { feishu: adapter } })
  try {
    const response = await fetch(base + '/api/im/feishu/callback', post('{"a":1}', { origin: 'https://open.feishu.cn' }))
    assert.equal(response.status, 200, '落在 403 分支会让用户点审批直接失败')
    assert.equal(seen.length, 1)
  } finally { server.close() }
})

test('验签用原始串，不是重新序列化的结果', async () => {
  let received
  const adapter = { async handleInbound(event) { received = event; return { ok: true } } }
  const { base, server } = await start({ imAdapters: { feishu: adapter } })
  try {
    // 带空格与特定键序：JSON.parse → stringify 会把它抹平
    const raw = '{ "b" : 2,  "a": 1 }'
    await fetch(base + '/api/im/feishu/callback', post(raw))
    assert.equal(received.body, raw, '原始串被改写过，签名必然对不上')
  } finally { server.close() }
})

test('租户可以从请求头透传', async () => {
  let received
  const adapter = { async handleInbound(event) { received = event; return { ok: true } } }
  const { base, server } = await start({ imAdapters: { dingtalk: adapter } })
  try {
    await fetch(base + '/api/im/dingtalk/callback', post('{}', { 'x-qling-tenant': 'acme' }))
    assert.equal(received.tenantId, 'acme')
  } finally { server.close() }
})

test('验签失败 -> 401，且不回显原因', async () => {
  const adapter = {
    async handleInbound() { throw new SignatureError('bad sign', 'signature_mismatch') },
  }
  const { base, server } = await start({ imAdapters: { feishu: adapter } })
  try {
    const response = await fetch(base + '/api/im/feishu/callback', post('{}'))
    assert.equal(response.status, 401)
    const body = await response.json()
    assert.equal(body.error, 'invalid_signature')
    // 告诉攻击者「你签名错了」等于给一个校验预言机
    assert.equal(body.message, undefined)
  } finally { server.close() }
})

test('漏配密钥 -> 500，这是我方故障', async () => {
  const adapter = {
    async handleInbound() { throw new SignatureError('no key', 'missing_config') },
  }
  const { base, server } = await start({ imAdapters: { feishu: adapter } })
  try {
    const response = await fetch(base + '/api/im/feishu/callback', post('{}'))
    assert.equal(response.status, 500, '返回 401 会让运维去对方平台找原因')
    const body = await response.json()
    assert.equal(body.error, 'server_misconfigured')
    assert.match(body.message, /no key/, '5xx 要带原因供排查')
  } finally { server.close() }
})

test('GET 不走回调路由', async () => {
  const adapter = { async handleInbound() { throw new Error('不该被调用') } }
  const { base, server } = await start({ imAdapters: { feishu: adapter } })
  try {
    const response = await fetch(base + '/api/im/feishu/callback')
    assert.notEqual(response.status, 200)
  } finally { server.close() }
})
