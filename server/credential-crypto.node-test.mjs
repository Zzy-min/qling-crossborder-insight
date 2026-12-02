import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConnectors } from './connector-registry.mjs'
import { encryptCredential, parseMasterKey } from './cloud/security/crypto.mjs'

/**
 * 加密凭据进入执行链路的路径。
 *
 * `crypto.mjs` 早就写好了 AES-256-GCM，也有测试。但装配连接器时它根本没被调用过：
 * `loadCredentials` 读出什么，就原样 `setCredential` 进去。
 *
 * 后果不是「解密不出来」，而是**一切看起来都正常**：装配成功、没有报错，
 * 然后连接器拿着 `v1.QxAn...` 这串密文当 token 去请求平台，得到 401。
 * 排查时看到的是平台认证失败，会去查令牌权限、查刷新流程——方向从头就是错的。
 */

const MASTER_KEY_TEXT = 'a'.repeat(64)
const MASTER_KEY = parseMasterKey(MASTER_KEY_TEXT)
const TENANT = 't1'

const loader = credentials => async () => credentials

function sealedCredential(plaintext, { shopKey = 'my-shop', aad = TENANT } = {}) {
  return {
    platform: 'ebay', shopKey,
    accessToken: encryptCredential(plaintext, MASTER_KEY, aad),
    refreshToken: null, expiresAtMs: null,
  }
}

test('加密凭据：配置主密钥后装配出的是明文令牌', async () => {
  const sealed = sealedCredential('real-token-abc')
  const connectors = await createConnectors({
    platforms: ['ebay'], loadCredentials: loader([sealed]),
    masterKeyText: MASTER_KEY_TEXT, tenantId: TENANT,
  })
  const entry = connectors.ebay.tokens.get('my-shop')
  assert.equal(entry.accessToken, 'real-token-abc')
  // 密文不该有任何一部分留下来
  assert.ok(!entry.accessToken.startsWith('v1.'))
})

test('加密凭据：没有主密钥时装配直接失败', async () => {
  // 放行的话故障会延后到第一次真实调用，且报的是平台侧认证错误
  await assert.rejects(
    () => createConnectors({ platforms: ['ebay'], loadCredentials: loader([sealedCredential('x')]) }),
    /没有配置主密钥/,
  )
})

test('加密凭据：主密钥错误时装配失败，不产出半成品连接器', async () => {
  const wrong = 'b'.repeat(64)
  await assert.rejects(
    () => createConnectors({
      platforms: ['ebay'], loadCredentials: loader([sealedCredential('x')]),
      masterKeyText: wrong, tenantId: TENANT,
    }),
    /解密失败/,
  )
})

test('加密凭据：租户不匹配时解不开', async () => {
  // AAD 绑了租户：密文从别的租户搬过来必须失败
  await assert.rejects(
    () => createConnectors({
      platforms: ['ebay'], loadCredentials: loader([sealedCredential('x', { aad: 'tenant-A' })]),
      masterKeyText: MASTER_KEY_TEXT, tenantId: 'tenant-B',
    }),
    /解密失败/,
  )
})

test('明文凭据：不配主密钥也能装配', async () => {
  // 单机部署用明文模块，不能强迫它改格式
  const connectors = await createConnectors({
    platforms: ['ebay'],
    loadCredentials: loader([{
      platform: 'ebay', shopKey: 's2', accessToken: 'plain-token',
      refreshToken: null, expiresAtMs: null,
    }]),
  })
  assert.equal(connectors.ebay.tokens.get('s2').accessToken, 'plain-token')
})

test('混合凭据：同一批里加密与明文各解各的', async () => {
  const connectors = await createConnectors({
    platforms: ['ebay'],
    loadCredentials: loader([
      sealedCredential('sealed-token', { shopKey: 'shop-a' }),
      { platform: 'ebay', shopKey: 'shop-b', accessToken: 'plain-token', refreshToken: null, expiresAtMs: null },
    ]),
    masterKeyText: MASTER_KEY_TEXT, tenantId: TENANT,
  })
  assert.equal(connectors.ebay.tokens.get('shop-a').accessToken, 'sealed-token')
  assert.equal(connectors.ebay.tokens.get('shop-b').accessToken, 'plain-token')
})

test('加密凭据：解密后的令牌真的能用于请求', async () => {
  // 前面几条只验了缓存里的值，这条走一次真实调用，确认链路末端也认
  const calls = []
  const connectors = await createConnectors({
    platforms: ['ebay'], loadCredentials: loader([sealedCredential('real-token-abc')]),
    masterKeyText: MASTER_KEY_TEXT, tenantId: TENANT,
    connectorOptions: {
      fetcher: async (url, init) => { calls.push(init.headers.Authorization); return { status: 204, ok: true, text: async () => '' } },
      now: () => 1_767_225_600_000,
    },
  })
  await connectors.ebay.executeApprovedInventoryUpdate(
    { shopKey: 'my-shop' },
    { proposalId: 'p1', shopKey: 'my-shop', skuId: 'S', targetQty: 5, approvedQty: 5, operatorId: 'u1' },
    'a'.repeat(64),
    { async has() { return true }, async append() {} },
  )
  assert.deepEqual(calls, ['Bearer real-token-abc'])
})
