import { z } from 'zod'
import type { Market, PolicyRow } from './types'

/**
 * 内置官方政策规则包（US / EU / JP / UK）。
 *
 * 设计纪律（与 compliance-review.ts 一致）：
 * 1. 每条条目的 sourceUrl 都是已人工核验的 HTTPS 官方/权威来源，verifiedAt 记录核验日期。
 * 2. summary 只陈述来源原文可核对的规则要点，不做法律结论、不宣称产品合规。
 * 3. 本模块输出的是"需要人工复核的风险提示"，不是准入判定；调用方必须保留这一限制说明。
 *
 * 所有条目均为参考提示，不构成法律意见。
 */
export const COMPLIANCE_REGISTRY_VERSION = 'qling-compliance-registry/2026-12'

export interface BuiltinPolicyDefinition extends Omit<PolicyRow, 'market'> {
  markets: Market[]
  /** 人工核验该来源与要点的日期（ISO date）。 */
  verifiedAt: string
  /** 该条目适用的官方来源标题，便于复核人员定位。 */
  sourceTitle: string
}

const US_ET86: BuiltinPolicyDefinition = {
  policyId: 'us-et86-de-minimis-suspension',
  markets: ['US'],
  authority: 'U.S. Customs and Border Protection',
  topic: 'de-minimis-entry-type-86-suspension',
  effectiveAt: '2026-06-24',
  summary: 'CBP 自 2026-06-24 起无限期暂停 $800 以下货件的 de minimis 行政豁免：经国际邮政网络以外所有运输方式的 ≤$800 货物必须使用正式或非正式报关程序。邮政渠道不适用 $80–$200 从量税分支。请按正式报关重新核对到岸成本。',
  sourceUrl: 'https://www.federalregister.gov/documents/2026/06/24/2026-12670/indefinite-suspension-of-the-de-minimis-exemption-for-merchandise-arriving-through-all-modes-other',
  sourceTitle: '91 FR 37789 — Indefinite suspension of the de minimis exemption',
  verifiedAt: '2026-12-01',
}

const US_SECTION_301: BuiltinPolicyDefinition = {
  policyId: 'us-section-301-forced-labor',
  markets: ['US'],
  authority: 'Office of the United States Trade Representative',
  topic: 'section-301-forced-labor-actions',
  effectiveAt: '2026-07-28',
  summary: 'USTR 在 60 项强迫劳动进口禁令相关 301 调查中作出行动决定（91 FR 47318）。具体税号与加征税率须按 HS 编码逐项核对公告与官方附件，不得按纪念性单一税率套用。',
  sourceUrl: 'https://www.federalregister.gov/documents/2026/07/28/2026-15181/notice-of-actions-in-section-301-investigations-of-acts-policies-and-practices-of-various-economies',
  sourceTitle: '91 FR 47318 — Notice of actions in Section 301 investigations',
  verifiedAt: '2026-12-01',
}

const US_FCC: BuiltinPolicyDefinition = {
  policyId: 'us-fcc-marketing-claims',
  markets: ['US'],
  authority: 'Federal Communications Commission',
  topic: 'device-marketing-claims',
  effectiveAt: '2026-01-01',
  summary: '宣传材料不得在实际适用的是合规声明或授权程序时，把产品表述为已获得 FCC 批准。请按设备实际适用的 FCC 程序核对宣传措辞，并保留测试与授权凭证。',
  sourceUrl: 'https://www.fcc.gov/oet/ea/rfdevice',
  sourceTitle: 'FCC — Radio Frequency Devices: Equipment Authorization',
  verifiedAt: '2026-12-01',
}

const EU_TEMPORARY_FLAT_FEE: BuiltinPolicyDefinition = {
  policyId: 'eu-temporary-flat-duty-low-value',
  markets: ['EU'],
  authority: 'European Commission (Taxation and Customs Union)',
  topic: 'temporary-flat-duty-low-value-consignments',
  effectiveAt: '2026-07-01',
  summary: '自 2026-07-01 起，欧盟对价值不超过 €150 的境外低价小包按每个品项征收临时 €3 定额关税，取代此前至 2026-06-30 适用的免税待遇；该临时定额关税适用至 2028-07-01，其后按商品类型适用通常关税。费用按"品项"而非包裹或件数计征，请按同税则号与品名拆分核对。',
  sourceUrl: 'https://taxation-customs.ec.europa.eu/news/guidance-and-legal-text-temporary-flat-fee-low-value-imports-which-will-apply-until-1-july-2028-2026-06-08_en',
  sourceTitle: 'European Commission — Guidance on temporary flat fee on low-value imports',
  verifiedAt: '2026-12-01',
}

