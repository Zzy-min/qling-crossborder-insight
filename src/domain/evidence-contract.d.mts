import type { ZodType } from 'zod'
import type { DatasetBundle, QuoteAnchor, Market, ReviewSentiment } from './types'

export type CategoryProfileId =
  | 'legacy-hardware-3c'
  | 'xuchang-wigs'
  | 'zhengzhou-apparel'
  | 'luohe-food'
  | 'general-crossborder'

export interface AspectDefinition {
  readonly id: string
  readonly labelZh: string
  /** 离线本地确定性规则回退使用的关键词（大小写不敏感）。 */
  readonly keywords: readonly string[]
}

/** 契约校验选项。缺省 categoryProfileId 等价于 'legacy-hardware-3c'。 */
export interface CategoryContractOptions {
  categoryProfileId?: CategoryProfileId
}

export interface AnchoredTheme {
  id: string
  aspectId: string
  productId: string
  market: Market
  label: string
  sentiment: ReviewSentiment
  quotes: QuoteAnchor[]
}

export interface AnchoredComplianceRisk {
  id: string
  label: string
  severity: 'low' | 'medium' | 'high'
  policyIds: string[]
}

export interface AnchoredOutput {
  themes: AnchoredTheme[]
  complianceRisks: AnchoredComplianceRisk[]
}

export const ASPECT_IDS: string[]
export const DEFAULT_CATEGORY_PROFILE_ID: CategoryProfileId
export const CATEGORY_PROFILE_IDS: readonly CategoryProfileId[]
export const CATEGORY_ASPECT_REGISTRY: Readonly<Record<CategoryProfileId, readonly AspectDefinition[]>>
export const anchoredOutputSchema: ZodType<AnchoredOutput>
export const quoteAnchorSchema: ZodType<QuoteAnchor>

/** 未注册的 profile ID 会抛错，不会静默回退到默认 profile。 */
export function resolveCategoryProfile(categoryProfileId?: CategoryProfileId | string): { id: CategoryProfileId; aspects: readonly AspectDefinition[] }
export function aspectIdsFor(categoryProfileId?: CategoryProfileId | string): string[]
export function isCategoryProfileId(value: unknown): value is CategoryProfileId
export function validateQuoteAnchor(value: unknown, dataset: DatasetBundle, scope?: { productId: string; market: Market }): QuoteAnchor
export function bindModelQuotes(value: unknown, dataset: DatasetBundle, options?: CategoryContractOptions): AnchoredOutput
export function validateAnchoredOutput(value: unknown, dataset: DatasetBundle, options?: CategoryContractOptions): AnchoredOutput
