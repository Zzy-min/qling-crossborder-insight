/**
 * 限流原语。
 *
 * 两个平台的限流模型完全不同，不能共用一个实现：
 * - eBay：按「每秒请求数」限流，令牌桶即可。
 * - Shopify：GraphQL 按「查询成本」限流，且返回实时余额与恢复速率，
 *   必须自适应，否则要么被 429 打回，要么把预算浪费在等待上。
 *
 * 两者都注入时钟，测试里不必真的 sleep。
 */

export class RateLimitError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'RateLimitError'
    this.waitMs = options.waitMs ?? 0
  }
}

/**
 * 令牌桶。
 *
 * capacity 决定突发能力，refillPerSecond 决定稳态速率。
 * tryAcquire() 在桶空时**返回等待时长而不是抛错**——调用方决定是等还是放弃。
 */
export class TokenBucket {
  constructor({ capacity, refillPerSecond, now = () => Date.now() }) {
    if (!(capacity > 0)) throw new Error('capacity must be positive')
    if (!(refillPerSecond > 0)) throw new Error('refillPerSecond must be positive')
    this.capacity = capacity
    this.refillPerSecond = refillPerSecond
    this.now = now
    this.tokens = capacity
    this.lastRefillMs = now()
  }

  /** 按经过时间补充令牌，封顶 capacity。 */
  refill() {
    const current = this.now()
    const elapsedMs = current - this.lastRefillMs
    if (elapsedMs <= 0) return
    this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.refillPerSecond)
    this.lastRefillMs = current
  }

  /**
   * 尝试取一个令牌。
   * @returns {{ ok: true } | { ok: false, waitMs: number }}
   */
  tryAcquire(cost = 1) {
    this.refill()
    if (this.tokens >= cost) {
      this.tokens -= cost
      return { ok: true }
    }
    const missing = cost - this.tokens
    return { ok: false, waitMs: Math.ceil((missing / this.refillPerSecond) * 1000) }
  }

  available() {
    this.refill()
    return this.tokens
  }
}

/**
 * Shopify GraphQL 成本漏桶。
 *
 * 与令牌桶的关键差异：**服务端会告诉我们真实余额**（extensions.cost.throttleStatus）。
 * 因此不能只按本地估算跑，要在每次响应后把本地状态对齐到服务端，
 * 否则客户端与服务端会持续漂移，最终一边以为有额度、一边被 429。
 */
export class CostLeakyBucket {
  constructor({ maxCost = 1000, defaultRestoreRate = 50, now = () => Date.now() }) {
    this.maxCost = maxCost
    this.defaultRestoreRate = defaultRestoreRate
    this.now = now
    this.currentlyAvailable = maxCost
    this.restoreRate = defaultRestoreRate
    this.lastSyncMs = now()
  }

  /** 按恢复速率补充，封顶 maxCost。 */
  refill() {
    const current = this.now()
    const elapsedSec = (current - this.lastSyncMs) / 1000
    if (elapsedSec <= 0) return
    this.currentlyAvailable = Math.min(this.maxCost, this.currentlyAvailable + elapsedSec * this.restoreRate)
    this.lastSyncMs = current
  }

  /**
   * 用服务端返回的 throttleStatus 校准本地状态。
   * 这是本类存在的核心理由：**信任服务端，不信任自己的估算**。
   */
  syncFromThrottleStatus(status) {
    if (!status || typeof status !== 'object') return
    const { currentlyAvailable, restoreRate } = status
    if (typeof currentlyAvailable === 'number' && Number.isFinite(currentlyAvailable)) {
      this.currentlyAvailable = Math.max(0, Math.min(this.maxCost, currentlyAvailable))
    }
    if (typeof restoreRate === 'number' && restoreRate > 0) this.restoreRate = restoreRate
    this.lastSyncMs = this.now()
  }

  /**
   * 预留一次查询的成本。
   * @returns {{ ok: true } | { ok: false, waitMs: number }}
   */
  reserve(cost) {
    if (!(cost >= 0)) throw new Error('cost must be non-negative')
    if (cost > this.maxCost) {
      // 单次查询本身就超预算：这不是等待能解决的问题，必须拆查询。
      throw new RateLimitError(`单次查询成本 ${cost} 超过上限 ${this.maxCost}，必须拆分查询`, { waitMs: 0 })
    }
    this.refill()
    if (this.currentlyAvailable >= cost) {
      this.currentlyAvailable -= cost
      return { ok: true }
    }
    const missing = cost - this.currentlyAvailable
    return { ok: false, waitMs: Math.ceil((missing / this.restoreRate) * 1000) }
  }

  available() {
    this.refill()
    return this.currentlyAvailable
  }
}