const EU_UNION_HANDLING_FEE: BuiltinPolicyDefinition = {
  policyId: 'eu-union-handling-fee',
  markets: ['EU'],
  authority: 'European Commission (Delegated Regulation (EU) 2026/2152)',
  topic: 'union-handling-fee-per-item',
  effectiveAt: '2026-11-01',
  summary: '依据 (EU) 2026/2152，为 (EU) 2026/2108 第 20(2) 条设立的欧盟处理费金额确定为每品项 €2；该规例于《官方公报》公布之日生效，并自生效后第 10 天起适用（公布日期 2026-10-22）。该费用在海关放行后不可退回，因此退货不会退还该笔费用。',
  sourceUrl: 'https://eur-lex.europa.eu/eli/reg_del/2026/2152/oj/eng',
  sourceTitle: 'Commission Delegated Regulation (EU) 2026/2152',
  verifiedAt: '2026-12-01',
}

const EU_RADIO_EQUIPMENT: BuiltinPolicyDefinition = {
  policyId: 'eu-common-charger-scope',
  markets: ['EU'],
  authority: 'European Commission',
  topic: 'common-charger-scope-and-usb-pd',
  effectiveAt: '2024-12-28',
  summary: '欧盟通用充电器规则仅适用于特定类别的无线电设备。请核实所售商品及其随附或单售充电器是否落入适用范围，并核实 USB-C 与 USB PD 声明，不得假定普遍合规。',
  sourceUrl: 'https://single-market-economy.ec.europa.eu/sectors/electrical-and-electronic-engineering-industries-eei/radio-equipment-directive-red/one-common-charging-solution-all_en',
  sourceTitle: 'European Commission — Radio Equipment Directive: one common charging solution',
  verifiedAt: '2026-12-01',
}

const JP_LVG_JCT: BuiltinPolicyDefinition = {
  policyId: 'jp-lvg-jct-reform-2028',
  markets: ['JP'],
  authority: 'Japan National Tax Agency / Customs (2026 tax reform)',
  topic: 'low-value-goods-jct-threshold-reform',
  effectiveAt: '2028-04-01',
  summary: '现行制度下，按 CIF 价计 JPY 10,000 以下的低价货物（LVG）免征关税与进口消费税；皮革制品与针织服装等若干品类不适用该免税。2026 年税制改革对跨境电子商务进口货物规定新的消费税义务，按财政年度自 2028-03-31 起适用；进口环节的具体计征方式与起征点请以生效后的官方通告为准，此处仅作成本压力情景提示。',
  sourceUrl: 'https://www.ey.com/en_jp/technical/ey-japan-tax-library/tax-alerts/2026/tax-alerts-02-17',
  sourceTitle: 'EY Japan Tax Alert 2026-02-17 — JCT on Low-Value Goods',
  verifiedAt: '2026-12-01',
}

const UK_LVI_REFORM: BuiltinPolicyDefinition = {
  policyId: 'uk-low-value-imports-duty-relief-removal',
  markets: ['UK'],
  authority: 'HM Government / HM Treasury',
  topic: 'low-value-imports-duty-relief-removal',
  effectiveAt: '2028-10-01',
  summary: '英国自 2028 年 10 月起取消对 £135 及以下低价进口货物的关税减免（原计划 2029 年 3 月，政府已提前六个月）。该措施属海关改革，进口环节的 UK Global Tariff 归类与清关代理安排需另行核实。',
  sourceUrl: 'https://www.gov.uk/government/news/government-backs-high-street-with-acceleration-of-cheap-import-reforms-and-crackdown-on-dodgy-online-sellers',
  sourceTitle: 'GOV.UK — Government accelerates reform of cheap import customs treatment',
  verifiedAt: '2026-12-01',
}

const UK_UKCA_CE: BuiltinPolicyDefinition = {
  policyId: 'uk-ukca-ce-marking',
  markets: ['UK'],
  authority: 'Department for Business and Trade',
  topic: 'ukca-ce-marking-parallel-recognition',
  effectiveAt: '2024-01-01',
  summary: '在大不列颠市场投放受管制的制成品时，须按适用法规确认采用 UKCA 还是 CE 标识，并核对产品所适用的具体法规范围。标识选择与过渡安排请以择业法规官方指引为准。',
  sourceUrl: 'https://www.gov.uk/guidance/placing-ukca-or-ce-marked-products-on-the-market-in-great-britain',
  sourceTitle: 'GOV.UK — Placing UKCA or CE marked products on the market in Great Britain',
  verifiedAt: '2026-12-01',
}

