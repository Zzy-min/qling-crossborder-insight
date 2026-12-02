import { z } from 'zod'
import { canonicalJson, sha256Hex } from './digest.mjs'
import { evaluateTariff, type TariffInput, type TariffResult } from './tariff-engine'

/**
 * 补货引擎版本。任何公式变化都必须升版本号——
 * 历史补货建议要能被审计复算，所以版本必须可回指。
 */
export const restockEngineVersion = 'qling-restock-engine/2026-12' as const

const nonNegative = z.number().finite().nonnegative()

export const restockPolicySchema = z.object({
  schemaVersion: z.literal('qling-restock-policy/1'),
  /** 目标可售天数：低于它就进入补货窗口。 */
  targetDaysOfSupply: z.number().finite().positive().max(365),
  /** 采购提前期（天）。补货量必须覆盖提前期内的销量，否则等于没补。 */
  leadTimeDays: z.number().finite().nonnegative().max(365),
  /** 安全库存天数。 */
  safetyBufferDays: z.number().finite().nonnegative().max(180),
  /** 铺货/补货的最小起订量。 */
  minimumOrderQty: z.number().int().positive().max(100000),
  /** 单次补货金额红线（与 snapshot.currency 同币种）。 */
  maxSingleRestockBudget: nonNegative,
  /** 单位采购成本。null 表示未知——未知时段引擎不会编造毛利。 */
  unitPurchaseCost: nonNegative.nullable(),
  /** 动销突增判定倍数：近 7 日日均 / 近 30 日日均 超过它即标记。 */
  surgeThreshold: z.number().finite().positive().max(50),
  /** 动销骤降判定比例：低于它即标记。 */
  dropThreshold: z.number().finite().min(0).max(1),
}).strict()

export type RestockPolicy = z.infer<typeof restockPolicySchema>

export const skuInventorySnapshotSchema = z.object({
  schemaVersion: z.literal('qling-sku-snapshot/1'),
  skuId: z.string().min(1).max(200),
  productId: z.string().min(1).max(200),
  market: z.enum(['US', 'EU', 'JP', 'UK']),
  currency: z.enum(['USD', 'EUR', 'JPY', 'GBP']),
  /** 当前可售库存。 */
  onHandQty: z.number().int().nonnegative(),
  /** 在途数量（已下单未入库）。 */
  inboundQty: z.number().int().nonnegative(),
  /** 近 7 日已售件数。 */
  sold7d: z.number().int().nonnegative(),
  /** 近 30 日已售件数。 */
  sold30d: z.number().int().nonnegative(),
  /** 单件零售价（与 currency 同币种）。 */
  unitRetailPrice: nonNegative,
}).strict()

export type SkuInventorySnapshot = z.infer<typeof skuInventorySnapshotSchema>

export type RestockVerdict = 'restock' | 'watch' | 'sufficient' | 'unknown'

export interface RestockEvaluation {
  schemaVersion: 'qling-restock-result/1'
  engineVersion: typeof restockEngineVersion
  skuId: string
  market: SkuInventorySnapshot['market']
  /** 评估时的库存快照。结果自包含，下游（卡片/文案）不必再传一次。 */
  onHandQty: number
  inboundQty: number
  unitRetailPrice: number
  verdict: RestockVerdict
  /** 平滑日均销量：0.6 * (sold7d/7) + 0.4 * (sold30d/30)。 */
  velocity: number
  daysOfSupply: number | null
  /** 建议补货量；unknown 时为 null，绝不填 0 冒充结论。 */
  suggestedOrderQty: number | null
  /** 预计资金占用 = suggestedOrderQty * unitPurchaseCost。 */
  estimatedCapitalNeed: number | null
  /** 单位贡献毛利（零售价 - 采购成本 - 单件税费）。 */
  unitContributionMargin: number | null
  unitContributionMarginRate: number | null
  surge: boolean
  drop: boolean
  circuitBreakerTriggered: boolean
  circuitBreakerReasons: string[]
  tariff: TariffResult | null
  limitations: string[]
  inputDigest: string
  resultDigest: string
}

export const restockLimitations = [
  '本引擎输出为确定性估算，不是采购指令；下单前需人工确认供应商报价与交期。',
  '销量平滑只使用 7/30 日窗口，无法识别促销脉冲、季节性与断货截断造成的低估。',
  '单件税费来自 tariff-engine；税率缺省为未知时毛利与熔断判断会降级而不是猜测。',
  '未纳入项目：仓储费、退货处理人工成本、平台佣金阶梯、汇率损益。',
]

/**
 * 评估单个 SKU 的补货需求。纯函数：同样的输入永远得到同样的结果与 digest。
 *
 * 熔断优先级高于补货建议——资金或毛利越线时，即使建议量为正也会被拦下，
 * 目的是在人工审批卡片上强制暴露风险，而不是让系统默默下单。
 */
