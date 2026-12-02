import { z } from 'zod'

/**
 * 原 15 个硬件演示类目 ID。
 * 作为默认兼容集完整保留：缺省 categoryProfileId 时，契约与改造前 100% 一致。
 */
export const ASPECT_IDS = ['thermal', 'port-reset', 'food-jam', 'app-wifi', 'cleaning-corner', 'fan-noise', 'cold-attenuation', 'solar-throttle', 'durability', 'usability', 'capacity', 'charging', 'packaging', 'value', 'other']

const OTHER_ASPECT = { id: 'other', labelZh: '其他', keywords: [] }

/**
 * 可插拔产业带类目注册表。
 * 每个 profile 描述一个真实产业带的评论方面（aspect）与离线确定性关键词，
 * 解决河南产业带（许昌假发、郑州女装、漯河食品）评论全部坍缩为 other 的问题。
 */
export const CATEGORY_ASPECT_REGISTRY = Object.freeze({
  'legacy-hardware-3c': Object.freeze([
    { id: 'thermal', labelZh: '高负载发热', keywords: ['hot', 'heat', 'overheat'] },
    { id: 'port-reset', labelZh: '多口切换中断', keywords: ['interrupt', 'reset', 'second device'] },
    { id: 'food-jam', labelZh: '下粮卡顿与防卡机制', keywords: ['kibble', 'clog', 'dispense', 'silicone impeller'] },
    { id: 'app-wifi', labelZh: 'App断连与离线容灾', keywords: ['loses 2.4ghz', 'wifi connection after router', 'app disconnect'] },
    { id: 'cleaning-corner', labelZh: '死角残留与抗菌材质', keywords: ['unreachable corners', 'slime accumulates', 'hard to clean corners'] },
    { id: 'fan-noise', labelZh: '风扇高频噪音', keywords: ['cooling fan kicks in', 'fan whine', 'loud fan noise'] },
    { id: 'cold-attenuation', labelZh: '低温容量衰减', keywords: ['winter camp', 'below freezing', 'below 0°c'] },
    { id: 'solar-throttle', labelZh: '太阳能充电压降限流', keywords: ['mppt controller', 'solar input voltage', 'throttles input'] },
    { id: 'durability', labelZh: '耐用性与质量', keywords: ['broke', 'broken', 'defective', 'stopped working'] },
    { id: 'usability', labelZh: '易用性与说明', keywords: ['hard to use', 'instructions', 'confusing'] },
    { id: 'capacity', labelZh: '容量与续航', keywords: ['capacity', 'battery life', 'mah'] },
    { id: 'charging', labelZh: '充电速度与协议', keywords: ['charge speed', 'slow charge', 'pd', 'usb-c'] },
    { id: 'packaging', labelZh: '包装与物流损毁', keywords: ['packaging', 'damaged box', 'dented'] },
    { id: 'value', labelZh: '性价比', keywords: ['overpriced', 'not worth', 'cheaply made'] },
    OTHER_ASPECT,
  ]),
  'xuchang-wigs': Object.freeze([
    { id: 'lace-melt', labelZh: '蕾丝隐形与贴合度', keywords: ['lace', 'hd lace', 'knots', 'blend', 'scalp', 'hairline'] },
    { id: 'shedding-tangling', labelZh: '掉发与打结', keywords: ['shed', 'shedding', 'tangle', 'tangling', 'matting', 'knotting'] },
    { id: 'density-length', labelZh: '发量密度与长度虚标', keywords: ['thin', 'density', 'shorter than', 'true to length', 'not the length'] },
    { id: 'cap-fit', labelZh: '头套尺码与松紧', keywords: ['cap', 'too small', 'too tight', 'head size', 'ear tab', 'adjustable strap'] },
    { id: 'odor-chemical', labelZh: '异味与化学处理', keywords: ['smell', 'odor', 'odour', 'chemical', 'corn chip', 'factory smell'] },
    OTHER_ASPECT,
  ]),
  'zhengzhou-apparel': Object.freeze([
    { id: 'sizing-fit', labelZh: '尺码偏码与版型', keywords: ['runs small', 'runs large', 'size up', 'size down', 'too tight', 'fit'] },
    { id: 'fabric-sheer', labelZh: '面料透薄与起球', keywords: ['see through', 'sheer', 'thin fabric', 'pilling', 'cheap material'] },
    { id: 'stitching-zipper', labelZh: '做工线头与拉链', keywords: ['stitching', 'seam', 'zipper', 'loose thread', 'ripped'] },
    { id: 'color-drift', labelZh: '实物色差', keywords: ['color', 'colour', 'darker than', 'not as pictured', 'faded'] },
    { id: 'return-reason', labelZh: '退货与尺码退换成本', keywords: ['returned', 'return', 'refund', 'exchange'] },
    OTHER_ASPECT,
  ]),
  'luohe-food': Object.freeze([
    { id: 'shelf-life-damage', labelZh: '效期临期与包装破损', keywords: ['expired', 'stale', 'crushed', 'broken seal', 'leaking'] },
    { id: 'taste-texture', labelZh: '口味与口感差异', keywords: ['too spicy', 'too salty', 'bland', 'texture', 'aftertaste'] },
    { id: 'allergen-label', labelZh: '过敏原与成分标签', keywords: ['ingredients', 'allergen', 'nutrition label', 'english label'] },
    { id: 'fda-customs-hold', labelZh: '清关延迟与检验扣留', keywords: ['customs', 'delayed', 'damaged in transit', 'melted', 'held at'] },
    OTHER_ASPECT,
  ]),
  'general-crossborder': Object.freeze([
    { id: 'durability', labelZh: '耐用性与质量', keywords: ['broke', 'broken', 'defective', 'stopped working'] },
    { id: 'usability', labelZh: '易用性与说明', keywords: ['hard to use', 'instructions', 'confusing'] },
    { id: 'packaging', labelZh: '包装与物流损毁', keywords: ['packaging', 'damaged box', 'dented'] },
    { id: 'value', labelZh: '性价比', keywords: ['overpriced', 'not worth', 'cheaply made'] },
    OTHER_ASPECT,
  ]),
})

