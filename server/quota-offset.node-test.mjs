import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApiServer, readQuotaOffset } from './app.mjs'
import { issueToken } from './cloud/security/tokens.mjs'

/**
 * 额度桶时区偏移的解析。
 *
 * 这个值决定「每天」从几点开始算。配错不会报错的话，
 * 用户会在新的一天继续被拒，而日志上什么都看不出来。
 */

test('未配置时回落到 0（UTC），保持既有行为', () => {
  assert.equal(readQuotaOffset(undefined), 0)
  assert.equal(readQuotaOffset(null), 0)
  assert.equal(readQuotaOffset(''), 0)
  assert.equal(readQuotaOffset('   '), 0)
})

test('正常配置被解析成整数', () => {
  assert.equal(readQuotaOffset('480'), 480)
  assert.equal(readQuotaOffset('-480'), -480)
  assert.equal(readQuotaOffset('0'), 0)
  assert.equal(readQuotaOffset('840'), 840)
})

test('非法配置直接抛错，不静默退回 0', () => {
  // 悄悄退回 0，运营会以为配了 480，实际跑的还是 UTC
  assert.throws(() => readQuotaOffset('abc'), /QLING_QUOTA_UTC_OFFSET_MINUTES/)
  assert.throws(() => readQuotaOffset('480.5'), /QLING_QUOTA_UTC_OFFSET_MINUTES/)
  assert.throws(() => readQuotaOffset('900'), /QLING_QUOTA_UTC_OFFSET_MINUTES/)
  assert.throws(() => readQuotaOffset('-900'), /QLING_QUOTA_UTC_OFFSET_MINUTES/)
})

// ── 端到端：偏移真的作用到 HTTP 层 ──────────────────
//
// index.mjs 原来压根没把 QLING_QUOTA_UTC_OFFSET_MINUTES 传给 createApiServer，
// 于是配了也不生效，而且没有任何报错。这一组走真实请求路径验证。

const SECRET = 'quota-offset-secret-16c'

async function start({ now, quotaUtcOffsetMinutes }) {
  const server = createApiServer({
    apiKey: 'provider-key',
    fetcher: async () => { throw new Error('FETCHER_SHOULD_NOT_BE_CALLED') },
    logger: () => {},
    tokenSecret: SECRET,
    now,
    ...(quotaUtcOffsetMinutes === undefined ? {} : { quotaUtcOffsetMinutes }),
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { base: 'http://127.0.0.1:' + server.address().port, server }
}

async function consume(base, token) {
  const response = await fetch(base + '/api/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ systemPrompt: 'x', payload: {} }),
  })
  return response.status
}

test('端到端：配置北京时区后，额度在北京时间次日凌晨就重置', async () => {
  let NOW = Date.parse('2026-12-02T15:00:00+08:00')
  const now = () => NOW
  const { base, server } = await start({ now, quotaUtcOffsetMinutes: 480 })
  try {
    const token = issueToken({ tenantId: 'acme', secret: SECRET, dailyQuota: 1, now })
    // 当天额度用完：第二次应当 429
    assert.notEqual(await consume(base, token), 429)
    assert.equal(await consume(base, token), 429)

    // 北京时间次日 00:01 —— 新的一天
    NOW = Date.parse('2026-12-03T00:01:00+08:00')
    assert.notEqual(await consume(base, token), 429)
  } finally { server.close() }
})

test('端到端：不配偏移时仍是 UTC 边界，次日凌晨照旧 429', async () => {
  let NOW = Date.parse('2026-12-02T15:00:00+08:00')
  const now = () => NOW
  const { base, server } = await start({ now })
  try {
    const token = issueToken({ tenantId: 'acme', secret: SECRET, dailyQuota: 1, now })
    assert.notEqual(await consume(base, token), 429)
    assert.equal(await consume(base, token), 429)

    NOW = Date.parse('2026-12-03T00:01:00+08:00')
    // UTC 还停在 12-02，所以仍然超额——这是既有行为，不能变
    assert.equal(await consume(base, token), 429)
  } finally { server.close() }
})

// ── /health 要能核对「额度按哪个时区重置」 ──────────
//
// 这个值如果和运营以为的不一样，「每天」的边界就错了，
// 而用户只会看到「新的一天一直提示超额」。放进探活，一条 curl 就能核对。

test('/health 暴露实际生效的时区偏移', async () => {
  const now = () => Date.parse('2026-12-02T15:00:00+08:00')
  const { base, server } = await start({ now, quotaUtcOffsetMinutes: 480 })
  try {
    const body = await (await fetch(base + '/health')).json()
    assert.equal(body.quotaUtcOffsetMinutes, 480)
  } finally { server.close() }
})

test('/health 未配置偏移时报告 0，不隐藏这个事实', async () => {
  const now = () => Date.parse('2026-12-02T15:00:00+08:00')
  const { base, server } = await start({ now })
  try {
    const body = await (await fetch(base + '/health')).json()
    assert.equal(body.quotaUtcOffsetMinutes, 0)
  } finally { server.close() }
})

test('/health 只暴露桶数量，不把桶的内容吐出来', async () => {
  const now = () => Date.parse('2026-12-02T15:00:00+08:00')
  const { base, server } = await start({ now })
  try {
    const token = issueToken({ tenantId: 'secret-tenant-name', secret: SECRET, dailyQuota: 5, now })
    await consume(base, token)
    const raw = await (await fetch(base + '/health')).text()
    // 数量可以给：它异常增长说明清理没跑，恒为 0 说明统计坏了。
    assert.ok(JSON.parse(raw).quotaBuckets >= 1)
    // 桶的内容不能给。桶键的形态是 `租户@YYYY-MM-DD`，
    // 一旦有人图省事把整个 Map 序列化出来，这里就会命中。
    assert.ok(!raw.includes('secret-tenant-name'), '响应里出现了租户名')
    assert.ok(!/@\d{4}-\d{2}-\d{2}/.test(raw), '响应里出现了桶键')
  } finally { server.close() }
})
