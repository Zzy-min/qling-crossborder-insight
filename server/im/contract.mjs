import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/**
 * IM 适配层公共契约（V2.0-C）。
 *
 * 传输层（飞书 WSClient / 钉钉 Stream）只在各自文件里，这里放的是
 * **与厂商无关**的三件事：
 *
 * 1. 验签：两个平台都签，但算法与字段名不同，需要各自实现后归一。
 * 2. 回调解析：把厂商 payload 归一成 handleApprovalCallback 的入参。
 * 3. 卡片渲染：把 ApprovalCardModel 渲染成厂商的卡片 JSON。
 *
 * 关键设计：**这一层不做任何业务判断**。验签失败就拒，验签通过就交给
 * 编排器——重复点击、过期、提议状态全都由编排器统一处理，
 * 避免"传输层先拦一次、编排层再拦一次"的双重规则。
 */

/**
 * 回调验签失败。
 *
 * `code` 区分两类完全不同的失败：
 *
 * - `signature_mismatch`：对方的签名对不上。可能是伪造，也可能是密钥配错。
 * - `missing_config`：**我方没配密钥**，压根没法验。
 *
 * 这两件事在调用方看来原来一模一样——都只是一个 SignatureError。
 * 部署时漏配 encryptKey，所有回调都会被当成伪造签名拒掉，
 * 而运维只看到一串「签名不匹配」，会往对方身上找原因。
 */
export class SignatureError extends Error {
  constructor(message, code = 'signature_invalid') {
    super(message)
    this.name = 'SignatureError'
    this.code = code
  }
}

/** 常量时间比较，避免用字符串 === 泄露前缀匹配长度。 */
export function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''), 'utf8')
  const b = Buffer.from(String(right ?? ''), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * 飞书事件回调签名。
 *
 * 飞书的规则：对 `${timestamp}${nonce}${encryptKey}${body}` 做 SHA-256，
 * 与 header 里的 signature 比对。timestamp 同时用于防重放，
 * 但**本层不判断重放窗口**——那是编排器的职责，重复处理会导致两套不一致的窗口。
 */
export function verifyFeishuSignature({ timestamp, nonce, body, encryptKey, signature }) {
  if (!signature) throw new SignatureError('缺少签名')
  if (!encryptKey) throw new SignatureError('缺少 encrypt key，无法验签', 'missing_config')
  const raw = `${timestamp ?? ''}${nonce ?? ''}${encryptKey}${body ?? ''}`
  const expected = createHash('sha256').update(raw).digest('hex')
  if (!safeEqual(expected, signature)) throw new SignatureError('签名不匹配', 'signature_mismatch')
  return true
}

/**
 * 钉钉 Stream 模式回调签名。
 *
 * 钉钉用 HMAC-SHA256(timestamp + '\n' + secret) 得到 sign。
 * 注意它的 secret 是机器人加签密钥，不是 appSecret，混用会一直验签失败。
 */
export function verifyDingTalkSignature({ timestamp, sign, appSecret }) {
  if (!sign) throw new SignatureError('缺少签名')
  if (!appSecret) throw new SignatureError('缺少加签密钥，无法验签', 'missing_config')
  const expected = createHmac('sha256', appSecret).update(`${timestamp ?? ''}\n`).digest('base64')
  if (!safeEqual(expected, sign)) throw new SignatureError('签名不匹配', 'signature_mismatch')
  return true
}

/**
 * 幂等键构造。
 *
 * 刻意把 tenant / proposal / operator 都编进去：同一张卡片上
 * 「同一个人的同一次点击」才算重放，不同人各自点击应当各自留痕。
 * 少了 operator 会让第二个审批人拿不到自己那条审计记录。
 */
export function buildIdempotencyKey({ tenantId, proposalId, operatorId, action }) {
  return `${tenantId}:${proposalId}:${operatorId}:${action}`
}

/** SHA-256 十六进制。用于审计指纹与回执展示。 */
export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * 归一化动作名。
 *
 * 飞书与钉钉的按钮 value 命名不同，用户也可能传中文。
 * 这里集中映射，避免每个适配器各写一份 if-else 然后慢慢分叉。
 */
const ACTION_ALIASES = new Map([
  ['approve', 'approve'], ['approve_execute', 'approve'], ['批准执行', 'approve'], ['同意', 'approve'],
  ['modify', 'modify'], ['modify_quantity', 'modify'], ['修改数量', 'modify'],
  ['reject', 'reject'], ['reject_proposal', 'reject'], ['驳回', 'reject'],
])

export function normalizeAction(raw) {
  if (typeof raw !== 'string') return null
  return ACTION_ALIASES.get(raw.trim().toLowerCase()) ?? ACTION_ALIASES.get(raw.trim()) ?? null
}
