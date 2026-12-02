import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto'

/**
 * 租户令牌（scope token）。
 *
 * 现状问题，说清楚再写代码：
 * `server/app.mjs` 之前**只校验 Origin**，不校验调用方是谁。也就是说，
 * 任何本机进程、任何把 Origin 伪造成 localhost 的脚本，都能白嫖
 * 服务端持有的 BAILIAN_API_KEY。Origin 挡的是浏览器跨域，不是调用者身份——
 * 把两者混为一谈是最常见的"看起来有防护"。
 *
 * 这一层补的是**身份**：
 * - 令牌里带 tenantId，服务端据此隔离限流、日志与配额。
 * - HMAC-SHA256 签名，密钥只在服务端。
 * - 令牌**不携带任何凭证**，只声明"我是谁、我能用多少、用到什么时候"。
 *
 * 刻意不做的：
 * - 不引入 JWT 库。JWT 的 `alg: none` 与算法混淆是经典坑，
 *   自己写 header.payload.signature 三段反而更小更清楚。
 * - 不做刷新令牌。这是本机/内网服务，令牌由运维签发，重启即失效是特性不是缺陷。
 */

export const TOKEN_VERSION = 'qling-scope/1'

/** 默认 TTL：24 小时。够一次工作日，短到出事能自然过期。 */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000

export class TokenError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TokenError'
    this.code = code
  }
}

const b64url = input => Buffer.from(input, 'utf8').toString('base64url')

function sign(payloadSegment, secret) {
  return createHmac('sha256', secret).update(payloadSegment, 'utf8').digest('base64url')
}

/**
 * 签发令牌。
 *
 * @param {object} input
 * @param {string} input.tenantId 租户标识，非空
 * @param {string} secret 签名密钥，至少 16 字节
 * @param {number} [input.ttlMs] 有效期
 * @param {number} [input.dailyQuota] 每日调用配额（次数）
 * @param {() => number} [input.now] 注入时钟，便于测试
 */
export function issueToken({ tenantId, secret, ttlMs = DEFAULT_TTL_MS, dailyQuota = 200, now = () => Date.now() }) {
  assertSecret(secret)
  if (typeof tenantId !== 'string' || tenantId.trim() === '') {
    throw new TokenError('invalid_tenant', '缺少租户标识')
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TokenError('invalid_ttl', '有效期必须是正数')
  }
  if (!Number.isInteger(dailyQuota) || dailyQuota <= 0) {
    throw new TokenError('invalid_quota', '配额必须是正整数')
  }
  const issuedAt = now()
  const payload = {
    v: TOKEN_VERSION,
    tenantId: tenantId.trim(),
    issuedAt,
    expiresAt: issuedAt + ttlMs,
    dailyQuota,
    // 随机串只是为了让同一租户在不同时间签出的令牌互不相同，
    // 便于在日志里区分"哪一次签发"。它不是密钥，也不是 nonce。
    jti: randomBytes(9).toString('base64url'),
  }
  const body = b64url(JSON.stringify(payload))
  return TOKEN_VERSION + '.' + body + '.' + sign(TOKEN_VERSION + '.' + body, secret)
}

export function assertSecret(secret) {
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new TokenError('weak_secret', '签名密钥至少 16 字符')
  }
}

/**
 * 校验令牌。
 *
 * 失败一律抛 TokenError，且**不区分"签名错"和"租户不存在"**——
 * 区分了就是给攻击者做预言机。这里只有 expired / invalid 两类对外语义。
 *
 * @returns {{ tenantId: string, expiresAt: number, dailyQuota: number, jti: string }}
 */
export function verifyToken(raw, { secret, now = () => Date.now() } = {}) {
  assertSecret(secret)
  if (typeof raw !== 'string' || raw === '') {
    throw new TokenError('invalid', '缺少令牌')
  }
  const parts = raw.split('.')
  if (parts.length !== 3) throw new TokenError('invalid', '令牌格式非法')
  const [version, body, signature] = parts
  if (version !== TOKEN_VERSION) throw new TokenError('invalid', '令牌版本不受支持')

  const expected = sign(version + '.' + body, secret)
  const left = Buffer.from(signature, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  // 长度不等时 timingSafeEqual 会抛，所以先比长度。
  // 长度不同本身就说明签名错，不泄漏额外信息。
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw new TokenError('invalid', '令牌签名无效')
  }

  let payload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    throw new TokenError('invalid', '令牌载荷无法解析')
  }
  if (!payload || payload.v !== TOKEN_VERSION) throw new TokenError('invalid', '令牌载荷版本不符')
  if (typeof payload.tenantId !== 'string' || payload.tenantId === '') {
    throw new TokenError('invalid', '令牌载荷缺少租户')
  }
  if (!Number.isFinite(payload.expiresAt)) throw new TokenError('invalid', '令牌载荷缺少有效期')

  if (now() >= payload.expiresAt) {
    throw new TokenError('expired', '令牌已过期')
  }
  return {
    tenantId: payload.tenantId,
    expiresAt: payload.expiresAt,
    dailyQuota: Number.isInteger(payload.dailyQuota) ? payload.dailyQuota : 200,
    jti: typeof payload.jti === 'string' ? payload.jti : '',
  }
}