/** 缺省 profile：任何未声明的调用方都得到改造前的行为。 */
export const DEFAULT_CATEGORY_PROFILE_ID = 'legacy-hardware-3c'
export const CATEGORY_PROFILE_IDS = Object.freeze(Object.keys(CATEGORY_ASPECT_REGISTRY))

export function isCategoryProfileId(value) {
  return typeof value === 'string' && Object.hasOwn(CATEGORY_ASPECT_REGISTRY, value)
}

/**
 * 解析 profile ID。缺省返回默认 profile；未注册的 ID 明确抛错，
 * 绝不静默回退——静默回退会让许昌假发评论再次坍缩进 other。
 */
export function resolveCategoryProfile(categoryProfileId) {
  const id = categoryProfileId ?? DEFAULT_CATEGORY_PROFILE_ID
  if (!isCategoryProfileId(id)) throw new Error(`unknown_category_profile: ${String(id)}`)
  return { id, aspects: CATEGORY_ASPECT_REGISTRY[id] }
}

/** 按 profile 返回合法 aspectId 列表（含 other），顺序稳定，供 UI 与 prompt 使用。 */
export function aspectIdsFor(categoryProfileId) {
  return resolveCategoryProfile(categoryProfileId).aspects.map((aspect) => aspect.id)
}

function aspectEnum(categoryProfileId) {
  const aspects = resolveCategoryProfile(categoryProfileId).aspects
  return z.enum(aspects.map((aspect) => aspect.id))
}