export async function evaluateSkuRestock(
  snapshotInput: SkuInventorySnapshot,
  policyInput: RestockPolicy,
  tariffInput?: TariffInput | null,
): Promise<RestockEvaluation> {
  const snapshot = skuInventorySnapshotSchema.parse(snapshotInput)
  const policy = restockPolicySchema.parse(policyInput)
  const inputDigest = await sha256Hex(canonicalJson({ snapshot, policy, tariffInput: tariffInput ?? null }))

  const reasons: string[] = []
  const limitations = [...restockLimitations]

  // 平滑日均销量：短期权重更高，但保留 30 日基线以免单日暴冲主导决策。
  const velocity = 0.6 * (snapshot.sold7d / 7) + 0.4 * (snapshot.sold30d / 30)
  const shortDaily = snapshot.sold7d / 7
  const longDaily = snapshot.sold30d / 30
  const surge = longDaily > 0 && shortDaily / longDaily >= policy.surgeThreshold
  const drop = longDaily > 0 && shortDaily / longDaily <= policy.dropThreshold

  const available = snapshot.onHandQty + snapshot.inboundQty
  const daysOfSupply = velocity > 0 ? available / velocity : null
  if (daysOfSupply === null) limitations.push('近期无销量，可售天数无法计算；请人工确认是否为滞销款。')

  // 补货量要同时覆盖提前期与安全库存，再减去已在途。
  const targetQty = Math.ceil(velocity * (policy.leadTimeDays + policy.safetyBufferDays + policy.targetDaysOfSupply))
  const rawGap = targetQty - available
  let suggestedOrderQty: number | null = rawGap > 0 ? Math.max(rawGap, policy.minimumOrderQty) : 0
  if (suggestedOrderQty === 0 && daysOfSupply === null) suggestedOrderQty = null

  // 税费：只有调用方明确传入 tariff 输入时才计算，避免用默认税率冒充结论。
  let tariff: TariffResult | null = null
  if (tariffInput) {
    try {
      tariff = evaluateTariff(tariffInput)
    } catch (caught) {
      limitations.push(`税费输入不合法，毛利按未知处理：${caught instanceof Error ? caught.message : '未知错误'}`)
    }
  }

  let unitContributionMargin: number | null = null
  let unitContributionMarginRate: number | null = null
  if (policy.unitPurchaseCost === null || policy.unitPurchaseCost === undefined) {
    limitations.push('未提供单位采购成本，毛利与毛利率按未知处理。')
  } else if (tariff && tariff.totalPerUnit === null) {
    limitations.push('税费合计未知（部分税率缺失），毛利无法计算。')
  } else {
    const unitTax = tariff ? tariff.totalPerUnit! : 0
    unitContributionMargin = snapshot.unitRetailPrice - policy.unitPurchaseCost - unitTax
    if (snapshot.unitRetailPrice > 0) unitContributionMarginRate = unitContributionMargin / snapshot.unitRetailPrice
  }

  const estimatedCapitalNeed = suggestedOrderQty !== null && policy.unitPurchaseCost !== null
    ? suggestedOrderQty * policy.unitPurchaseCost
    : null

  // 熔断：资金红线与毛利红线。两者都必须给出可读原因，便于审批卡片直接展示。
  if (estimatedCapitalNeed !== null && estimatedCapitalNeed > policy.maxSingleRestockBudget) {
    reasons.push(`预计资金占用 ${estimatedCapitalNeed.toFixed(2)} 超过单次补货红线 ${policy.maxSingleRestockBudget.toFixed(2)}`)
  }
  if (unitContributionMargin !== null && unitContributionMargin <= 0) {
    reasons.push(`单位贡献毛利 ${unitContributionMargin.toFixed(2)} 小于等于 0，补货会亏损`)
  }
  if (unitContributionMargin === null && suggestedOrderQty !== null && suggestedOrderQty > 0) {
    limitations.push('毛利未知时仍给出补货量，请在审批前补齐采购成本与税率。')
  }

  let verdict: RestockVerdict
  if (daysOfSupply === null) verdict = suggestedOrderQty && suggestedOrderQty > 0 ? 'watch' : 'unknown'
  else if (daysOfSupply <= policy.leadTimeDays + policy.safetyBufferDays) verdict = 'restock'
  else if (daysOfSupply <= policy.targetDaysOfSupply) verdict = 'watch'
  else verdict = 'sufficient'

  const base = {
    schemaVersion: 'qling-restock-result/1' as const,
    engineVersion: restockEngineVersion,
    skuId: snapshot.skuId,
    market: snapshot.market,
    onHandQty: snapshot.onHandQty,
    inboundQty: snapshot.inboundQty,
    unitRetailPrice: snapshot.unitRetailPrice,
    verdict,
    velocity,
    daysOfSupply,
    suggestedOrderQty,
    estimatedCapitalNeed,
    unitContributionMargin,
    unitContributionMarginRate,
    surge,
    drop,
    circuitBreakerTriggered: reasons.length > 0,
    circuitBreakerReasons: reasons,
    tariff,
    limitations,
    inputDigest,
  }
  const resultDigest = await sha256Hex(canonicalJson(base))
  return { ...base, resultDigest }
}
