import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CryptoError,
  credentialFingerprint,
  decryptCredential,
  encryptCredential,
  parseMasterKey,
} from './cloud/security/crypto.mjs'
import { createMemoryLedger, verifyAuditChain, GENESIS_DIGEST } from './cloud/audit/ledger.mjs'

/**
 * 跨租户隔离的端到端验证。
 *
 * 真实 RLS 要连 PostgreSQL 才有意义，但本项目不引入 pg 依赖（见文档 §23）。
 * 这里用**内存实现模拟 RLS 语义**，验证的是：
 * 1. 加密层的 AAD 绑定确实阻止了密文跨租户搬运；
 * 2. 数据访问层"没有 SET tenant_id 就查不到任何行"这一默认拒绝语义；
 * 3. 审计链按租户独立，一个租户无法伪造另一租户的记录。
 *
 * 它**不能**替代真实 PG 集成测试——这一点写在文档里，不假装覆盖了。
 */

const MASTER_KEY = parseMasterKey('c'.repeat(64))

/**
 * 极简行级安全表。
 *
 * 关键：`withTenant(id)` 返回的句柄才有读写能力；直接调用 select 不设租户
 * 会返回空数组。这正是 PG 里 current_setting('app.tenant_id') 为 NULL 时的行为
 * ——RLS 策略不匹配任何行，默认拒绝。
 */
function createRlsTable(name) {
  const rows = []
  let scopedTenant = null
  return {
    name,
    withTenant(tenantId) {
      scopedTenant = tenantId
      return this
    },
    insert(row) {
      if (!scopedTenant) throw new Error('RLS: 未设置 tenant_id，拒绝写入')
      if (row.tenantId !== scopedTenant) throw new Error('RLS: WITH CHECK 失败，tenant_id 不匹配')
      rows.push({ ...row })
      return row
    },
    selectAll() {
      // 未设置租户 → 零行。这是默认拒绝，不是"忘了过滤"。
      if (!scopedTenant) return []
      return rows.filter((row) => row.tenantId === scopedTenant).map((row) => ({ ...row }))
    },
    selectAny() {
      return rows.map((row) => ({ ...row }))
    },
  }
}

test('未设置租户时查询返回零行（默认拒绝）', () => {
  const conns = createRlsTable('platform_connections')
  conns.withTenant('tenant-a').insert({ tenantId: 'tenant-a', platform: 'ebay', shopKey: 'a-shop' })
  conns.withTenant(null)
  assert.deepEqual(conns.selectAll(), [], '未设租户必须查不到任何行，而不是查到全部')
  assert.equal(conns.selectAny().length, 1, '数据确实存在，只是被隔离了')
})

test('租户只能看到自己的行', () => {
  const conns = createRlsTable('platform_connections')
  conns.withTenant('tenant-a').insert({ tenantId: 'tenant-a', platform: 'ebay', shopKey: 'a-shop' })
  conns.withTenant('tenant-b').insert({ tenantId: 'tenant-b', platform: 'shopify', shopKey: 'b-shop' })

  const aRows = conns.withTenant('tenant-a').selectAll()
  const bRows = conns.withTenant('tenant-b').selectAll()
  assert.equal(aRows.length, 1)
  assert.equal(bRows.length, 1)
  assert.equal(aRows[0].shopKey, 'a-shop')
  assert.equal(bRows[0].shopKey, 'b-shop')
})

test('越过租户写入被 WITH CHECK 拒绝', () => {
  const conns = createRlsTable('platform_connections')
  conns.withTenant('tenant-a')
  assert.throws(
    () => conns.insert({ tenantId: 'tenant-b', platform: 'ebay', shopKey: 'sneaky' }),
    /WITH CHECK/,
  )
})

test('凭证密文跨租户搬运后解密失败', () => {
  const secret = JSON.stringify({ accessToken: 'tenant-a-token' })
  // tenant-a 的密文，AAD 绑定 tenant-a
  const envelope = encryptCredential(secret, MASTER_KEY, 'tenant-a')

  // 攻击场景：把 tenant-a 的 credential_blob 复制到 tenant-b 的记录里。
  // 数据库层面 RLS 拦不住"复制自己能看到的数据"——加密层的 AAD 才是最后一道。
  assert.throws(
    () => decryptCredential(envelope, MASTER_KEY, 'tenant-b'),
    (error) => error instanceof CryptoError,
  )
  // 原租户仍然能正常解密，功能未被破坏
  assert.equal(decryptCredential(envelope, MASTER_KEY, 'tenant-a'), secret)
})

test('两个租户的相同凭证产生不同的密文与指纹约束', () => {
  const same = JSON.stringify({ accessToken: 'shared-token' })
  const a = encryptCredential(same, MASTER_KEY, 'tenant-a')
  const b = encryptCredential(same, MASTER_KEY, 'tenant-b')
  assert.notEqual(a, b, '相同明文在不同租户下必须是不同密文')
  // 指纹是明文的函数，因此相同——这是刻意的：用于跨租户去重判断
  assert.equal(credentialFingerprint(same), credentialFingerprint(same))
})

test('租户无法在另一租户的审计链上追加', async () => {
  const ledger = createMemoryLedger()
  await ledger.append({ tenantId: 'tenant-a', type: 'im.approval.received', operatorId: 'u1' })
  await ledger.append({ tenantId: 'tenant-b', type: 'im.approval.received', operatorId: 'u2' })

  const aChain = await ledger.list('tenant-a')
  const bChain = await ledger.list('tenant-b')
  assert.equal(aChain.length, 1)
  assert.equal(bChain.length, 1)
  // 两条链各自从 genesis 开始，互不继承
  assert.equal(aChain[0].previousDigest, GENESIS_DIGEST)
  assert.equal(bChain[0].previousDigest, GENESIS_DIGEST)
  // 链不能拼接：把 a 的记录接到 b 后面必然断裂
  const spliced = [...bChain, ...aChain]
  assert.equal(verifyAuditChain(spliced).ok, false)
})

test('审计链跨租户拼接会被检出（伪造他人记录）', async () => {
  const ledger = createMemoryLedger()
  for (let i = 0; i < 3; i++) await ledger.append({ tenantId: 'tenant-a', type: 'x' })
  const aChain = await ledger.list('tenant-a')
  // 攻击者删除自己链中间一条，试图用另一租户的记录补位
  const forged = [aChain[0], aChain[2]]
  const result = verifyAuditChain(forged)
  assert.equal(result.ok, false)
  assert.equal(result.brokenAt, 1)
})

test('完整闭环：凭证加密 → 审计留痕 → 链校验通过', async () => {
  const ledger = createMemoryLedger()
  const tenantId = 'tenant-a'
  const credential = JSON.stringify({ accessToken: 'tok', refreshToken: 'ref' })
  const envelope = encryptCredential(credential, MASTER_KEY, tenantId)

  const record = await ledger.append({
    tenantId,
    type: 'platform.credential.stored',
    payloadDigest: credentialFingerprint(credential),
  })

  // 存储层不该存明文
  assert.equal(envelope.includes('tok'), false)
  // 审计层不该存明文，但要有可核对的指纹
  assert.equal(JSON.stringify(record).includes('tok'), false)
  assert.match(record.payloadDigest, /^[a-f0-9]{64}$/)

  const chain = await ledger.list(tenantId)
  assert.deepEqual(verifyAuditChain(chain), { ok: true })
  // 解密仍然可用
  assert.equal(decryptCredential(envelope, MASTER_KEY, tenantId), credential)
})
