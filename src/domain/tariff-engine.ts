import { z } from 'zod'
// 只依赖摘要基元，不依赖证据链模块：税费引擎必须能独立部署与独立复用。
import { canonicalJson, sha256Hex } from './digest.mjs'

/**
 * 2026 美/欧/日/英版本化确定性税费引擎。
 *
 * 铁律：
 * 1. 全部金额由本模块纯函数计算，LLM 不参与任何数字。
 * 2. 不伪造缺失的税率、汇率或品项目数：缺输入即返回 'unknown'，并同时给出原因。
 * 3. 任何规则变更都必须新增 tariffVersion 或规则生效日期，历史结果可复算。
 * 4. 输出只是"估算"，不是报关结论；始终携带 limitations。
 */

export const tariffEngineVersion = 'qling-tariff/2026-12'

export type TariffMarket = 'US' | 'EU' | 'JP' | 'UK'
const marketSchema = z.enum(['US', 'EU', 'JP', 'UK'])
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}, '日期必须为有效的 YYYY-MM-DD')

const amount = z.number().finite().nonnegative()

/**
 * 引擎输入。所有费率类字段缺省即 unknown（null），引擎不会代入默认值。
 * 金额单位与 target.currency 一致；JP 场景请使用 JPY。
 */
export const tariffInputSchema = z.object({
  schemaVersion: z.literal('qling-tariff-input/1'),
  market: marketSchema,
  /** 报关/计税日期：同一批货在不同生效日适用不同规则。 */
  entryDate: isoDate,
  currency: z.enum(['USD', 'EUR', 'JPY', 'GBP']),
  /** 单件申报价值（非含税零售价）。 */
  declaredValuePerUnit: amount,
  /** 待计费品项数（同税则号 + 同品名）。EU 的 €3 / €2 按"品项"计，不按包裹或件数。 */
  distinctTariffItems: z.number().int().positive().max(10000),
  /** 该票货的实际件数，用于把整票固定费用摊到单件。 */
  unitsInShipment: z.number().int().positive().max(100000),
  /** MFN / 基础关税税率（0–1）。 */
  mfnRate: z.number().finite().min(0).max(1).nullable(),
  /** 附加关税税率（如 Section 301，0–1）。必须按 HS 编码逐项核对，不得套用纪念性单一税率。 */
  additionalDutyRate: z.number().finite().min(0).max(1).nullable(),
  /** 进口增值税率（EU/UK VAT、JP JCT）。 */
  vatRate: z.number().finite().min(0).max(1).nullable(),
  /** VAT 计税基数系数：JP 现行制度按零售价的 60% 作为 CIF 基数。null 表示使用申报价值。 */
  vatBaseFactor: z.number().finite().min(0).max(1).nullable().optional(),
  /** 是否适用低价豁免（如 JP CIF ≤ JPY 10,000 免征 JCT）。 */
  lowValueExempt: z.boolean().optional(),
  /** 用户已自行计入的额外固定费用（如清关代理费）。 */
  extraFixedCostPerShipment: amount.nullable().optional(),
  /** 原产国 ISO-3166 alpha-2（如 'CN'）。US 的 Section 301 强迫劳动关税按原产国判定。 */
  originCountry: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),
  /** 预估退货率（0–1）。用于计算退货导致的不可退费用损耗；null 表示未知。 */
  returnRate: z.number().finite().min(0).max(1).nullable().optional(),
}).strict()

export type TariffInput = z.infer<typeof tariffInputSchema>

export interface TariffLine {
  id: string
  label: string
  /** 整票金额；null 表示该行无法计算。 */
  amountPerShipment: number | null
  /** 摊到单件的金额；null 表示无法计算。 */
  amountPerUnit: number | null
  basis: string
  /** 该行引用的规则 ID（可回溯到 compliance-registry 或官方来源）。 */
  ruleIds: string[]
}

export interface TariffResult {
  schemaVersion: 'qling-tariff-result/1'
  engineVersion: typeof tariffEngineVersion
  market: TariffMarket
  entryDate: string
  currency: string
  status: 'unknown' | 'estimated'
  lines: TariffLine[]
  /** 以上 lines 的合计（整票 / 单件）。任一参与行未知则合计为 null。 */
  totalPerShipment: number | null
  totalPerUnit: number | null
  /** 单件期望的退货不可退费用损耗（整票含退货后的不可退费用 ÷ 件数）；null 表示不可计算。 */
  nonRefundableFeePerUnit: number | null
  /** 不可退费用明细（EU 处理费放行后不可退，是最典型的沉没成本）。 */
  nonRefundableFees: Array<{ id: string; label: string; amountPerShipment: number; reason: string }>
  /** 无法计算或需要人工确认的原因。 */
  unknownReasons: string[]
  limitations: string[]
  inputDigest: string
  resultDigest: string
}

