import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TOKEN_VERSION,
  TokenError,
  issueToken,
  verifyToken,
  readBearer,
  createQuotaTracker,
  secretEquals,
  assertSecret,
} from './cloud/security/tokens.mjs'

/**
 * 租户令牌的验证。
 *
 * 这个模块守的是**身份**，不是权限。所以测试的重点不是"正常流程能过"，
 * 而是**每条伪造路径都必须被挡下，且失败原因不泄漏**。
 * 一个能被区分"签名错"和"租户不存在"的校验器，就是一个给攻击者的预言机。
 */

const SECRET = 'test-secret-at-least-16-chars'
const clock = { t: 1_700_000_000_000 }
const now = () => clock.t

test('签发与校验：往返得到同一租户与有效期', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, ttlMs: 60_000, dailyQuota: 50, now })
  const claims = verifyToken(token, { secret: SECRET, now })
  assert.equal(claims.tenantId, 'acme')
  assert.equal(claims.dailyQuota, 50)
  assert.equal(claims.expiresAt, clock.t + 60_000)
  assert.ok(claims.jti.length > 0)
})

test('令牌不含任何凭证，只有声明', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, now })
  const body = token.split('.')[1]
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  assert.deepEqual(Object.keys(payload).sort(), ['dailyQuota', 'expiresAt', 'issuedAt', 'jti', 'tenantId', 'v'])
  // 令牌里不得出现密钥的任何前缀
  assert.ok(!token.includes(SECRET.slice(0, 6)))
})

test('篡改载荷：把配额改大必须失败', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, dailyQuota: 10, now })
  const [version, body, signature] = token.split('.')
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  payload.dailyQuota = 999999
  const forged = version + '.' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url') + '.' + signature
  assert.throws(() => verifyToken(forged, { secret: SECRET, now }), err => err instanceof TokenError && err.code === 'invalid')
})

test('篡改载荷：把租户改成别人必须失败', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, now })
  const [version, body, signature] = token.split('.')
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  payload.tenantId = 'victim'
  const forged = version + '.' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url') + '.' + signature
  assert.throws(() => verifyToken(forged, { secret: SECRET, now }), /签名无效/)
})

test('篡改载荷：延长有效期必须失败', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, ttlMs: 1000, now })
  const [version, body, signature] = token.split('.')
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  payload.expiresAt = clock.t + 999_999_999
  const forged = version + '.' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url') + '.' + signature
  assert.throws(() => verifyToken(forged, { secret: SECRET, now }), /签名无效/)
})

test('换密钥签发：用 A 签的令牌 B 验不过', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, now })
  assert.throws(() => verifyToken(token, { secret: 'another-secret-16-chars', now }), /签名无效/)
})

test('过期：过期一秒即拒绝，且错误码是 expired 而不是 invalid', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, ttlMs: 1000, now })
  assert.doesNotThrow(() => verifyToken(token, { secret: SECRET, now: () => clock.t + 999 }))
  assert.throws(
    () => verifyToken(token, { secret: SECRET, now: () => clock.t + 1000 }),
    err => err.code === 'expired'
  )
})

test('格式错误：空、缺段、多段、错版本全部拒绝', () => {
  for (const bad of ['', 'abc', 'a.b', 'a.b.c.d', 'qling-scope/9.e30.x']) {
    assert.throws(() => verifyToken(bad, { secret: SECRET, now }), err => err instanceof TokenError)
  }
})

test('弱密钥直接拒绝签发与校验，不给"凑合能用"的机会', () => {
  assert.throws(() => issueToken({ tenantId: 'acme', secret: 'short', now }), err => err.code === 'weak_secret')
  assert.throws(() => verifyToken('x.y.z', { secret: 'short', now }), err => err.code === 'weak_secret')
  assert.throws(() => assertSecret(undefined), err => err.code === 'weak_secret')
})

test('租户标识不能为空', () => {
  assert.throws(() => issueToken({ tenantId: '   ', secret: SECRET, now }), err => err.code === 'invalid_tenant')
  assert.throws(() => issueToken({ tenantId: '', secret: SECRET, now }), err => err.code === 'invalid_tenant')
})

test('readBearer：只接受 Bearer，其他形式一律当没给', () => {
  assert.equal(readBearer('Bearer abc.def.ghi'), 'abc.def.ghi')
  assert.equal(readBearer('bearer abc'), 'abc')
  assert.equal(readBearer('Basic abc'), null)
  assert.equal(readBearer('abc'), null)
  assert.equal(readBearer(undefined), null)
  assert.equal(readBearer('Bearer  '), null)
})

test('配额：同租户按日累计，超支后拒绝', () => {
  const quota = createQuotaTracker({ now })
  assert.deepEqual(quota.take('acme', 2), { allowed: true, used: 1, remaining: 1 })
  assert.deepEqual(quota.take('acme', 2), { allowed: true, used: 2, remaining: 0 })
  assert.deepEqual(quota.take('acme', 2), { allowed: false, used: 2, remaining: 0 })
})

test('配额：租户之间互不占用额度', () => {
  const quota = createQuotaTracker({ now })
  quota.take('acme', 1)
  quota.take('acme', 1)
  assert.equal(quota.take('acme', 1).allowed, false)
  // victim 应该是全新桶
  assert.equal(quota.take('victim', 1).allowed, true)
})

