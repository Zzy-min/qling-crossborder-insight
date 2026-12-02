import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildConnectionUpsert, credentialFromRow, credentialsFromRows } from './cloud/db/connections.mjs'
import { connectorCredentialSchema } from './platform-connectors/contract.mjs'

/**
 * `platform_connections` 的编解码。
 *
 * 这张表在 schema 里定义得很完整（密文列、指纹列、唯一约束、RLS），
 * 但在此之前没有任何代码往它写过——`encryptCredential` 连调用方都没有。
 * 本轮补上写侧，并把它与连接器契约对齐。
 *
 * 为什么必须测跨模块形状：这个模块属于 `server/cloud`，
 * 连接器契约属于 `server/platform-connectors`，两者之间没有类型约束。
 * 字段名写错一个，只有执行那一刻才会暴露。
 */

const KEY_TEXT = 'a'.repeat(64)
const TENANT = '11111111-1111-4111-8111-111111111111'

const sample = {
  platform: 'ebay', shopKey: 'my-shop',
  accessToken: 'tok-abc', refreshToken: 'ref-xyz', expiresAtMs: 1_767_225_600_000,
}

function upsert(credential = sample, extra = {}) {
  return buildConnectionUpsert(credential, { tenantId: TENANT, masterKeyText: KEY_TEXT, nowMs: 1_767_225_600_000, ...extra })
}

function rowFrom(query, overrides = {}) {
  return {
    tenant_id: query.values[0], platform: query.values[1], shop_key: query.values[2],
    credential_blob: query.values[3], credential_digest: query.values[4],
    expires_at: query.values[5], status: query.values[6],
    ...overrides,
  }
}

test('连接行：SQL 参数与 schema 列顺序一致', async () => {
  const query = upsert()
  assert.match(query.text, /INSERT INTO platform_connections/)
  assert.match(query.text, /ON CONFLICT \(tenant_id, platform, shop_key\) DO UPDATE/)
  assert.equal(query.values.length, 7)
  assert.equal(query.values[0], TENANT)
  assert.equal(query.values[1], 'ebay')
  assert.equal(query.values[2], 'my-shop')
})

test('连接行：密文信封满足 schema 的 CHECK 约束', async () => {
  // schema 要求 credential_blob ~ '^v[0-9]+\.'
  const query = upsert()
  assert.match(query.values[3], /^v[0-9]+\./)
  // 且绝不含明文
  assert.ok(!query.values[3].includes('tok-abc'))
  assert.ok(!query.values[3].includes('ref-xyz'))
})

test('连接行：指纹是 64 位小写 hex，且不含明文', async () => {
  const query = upsert()
  assert.match(query.values[4], /^[a-f0-9]{64}$/)
  assert.notEqual(query.values[4], 'tok-abc')
})

test('连接行：refreshToken 也被加密，不只是 accessToken', async () => {
  // 只加密 accessToken 是常见疏漏：refreshToken 能无限换取新 access
  const query = upsert()
  const row = rowFrom(query)
  const back = credentialFromRow(row, { tenantId: TENANT, masterKeyText: KEY_TEXT })
  assert.equal(back.refreshToken, 'ref-xyz')
  assert.ok(!query.values[3].includes('ref-xyz'))
})

test('连接行：往返不丢字段，且连接器 schema 接受', async () => {
  const query = upsert()
  const back = credentialFromRow(rowFrom(query), { tenantId: TENANT, masterKeyText: KEY_TEXT })
  assert.deepEqual(back, sample)
  // 跨模块边界：形状错了这里就炸
  assert.doesNotThrow(() => connectorCredentialSchema.parse(back))
})

test('连接行：expiresAtMs 为 null 时往返仍是 null', async () => {
  // Shopify 长期 token 没有过期时间
  const query = upsert({ ...sample, platform: 'shopify', refreshToken: null, expiresAtMs: null })
  assert.equal(query.values[5], null)
  const back = credentialFromRow(rowFrom(query), { tenantId: TENANT, masterKeyText: KEY_TEXT })
  assert.equal(back.expiresAtMs, null)
  assert.equal(back.refreshToken, null)
})

test('连接行：租户不匹配时解不开', async () => {
  const query = upsert()
  assert.throws(
    () => credentialFromRow(rowFrom(query), { tenantId: 'other-tenant-id', masterKeyText: KEY_TEXT }),
    /解密失败/,
  )
})

test('连接行：主密钥错误时解不开', async () => {
  const query = upsert()
  assert.throws(
    () => credentialFromRow(rowFrom(query), { tenantId: TENANT, masterKeyText: 'b'.repeat(64) }),
    /解密失败/,
  )
})

test('连接行：缺少主密钥时写入直接失败', async () => {
  assert.throws(() => upsert(sample, { masterKeyText: undefined }), /必须提供主密钥/)
})

test('连接行：已撤销的凭据不能装配', async () => {
  const query = upsert()
  assert.throws(
    () => credentialFromRow(rowFrom(query, { status: 'revoked' }), { tenantId: TENANT, masterKeyText: KEY_TEXT }),
    /不可用于执行/,
  )
})

test('连接行：密文内容不是 JSON 时明确失败', async () => {
  // 写侧换了格式，读侧不能猜一个默认值继续跑
  const { encryptCredential } = await import('./cloud/security/crypto.mjs')
  const { parseMasterKey } = await import('./cloud/security/crypto.mjs')
  const key = parseMasterKey(KEY_TEXT)
  const blob = encryptCredential('not-json-at-all', key, TENANT)
  assert.throws(
    () => credentialFromRow({ tenant_id: TENANT, platform: 'ebay', shop_key: 's', credential_blob: blob, status: 'active' },
      { tenantId: TENANT, masterKeyText: KEY_TEXT }),
    /不是合法 JSON/,
  )
})

test('批量：坏行不被静默跳过', async () => {
  // 静默跳过表现为「某个店铺莫名不在列表里」，执行时报 unknown_shop
  const good = rowFrom(upsert())
  const bad = { tenant_id: TENANT, platform: 'ebay', shop_key: 'broken', credential_blob: 'v1.bad.bad.bad', status: 'active' }
  assert.throws(
    () => credentialsFromRows([good, bad], { tenantId: TENANT, masterKeyText: KEY_TEXT }),
    /1 条凭据无法使用/,
  )
})

test('批量：全部正常时返回全部凭据', async () => {
  const rows = [rowFrom(upsert()), rowFrom(upsert({ ...sample, shopKey: 'second-shop' }))]
  const credentials = credentialsFromRows(rows, { tenantId: TENANT, masterKeyText: KEY_TEXT })
  assert.equal(credentials.length, 2)
  assert.deepEqual(credentials.map(c => c.shopKey), ['my-shop', 'second-shop'])
})