export const tariffLimitations = [
  '本引擎输出为确定性估算，不是报关结论，也不构成法律或税务意见。',
  '关税归类（HS 编码）与适用税率必须由报关行/合规人员逐项核对，引擎不判定归类。',
  '未纳入项目：汇率损益、目的国州/省税、退运与销毁成本、仓储滞港费。',
  '所有费率缺省为未知；引擎绝不代入默认税率或用汇率猜测。',
]

/** EU 临时定额关税（€3/品项）：2026-07-01 起，适用至 2028-07-01。 */
export const EU_TEMPORARY_FLAT_DUTY = { amountPerItem: 3, currency: 'EUR', from: '2026-07-01', until: '2028-07-01', ruleId: 'eu-temporary-flat-duty-low-value' } as const
/** EU 处理费（€2/品项）：(EU) 2026/2152 自生效后第 10 天起适用（公布 2026-10-22）。 */
export const EU_UNION_HANDLING_FEE = { amountPerItem: 2, currency: 'EUR', from: '2026-11-01', ruleId: 'eu-union-handling-fee' } as const
/** EU 低价小包适用 €3 定额关税的申报价值上限。 */
export const EU_LOW_VALUE_THRESHOLD_EUR = 150
/** US de minimis 已无限期暂停：Entry Type 86 不再适用。 */
export const US_DE_MINIMIS_THRESHOLD = 0
/** US Section 301 强迫劳动关税：按 91 FR 47318 逐项公布的税率执行，此处仅为原产国为 CN 时的最低叠加提示值。 */
export const US_SEC301_FORCED_LABOR_RATE = 0.125
export const US_SEC301_EFFECTIVE_DATE = '2026-07-24'
/** JP 低价货物（LVG）JCT 免征门槛（按 CIF 计）。 */
export const JP_LVG_CIF_THRESHOLD_JPY = 10000
/** UK import VAT 标准税率与低价进口关税减免取消生效日。 */
export const UK_STANDARD_VAT_RATE = 0.2
export const UK_LOW_VALUE_THRESHOLD_GBP = 135
export const UK_LOW_VALUE_RELIEF_REMOVAL_DATE = '2028-10-01'

const inRange = (date: string, from: string, until?: string) => date >= from && (!until || date < until)

function line(id: string, label: string, amountPerShipment: number | null, units: number, basis: string, ruleIds: string[]): TariffLine {
  if (amountPerShipment === null || !Number.isFinite(amountPerShipment)) return { id, label, amountPerShipment: null, amountPerUnit: null, basis, ruleIds }
  const perUnit = amountPerShipment / units
  if (!Number.isFinite(perUnit)) return { id, label, amountPerShipment: null, amountPerUnit: null, basis, ruleIds }
  return { id, label, amountPerShipment, amountPerUnit: perUnit, basis, ruleIds }
}

