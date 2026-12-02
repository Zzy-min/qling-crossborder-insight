import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import {
  CryptoError,
  credentialFingerprint,
  decryptCredential,
  encryptCredential,
  keysEqual,
  parseMasterKey,
} from './cloud/security/crypto.mjs'
import {
  AuditChainError,
  GENESIS_DIGEST,
  buildAuditRecord,
  computeAuditDigest,
  createMemoryLedger,
  verifyAuditChain,
} from './cloud/audit/ledger.mjs'
import { canonicalJson, sha256Hex } from '../src/domain/digest.mjs'

const KEY_HEX = 'a'.repeat(64)
const masterKey = parseMasterKey(KEY_HEX)

// ── AES-256-GCM ────────────────────────────────────────

test('加解密往返一致', () => {
  const secret = JSON.stringify({ accessToken: 'tok-123', refreshToken: 'ref-456' })
  const envelope = encryptCredential(secret, masterKey, 'tenant-a')
  assert.equal(decryptCredential(envelope, masterKey, 'tenant-a'), secret)
})

test('密文不含明文，且每次加密结果不同（随机 IV）', () => {
  const secret = 'super-secret-token'
  const first = encryptCredential(secret, masterKey, 't1')
  const second = encryptCredential(secret, masterKey, 't1')
  assert.equal(first.includes(secret), false)
  assert.notEqual(first, second, '相同明文必须产生不同密文，否则泄露"两处相同"这一事实')
  assert.equal(decryptCredential(second, masterKey, 't1'), secret)
})

test('密文被篡改时解密失败，而不是返回垃圾数据', () => {
  const envelope = encryptCredential('{"token":"abc"}', masterKey, 't1')
  const parts = envelope.split('.')
  // 改动密文最后一个字符
  const cipher = Buffer.from(parts[3], 'base64')
  cipher[cipher.length - 1] ^= 0xff
  parts[3] = cipher.toString('base64')
  assert.throws(
    () => decryptCredential(parts.join('.'), masterKey, 't1'),
    (error) => error instanceof CryptoError,
  )
})

test('认证标签被篡改时解密失败', () => {
  const envelope = encryptCredential('{"token":"abc"}', masterKey, 't1')
  const parts = envelope.split('.')
  const tag = Buffer.from(parts[2], 'base64')
  tag[0] ^= 0xff
  parts[2] = tag.toString('base64')
  assert.throws(() => decryptCredential(parts.join('.'), masterKey, 't1'), CryptoError)
})

test('AAD 绑定租户：密文搬到别的租户下解密失败', () => {
  const envelope = encryptCredential('{"token":"abc"}', masterKey, 'tenant-a')
  assert.throws(
    () => decryptCredential(envelope, masterKey, 'tenant-b'),
    (error) => error instanceof CryptoError && /租户不匹配|解密失败/.test(error.message),
  )
})

test('错误主密钥解密失败', () => {
  const envelope = encryptCredential('{"token":"abc"}', masterKey, 't1')
  const wrong = parseMasterKey('b'.repeat(64))
  assert.throws(() => decryptCredential(envelope, wrong, 't1'), CryptoError)
})

test('弱主密钥被拒绝，不允许把加密做成装饰', () => {
  for (const bad of ['', 'short', 'abc123', null, undefined]) {
    assert.throws(() => parseMasterKey(bad), CryptoError)
  }
  assert.throws(() => parseMasterKey('a'.repeat(63)), CryptoError)
})

test('主密钥支持 64 位十六进制与 32 字节 base64', () => {
  const fromHex = parseMasterKey(KEY_HEX)
  const fromB64 = parseMasterKey(Buffer.from(KEY_HEX, 'hex').toString('base64'))
  assert.equal(fromHex.length, 32)
  assert.ok(keysEqual(fromHex, fromB64))
})

test('密文版本前缀可识别，未知版本被拒', () => {
  assert.ok(encryptCredential('x', masterKey).startsWith('v1.'))
  assert.throws(() => decryptCredential('v9.aaa.bbb.ccc', masterKey), /不支持的密文版本/)
})

