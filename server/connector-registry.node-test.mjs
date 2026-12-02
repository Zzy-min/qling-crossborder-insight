import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnectors, loadCredentialsFromModule, parsePlatforms, SUPPORTED_PLATFORMS } from './connector-registry.mjs'

/**
 * 连接器装配。
 *
 * 这里最容易出的错不是「连接器坏了」，而是「装配了个空的」——
 * 到执行时才报 unknown_shop，看起来像平台问题，其实是凭据没加载上。
 */

const EBAY_CRED = { platform: 'ebay', shopKey: 'shop-1', accessToken: 'token-1', refreshToken: null, expiresAtMs: null }
const SHOPIFY_CRED = { platform: 'shopify', shopKey: 'shop-x.myshopify.com', accessToken: 'shpat_x', refreshToken: null, expiresAtMs: null }

test('parsePlatforms：空值不启用执行', () => {
  assert.deepEqual(parsePlatforms(undefined), [])
  assert.deepEqual(parsePlatforms(''), [])
  assert.deepEqual(parsePlatforms('   '), [])
})

test('parsePlatforms：正常解析并去重', () => {
  assert.deepEqual(parsePlatforms('ebay'), ['ebay'])
  assert.deepEqual(parsePlatforms('ebay,shopify'), ['ebay', 'shopify'])
  assert.deepEqual(parsePlatforms(' ebay , shopify , ebay '), ['ebay', 'shopify'])
})

test('parsePlatforms：拼错的平台名直接报错，不悄悄跳过', () => {
  // 安静地只启用 ebay 会让人以为两个都开着
  assert.throws(() => parsePlatforms('ebay,shopif'), /不支持的执行平台：shopif/)
  assert.throws(() => parsePlatforms('amazon'), /不支持的执行平台/)
})

test('createConnectors：正常装配并挂上凭据', async () => {
  const connectors = await createConnectors({
    platforms: ['ebay'],
    loadCredentials: async () => [EBAY_CRED],
  })
  assert.ok(connectors.ebay)
  // 认不认识这个店铺，才是装配成功的真正判据
  assert.equal(connectors.ebay.tokens.has('shop-1'), true)
})

test('createConnectors：一个店铺都没有就不装配这个平台', async () => {
  const connectors = await createConnectors({
    platforms: ['ebay', 'shopify'],
    loadCredentials: async (platform) => (platform === 'ebay' ? [EBAY_CRED] : []),
  })
  assert.ok(connectors.ebay)
  assert.equal(connectors.shopify, undefined, '挂不上凭据就别装配，否则每次执行都报 unknown_shop')
})

test('createConnectors：多个店铺各自隔离', async () => {
  const connectors = await createConnectors({
    platforms: ['ebay'],
    loadCredentials: async () => [EBAY_CRED, { ...EBAY_CRED, shopKey: 'shop-2', accessToken: 'token-2' }],
  })
  assert.equal(connectors.ebay.tokens.size, 2)
})

test('createConnectors：脏凭据在装配时就炸', async () => {
  await assert.rejects(
    () => createConnectors({ platforms: ['ebay'], loadCredentials: async () => [{ shopKey: 'x' }] }),
    (error) => error?.name === 'ZodError' || /accessToken|platform/i.test(String(error?.message)),
  )
})

test('createConnectors：空平台清单直接拒绝', async () => {
  await assert.rejects(
    () => createConnectors({ platforms: [], loadCredentials: async () => [] }),
    /平台清单为空/,
  )
})

test('createConnectors：缺凭据加载函数直接拒绝', async () => {
  await assert.rejects(() => createConnectors({ platforms: ['ebay'] }), /loadCredentials/)
})

test('createConnectors：加载结果不是数组就报错', async () => {
  await assert.rejects(
    () => createConnectors({ platforms: ['ebay'], loadCredentials: async () => ({}) }),
    /不是数组/,
  )
})

test('loadCredentialsFromModule：没有模块路径就是空', async () => {
  assert.deepEqual(await loadCredentialsFromModule(undefined, 'ebay'), [])
})

test('SUPPORTED_PLATFORMS 与回执 schema 的 enum 一致', async () => {
  const { executionReceiptSchema } = await import('./platform-connectors/contract.mjs')
  const enumValues = executionReceiptSchema.shape.platform._def.values
  // 两边漂移的后果是：装配成功的平台，回执却 parse 不过
  assert.deepEqual([...SUPPORTED_PLATFORMS].sort(), [...enumValues].sort())
})
test('loadCredentialsFromModule：绝对路径可用（Windows 上曾直接失败）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qling-reg-'))
  const file = join(dir, 'creds.mjs')
  writeFileSync(file, 'export default [{ platform: \'ebay\', shopKey: \'abs-shop\', accessToken: \'t\', refreshToken: null, expiresAtMs: null }]')
  // Windows 上绝对路径不转 file:// 会被当成协议 'd:' 拒绝
  const creds = await loadCredentialsFromModule(file, 'ebay')
  assert.equal(creds.length, 1)
  assert.equal(creds[0].shopKey, 'abs-shop')
})

test('loadCredentialsFromModule：相对路径按工作目录解析', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qling-reg-'))
  const file = join(dir, 'rel.mjs')
  writeFileSync(file, 'export default [{ platform: \'ebay\', shopKey: \'rel-shop\', accessToken: \'t\', refreshToken: null, expiresAtMs: null }]')
  const creds = await loadCredentialsFromModule(file, 'ebay')
  assert.equal(creds[0].shopKey, 'rel-shop')
})

test('loadCredentialsFromModule：模块里没有该平台的凭据就报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qling-reg-'))
  const file = join(dir, 'empty.mjs')
  writeFileSync(file, 'export default { shopify: [] }')
  await assert.rejects(() => loadCredentialsFromModule(file, 'ebay'), /找不到平台 ebay 的凭据数组/)
})

test('loadCredentialsFromModule：按平台名导出的对象也认', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qling-reg-'))
  const file = join(dir, 'byplat.mjs')
  writeFileSync(file, 'export default { ebay: [{ platform: \'ebay\', shopKey: \'byplat\', accessToken: \'t\', refreshToken: null, expiresAtMs: null }] }')
  const creds = await loadCredentialsFromModule(file, 'ebay')
  assert.equal(creds[0].shopKey, 'byplat')
})