const EU_PPWR_ERN: BuiltinPolicyDefinition = {
  policyId: 'eu-ppwr-ern-registration',
  markets: ['EU'],
  authority: 'European Commission / Amazon Europe EPR',
  topic: 'eu-ppwr-ern-mandatory-compliance',
  effectiveAt: '2026-08-12',
  summary: '欧盟《包装与包装废弃物法规》（PPWR）相关生产者责任延伸（EPR）与 ERN 注册要求自 2026-08-12 起强制生效。请逐国核对各成员国 ERN 登记与包装标签合规状态，不替代正式法律审核。',
  sourceUrl: 'https://sellercentral-europe.amazon.com/help/hub/reference/external/G22AA5MS5P7TLNYM',
  sourceTitle: 'EU PPWR — Packaging and Packaging Waste Regulation ERN Requirements',
  verifiedAt: '2026-12-07',
}

const US_CPSC_EFILING: BuiltinPolicyDefinition = {
  policyId: 'us-cpsc-efiling-certificate',
  markets: ['US'],
  authority: 'U.S. Consumer Product Safety Commission',
  topic: 'cpsc-efiling-certificate-transmission',
  effectiveAt: '2026-07-08',
  summary: '美国 CPSC 电子申报（eFiling）要求进口受监管消费品在入境报关时通过 ACE 传输产品合规证书（CPC/GCC）数据要素。请核对具体 HTS 编码是否落入强制 eFiling 范围。',
  sourceUrl: 'https://nexuscompliance.com/tag/united-states/',
  sourceTitle: 'US CPSC eFiling & Product Safety Compliance Updates',
  verifiedAt: '2026-12-07',
}

const JP_PSE_DOMESTIC_ADMIN: BuiltinPolicyDefinition = {
  policyId: 'jp-pse-psc-domestic-administrator',
  markets: ['JP'],
  authority: 'Ministry of Economy, Trade and Industry (METI)',
  topic: 'pse-psc-domestic-administrator-requirement',
  effectiveAt: '2025-12-25',
  summary: '日本修订电气用品安全法（PSE）及消费生活用制品安全法（PSC）要求海外特定电商卖家指定日本国内管理人（Domestic Administrator）并履行备案与安全责任。请核对电器的 PSE 菱形/圆形标识与国内管理人资质。',
  sourceUrl: 'https://airtrade.jp/en/japan-product-safety-regulations-en/',
  sourceTitle: 'Japan Revised PSE / PSC Domestic Administrator Regulations',
  verifiedAt: '2026-12-07',
}

export const BUILTIN_POLICIES: readonly BuiltinPolicyDefinition[] = Object.freeze([
  US_ET86, US_SECTION_301, US_FCC, US_CPSC_EFILING,
  EU_TEMPORARY_FLAT_FEE, EU_UNION_HANDLING_FEE, EU_RADIO_EQUIPMENT, EU_PPWR_ERN,
  JP_LVG_JCT, JP_PSE_DOMESTIC_ADMIN,
  UK_LVI_REFORM, UK_UKCA_CE,
])

const httpsUrl = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname.includes('.')
  } catch { return false }
}, '政策来源必须为不含凭证的 HTTPS 地址')

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}, '日期必须为有效的 YYYY-MM-DD')

/** 用户导入或内置挂载的 PolicyRow 校验：HTTPS 来源、合法市场、上限由调用方控制。 */
export const policyImportSchema = z.object({
  policyId: z.string().trim().min(1).max(120),
  market: z.enum(['US', 'EU', 'JP', 'UK']),
  authority: z.string().trim().min(1).max(200),
  topic: z.string().trim().min(1).max(200),
  effectiveAt: isoDate,
  summary: z.string().trim().min(1).max(2000),
  sourceUrl: httpsUrl,
}).strict()

export const POLICY_ROW_LIMIT = 200

export const complianceLimitation = '内置官方政策仅为参考提示，不替代人工合规复核与法律意见；系统不会据此宣称商品已合规或已获准入。'

/**
 * 按商品覆盖的市场解析内置政策条目（纯函数）。
 * 只会返回 markets 与请求市场相交的条目；顺序固定，便于生成稳定指纹。
 */
export function resolveBuiltinPolicies(markets: Market[]): PolicyRow[] {
  const requested = new Set(markets)
  const rows: PolicyRow[] = []
  for (const definition of BUILTIN_POLICIES) {
    if (!definition.markets.some((market) => requested.has(market))) continue
    for (const market of definition.markets) {
      if (!requested.has(market)) continue
      const { markets: _markets, verifiedAt: _verifiedAt, sourceTitle: _sourceTitle, ...row } = definition
      rows.push(policyImportSchema.parse({ ...row, market }) as PolicyRow)
    }
  }
  return rows
}

/** 内置条目的稳定 ID 集合，用于区分"内置官方"与"用户提供"来源。 */
export const BUILTIN_POLICY_IDS: ReadonlySet<string> = new Set(BUILTIN_POLICIES.map((item) => item.policyId))
