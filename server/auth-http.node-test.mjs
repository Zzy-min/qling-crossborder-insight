import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApiServer } from './app.mjs'
import { issueToken } from './cloud/security/tokens.mjs'

/**
 * HTTP 层租户鉴权。
 *
 * 之前的服务端**只校验 Origin、不校验身份**：任何本机进程、任何把 Origin
 * 伪造成 localhost 的脚本，都能白嫖服务端持有的 BAILIAN_API_KEY。
 * Origin 挡的是浏览器跨域，不是调用者——把两者混为一谈就是"看起来有防护"。
 *
 * 这一组测的是真实请求路径：起真服务器、发真请求、看真状态码。
 */

const SECRET = 'http-test-secret-16-chars'
const ADMIN = 'admin-pass-at-least-16'

async function start(options = {}) {
  const server = createApiServer({
    apiKey: 'provider-key',
    // 用一个永远返回失败的 fetcher：鉴权应该在任何上游调用之前就拦下来。
    fetcher: async () => { throw new Error('FETCHER_SHOULD_NOT_BE_CALLED') },
    logger: () => {},
    ...options,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { base: 'http://127.0.0.1:' + server.address().port, server }
}

const json = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('未配置 tokenSecret 时保持旧行为，不要求令牌', async () => {
  const { base, server } = await start()
  try {
    const response = await fetch(base + '/api/explain-restock', json({ systemPrompt: 'x', payload: { skuId: 'S' } }))
    // 会打到上游（我们的 fetcher 抛错），关键是没有被 401 拦下
    assert.notEqual(response.status, 401)
  } finally { server.close() }
})

test('配置 tokenSecret 后，缺令牌一律 401', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    const response = await fetch(base + '/api/explain-restock', json({ systemPrompt: 'x', payload: { skuId: 'S' } }))
    assert.equal(response.status, 401)
    assert.equal((await response.json()).error, 'unauthorized')
  } finally { server.close() }
})

test('伪造签名被拒，且响应不说明是签名错还是令牌不存在', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    const token = issueToken({ tenantId: 'acme', secret: SECRET })
    const tampered = token.slice(0, -4) + 'AAAA'
    const response = await fetch(base + '/api/explain-restock', {
      ...json({ systemPrompt: 'x', payload: { skuId: 'S' } }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tampered },
    })
    assert.equal(response.status, 401)
    // 只有一种错误语义，不给攻击者做预言机
    assert.equal((await response.json()).error, 'unauthorized')
  } finally { server.close() }
})

test('过期令牌返回 token_expired，与无效令牌区分开', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    const token = issueToken({ tenantId: 'acme', secret: SECRET, ttlMs: 1, now: () => Date.now() - 10_000 })
    const response = await fetch(base + '/api/explain-restock', {
      ...json({ systemPrompt: 'x', payload: { skuId: 'S' } }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    })
    assert.equal(response.status, 401)
    assert.equal((await response.json()).error, 'token_expired')
  } finally { server.close() }
})

test('有效令牌放行，并在响应头回写租户与剩余额度', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    const token = issueToken({ tenantId: 'acme', secret: SECRET, dailyQuota: 5 })
    const response = await fetch(base + '/api/explain-restock', {
      ...json({ systemPrompt: 'x', payload: { skuId: 'S' } }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    })
    assert.notEqual(response.status, 401)
    assert.equal(response.headers.get('x-qling-tenant'), 'acme')
    assert.equal(response.headers.get('x-qling-quota-remaining'), '4')
  } finally { server.close() }
})

test('配额耗尽返回 429 且给出限额，不消耗上游额度', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    const token = issueToken({ tenantId: 'acme', secret: SECRET, dailyQuota: 2 })
    const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token }
    for (let index = 0; index < 2; index += 1) {
      const response = await fetch(base + '/api/explain-restock', { ...json({ systemPrompt: 'x', payload: { skuId: 'S' } }), headers })
      assert.notEqual(response.status, 429)
    }
    const blocked = await fetch(base + '/api/explain-restock', { ...json({ systemPrompt: 'x', payload: { skuId: 'S' } }), headers })
    assert.equal(blocked.status, 429)
    const body = await blocked.json()
    assert.equal(body.error, 'quota_exceeded')
    assert.equal(body.limit, 2)
  } finally { server.close() }
})

test('/health 与图片回读不要求令牌，否则探活和 <img src> 都会坏', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    assert.equal((await fetch(base + '/health')).status, 200)
    // 不存在的图片应当是 404，而不是 401——鉴权不该改变这个端点的语义
    assert.equal((await fetch(base + '/api/images/0123456789abcdef')).status, 404)
  } finally { server.close() }
})

test('未配置 adminSecret 时 /api/token 不存在，避免自己变成提权入口', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    const response = await fetch(base + '/api/token', json({ tenantId: 'acme' }))
    assert.equal(response.status, 404)
  } finally { server.close() }
})

test('/api/token：运维口令错误返回 401', async () => {
  const { base, server } = await start({ tokenSecret: SECRET, adminSecret: ADMIN })
  try {
    const response = await fetch(base + '/api/token', {
      ...json({ tenantId: 'acme' }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-password-here' },
    })
    assert.equal(response.status, 401)
  } finally { server.close() }
})

test('/api/token：口令正确则签发可用令牌，且自校验通过', async () => {
  const { base, server } = await start({ tokenSecret: SECRET, adminSecret: ADMIN })
  try {
    const issued = await (await fetch(base + '/api/token', {
      ...json({ tenantId: 'acme', dailyQuota: 7 }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ADMIN },
    })).json()
    assert.equal(issued.tenantId, 'acme')
    assert.equal(issued.dailyQuota, 7)
    assert.ok(typeof issued.token === 'string' && issued.token.split('.').length === 3)

    // 签出来的令牌必须真的能用——否则等于发了一张假票
    const used = await fetch(base + '/api/explain-restock', {
      ...json({ systemPrompt: 'x', payload: { skuId: 'S' } }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + issued.token },
    })
    assert.equal(used.headers.get('x-qling-tenant'), 'acme')
  } finally { server.close() }
})

test('/api/token：缺少 tenantId 返回 400，不签出匿名令牌', async () => {
  const { base, server } = await start({ tokenSecret: SECRET, adminSecret: ADMIN })
  try {
    const response = await fetch(base + '/api/token', {
      ...json({ dailyQuota: 5 }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ADMIN },
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error, 'invalid_tenant')
  } finally { server.close() }
})

test('租户之间配额独立，一个租户打满不影响另一个', async () => {
  const { base, server } = await start({ tokenSecret: SECRET })
  try {
    const a = issueToken({ tenantId: 'acme', secret: SECRET, dailyQuota: 1 })
    const b = issueToken({ tenantId: 'globex', secret: SECRET, dailyQuota: 1 })
    const call = token => fetch(base + '/api/explain-restock', {
      ...json({ systemPrompt: 'x', payload: { skuId: 'S' } }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    })
    await call(a)
    assert.equal((await call(a)).status, 429)
    assert.notEqual((await call(b)).status, 429)
  } finally { server.close() }
})
