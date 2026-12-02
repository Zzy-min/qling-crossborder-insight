import {
  RESTOCK_EXPLAINER_PROMPT_VERSION,
  buildExplainerPayload,
  fallbackExplainer,
  restockExplainerPrompt,
  validateExplainerOutput,
  type ExplainerOutput,
  type ExplainerPayload,
} from './restock-explainer'
import type { RestockEvaluation } from './restock-engine'

/**
 * 解读文案的编排层：把「该不该问模型」「模型说了算不算」这两个判定集中在这里。
 *
 * 设计原则：
 * 1. **熔断时绝不拦截审批**——文案失败不能让人工审批卡住，只能降级。
 * 2. **降级必须记录原因**——用户有权知道看到的是模型写的还是兜底写的。
 * 3. **不把买家原文送进提示词**——载荷走白名单，见 EXPLAINER_PAYLOAD_FIELDS。
 */

export type ExplainerSource = 'model' | 'fallback'

export interface ExplainerResult {
  output: ExplainerOutput
  source: ExplainerSource
  /** 降级原因；source 为 model 时为 null。 */
  degradedReason: string | null
  /** 提示词版本，便于审计「这条文案是哪个版本生成的」。 */
  promptVersion: string
}

/** 注入的模型调用端口。返回解析后的 JSON；抛错或超时都算失败。 */
export type ExplainerPort = (input: {
  systemPrompt: string
  payload: ExplainerPayload
  signal?: AbortSignal
}) => Promise<unknown>

export interface ExplainerOptions {
  /** 模型调用超时。默认 8 秒——审批卡片等不起更久。 */
  timeoutMs?: number
  /** 外部中止信号（例如组件卸载）。 */
  signal?: AbortSignal
}

/**
 * 生成解读文案。
 *
 * 永远返回结果，永不抛错——这是它存在的意义。
 * 调用方不需要 try/catch，只需看 source 决定是否加「自动生成」标记。
 */
export async function explainRestock(
  evaluation: RestockEvaluation,
  port: ExplainerPort,
  options: ExplainerOptions = {},
): Promise<ExplainerResult> {
  const payload = buildExplainerPayload(evaluation)
  const timeoutMs = options.timeoutMs ?? 8000

  const degrade = (reason: string): ExplainerResult => ({
    output: fallbackExplainer(payload),
    source: 'fallback',
    degradedReason: reason,
    promptVersion: RESTOCK_EXPLAINER_PROMPT_VERSION,
  })

  // 已经中止就不必发请求。
  if (options.signal?.aborted) return degrade('调用已取消')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onExternalAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onExternalAbort)

  // 超时不能只靠 AbortSignal：端口实现可能根本不监听 signal（第三方 SDK、
  // 封装层忘记透传都很常见）。审批卡片必须有个确定的返回时间，
  // 所以这里额外用 race 兜底——signal 是「请停止」，race 是「到此为止」。
  let timedOut = false
  const timeoutGate = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => {
      timedOut = true
      reject(new Error('aborted'))
    })
  })

  let raw: unknown
  try {
    raw = await Promise.race([
      port({ systemPrompt: restockExplainerPrompt, payload, signal: controller.signal }),
      timeoutGate,
    ])
  } catch (caught) {
    if (timedOut) {
      return degrade(options.signal?.aborted ? '调用已取消' : `模型调用超时（${timeoutMs} ms）`)
    }
    return degrade(`模型调用失败：${caught instanceof Error ? caught.message : '未知错误'}`)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
  }

  const validated = validateExplainerOutput(raw, payload)
  if (!validated.ok) return degrade(`模型输出未通过校验：${validated.reason}`)

  return {
    output: validated.value,
    source: 'model',
    degradedReason: null,
    promptVersion: RESTOCK_EXPLAINER_PROMPT_VERSION,
  }
}

/**
 * 把评估结果压成卡片可直接展示的解读区数据。
 *
 * 单独抽出来是因为 UI 需要「先有兜底可看，再异步换模型版本」——
 * 兜底文案是同步可得的，不该让用户盯着空白等网络。
 */
export function immediateExplainer(evaluation: RestockEvaluation): ExplainerResult {
  return {
    output: fallbackExplainer(buildExplainerPayload(evaluation)),
    source: 'fallback',
    degradedReason: null,
    promptVersion: RESTOCK_EXPLAINER_PROMPT_VERSION,
  }
}
