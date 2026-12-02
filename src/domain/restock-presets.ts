import type { RestockPolicy } from './restock-engine'

/**
 * 补货面板与 App 共用的输入预置。
 *
 * 之所以单独成文件而不是放在组件里：App 需要初始 state，但**不应该**因此
 * 静态依赖整个面板组件——那会让面板再也没法被按需加载（Rollup 会直接把它
 * 并回主 chunk）。把纯数据搬出来，组件才能真正懒加载。
 */

export type RestockMarket = 'US' | 'EU' | 'JP' | 'UK'

/** 各市场默认币种。与补货引擎的币种枚举保持一致。 */
export const marketCurrency: Record<RestockMarket, 'USD' | 'EUR' | 'JPY' | 'GBP'> = {
  US: 'USD',
  EU: 'EUR',
  JP: 'JPY',
  UK: 'GBP',
}

export interface SkuSnapshotDraft {
  schemaVersion: 'qling-sku-snapshot/1'
  skuId: string
  productId: string
  market: RestockMarket
  currency: 'USD' | 'EUR' | 'JPY' | 'GBP'
  onHandQty: number
  inboundQty: number
  sold7d: number
  sold30d: number
  unitRetailPrice: number
}

/**
 * 默认快照：库存与销量全部为 0，币种按市场给出。
 *
 * 不预填任何"看起来合理"的销量——那会让用户在没看数据的情况下
 * 拿到一个编出来的补货建议。
 */
export function emptySkuSnapshot(skuId: string, productId: string, market: RestockMarket): SkuSnapshotDraft {
  return {
    schemaVersion: 'qling-sku-snapshot/1',
    skuId,
    productId,
    market,
    currency: marketCurrency[market],
    onHandQty: 0,
    inboundQty: 0,
    sold7d: 0,
    sold30d: 0,
    unitRetailPrice: 0,
  }
}

/**
 * 默认策略：覆盖天数等给保守占位值，但 unitPurchaseCost 保持 null。
 *
 * 采购成本未知就该是未知——填 0 会让毛利虚高，进而放过本该熔断的补货。
 */
export function defaultRestockPolicy(): RestockPolicy {
  return {
    schemaVersion: 'qling-restock-policy/1',
    targetDaysOfSupply: 45,
    leadTimeDays: 21,
    safetyBufferDays: 7,
    minimumOrderQty: 50,
    maxSingleRestockBudget: 10000,
    unitPurchaseCost: null,
    surgeThreshold: 2,
    dropThreshold: 0.5,
  }
}