/** 纯函数：按 market + entryDate 选择适用的费率规则。 */
export function evaluateTariff(raw: unknown): TariffResult {
  const input = tariffInputSchema.parse(raw)
  const units = input.unitsInShipment
  const value = input.declaredValuePerUnit
  const items = input.distinctTariffItems
  const lines: TariffLine[] = []
  const unknownReasons: string[] = []
  const nonRefundableFees: TariffResult['nonRefundableFees'] = []

  // 0) US Section 301 强迫劳动关税：按原产国 + 生效日叠加，不与用户填写的附加税率重复计算。
  let sec301Rate: number | null = 0
  let sec301Applied = false
  if (input.market === 'US') {
    if (input.originCountry === undefined || input.originCountry === null) {
      sec301Rate = null
      unknownReasons.push('未提供原产国，无法判定是否适用 Section 301 强迫劳动关税')
    } else if (input.originCountry === 'CN' && input.entryDate >= US_SEC301_EFFECTIVE_DATE) {
      sec301Rate = US_SEC301_FORCED_LABOR_RATE
      sec301Applied = true
    }
  }

  // 1) 基础/MFN 关税
  const additionalTotal = input.additionalDutyRate === null || sec301Rate === null ? null : input.additionalDutyRate + sec301Rate
  const dutyRate = input.mfnRate === null || additionalTotal === null ? null : input.mfnRate + additionalTotal
  if (dutyRate === null) {
    unknownReasons.push(input.mfnRate === null ? '缺少 MFN/基础关税税率' : '附加关税税率未知（须按 HS 编码核对后填写）')
    lines.push(line('duty', '基础及附加关税', null, units, 'MFN + 附加税率 × 申报价值', ['mfn', 'additional-duty']))
  } else {
    const ruleIds = sec301Applied ? ['mfn', 'additional-duty', 'us-section-301-forced-labor'] : ['mfn', 'additional-duty']
    const label = sec301Applied ? '基础关税（MFN）' : '基础及附加关税'
    lines.push(line('duty', label, value * dutyRate * units, units,
      `(MFN ${(input.mfnRate! * 100).toFixed(2)}% + 附加 ${(additionalTotal! * 100).toFixed(2)}%) × 申报价值`, ruleIds))
  }
  if (sec301Applied) {
    lines.push(line('sec301', 'Section 301 强迫劳动关税', value * US_SEC301_FORCED_LABOR_RATE * units, units,
      `原产国 ${input.originCountry}，自 ${US_SEC301_EFFECTIVE_DATE} 起叠加 ${(US_SEC301_FORCED_LABOR_RATE * 100).toFixed(1)}%；须按 HS 编码逐项核对 91 FR 47318 公布的适用税率`,
      ['us-section-301-forced-labor']))
  }

  // 2) 市场特定固定费用
  if (input.market === 'EU') {
    if (input.currency !== 'EUR') {
      unknownReasons.push('EU 的 €3/€2 定额费用只能以 EUR 计算；当前币种无法安全折算')
    }
    if (input.currency === 'EUR' && inRange(input.entryDate, EU_TEMPORARY_FLAT_DUTY.from, EU_TEMPORARY_FLAT_DUTY.until) && value <= EU_LOW_VALUE_THRESHOLD_EUR) {
      lines.push(line('eu-flat-duty', 'EU 临时定额关税', EU_TEMPORARY_FLAT_DUTY.amountPerItem * items, units,
        `€${EU_TEMPORARY_FLAT_DUTY.amountPerItem} × ${items} 个品项（申报价值 ≤ €${EU_LOW_VALUE_THRESHOLD_EUR}）`, [EU_TEMPORARY_FLAT_DUTY.ruleId]))
    }
    if (input.currency === 'EUR' && input.entryDate >= EU_UNION_HANDLING_FEE.from) {
      const handlingTotal = EU_UNION_HANDLING_FEE.amountPerItem * items
      lines.push(line('eu-handling', 'EU 处理费', handlingTotal, units,
        `€${EU_UNION_HANDLING_FEE.amountPerItem} × ${items} 个品项（放行后不可退，退货不退还）`, [EU_UNION_HANDLING_FEE.ruleId]))
      nonRefundableFees.push({ id: 'eu-handling', label: 'EU 处理费', amountPerShipment: handlingTotal, reason: '(EU) 2026/2152：清关放行后不可退，退货亦不退还' })
    }
  }

  if (input.market === 'UK' && input.entryDate >= UK_LOW_VALUE_RELIEF_REMOVAL_DATE && value <= UK_LOW_VALUE_THRESHOLD_GBP) {
    // 减免取消后，低价货物同样按基础关税计征；此处只是显式声明该规则已生效。
    lines.push(line('uk-lvi', 'UK 低价进口关税减免已取消', 0, units, `申报价值 ≤ £${UK_LOW_VALUE_THRESHOLD_GBP} 自 ${UK_LOW_VALUE_RELIEF_REMOVAL_DATE} 起不再免征关税`, ['uk-low-value-imports-duty-relief-removal']))
  }

  // 3) 进口 VAT / JCT
  let vatSubject = true
  let vatRuleIds = ['import-vat']
  let vatBasisNote = '以申报价值 + 关税为计税基数'
  if (input.market === 'JP') {
    vatRuleIds = ['jp-lvg-jct-reform-2028']
    if (input.entryDate < '2028-04-01' && value * items * units <= JP_LVG_CIF_THRESHOLD_JPY) vatSubject = false
    if (input.vatBaseFactor !== null && input.vatBaseFactor !== undefined) vatBasisNote = `以申报价值的 ${(input.vatBaseFactor * 100).toFixed(0)}% 作为 CIF 计税基数`
  }
  if (input.lowValueExempt === true) vatSubject = false
  // 美国没有联邦层面的通用进口增值税（仅按品类征收消费税）。因此 US + null
  // 表示"该市场不适用"，而不是"数据缺失"——把它报成 unknown 会让每一条美国
  // 估算都变成不可用，那才是真正的失真。
  const vatNotApplicable = input.market === 'US' && input.vatRate === null
  if (vatNotApplicable) {
    lines.push(line('vat', '进口增值税/消费税', 0, units, '美国无联邦进口增值税；品类消费税需按 HS 逐项核对后手工录入', vatRuleIds))
  } else if (input.vatRate === null) {
    unknownReasons.push('缺少进口增值税/消费税税率')
    lines.push(line('vat', '进口增值税/消费税', null, units, vatBasisNote, vatRuleIds))
  } else if (!vatSubject) {
    lines.push(line('vat', '进口增值税/消费税', 0, units, '适用低价豁免或用户声明免征', vatRuleIds))
  } else {
    // 关税未知时不能把 0 当成关税代入：VAT 基数 = 申报价值 + 关税，
    // 用 0 代替未知关税会算出一个**偏低但看起来确定**的数，这违反"缺输入即 unknown"。
    // 宁可整行返回 null，也不输出一个自己都不信的数字。
    if (dutyRate === null) {
      lines.push(line('vat', '进口增值税/消费税', null, units,
        `${vatBasisNote}；关税未知，VAT 基数无法确定`, vatRuleIds))
      unknownReasons.push('关税未知导致 VAT 计税基数不完整')
    } else {
      const base = value * (input.vatBaseFactor ?? 1) + value * dutyRate
      lines.push(line('vat', '进口增值税/消费税', base * input.vatRate * units, units,
        `${vatBasisNote} × ${(input.vatRate * 100).toFixed(2)}%`, vatRuleIds))
    }
  }

  // 4) 用户自报的额外固定费用
  const extra = input.extraFixedCostPerShipment
  if (extra !== null && extra !== undefined) lines.push(line('extra', '其他固定费用（用户提供）', extra, units, '用户自报，未独立核验', ['user-provided']))

  const calculable = lines.filter((item) => !unknownReasons.some((reason) => reason.length > 0) || item.amountPerShipment !== null)
  const allKnown = unknownReasons.length === 0
  const totalPerShipment = allKnown ? lines.reduce((sum, item) => sum + (item.amountPerShipment ?? 0), 0) : null
  const totalPerUnit = totalPerShipment === null ? null : totalPerShipment / units
  if (totalPerShipment !== null && !Number.isFinite(totalPerShipment)) throw new Error('税费计算超出有限数值范围')

  // 退货导致的不可退费用损耗：整票不可退费用按件摊分后，按预期退货率放大。
  // 退货率未知时不给数字（不默认 0），保持诚实。
  let nonRefundableFeePerUnit: number | null = null
  if (nonRefundableFees.length) {
    if (input.returnRate === null || input.returnRate === undefined) {
      unknownReasons.push('未提供退货率，无法计算退货导致的不可退费用损耗')
    } else {
      const sunk = nonRefundableFees.reduce((sum, fee) => sum + fee.amountPerShipment, 0)
      const perUnit = (sunk / units) * (1 + input.returnRate)
      if (Number.isFinite(perUnit)) nonRefundableFeePerUnit = perUnit
    }
  }

  const status: TariffResult['status'] = allKnown ? 'estimated' : 'unknown'
  const withoutDigest = {
    schemaVersion: 'qling-tariff-result/1' as const,
    engineVersion: tariffEngineVersion as typeof tariffEngineVersion,
    market: input.market,
    entryDate: input.entryDate,
    currency: input.currency,
    status,
    lines: calculable,
    totalPerShipment,
    totalPerUnit,
    nonRefundableFeePerUnit,
    nonRefundableFees: [...nonRefundableFees],
    unknownReasons: [...new Set(unknownReasons)],
    limitations: [...tariffLimitations],
    inputDigest: sha256Hex(canonicalJson({ schemaVersion: 'qling-tariff-input-digest/1', input })),
  }
  return { ...withoutDigest, resultDigest: sha256Hex(canonicalJson(withoutDigest)) }
}

/** 供 UI 直接展示的单件预估（未知时返回 null，绝不返回 0 冒充已知）。 */
export function estimatedDutyPerUnit(value: unknown): number | null {
  return evaluateTariff(value).totalPerUnit
}