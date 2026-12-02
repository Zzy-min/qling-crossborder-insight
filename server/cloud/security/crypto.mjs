import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual, createHash } from 'node:crypto'

/**
 * 平台凭证加解密（AES-256-GCM）。
 *
 * 为什么是 GCM 而不是 CBC：CBC 只保证机密性，密文被篡改后仍然能解出
 * 一段看起来正常的垃圾数据。凭证解密出垃圾数据的后果是——连接器拿着
 * 错误 token 去调平台，触发风控。GCM 的认证标签让篡改**在解密时就失败**。
 *
 * 密钥管理：主密钥来自环境变量，必须 32 字节。生产应接入 KMS，
 * 这里保留 `masterKey` 注入点是为了让测试不需要真密钥。
 */

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32

/** 密文封装版本。将来换算法时可以在不解旧数据的前提下共存。 */
export const ENVELOPE_VERSION = 1

export class CryptoError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CryptoError'
  }
}

/**
 * 从字符串解析主密钥。
 *
 * 接受 64 位十六进制（32 字节）或 32 字节 base64。**不接受任意短字符串**——
 * 允许弱密钥等于让加密变成装饰。
 */
export function parseMasterKey(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new CryptoError('缺少主密钥')
  }
  const value = raw.trim()
  if (/^[a-f0-9]{64}$/i.test(value)) {
    const key = Buffer.from(value, 'hex')
    if (key.length !== KEY_BYTES) throw new CryptoError('主密钥长度必须是 32 字节')
    return key
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length !== KEY_BYTES) {
    throw new CryptoError('主密钥必须是 64 位十六进制或 32 字节 base64')
  }
  return decoded
}

/**
 * 加密。输出格式：`v1.<iv_b64>.<tag_b64>.<cipher_b64>`
 *
 * 用点分隔的文本而非裸二进制：凭证要能存进 TEXT 字段、能进日志排查、
 * 能在 SQL 里肉眼比对，免得为了看一眼就得写解码脚本。
 *
 * @param {string} plaintext
 * @param {Buffer} masterKey 32 字节
 * @param {Buffer} [aad] 附加认证数据，通常传 tenantId
 */
export function encryptCredential(plaintext, masterKey, aad) {
  if (typeof plaintext !== 'string' || plaintext === '') {
    throw new CryptoError('待加密内容为空')
  }
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_BYTES) {
    throw new CryptoError('主密钥必须是 32 字节')
  }
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, masterKey, iv)
  // 把 tenantId 绑进密文：密文被搬到别的租户下会解密失败。
  // 这是防御"复制粘贴攻击"的关键，不是可选优化。
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v${ENVELOPE_VERSION}.${iv.toString('base64')}.${tag.toString('base64')}.${ciphertext.toString('base64')}`
}

export function decryptCredential(envelope, masterKey, aad) {
  if (typeof envelope !== 'string') throw new CryptoError('密文格式非法')
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_BYTES) {
    throw new CryptoError('主密钥必须是 32 字节')
  }
  const parts = envelope.split('.')
  if (parts.length !== 4) throw new CryptoError('密文格式非法')
  const [version, ivB64, tagB64, cipherB64] = parts
  if (version !== `v${ENVELOPE_VERSION}`) {
    throw new CryptoError(`不支持的密文版本：${version}`)
  }
  const iv = Buffer.from(ivB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new CryptoError('密文 IV 或认证标签长度非法')
  }
  const decipher = createDecipheriv(ALGORITHM, masterKey, iv)
  if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'))
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(Buffer.from(cipherB64, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    // 篡改、错密钥、错租户都会走到这里。不区分原因——区分了就是给攻击者做预言机。
    throw new CryptoError('解密失败：密钥错误、数据被篡改或租户不匹配')
  }
}

/**
 * 凭证指纹。用于审计与去重，**不用于解密**。
 *
 * 存指纹而不是明文：日志、审计、去重判断都不需要看到真实 token。
 */
export function credentialFingerprint(plaintext) {
  return createHash('sha256').update(String(plaintext ?? ''), 'utf8').digest('hex')
}

/** 定时安全比较，用于校验传入密钥是否一致（如密钥轮换校验）。 */
export function keysEqual(left, right) {
  if (!Buffer.isBuffer(left) || !Buffer.isBuffer(right) || left.length !== right.length) return false
  return timingSafeEqual(left, right)
}