test('凭证指纹是 sha256 且不可反推', () => {
  const fp = credentialFingerprint('token-abc')
  assert.match(fp, /^[a-f0-9]{64}$/)
  assert.equal(fp, sha256Hex('token-abc'), '指纹必须与共享实现一致')
  assert.equal(fp.includes('token'), false)
})

// ── 审计链 ─────────────────────────────────────────────

test('首条记录的 previousDigest 是 genesis', async () => {
  const ledger = createMemoryLedger({ now: () => 1_700_000_000_000 })
  const record = await ledger.append({ tenantId: 't1', type: 'im.approval.received' })
  assert.equal(record.previousDigest, GENESIS_DIGEST)
  assert.equal(record.sequence, 1)
  assert.match(record.digest, /^[a-f0-9]{64}$/)
})

test('连续写入形成无断裂的链', async () => {
  const ledger = createMemoryLedger()
  for (let i = 0; i < 5; i++) {
    await ledger.append({ tenantId: 't1', type: 'im.approval.received', proposalId: `p${i}` })
  }
  const records = await ledger.list('t1')
  assert.equal(records.length, 5)
  assert.deepEqual(verifyAuditChain(records), { ok: true })
  for (let i = 1; i < records.length; i++) {
    assert.equal(records[i].previousDigest, records[i - 1].digest)
  }
})

test('篡改中间记录的内容会被链校验发现', async () => {
  const ledger = createMemoryLedger()
  for (let i = 0; i < 4; i++) await ledger.append({ tenantId: 't1', type: 'im.approval.received', proposalId: `p${i}` })
  const records = await ledger.list('t1')
  // 篡改第 2 条的 proposalId，但保留原 digest（真实攻击者会这么做）
  const tampered = records.map((r, i) => (i === 1 ? { ...r, proposalId: 'forged' } : r))
  const result = verifyAuditChain(tampered)
  assert.equal(result.ok, false)
  assert.equal(result.brokenAt, 1)
})

test('篡改 digest 本身同样被发现', async () => {
  const ledger = createMemoryLedger()
  for (let i = 0; i < 3; i++) await ledger.append({ tenantId: 't1', type: 'x' })
  const records = await ledger.list('t1')
  const tampered = records.map((r, i) => (i === 0 ? { ...r, digest: 'f'.repeat(64) } : r))
  assert.equal(verifyAuditChain(tampered).ok, false)
})

test('删除中间记录会造成链断裂', async () => {
  const ledger = createMemoryLedger()
  for (let i = 0; i < 4; i++) await ledger.append({ tenantId: 't1', type: 'x' })
  const records = await ledger.list('t1')
  const removed = [records[0], records[2], records[3]]
  assert.equal(verifyAuditChain(removed).ok, false)
})

test('不同租户各自成链，互不干扰', async () => {
  const ledger = createMemoryLedger()
  await ledger.append({ tenantId: 't1', type: 'x' })
  await ledger.append({ tenantId: 't2', type: 'x' })
  await ledger.append({ tenantId: 't1', type: 'x' })
  const t1 = await ledger.list('t1')
  const t2 = await ledger.list('t2')
  assert.equal(t1.length, 2)
  assert.equal(t2.length, 1)
  assert.equal(t2[0].previousDigest, GENESIS_DIGEST, 't2 的首条不应接在 t1 后面')
  assert.deepEqual(verifyAuditChain(t1), { ok: true })
  assert.deepEqual(verifyAuditChain(t2), { ok: true })
})

test('并发 append 不产生分叉链', async () => {
  const ledger = createMemoryLedger()
  await Promise.all(Array.from({ length: 20 }, (_, i) => ledger.append({ tenantId: 't1', type: 'x', proposalId: `p${i}` })))
  const records = await ledger.list('t1')
  assert.equal(records.length, 20)
  // 序号必须是 1..20 无重复——重复说明两个 append 抢了同一个链位
  assert.deepEqual(records.map((r) => r.sequence), Array.from({ length: 20 }, (_, i) => i + 1))
  assert.deepEqual(verifyAuditChain(records), { ok: true })
})

