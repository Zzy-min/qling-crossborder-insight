import type { DatasetBundle, EvidenceRef, InsightReport } from './types'
// 摘要基元已抽到零依赖模块 digest.ts，这里保持导出面不变以免影响既有调用方。
import { canonicalJson, sha256Hex } from './digest.mjs'
export { canonicalJson, sha256Hex } from './digest.mjs'
import type { PricingScenario } from './market'

/**
 * 证据链指纹：把报告里所有可引用的事实做一次确定性序列化后取 SHA-256。
 * 同一份数据重复导出得到同一指纹；替换任意一条引用、改一次提及数，指纹都会变。
 * 时间戳和文字措辞不参与计算，避免同一份证据因为导出时间不同而换指纹。
 */
export interface EvidenceIntegrity {
  schemaVersion?: 'qling-evidence-chain/1' | 'qling-evidence-chain/2'
  coverage?: 'report-references' | 'scoped-dataset'
  algorithm: 'SHA-256'
  digest: string
  coveredThemes: number
  coveredEvidence: number
  coveredClaims: number
  context: string
}


function evidenceKey(reference: EvidenceRef): string {
  return [reference.evidenceType, reference.recordId, reference.capturedAt, reference.sourceUrl].join('|')
}

export function buildEvidencePayload(report: InsightReport, context: string): string {
  const themes = [...report.themes]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((theme) => ({
      id: theme.id,
      label: theme.label,
      sentiment: theme.sentiment,
      mentions: theme.mentions,
      quadrant: theme.quadrant ?? null,
      evidence: theme.evidence.map(evidenceKey).sort(),
    }))

  const risks = [...report.complianceRisks]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((risk) => ({
      id: risk.id,
      market: risk.market,
      label: risk.label,
      severity: risk.severity,
      evidence: risk.evidence.map(evidenceKey).sort(),
    }))

  return JSON.stringify({
    schema: 'qling-evidence-chain/1',
    context,
    providerMode: report.providerMode,
    ...(report.batchRun ? { batchRun: report.batchRun } : {}),
    opportunityScore: report.opportunityScore,
    scoreBreakdown: report.scoreBreakdown,
    dataQuality: {
      totalReviews: report.dataQuality.totalReviews,
      verifiedPurchaseRate: report.dataQuality.verifiedPurchaseRate,
      linkedProducts: report.dataQuality.linkedProducts,
      deduplicatedCount: report.dataQuality.deduplicatedCount,
      marketCoverage: [...report.dataQuality.marketCoverage].sort(),
    },
    evidenceCoverage: {
      totalClaims: report.evidenceCoverage.totalClaims,
      claimsWithEvidence: report.evidenceCoverage.claimsWithEvidence,
      reviewEvidenceCount: report.evidenceCoverage.reviewEvidenceCount,
      productEvidenceCount: report.evidenceCoverage.productEvidenceCount,
      policyEvidenceCount: report.evidenceCoverage.policyEvidenceCount,
      missingClaimIds: [...report.evidenceCoverage.missingClaimIds].sort(),
    },
    themes,
    risks,
  })
}

export interface IntegrityOptions {
  version: 2
  dataset?: DatasetBundle
}



export function buildEvidencePayloadV2(report: InsightReport, context: string, dataset?: DatasetBundle): string {
  const sorted = <Item,>(items: Item[]) => items.map((item) => canonicalJson(item)).sort()
  const references = (items: EvidenceRef[]) => sorted(items)
  return canonicalJson({
    schema: 'qling-evidence-chain/2',
    ...(report.evidenceProtocol ? { evidenceProtocol: report.evidenceProtocol } : {}),
    context,
    coverage: dataset ? 'scoped-dataset' : 'report-references',
    provenance: report.provenance ?? null,
    analysisVersion: report.analysisVersion ?? { rules: 'unknown', prompt: 'unknown', model: 'unknown' },
    providerMode: report.providerMode,
    ...(report.batchRun ? { batchRun: report.batchRun } : {}),
    opportunityScore: report.opportunityScore,
    scoreBreakdown: report.scoreBreakdown,
    dataQuality: report.dataQuality,
    evidenceCoverage: report.evidenceCoverage,
    themes: sorted(report.themes.map((theme) => ({ ...theme, evidence: references(theme.evidence) }))),
    risks: sorted(report.complianceRisks.map((risk) => ({ ...risk, evidence: references(risk.evidence) }))),
    dataset: dataset ? {
      provenance: dataset.provenance ?? null,
      products: sorted(dataset.products),
      reviews: sorted(dataset.reviews),
      policies: sorted(dataset.policies),
    } : null,
  })
}

export interface ScenarioIntegrity {
  schemaVersion: 'qling-pricing-scenario/1' | 'qling-pricing-scenario/2'
  formulaVersion: 'qling-contribution/1'
  algorithm: 'SHA-256'
  digest: string
}

export function buildScenarioIntegrity(scenario: PricingScenario): ScenarioIntegrity {
  const identity = { schemaVersion: scenario.target ? 'qling-pricing-scenario/2' as const : 'qling-pricing-scenario/1' as const, formulaVersion: 'qling-contribution/1' as const }
  return { ...identity, algorithm: 'SHA-256', digest: sha256Hex(canonicalJson({ ...identity, ...scenario })) }
}

export function buildEvidenceIntegrity(report: InsightReport, context: string, options?: IntegrityOptions): EvidenceIntegrity {
  const coveredEvidence = [...report.themes, ...report.complianceRisks]
    .reduce((total, item) => total + item.evidence.length, 0)
  return {
    schemaVersion: options ? 'qling-evidence-chain/2' : 'qling-evidence-chain/1',
    coverage: options?.dataset ? 'scoped-dataset' : 'report-references',
    algorithm: 'SHA-256',
    digest: sha256Hex(options ? buildEvidencePayloadV2(report, context, options.dataset) : buildEvidencePayload(report, context)),
    coveredThemes: report.themes.length,
    coveredEvidence,
    coveredClaims: report.evidenceCoverage.totalClaims,
    context,
  }
}

/** 界面与备忘录里显示指纹前缀，完整值仍然保留在导出产物中。 */
export function shortDigest(digest: string, length = 16): string {
  return digest.slice(0, length).toUpperCase()
}
