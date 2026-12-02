import { describe, expect, it, vi } from 'vitest'
import { explainRestock, immediateExplainer } from './restock-explain-runner'
import { evaluateSkuRestock, type RestockPolicy } from './restock-engine'
import { defaultRestockPolicy, emptySkuSnapshot } from './restock-presets'
import { validateExplainerOutput } from './restock-explainer'

async function makeEvaluation(overrides: { policy?: Partial<RestockPolicy> } = {}) {
  const snapshot = { ...emptySkuSnapshot('SKU-E', 'P-E', 'US'), onHandQty: 20, inboundQty: 5, sold7d: 70, sold30d: 300, unitRetailPrice: 39.9 }
  const policy: RestockPolicy = { ...defaultRestockPolicy(), unitPurchaseCost: 12, ...overrides.policy }
  return evaluateSkuRestock(snapshot, policy, null)
}

describe('explainRestock 正常路径', () => {
  it('模型输出合法时采用模型文案', async () => {
    const evaluation = await makeEvaluation()
    const result = await explainRestock(evaluation, async () => ({
      headline: '补货建议待审批',
      rationale: `库存 ${evaluation.onHandQty}，在途 ${evaluation.inboundQty}`,
      riskNotice: null,
    }))
    expect(result.source).toBe('model')
    expect(result.degradedReason).toBeNull()
    expect(result.output.headline).toBe('补货建议待审批')
  })

  it('把提示词与白名单载荷一起传给端口', async () => {
    const evaluation = await makeEvaluation()
    let call: { systemPrompt: string; payload: Record<string, unknown> } | null = null
    await explainRestock(evaluation, async (input) => {
      call = { systemPrompt: input.systemPrompt, payload: input.payload as unknown as Record<string, unknown> }
      return { headline: '补货建议待审批', rationale: '库存 20', riskNotice: null }
    })
    expect(call).not.toBeNull()
    expect(call!.systemPrompt).toContain('Qling Crossborder Insight')
    expect(call!.payload.skuId).toBe('SKU-E')
    // 白名单之外的东西绝不出现在载荷里
    expect('unitRetailPrice' in call!.payload).toBe(false)
  })
})

describe('explainRestock 降级路径', () => {
  it('端口抛错时退回兜底文案，并记录原因', async () => {
    const evaluation = await makeEvaluation()
    const result = await explainRestock(evaluation, async () => { throw new Error('network down') })
    expect(result.source).toBe('fallback')
    expect(result.degradedReason).toContain('network down')
    expect(result.output.headline).toBeTruthy()
  })

  it('模型编造数字时被拦下并降级', async () => {
    const evaluation = await makeEvaluation()
    const result = await explainRestock(evaluation, async () => ({
      headline: '建议补货 99999 件',
      rationale: '库存充足',
      riskNotice: null,
    }))
    expect(result.source).toBe('fallback')
    expect(result.degradedReason).toContain('无法回溯的数字')
    // 兜底文案里的数字必须来自引擎
    expect(result.output.rationale).toContain(String(evaluation.onHandQty))
  })

  it('熔断时缺少 riskNotice 被判定不合法', async () => {
    const evaluation = await makeEvaluation({ policy: { maxSingleRestockBudget: 1 } })
    expect(evaluation.circuitBreakerTriggered).toBe(true)
    const result = await explainRestock(evaluation, async () => ({
      headline: '补货建议待审批',
      rationale: '库存充足',
      riskNotice: null,
    }))
    expect(result.source).toBe('fallback')
    expect(result.degradedReason).toContain('缺少 riskNotice')
  })

  it('headline 超长被拒绝', async () => {
    const evaluation = await makeEvaluation()
    const result = await explainRestock(evaluation, async () => ({
      headline: '一'.repeat(30),
      rationale: '库存 20',
      riskNotice: null,
    }))
    expect(result.source).toBe('fallback')
    expect(result.degradedReason).toContain('超过 24 字')
  })

  it('端口完全不理会 signal 时仍按超时返回（不依赖端口配合）', async () => {
    const evaluation = await makeEvaluation()
    const startedAt = Date.now()
    const result = await explainRestock(
      evaluation,
      () => new Promise(() => { /* 永不 resolve，也不看 signal */ }),
      { timeoutMs: 30 },
    )
    const elapsed = Date.now() - startedAt
    expect(result.source).toBe('fallback')
    expect(result.degradedReason).toContain('超时')
    // 关键：确实在超时附近返回，而不是挂死
    expect(elapsed).toBeLessThan(1000)
  })

  it('调用前已中止时直接降级，不发请求', async () => {
    const evaluation = await makeEvaluation()
    const controller = new AbortController()
    controller.abort()
    const port = vi.fn(async () => ({ headline: 'x', rationale: 'y', riskNotice: null }))
    const result = await explainRestock(evaluation, port, { signal: controller.signal })
    expect(port).not.toHaveBeenCalled()
    expect(result.source).toBe('fallback')
    expect(result.degradedReason).toBe('调用已取消')
  })

  it('外部中止会中断正在进行的调用', async () => {
    const evaluation = await makeEvaluation()
    const controller = new AbortController()
    const promise = explainRestock(evaluation, ({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }), { signal: controller.signal, timeoutMs: 5000 })
    controller.abort()
    const result = await promise
    expect(result.source).toBe('fallback')
  })
})

describe('降级文案本身必须可用', () => {
  it('熔断时兜底文案包含熔断原因', async () => {
    const evaluation = await makeEvaluation({ policy: { maxSingleRestockBudget: 1 } })
    const result = immediateExplainer(evaluation)
    expect(result.source).toBe('fallback')
    expect(result.output.riskNotice).toContain('已熔断')
    expect(result.output.riskNotice).toContain('红线')
  })

  it('兜底文案能通过自身的校验（自洽）', async () => {
    const evaluation = await makeEvaluation()
    const result = immediateExplainer(evaluation)
    const validated = validateExplainerOutput(result.output, {
      skuId: evaluation.skuId,
      onHandQty: evaluation.onHandQty,
      inboundQty: evaluation.inboundQty,
      daysOfSupply: evaluation.daysOfSupply,
      suggestedOrderQty: evaluation.suggestedOrderQty,
      estimatedCapitalNeed: evaluation.estimatedCapitalNeed,
      unitContributionMarginRate: evaluation.unitContributionMarginRate,
      circuitBreakerTriggered: evaluation.circuitBreakerTriggered,
      circuitBreakerReasons: evaluation.circuitBreakerReasons,
      tariffTotalPerUnit: null,
    })
    expect(validated.ok).toBe(true)
  })

  it('immediateExplainer 不说自己来自模型', async () => {
    const evaluation = await makeEvaluation()
    expect(immediateExplainer(evaluation).source).toBe('fallback')
  })
})
