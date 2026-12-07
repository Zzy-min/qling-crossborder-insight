import {
  ConnectorError,
  assertExecutable,
  connectorCredentialSchema,
  executionReceiptSchema,
  inventorySnapshotSchema,
} from './contract.mjs'
import { TokenBucket } from './rate-limit.mjs'

/**
 * eBay Sell API 连接器（V2.0-B）。
 *
 * 只用官方 REST：
 * - Inventory API：读库存 / 改库存
 * - Fulfillment API：读订单（用于算动销）
 *
 * 明确不做的事：不解析商品页面、不模拟浏览器、不用第三方抓取服务。
 * 这不是"暂时没做"，而是**永远不做**——RPA 方案违反平台条款，
 * 而且会把店铺置于风控之下，收益远小于代价。
 */

const DEFAULT_INVENTORY_BASE = 'https://api.ebay.com/sell/inventory/v1'
const DEFAULT_FULFILLMENT_BASE = 'https://api.ebay.com/sell/fulfillment/v1'
const DEFAULT_OAUTH_URL = 'https://api.ebay.com/identity/v1/oauth2/token'

export const EBAY_SANDBOX_URLS = Object.freeze({
  inventoryBase: 'https://api.sandbox.ebay.com/sell/inventory/v1',
  fulfillmentBase: 'https://api.sandbox.ebay.com/sell/fulfillment/v1',
  oauthUrl: 'https://api.sandbox.ebay.com/identity/v1/oauth2/token',
})
export const EBAY_FULFILLMENT_MAX_LIMIT = 200

/** 令牌提前 60 秒视为过期，避免边界上刚好失效。 */
const TOKEN_SAFETY_MARGIN_MS = 60_000
const MAX_RETRIES = 3
const BASE_BACKOFF_MS = 500

export class EbayConnector {
  /**
   * @param {object} options
   * @param {typeof fetch} options.fetcher
   * @param {{ clientId: string, clientSecret: string, redirectUri?: string }} options.oauth
   * @param {import('./rate-limit.mjs').TokenBucket} [options.bucket]
   * @param {() => number} [options.now]
   * @param {string} [options.inventoryBase]
   * @param {string} [options.fulfillmentBase]
   * @param {string} [options.oauthUrl]
   * @param {(ms: number) => Promise<void>} [options.sleep]
   * @param {number} [options.maxRetries] 重试次数上限，默认 MAX_RETRIES
   */
  constructor(options = {}) {
    this.fetcher = options.fetcher ?? fetch.bind(globalThis)
    this.oauth = options.oauth ?? {}
    this.bucket = options.bucket ?? new TokenBucket({ capacity: 10, refillPerSecond: 5, now: options.now })
    this.now = options.now ?? (() => Date.now())
    const useSandbox = options.sandbox === true
    this.inventoryBase = options.inventoryBase ?? (useSandbox ? EBAY_SANDBOX_URLS.inventoryBase : DEFAULT_INVENTORY_BASE)
    this.fulfillmentBase = options.fulfillmentBase ?? (useSandbox ? EBAY_SANDBOX_URLS.fulfillmentBase : DEFAULT_FULFILLMENT_BASE)
    this.oauthUrl = options.oauthUrl ?? (useSandbox ? EBAY_SANDBOX_URLS.oauthUrl : DEFAULT_OAUTH_URL)
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    /**
     * 重试次数可配置。
     *
     * 之前一直是模块常量 MAX_RETRIES，构造参数传了也不生效——
     * 这类"参数看起来能用其实被忽略"的问题很隐蔽：调用方以为调过了，
     * 行为却和默认值一模一样，出问题时排查方向会完全跑偏。
     */
    this.maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0
      ? options.maxRetries
      : MAX_RETRIES
    /** 令牌缓存：按 shopKey 隔离，不同店铺不共用。 */
    this.tokens = new Map()
  }

  /** 存储初始凭据。构造时不刷新——没有请求就不该消耗配额。 */
  setCredential(raw) {
    const credential = connectorCredentialSchema.parse({ ...raw, platform: 'ebay' })
    this.tokens.set(credential.shopKey, { ...credential, refreshing: null })
    return credential
  }