const identifier = z.string().trim().min(1).max(120)
const market = z.enum(['US', 'EU', 'JP', 'UK'])
export const quoteAnchorSchema = z.object({ reviewId: identifier, field: z.enum(['title', 'body']), quote: z.string().min(1).max(50000), start: z.number().int().nonnegative(), end: z.number().int().positive() }).strict()

function outputSchemaFor(categoryProfileId) {
  return z.object({
    themes: z.array(z.object({ id: identifier, aspectId: aspectEnum(categoryProfileId), productId: identifier, market, label: z.string().trim().min(1).max(200), sentiment: z.enum(['positive', 'negative', 'neutral', 'mixed']), quotes: z.array(quoteAnchorSchema).min(1).max(100) }).strict()).max(20),
    complianceRisks: z.array(z.object({ id: identifier, label: z.string().trim().min(1).max(200), severity: z.enum(['low', 'medium', 'high']), policyIds: z.array(identifier).min(1).max(50) }).strict()).max(20),
  }).strict()
}

/** 缺省 profile 的输出 schema；保持导出以兼容既有调用方。 */
export const anchoredOutputSchema = outputSchemaFor(DEFAULT_CATEGORY_PROFILE_ID)

function splitSurrogate(text, offset) {
  return offset > 0 && offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset])
}

export function validateQuoteAnchor(value, dataset, scope) {
  const anchor = quoteAnchorSchema.parse(value)
  const review = dataset.reviews.find((item) => item.reviewId === anchor.reviewId)
  const product = review && dataset.products.find((item) => item.productId === review.productId)
  if (!review || !product || (scope && (product.productId !== scope.productId || product.market !== scope.market))) throw new Error('invalid_quote_scope')
  const text = review[anchor.field]
  if (anchor.start >= anchor.end || anchor.end > text.length || splitSurrogate(text, anchor.start) || splitSurrogate(text, anchor.end) || text.slice(anchor.start, anchor.end) !== anchor.quote) throw new Error('invalid_quote_text')
  return anchor
}

export function validateAnchoredOutput(value, dataset, options = {}) {
  const result = outputSchemaFor(options.categoryProfileId).parse(value)
  if (new Set(result.themes.map((theme) => theme.id)).size !== result.themes.length || new Set(result.complianceRisks.map((risk) => risk.id)).size !== result.complianceRisks.length) throw new Error('duplicate_claim_id')
  for (const theme of result.themes) {
    if (!dataset.products.some((product) => product.productId === theme.productId && product.market === theme.market)) throw new Error('invalid_theme_scope')
    for (const anchor of theme.quotes) validateQuoteAnchor(anchor, dataset, theme)
  }
  for (const risk of result.complianceRisks) {
    const policies = risk.policyIds.map((policyId) => dataset.policies.find((policy) => policy.policyId === policyId))
    if (policies.some((policy) => !policy) || new Set(policies.map((policy) => policy.market)).size !== 1) throw new Error('invalid_policy_scope')
  }
  return result
}

export function bindModelQuotes(value, dataset, options = {}) {
  const output = structuredClone(value)
  if (!Array.isArray(output?.themes)) throw new Error('invalid_output_shape')
  for (const theme of output.themes) {
    if (!Array.isArray(theme?.quotes)) throw new Error('missing_quotes')
    for (const anchor of theme.quotes) {
      if (anchor?.start !== undefined || anchor?.end !== undefined) continue
      if (!anchor || !['title', 'body'].includes(anchor.field) || typeof anchor.quote !== 'string' || !anchor.quote) throw new Error('invalid_quote_text')
      const review = dataset.reviews.find((row) => row.reviewId === anchor.reviewId)
      if (!review) throw new Error('invalid_quote_scope')
      const original = review[anchor.field]
      const start = original.indexOf(anchor.quote)
      if (start < 0 || original.indexOf(anchor.quote, start + 1) !== -1) throw new Error('invalid_or_ambiguous_quote')
      anchor.start = start
      anchor.end = start + anchor.quote.length
    }
  }
  return validateAnchoredOutput(output, dataset, options)
}