test('审计摘要使用共享的 canonicalJson，与前端算出的完全一致', () => {
  const record = {
    tenantId: 't1', sequence: 1, type: 'im.approval.received',
    proposalId: 'p1', idempotencyKey: null, operatorId: 'u1', action: 'approve',
    payloadDigest: null, recordedAt: '2026-03-01T00:00:00.000Z',
  }
  const manual = sha256Hex(canonicalJson({
    tenantId: record.tenantId, sequence: record.sequence, type: record.type,
    proposalId: record.proposalId, idempotencyKey: record.idempotencyKey,
    operatorId: record.operatorId, action: record.action, payloadDigest: record.payloadDigest,
    recordedAt: record.recordedAt, previousDigest: GENESIS_DIGEST,
  }))
  assert.equal(computeAuditDigest(record, GENESIS_DIGEST), manual)
})

test('缺少 tenantId 或 type 的审计事件被拒绝', () => {
  assert.throws(() => buildAuditRecord({ type: 'x' }, GENESIS_DIGEST, 1, 0), AuditChainError)
  assert.throws(() => buildAuditRecord({ tenantId: 't1' }, GENESIS_DIGEST, 1, 0), AuditChainError)
})

test('链校验对空链返回 ok', () => {
  assert.deepEqual(verifyAuditChain([]), { ok: true })
})

// ── SQL 迁移静态约束 ────────────────────────────────────

const migration = readFileSync(new URL('./cloud/db/migrations/001_init.sql', import.meta.url), 'utf8')

test('迁移包含全部五张业务表', () => {
  for (const table of ['tenants', 'platform_connections', 'sku_inventory_snapshots', 'restock_proposals', 'audit_events']) {
    assert.ok(migration.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `缺少表：${table}`)
  }
})

test('每张表都启用 RLS，且 FORCE 生效', () => {
  // 用正则容忍 SQL 里的对齐空格——用 includes 比较单空格会把
  // 正确实现判成错误（第一版就踩了这个，五张表全部误报）。
  const has = (pattern) => new RegExp(pattern, 'i').test(migration)
  for (const table of ['tenants', 'platform_connections', 'sku_inventory_snapshots', 'restock_proposals', 'audit_events']) {
    assert.ok(has(`ALTER TABLE\\s+${table}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`), `${table} 未启用 RLS`)
    assert.ok(
      has(`ALTER TABLE\\s+${table}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`),
      `${table} 未 FORCE RLS —— 表所有者会绕过策略`,
    )
  }
})

test('每张表都有隔离策略', () => {
  const policies = [...migration.matchAll(/CREATE POLICY (\w+) ON (\w+)/g)].map((m) => m[2])
  for (const table of ['tenants', 'platform_connections', 'sku_inventory_snapshots', 'restock_proposals', 'audit_events']) {
    assert.ok(policies.includes(table), `${table} 缺少 RLS 策略`)
  }
})

test('审计表追加写保护：触发器 + 回收权限', () => {
  assert.ok(migration.includes('audit_events_append_only'), '缺少追加写触发器')
  assert.ok(/REVOKE\s+UPDATE\s*,\s*DELETE\s+ON\s+audit_events/i.test(migration), '缺少权限回收')
})

test('审计表序号在租户内唯一，阻止分叉链', () => {
  assert.ok(/UNIQUE\s*\(\s*tenant_id\s*,\s*sequence\s*\)/i.test(migration), '缺少租户内序号唯一约束')
})

test('凭证字段是密文封装而非明文', () => {
  assert.ok(migration.includes('credential_blob'))
  assert.ok(migration.includes("CHECK (credential_blob ~ '^v[0-9]+\\.')"), '密文格式约束缺失')
  assert.ok(migration.includes('credential_digest'))
  // 不允许出现看起来像明文 token 的列
  assert.equal(/access_token\s+TEXT/i.test(migration), false, '不得明文存储 access_token')
})

test('金额与毛利率使用定点数而非浮点', () => {
  assert.ok(migration.includes('NUMERIC(16, 4)'))
  assert.ok(migration.includes('NUMERIC(9, 6)'))
  assert.equal(/estimated_capital_need\s+(DOUBLE|REAL|FLOAT)/i.test(migration), false)
})

test('提议表记录引擎版本，便于事后复现', () => {
  assert.ok(migration.includes('engine_version'))
})

test('迁移整体包在事务里', () => {
  assert.ok(migration.trimStart().includes('BEGIN;'))
  assert.ok(migration.trimEnd().endsWith('COMMIT;'))
})
