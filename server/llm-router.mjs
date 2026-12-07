import {
  listProviderPresets,
  getProviderPreset,
  resolveActiveLlm,
  resolveModelCandidates,
  normalizeLlmEndpoint,
} from '@qlingzzy/qling-sdk/llm'
import { TaskCostLedger, DEFAULT_MODEL_PRICING } from '@qlingzzy/qling-sdk/metrics'

const DEFAULT_BASE_URL = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const DEFAULT_MODEL = 'qwen3.7-plus'

/**
 * Dual-tier LLM router + TaskCostLedger wrapper backed by `@qlingzzy/qling-sdk/llm`
 * and `@qlingzzy/qling-sdk/metrics`.
 *
 * - `extract`: lightweight model for `/api/analyze` structured review extraction.
 * - `reasoning`: reasoning/briefing model for `/api/explain-restock` and attribution.
 */
export function createLlmRouter(options = {}) {
  const defaultBaseUrl = normalizeLlmEndpoint(options.baseUrl || DEFAULT_BASE_URL)
  const defaultModel = options.model || DEFAULT_MODEL
  const extractModel = options.extractModel || process.env.QLING_EXTRACT_MODEL || defaultModel
  const reasoningModel = options.reasoningModel || process.env.QLING_REASONING_MODEL || defaultModel
  const defaultApiKey = options.apiKey ?? process.env.BAILIAN_API_KEY
  const provider = options.provider || 'bailian'
  const ledger = options.costLedger ?? new TaskCostLedger()
  const auditLedger = options.auditLedger ?? null
  const recorded = []

  function resolveRoute(taskType = 'extract') {
    const isReasoning = taskType === 'reasoning'
    const selectedModel = isReasoning ? reasoningModel : extractModel
    const endpoint = `${defaultBaseUrl.replace(/\/+$/, '')}/chat/completions`
    const candidates = resolveModelCandidates(provider, selectedModel)
    return {
      taskType: isReasoning ? 'reasoning' : 'extract',
      provider,
      baseUrl: defaultBaseUrl,
      endpoint,
      model: selectedModel,
      apiKey: defaultApiKey,
      candidates,
      tier: isReasoning ? 'deep' : 'fast',
    }
  }

  function resolveActive(overrides = {}) {
    return resolveActiveLlm({
      provider: overrides.provider ?? provider,
      baseUrl: overrides.baseUrl ?? defaultBaseUrl,
      model: overrides.model ?? defaultModel,
      apiKey: overrides.apiKey ?? defaultApiKey,
    })
  }

  async function recordUsage({ taskId, tenantId = 'default', model = defaultModel, usage }) {
    if (!usage || typeof usage !== 'object') return null
    const promptTokens = Number(usage.prompt_tokens ?? usage.promptTokens ?? 0)
    const completionTokens = Number(usage.completion_tokens ?? usage.completionTokens ?? 0)
    const cacheReadTokens = Number(
      usage.prompt_tokens_details?.cached_tokens ??
      usage.cache_read_input_tokens ??
      usage.cacheReadTokens ??
      0,
    )
    const cacheCreationTokens = Number(
      usage.cache_creation_input_tokens ?? usage.cacheCreationTokens ?? 0,
    )
    const key = taskId || `${tenantId}:${Date.now()}`
    const record = ledger.recordUsage(key, model, {
      promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
      completionTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
      cacheReadTokens: Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0,
      cacheCreationTokens: Number.isFinite(cacheCreationTokens) ? cacheCreationTokens : 0,
    })
    recorded.push({ ...record, tenantId })

    if (auditLedger && typeof auditLedger.append === 'function') {
      await auditLedger.append({
        type: 'cost_recorded',
        tenantId,
        taskId: key,
        model,
        costUsd: record.costUsd,
        costCny: record.costCny,
      })
    }
    return record
  }

  function getSummary({ tenantId, taskId } = {}) {
    if (taskId) {
      return ledger.summarizeTask(taskId)
    }
    const matching = tenantId
      ? recorded.filter((r) => r.tenantId === tenantId)
      : recorded

    let inputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let outputTokens = 0
    let totalCostUsd = 0
    let totalCostCny = 0
    let totalCacheSavingsUsd = 0
    for (const rec of matching) {
      inputTokens += rec.inputTokens
      cacheReadTokens += rec.cacheReadTokens
      cacheWriteTokens += rec.cacheWriteTokens
      outputTokens += rec.outputTokens
      totalCostUsd += rec.costUsd
      totalCostCny += rec.costCny
      totalCacheSavingsUsd += rec.cacheSavingsUsd
    }
    return {
      tenantId: tenantId ?? null,
      calls: matching.length,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      totalCostCny: Math.round(totalCostCny * 1_000_000) / 1_000_000,
      totalCacheSavingsUsd: Math.round(totalCacheSavingsUsd * 1_000_000) / 1_000_000,
    }
  }

  return {
    ledger,
    resolveRoute,
    resolveActive,
    recordUsage,
    getSummary,
    listPresets: () => listProviderPresets(),
    getPreset: (id) => getProviderPreset(id),
    defaultPricing: DEFAULT_MODEL_PRICING,
  }
}