/** 从 Authorization 头取令牌。只接受 `Bearer <token>`，别的形式一律当没给。 */
export function readBearer(headerValue) {
  if (typeof headerValue !== 'string') return null
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim())
  return match ? match[1] : null
}

/**
 * 每日配额计数器。
 *
 * 进程内实现，按 `tenantId + UTC 日期` 分桶。刻意不做成 Redis：
 * 配额是**限速**不是**计费**，进程重启丢计数只会让租户多拿一点额度，
 * 不会产生错误账单。真要精确计费应该在业务层按审计事件结算，而不是靠计数器。
 *
 * 编码比的是"什么时候重置"，不做定时任务——每次访问时惰性判断，
 * 这样即使进程睡了很久，醒来也不会给出租户一个过期的桶。
 */
/**
 * 额度桶的日期基准。
 *
 * 默认 0（UTC）——**不改动既有行为**，已签发的 token 与已有桶的边界完全一致。
 *
 * 但 UTC 基准有个真实的业务后果：UTC+8 的用户，配额在北京时间早上 8 点重置。
 * 实测：北京 12-02 用完额度后，整个 12-03 的凌晨到 07:59 都被拒，
 * 直到 08:00（UTC 才跨天）才恢复——用户看到的是「新的一天一直提示超额」。
 *
 * 所以做成可配置：部署方按业务时区传 utcOffsetMinutes（北京 480）。
 */
export function createQuotaTracker({ now = () => Date.now(), utcOffsetMinutes = 0 } = {}) {
  const buckets = new Map()
  if (!Number.isFinite(utcOffsetMinutes) || Math.abs(utcOffsetMinutes) > 14 * 60) {
    throw new TokenError('invalid_timezone', `时区偏移必须在 ±14 小时内，收到的是：${String(utcOffsetMinutes)}`)
  }
  const offsetMs = utcOffsetMinutes * 60 * 1000
  const dayKey = timestamp => new Date(timestamp + offsetMs).toISOString().slice(0, 10)

  /**
   * 取一次额度。
   *
   * `limit` 非法时**必须拒绝**，不能放行。
   *
   * 原来没有校验：`used >= NaN` 恒为 false，于是配额彻底失效，
   * 每个请求都 allowed，而 `remaining` 是 `NaN` —— 响应头里会写成字符串
   * "null"。这类失效最要命的地方是**它不报错**：调用方以为自己在限额，
   * 实际上没有任何限额。
   */
  function take(tenantId, limit) {
    if (!Number.isInteger(limit) || limit <= 0) {
      // 抛错而不是返回 allowed:false：后者看起来像"你超额了"，
      // 会让人去查用量；真正的问题是配置坏了。
      throw new TokenError('invalid_quota', `\u914D\u989D\u5FC5\u987B\u662F\u6B63\u6574\u6570\uFF0C\u6536\u5230\u7684\u662F\uFF1A${String(limit)}`)
    }
    const key = dayKey(now())
    const composite = tenantId + '@' + key
    const used = buckets.get(composite) ?? 0

    /**
     * 清理必须在**所有分支之前**跑。
     *
     * 原来它写在成功分支里，于是某个租户一旦超额，后续每次调用都提前
     * return，清理再也不执行——跨天之后旧桶一直留着，Map 持续增长。
     * 偏偏超额是最容易持续的状态（客户端会不断重试）。
     */
    for (const existing of buckets.keys()) {
      if (!existing.endsWith('@' + key)) buckets.delete(existing)
    }

    if (used >= limit) return { allowed: false, used, remaining: 0 }
    const next = used + 1
    buckets.set(composite, next)
    return { allowed: true, used: next, remaining: limit - next }
  }

  return {
    take,
    /** 只读查询，不占额度。用于 /health 与调试。 */
    peek(tenantId) {
      const composite = tenantId + '@' + dayKey(now())
      const used = buckets.get(composite) ?? 0
      return { used }
    },
    reset() { buckets.clear() },
    /**
     * 当前桶数量，只读。
     *
     * 暴露它是为了让「清理有没有发生」变成可观测事实。
     * 原来只能靠 peek 某个租户——但 peek 查的是*今天*的 key，
     * 昨天的残留桶它根本看不见，于是清理即使完全失效也测不出来。
     */
    size() { return buckets.size },
  }
}

/**
 * 加一层防护：常量时间内比较运维口令。
 * 用于签发令牌的 `/api/token` 端点——那个端点必须比普通 API 更难猜。
 */
export function secretEquals(left, right) {
  const a = Buffer.from(String(left ?? ''), 'utf8')
  const b = Buffer.from(String(right ?? ''), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}
