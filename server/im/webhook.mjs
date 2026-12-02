import { SignatureError } from './contract.mjs'

/**
 * 把一次 IM 回调转成 HTTP 响应。
 *
 * 这一层的唯一职责是**把异常翻译成对外的状态码和日志级别**。
 * 业务判断（重复点击、过期、提议状态）全部在编排器里，这里不做第二遍。
 *
 * ── 为什么要按 SignatureError.code 分流 ──
 *
 * 上一轮给 SignatureError 加了 code，但没有任何生产代码消费它——
 * 加了等于没加。真正的后果是：部署时漏配 encryptKey，
 * 每个回调都会抛 missing_config，而如果这一层把「所有 SignatureError」
 * 一律当成 4xx 悄悄拒掉，运维只会看到一串「签名不匹配」，
 * 会去对方平台找原因，永远想不到是自己没配。
 *
 * 所以 missing_config 必须：
 * 1. 返回 500 而不是 401 —— 这是我方故障，不是对方的请求有问题；
 * 2. 走 error 级日志，而不是 debug。
 *
 * 反过来，signature_mismatch 返回 401 且**不回显原因**：
 * 告诉攻击者「你签名错了」等于给他一个校验预言机。
 */
const SIGNATURE_RESPONSE = {
  missing_config: { status: 500, body: { error: 'server_misconfigured' }, level: 'error' },
  signature_mismatch: { status: 401, body: { error: 'invalid_signature' }, level: 'warn' },
  malformed_callback: { status: 400, body: { error: 'invalid_callback' }, level: 'warn' },
  // 默认按「签名不可信」处理，不暴露内部细节。
  signature_invalid: { status: 401, body: { error: 'invalid_signature' }, level: 'warn' },
}

export function classifyInboundError(error) {
  if (!(error instanceof SignatureError)) {
    /**
     * 非签名错误说明验签已经过了，是后续处理出了岔子。
     * 返回 500——平台会重试，而重试是对的：这次失败可能只是瞬时的。
     */
    return {
      status: 500,
      body: { error: 'internal_error' },
      level: 'error',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  const mapped = SIGNATURE_RESPONSE[error.code] ?? SIGNATURE_RESPONSE.signature_invalid
  return { ...mapped, message: error.message }
}

/**
 * 处理一次回调并给出响应。
 *
 * @param {(event: object) => Promise<object>} handler 通常是 adapter.handleInbound
 * @param {object} event  原始回调（body 必须是原始字符串）
 * @param {(level: string, message: string) => void} [log]
 */
export async function handleInboundRequest(handler, event, log = () => {}) {
  try {
    const result = await handler(event)
    /**
     * 平台要求 200 + 特定 body 才算「已接收」，否则会重推。
     * 这里原样返回 handler 的结果，由各 adapter 负责形状。
     */
    return { status: 200, body: result }
  } catch (error) {
    const classified = classifyInboundError(error)
    log(classified.level, classified.message)
    /**
     * 5xx 可以带 message 供运维排查；4xx 一律不带——
     * 对方的请求有问题时，多说一个字都是在帮他试错。
     */
    return classified.status >= 500
      ? { status: classified.status, body: { ...classified.body, message: classified.message } }
      : { status: classified.status, body: classified.body }
  }
}