test('配额：跨日自动重置，不需要定时任务', () => {
  let current = clock.t
  const quota = createQuotaTracker({ now: () => current })
  assert.equal(quota.take('acme', 1).allowed, true)
  assert.equal(quota.take('acme', 1).allowed, false)
  current += 24 * 60 * 60 * 1000
  assert.equal(quota.take('acme', 1).allowed, true)
})

test('配额：peek 不占额度', () => {
  const quota = createQuotaTracker({ now })
  assert.equal(quota.peek('acme').used, 0)
  quota.take('acme', 5)
  assert.equal(quota.peek('acme').used, 1)
  assert.equal(quota.peek('acme').used, 1)
})

test('secretEquals：常量时间比较，长度不同直接 false', () => {
  assert.equal(secretEquals('abc', 'abc'), true)
  assert.equal(secretEquals('abc', 'abd'), false)
  assert.equal(secretEquals('abc', 'abcd'), false)
  assert.equal(secretEquals(undefined, undefined), true)
})

test('版本常量与令牌前缀一致，避免签发/校验各说各话', () => {
  const token = issueToken({ tenantId: 'acme', secret: SECRET, now })
  assert.ok(token.startsWith(TOKEN_VERSION + '.'))
})

// ── 配额桶：非法 limit 必须拒绝 ──────────────────────
//
// 原来没有校验：`used >= NaN` 恒为 false，于是配额彻底失效，
// 每个请求都 allowed，remaining 是 NaN —— 响应头里会写成字符串 "null"。
// 这类失效最要命的地方是它不报错：调用方以为自己在限额，实际上没有。

test('配额：非法 limit 抛错，不放行', () => {
  const tracker = createQuotaTracker()
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, undefined, null, 0, -1, 1.5, '5']) {
    assert.throws(() => tracker.take('t1', bad), /配额必须是正整数/, `limit=${String(bad)} 应被拒绝`)
  }
})

test('配额：合法 limit 正常计数，超额返回 allowed:false', () => {
  const tracker = createQuotaTracker()
  assert.deepEqual(tracker.take('t1', 2), { allowed: true, used: 1, remaining: 1 })
  assert.deepEqual(tracker.take('t1', 2), { allowed: true, used: 2, remaining: 0 })
  assert.deepEqual(tracker.take('t1', 2), { allowed: false, used: 2, remaining: 0 })
})

test('配额：连续多天超额，桶数不增长', () => {
  /**
   * 这条测的是可观察契约，不是实现细节：
   * 无论某租户超额多久，Map 里始终只留当天的桶。
   *
   * 说明：把清理前置到所有分支之前属于**结构加固**，不是缺陷修复——
   * 实测即使清理只在成功分支跑，每跨一天也必然有一次成功调用把它清掉，
   * 桶数并不会累积。写这条测试是为了把这个契约固定下来，
   * 而不是为了区分两种写法（故障注入区分不出来，这点如实记录在文档里）。
   */
  let clock = Date.UTC(2026, 0, 1, 12)
  const tracker = createQuotaTracker({ now: () => clock })

  for (let day = 0; day < 8; day += 1) {
    clock = Date.UTC(2026, 0, 1 + day, 12)
    tracker.take('a', 9)                    // 允许
    for (let i = 0; i < 5; i += 1) tracker.take('a', 9)   // 连续超额
    assert.equal(tracker.size(), 1, `第 ${day + 1} 天结束后只应剩当天一个桶`)
  }
})

// ── 额度桶的日期基准 ────────────────────────────────
//
// 默认按 UTC 分桶，于是 UTC+8 的用户配额在北京时间早上 8 点重置。
// 实测：北京 12-02 用完额度后，整个 12-03 的凌晨到 07:59 都被拒，
// 直到 08:00 才恢复——用户看到的是「新的一天一直提示超额」。

test('额度：默认仍按 UTC 分桶，既有行为不变', () => {
  let NOW = Date.parse('2026-12-02T15:00:00+08:00')
  const tracker = createQuotaTracker({ now: () => NOW })
  for (let i = 0; i < 5; i++) assert.equal(tracker.take('acme', 5).allowed, true)

  // 北京时间次日凌晨，但 UTC 还是 12-02，所以仍然超额
  NOW = Date.parse('2026-12-03T01:00:00+08:00')
  assert.equal(tracker.take('acme', 5).allowed, false)

  // 到 08:00 UTC 才跨天
  NOW = Date.parse('2026-12-03T08:00:00+08:00')
  assert.equal(tracker.take('acme', 5).allowed, true)
})

test('额度：配置北京时区后，次日凌晨就是新的一天', () => {
  let NOW = Date.parse('2026-12-02T15:00:00+08:00')
  const tracker = createQuotaTracker({ now: () => NOW, utcOffsetMinutes: 480 })
  for (let i = 0; i < 5; i++) assert.equal(tracker.take('acme', 5).allowed, true)

  // 北京时间 12-03 00:01 就是新的一天
  NOW = Date.parse('2026-12-03T00:01:00+08:00')
  assert.equal(tracker.take('acme', 5).allowed, true)
})

test('额度：时区偏移超出 ±14 小时直接拒绝配置', () => {
  assert.throws(() => createQuotaTracker({ utcOffsetMinutes: 15 * 60 }), /时区偏移/)
  assert.throws(() => createQuotaTracker({ utcOffsetMinutes: -15 * 60 }), /时区偏移/)
  assert.throws(() => createQuotaTracker({ utcOffsetMinutes: Number.NaN }), /时区偏移/)
  // 边界合法
  assert.doesNotThrow(() => createQuotaTracker({ utcOffsetMinutes: 14 * 60 }))
})