  /** 判断是否需要刷新。expiresAtMs 为 null 时视为不过期（不应出现，但别崩）。 */
  needsRefresh(entry) {
    if (entry.expiresAtMs === null) return false
    return this.now() >= entry.expiresAtMs - TOKEN_SAFETY_MARGIN_MS
  }

  /**
   * 取得可用 access token，必要时刷新。
   *
   * 并发安全：同一店铺的并发请求共用同一个刷新 Promise，
   * 否则 10 个并发的 401 会触发 10 次刷新，把 refresh_token 打成风控。
   */
  async accessToken(shopKey) {
    const entry = this.tokens.get(shopKey)
    if (!entry) throw new ConnectorError(`未知店铺：${shopKey}`, { reason: 'unknown_shop' })
    if (!this.needsRefresh(entry)) return entry.accessToken
    if (entry.refreshing) return entry.refreshing

    if (!entry.refreshToken) {
      throw new ConnectorError('令牌已过期且没有 refresh token，需要重新授权', { reason: 'reauth_required' })
    }

    entry.refreshing = this.refresh(entry).finally(() => { entry.refreshing = null })
    return entry.refreshing
  }

  async refresh(entry) {
    if (!this.oauth.clientId || !this.oauth.clientSecret) {
      throw new ConnectorError('缺少 OAuth 客户端凭据', { reason: 'oauth_not_configured' })
    }
    const basic = Buffer.from(`${this.oauth.clientId}:${this.oauth.clientSecret}`).toString('base64')
    const response = await this.fetcher(this.oauthUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: entry.refreshToken,
        scope: 'https://api.ebay.com/oauth/api_scope/sell.inventory https://api.ebay.com/oauth/api_scope/sell.fulfillment',
      }).toString(),
    })
    if (!response.ok) {
      throw new ConnectorError('刷新令牌失败', { reason: 'refresh_failed', status: response.status, retryable: response.status >= 500 })
    }
    const body = await response.json()
    if (!body?.access_token || typeof body.expires_in !== 'number') {
      throw new ConnectorError('刷新响应缺少 access_token 或 expires_in', { reason: 'invalid_token_response' })
    }
    entry.accessToken = body.access_token
    entry.expiresAtMs = this.now() + body.expires_in * 1000
    if (body.refresh_token) entry.refreshToken = body.refresh_token
    return entry.accessToken
  }

  /**
   * OAuth 2.0 Authorization Code 换取令牌并存入连接器缓存。
   */
  async exchangeAuthorizationCode({ shopKey, code }) {
    if (!this.oauth.clientId || !this.oauth.clientSecret) {
      throw new ConnectorError('缺少 OAuth 客户端凭据', { reason: 'oauth_not_configured' })
    }
    if (typeof code !== 'string' || code.trim() === '') {
      throw new ConnectorError('缺少授权码 code', { reason: 'invalid_auth_code' })
    }
    const basic = Buffer.from(`${this.oauth.clientId}:${this.oauth.clientSecret}`).toString('base64')
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: code.trim(),
    })
    if (this.oauth.redirectUri) params.set('redirect_uri', this.oauth.redirectUri)
    const response = await this.fetcher(this.oauthUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    })
    if (!response.ok) {
      throw new ConnectorError('Authorization Code 换取令牌失败', {
        reason: 'oauth_exchange_failed',
        status: response.status,
        retryable: response.status >= 500,
      })
    }
    const body = await response.json()
    if (!body?.access_token) {
      throw new ConnectorError('OAuth 响应缺少 access_token', { reason: 'oauth_exchange_failed' })
    }
    const expiresInSec = Number(body.expires_in ?? 7200)
    return this.setCredential({
      shopKey,
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? null,
      expiresAtMs: Number.isFinite(expiresInSec) ? this.now() + expiresInSec * 1000 : null,
    })
  }

  /**
   * 带限流与 429 退避的请求。
   *
   * 指数退避而不是固定间隔：eBay 的限流窗口是滚动的，
   * 固定间隔在高峰时依然会撞墙，而指数退避能真正让出窗口。
   */
  async request(shopKey, url, init = {}, attempt = 0) {
    const token = await this.accessToken(shopKey)
    const gate = this.bucket.tryAcquire()
    if (!gate.ok) await this.sleep(gate.waitMs)

    const response = await this.fetcher(url, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US',
      },
    })

    if (response.status === 401 && attempt === 0) {
      // 服务端说 token 失效——本地过期判断可能不准，强制刷新重试一次。
      const entry = this.tokens.get(shopKey)
      if (entry) entry.expiresAtMs = 0
      return this.request(shopKey, url, init, attempt + 1)
    }

    /**
     * 5xx 只对幂等方法重试。
     *
     * 429 可以无条件重试——服务端明确说"没处理"。但 5xx 不一样：
     * 上游可能**已经执行成功、只是在返回响应时挂了**。对 POST 重试会重复下单、
     * 重复创建 listing、重复扣库存；对 GET 重试则完全安全。
     *
     * 这是分布式系统最经典的一类事故：重试看起来是"提高可用性"，
     * 在非幂等操作上却变成"制造重复数据"，而且往往在故障恢复时才爆发。
     */
    const method = (init.method ?? 'GET').toUpperCase()
    const idempotent = method === 'GET' || method === 'HEAD' || method === 'PUT' || method === 'DELETE'
    const serverError = response.status >= 500 && idempotent

    // 先判"该不该重试"，再判"还有没有额度"。顺序反了会把耗尽误报成普通上游错误，
    // 调用方就分不清"这是个一次性故障"还是"一直没好"。
    const shouldRetry = response.status === 429 || serverError
    if (shouldRetry) {
      if (attempt >= this.maxRetries) {
        throw new ConnectorError('重试次数耗尽', { reason: 'retry_exhausted', status: response.status, retryable: true })
      }
      const retryAfter = Number(response.headers?.get?.('retry-after'))
      const backoff = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : BASE_BACKOFF_MS * 2 ** attempt
      await this.sleep(backoff)
      return this.request(shopKey, url, init, attempt + 1)
    }

    if (!response.ok) {
      /**
       * 非幂等请求遇到 5xx：**状态未知**，不是"失败"。
       *
       * 调用方必须知道这一点：如果是"没执行"，可以安全重试；
       * 如果是"执行了但没返回"，重试就会产生重复。两者只有人工核对能区分。
       * 所以这里不给 retryable，并要求调用方走人工确认。
       */
      const ambiguous = response.status >= 500 && !idempotent
      if (ambiguous) {
        throw new ConnectorError(
          `eBay ${method} 返回 ${response.status}：状态未知，可能已执行。请核对后再决定是否重试。`,
          { reason: 'ambiguous_write', status: response.status, retryable: false },
        )
      }
      throw new ConnectorError(`eBay 返回 ${response.status}`, { reason: 'upstream_error', status: response.status })
    }
    return response
  }

  /**
   * 读取库存快照。
   *
   * 注意：Inventory API 不提供销量，动销要从 Fulfillment 订单里算。
   * 这里返回的 sold7d/sold30d 由 fetchOrderVelocity 填充，
   * 因此本方法单独调用时销量为 0——**这是刻意的**，而不是漏了。
   */
  async fetchInventorySnapshots(credential) {
    const entry = this.tokens.get(credential?.shopKey)
    if (!entry) throw new ConnectorError('连接器尚未配置该店铺凭据', { reason: 'unknown_shop' })

    const response = await this.request(
      credential.shopKey,
      `${this.inventoryBase}/inventory_item?limit=100`,
      { method: 'GET' },
    )
    const body = await response.json()
    const items = Array.isArray(body?.inventoryItems) ? body.inventoryItems : []

    const snapshots = []
    for (const item of items) {
      const sku = item?.sku
      if (typeof sku !== 'string' || sku === '') continue
      const product = item?.product ?? {}
      const quantity = Number(item?.availability?.shipToLocationAvailability?.quantity ?? 0)
      const price = Number(product?.aspects?.price ?? 0)
      snapshots.push(inventorySnapshotSchema.parse({
        skuId: sku,
        productId: typeof product?.title === 'string' && product.title !== '' ? product.title.slice(0, 200) : sku,
        market: 'US',
        currency: 'USD',
        onHandQty: Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 0,
        inboundQty: 0,
        sold7d: 0,
        sold30d: 0,
        unitRetailPrice: Number.isFinite(price) && price > 0 ? price : 0,
      }))
    }
    return snapshots
  }

  /**
   * 统计窗口内各 SKU 的成交件数。
   *
   * 用 Fulfillment 的订单接口按时间过滤，只统计已完成订单——
   * 未付款/已取消的订单计入销量会高估动销，进而高估补货量。
   */
  async fetchOrderVelocity(credential, windowDays) {
    if (windowDays !== 7 && windowDays !== 30) {
      throw new ConnectorError('windowDays 只支持 7 或 30', { reason: 'invalid_window' })
    }
    const entry = this.tokens.get(credential?.shopKey)
    if (!entry) throw new ConnectorError('连接器尚未配置该店铺凭据', { reason: 'unknown_shop' })

    const since = new Date(this.now() - windowDays * 24 * 60 * 60 * 1000).toISOString()
    const filter = encodeURIComponent(`creationdate:[${since}..]`)

    /** @type {Record<string, number>} */
    const velocity = {}
    let nextUrl = `${this.fulfillmentBase}/order?filter=${filter}&limit=${EBAY_FULFILLMENT_MAX_LIMIT}`
    let offset = 0
    for (let page = 0; page < 25 && nextUrl; page++) {
      const response = await this.request(credential.shopKey, nextUrl, { method: 'GET' })
      const body = await response.json()
      const orders = Array.isArray(body?.orders) ? body.orders : []
      for (const order of orders) {
        // 只算真正成交的订单。cancelStatus 缺失时按未取消处理，但 orderPaymentStatus 必须 paid。
        if (order?.orderPaymentStatus && order.orderPaymentStatus !== 'PAID') continue
        if (order?.cancelStatus?.cancelState && order.cancelStatus.cancelState !== 'NONE_REQUESTED') continue
        for (const line of order?.lineItems ?? []) {
          const sku = line?.sku
          const qty = Number(line?.quantity ?? 0)
          if (typeof sku !== 'string' || sku === '' || !Number.isFinite(qty) || qty <= 0) continue
          velocity[sku] = (velocity[sku] ?? 0) + Math.floor(qty)
        }
      }
      if (typeof body?.next === 'string' && body.next.startsWith('https://')) {
        nextUrl = body.next
      } else if (orders.length >= EBAY_FULFILLMENT_MAX_LIMIT && Number.isFinite(body?.total) && offset + orders.length < body.total) {
        offset += orders.length
        nextUrl = `${this.fulfillmentBase}/order?filter=${filter}&limit=${EBAY_FULFILLMENT_MAX_LIMIT}&offset=${offset}`
      } else {
        nextUrl = null
      }
    }
    return velocity
  }

  /**
   * 执行已审批的库存更新。
   *
   * 三道闸：审计摘要必须非空、格式合法、**且已在账本中持久化**。
   * 第三道最关键——没有它，任何人传一个格式正确的随机串就能改库存。
   */
  async executeApprovedInventoryUpdate(credential, proposal, approvalAuditDigest, ledger) {
    const validated = await assertExecutable(proposal, approvalAuditDigest, ledger)
    const entry = this.tokens.get(credential?.shopKey)
    if (!entry) throw new ConnectorError('连接器尚未配置该店铺凭据', { reason: 'unknown_shop' })
    if (validated.shopKey !== credential.shopKey) {
      throw new ConnectorError('提议的 shopKey 与凭据不匹配', { reason: 'shop_mismatch' })
    }

    const url = `${this.inventoryBase}/inventory_item/${encodeURIComponent(validated.skuId)}`
    const response = await this.request(entry.shopKey, url, {
      method: 'PUT',
      body: JSON.stringify({
        availability: { shipToLocationAvailability: { quantity: validated.approvedQty } },
      }),
    })

    // eBay 的 PUT 成功返回 204 无 body；offerId 需要额外查询，这里如实返回 null。
    const platformRef = response.status === 204 ? null : null
    return executionReceiptSchema.parse({
      platform: 'ebay',
      proposalId: validated.proposalId,
      skuId: validated.skuId,
      appliedQty: validated.approvedQty,
      platformRef,
      approvalAuditDigest,
      executedAtMs: this.now(),
    })
  }
}
