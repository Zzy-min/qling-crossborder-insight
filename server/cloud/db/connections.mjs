import { encryptCredential, decryptCredential, credentialFingerprint, parseMasterKey } from '../security/crypto.mjs'

/**
 * 平台连接行的编解码与 SQL 参数（V2.0-A，Prompt 5 第 2/3 条的交界）。
 *
 * 这张表（`platform_connections`）在 schema 里早就定义好了：密文列、指纹列、
 * 唯一约束、RLS 策略一应俱全。但**没有任何代码往它写过一行**——
 * `crypto.mjs` 的 encrypt 也没有调用方。
 *
 * 这个模块补上那一半，并且刻意只做纯函数：不 import `pg`、不开连接、不发 SQL。
 * 理由有两个：
 *   1. 运行时依赖只有 4 个（dexie/react/react-dom/zod），引入驱动会破坏这条红线；
 *   2. 编解码逻辑一旦和驱动绑在一起，测试就必须有真数据库，
 *      而「密文格式写错了」这种缺陷完全可以在纯函数层测出来。
 *
 * 调用方拿到的是 `{ text, values }`，交给任意 PG 客户端执行即可。
 */

export class ConnectionRowError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConnectionRowError'
  }
}

/**
 * 哪些字段进密文。
 *
 * 只加密 accessToken 是不够的：refreshToken 同样是长期凭证，
 * 拿到它就能无限换取新的 access。两者必须一起封进同一个信封。
 * 平台的其余字段（platform/shopKey/expires）是索引与展示用的，不进密文——
 * 进密文就无法建唯一约束，也不查询不了。
 */
function sealPayload(credential) {
  return JSON.stringify({
    accessToken: credential.accessToken,
    refreshToken: credential.refreshToken ?? null,
  })
}

function unsealPayload(blob, key, tenantId) {
  const raw = decryptCredential(blob, key, tenantId)
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 密文能解开但内容不是 JSON：说明写侧用了别的格式，版本不匹配。
    // 这里必须炸——猜一个格式继续跑，等于拿错误的令牌去请求平台。
    throw new ConnectionRowError('凭据密文内容不是合法 JSON，可能是写入方版本不匹配')
  }
  if (typeof parsed?.accessToken !== 'string' || parsed.accessToken === '') {
    throw new ConnectionRowError('凭据密文缺少 accessToken')
  }
  return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken ?? null }
}

/**
 * 把一条平台连接凭据编成 INSERT 参数。
 *
 * `ON CONFLICT` 走的是 schema 里的 UNIQUE (tenant_id, platform, shop_key)：
 * 同一租户同一店铺只允许一条有效连接，重复写入应当更新而不是新增第二行——
 * 否则连接器在两条之间随机选，排查时会看到「令牌时好时坏」。
 *
 * @returns {{ text: string, values: unknown[] }}
 */
export function buildConnectionUpsert(credential, { tenantId, masterKey, masterKeyText, nowMs = Date.now() }) {
  if (!tenantId) throw new ConnectionRowError('缺少 tenantId：无法确定凭据归属')
  if (!credential?.platform) throw new ConnectionRowError('缺少 platform')
  if (!credential?.shopKey) throw new ConnectionRowError('缺少 shopKey')
  const key = masterKey ?? (masterKeyText ? parseMasterKey(masterKeyText) : null)
  if (!key) throw new ConnectionRowError('写入密文凭据必须提供主密钥')

  const blob = encryptCredential(sealPayload(credential), key, tenantId)
  const digest = credentialFingerprint(credential.accessToken)
  /** schema 的 CHECK 要求 `credential_blob ~ '^v[0-9]+\.'`，写侧先自校验一次，
   *  免得把格式错误留到数据库报错——那时错误信息里只有约束名，看不出是哪条凭据。 */
  if (!/^v[0-9]+\./.test(blob)) throw new ConnectionRowError('密文信封格式非法：' + blob.slice(0, 8))

  const expiresAt = Number.isFinite(credential.expiresAtMs) ? new Date(credential.expiresAtMs).toISOString() : null
  return {
    text: [
      'INSERT INTO platform_connections',
      '  (tenant_id, platform, shop_key, credential_blob, credential_digest, expires_at, status, updated_at)',
      'VALUES ($1, $2, $3, $4, $5, $6, $7, now())',
      'ON CONFLICT (tenant_id, platform, shop_key) DO UPDATE SET',
      '  credential_blob = EXCLUDED.credential_blob,',
      '  credential_digest = EXCLUDED.credential_digest,',
      '  expires_at = EXCLUDED.expires_at,',
      '  status = EXCLUDED.status,',
      '  updated_at = now()',
      'RETURNING id',
    ].join('\n'),
    values: [tenantId, credential.platform, credential.shopKey, blob, digest, expiresAt, 'active'],
  }
}

/**
 * 把数据库行还原成连接器能用的凭据。
 *
 * 返回的形状必须能被 `connectorCredentialSchema.parse` 接受——
 * 这两个模块分属 `server/cloud` 与 `server/platform-connectors`，
 * 中间没有类型约束，形状错位只会在执行那一刻暴露。
 */
export function credentialFromRow(row, { masterKey, masterKeyText, tenantId }) {
  if (!row) throw new ConnectionRowError('连接行为空')
  if (row.status && row.status !== 'active') {
    // 已撤销的连接不该被装配进连接器
    throw new ConnectionRowError('凭据状态为 ' + row.status + '，不可用于执行：' + (row.shop_key ?? row.shopKey))
  }
  const key = masterKey ?? (masterKeyText ? parseMasterKey(masterKeyText) : null)
  if (!key) throw new ConnectionRowError('读取密文凭据必须提供主密钥')

  const owner = tenantId ?? row.tenant_id ?? row.tenantId
  if (!owner) throw new ConnectionRowError('缺少 tenantId：AAD 不匹配会导致解密失败')
  const blob = row.credential_blob ?? row.credentialBlob
  if (typeof blob !== 'string' || blob === '') throw new ConnectionRowError('连接行缺少 credential_blob')

  const { accessToken, refreshToken } = unsealPayload(blob, key, owner)
  const expiresRaw = row.expires_at ?? row.expiresAtMs
  const expiresAtMs = expiresRaw === null || expiresRaw === undefined
    ? null
    : (expiresRaw instanceof Date ? expiresRaw.getTime() : new Date(expiresRaw).getTime())

  return {
    platform: row.platform,
    shopKey: row.shop_key ?? row.shopKey,
    accessToken,
    refreshToken,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
  }
}

/**
 * 把整批连接行转成凭据数组，供 `createConnectors` 的 `loadCredentials` 使用。
 *
 * 一行坏掉不该让整批都装不上，但也不能静默跳过——
 * 静默跳过的表现是「某个店铺莫名其妙不在列表里」，
 * 执行时报 unknown_shop，看起来像配置漏了。所以收集错误后一起抛。
 */
export function credentialsFromRows(rows, options) {
  const credentials = []
  const failures = []
  for (const row of rows ?? []) {
    try {
      credentials.push(credentialFromRow(row, options))
    } catch (error) {
      failures.push((row?.shop_key ?? row?.shopKey ?? '(未知店铺)') + ': ' + (error?.message ?? error))
    }
  }
  if (failures.length > 0) {
    throw new ConnectionRowError('有 ' + failures.length + ' 条凭据无法使用：\n' + failures.join('\n'))
  }
  return credentials
}
