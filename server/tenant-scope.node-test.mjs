import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withTenantScope, assertTenantId, loadTenantCredentials } from './cloud/db/tenant-scope.mjs'
import { buildConnectionUpsert } from './cloud/db/connections.mjs'

/**
 * 租户作用域。
 *
 * RLS 策略读 `current_setting('app.tenant_id')`。这个值由应用设置，
 * 而在本轮之前，**没有任何东西强制应用设过**——
 * `connections.mjs` 只产出 SQL 参数，不认识连接，也就无法保证调用方设了租户。
 *
 * 两条失效路径，都不报错：
 *   1. 忘设 → current_setting 为 NULL → 策略不匹配 → 查询返回空。
 *      「空」看起来像「没有数据」，不像「出错了」。
 *   2. 用 SET（不带 LOCAL）→ 租户身份跟到会话结束 → 连接池复用后，
 *      下一个请求继承了上一个租户的身份。这是真正的跨租户读写。
 */

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const KEY_TEXT = 'a'.repeat(64)

/** 记录每条 SQL 的桩连接。真实驱动只要实现 query() 就能换上。 */
function recordingClient(handler) {
  const statements = []
  return {
    statements,
    async query(text, values) {
      statements.push({ text: String(text).replace(/\s+/g, ' ').trim(), values })
      return handler ? handler(text, values) : { rows: [] }
    },
  }
}

test('作用域：SQL 顺序是 BEGIN → SET LOCAL → 业务 → COMMIT', async () => {
  const client = recordingClient()
  await withTenantScope(client, { tenantId: TENANT }, async (scoped) => {
    await scoped.query('SELECT 1')
  })
  assert.deepEqual(client.statements.map(s => s.text), [
    'BEGIN',
    "SET LOCAL app.tenant_id = '" + TENANT + "'",
    'SELECT 1',
    'COMMIT',
  ])
})

test('作用域：必须是 SET LOCAL，不能是裸 SET', async () => {
  /**
   * 这条是整个模块存在的理由。
   * 裸 SET 会让租户身份活到会话结束；连接池下一条复用它的请求
   * 会看到上一个租户的数据，而数据库不会报任何错。
   */
  const client = recordingClient()
  await withTenantScope(client, { tenantId: TENANT }, async (scoped) => {
    await scoped.query('SELECT 1')
  })
  const setting = client.statements.find(s => s.text.startsWith('SET'))
  assert.ok(setting, '没有设置过租户上下文')
  assert.match(setting.text, /^SET LOCAL app\.tenant_id =/)
  assert.ok(!/^SET app\.tenant_id/.test(setting.text), '用了裸 SET，租户上下文会泄漏到下一次请求')
})

test('作用域：业务失败时回滚', async () => {
  const client = recordingClient()
  await assert.rejects(
    () => withTenantScope(client, { tenantId: TENANT }, async () => { throw new Error('业务失败') }),
    /业务失败/,
  )
  assert.equal(client.statements.at(-1).text, 'ROLLBACK')
  assert.ok(!client.statements.some(s => s.text === 'COMMIT'), '失败后不该提交')
})

test('作用域：回滚失败时保留原始错误', async () => {
  // 连接断了就没法回滚，此时原始错误比 ROLLBACK 的错误有价值
  const client = { async query(text) {
    if (String(text) === 'ROLLBACK') throw new Error('连接已断')
    return { rows: [] }
  } }
  await assert.rejects(
    () => withTenantScope(client, { tenantId: TENANT }, async () => { throw new Error('原始错误') }),
    /原始错误/,
  )
})

test('作用域：非 UUID 的租户被拒绝，不拼进 SQL', async () => {
  // SET 不支持参数占位符，只能字符串拼接，所以必须自己把关
  const client = recordingClient()
  await assert.rejects(
    () => withTenantScope(client, { tenantId: "1' OR '1'='1" }, async () => {}),
    /必须是 UUID/,
  )
  assert.equal(client.statements.length, 0, '校验失败前就不该发出任何 SQL')
})

test('作用域：空租户与缺租户都拒绝', async () => {
  const client = recordingClient()
  await assert.rejects(() => withTenantScope(client, { tenantId: '' }, async () => {}), /必须是 UUID/)
  await assert.rejects(() => withTenantScope(client, {}, async () => {}), /必须是 UUID/)
  await assert.rejects(() => withTenantScope(client, { tenantId: null }, async () => {}), /必须是 UUID/)
})

test('作用域：UUID 大小写统一', async () => {
  // 大小写不一致会让 RLS 策略匹配不上（uuid 比较其实忽略大小写，但字符串比较不会）
  assert.equal(assertTenantId(TENANT.toUpperCase()), TENANT)
})

test('作用域：回调拿到的连接与原连接共用事务', async () => {
  // 如果 scoped.query 走了另一个连接，SET LOCAL 就不生效
  const client = recordingClient()
  let sawScoped = null
  await withTenantScope(client, { tenantId: TENANT }, async (scoped) => {
    sawScoped = scoped.query('SELECT inner')
  })
  await sawScoped
  const inner = client.statements.findIndex(s => s.text === 'SELECT inner')
  const commit = client.statements.findIndex(s => s.text === 'COMMIT')
  assert.ok(inner > 0 && inner < commit, '业务 SQL 必须在 BEGIN..COMMIT 之间')
})

test('作用域：缺少 query() 的连接被拒绝', async () => {
  await assert.rejects(() => withTenantScope({}, { tenantId: TENANT }, async () => {}), /需要.*query/)
})

/**
 * 作用域与写入目标必须一致。
 *
 * `withTenantScope` 设定的是「当前上下文是谁」，但它管不到「这条 SQL 想写谁」。
 * 两者可以不一致，而代码里原本没有任何东西会拦：
 * 作用域是 A、INSERT 的 tenant_id 写成 B，一路跑到 COMMIT。
 *
 * 数据库那侧 RLS 的 WITH CHECK 确实会拦，但那是最后一道——
 * 部署时漏了 RLS，或者连接用了 BYPASSRLS 角色（FORCE RLS 也管不住），
 * 数据就安静地跨租户写进去了。
 */

function upsertFor(tenantId) {
  return buildConnectionUpsert(
    { platform: 'ebay', shopKey: 's', accessToken: 't', refreshToken: null, expiresAtMs: null },
    { tenantId, masterKeyText: KEY_TEXT },
  )
}

const echoClient = () => ({ async query() { return { rows: [] } } })

test('写入目标：跨租户 INSERT 被拦在发出之前', async () => {
  const client = echoClient()
  const query = upsertFor(OTHER)
  await assert.rejects(
    () => withTenantScope(client, { tenantId: TENANT }, async (scoped) => {
      await scoped.query(query.text, query.values)
    }),
    /写入目标与作用域不一致/,
  )
})

test('写入目标：同租户 INSERT 正常放行', async () => {
  const client = echoClient()
  const query = upsertFor(TENANT)
  await withTenantScope(client, { tenantId: TENANT }, async (scoped) => {
    await scoped.query(query.text, query.values)
  })
})

test('写入目标：SELECT 带 UUID 参数不误伤', async () => {
  // 分页游标、ID 查询都会带 UUID，误判的代价是正常查询被拒
  const client = echoClient()
  await withTenantScope(client, { tenantId: TENANT }, async (scoped) => {
    await scoped.query('SELECT * FROM platform_connections WHERE id = $1', [OTHER])
  })
})

test('读取凭据：SELECT 显式带上 tenant_id 条件', async () => {
  // RLS 是兜底，不是唯一防线
  const statements = []
  const client = { async query(text, values) { statements.push({ text: String(text), values }); return { rows: [] } } }
  await loadTenantCredentials(client, { tenantId: TENANT, platform: 'ebay', masterKeyText: KEY_TEXT })
  const select = statements.find(s => s.text.includes('FROM platform_connections'))
  assert.match(select.text, /WHERE tenant_id = \$1/)
  assert.deepEqual(select.values, [TENANT, 'ebay'])
})

/**
 * 校验不能依赖参数位置。
 *
 * 早先的实现取 `values[0]` 当 tenant_id。探针验证过：只要把 tenant_id 挪到第三个参数，
 * 第一个参数不再是 UUID，校验直接跳过——**不报错、不警告**，只是不再生效。
 *
 * 安全机制静默失效比没有它更糟，因为它给你「已经防护好了」的错觉。
 * 这里按 SQL 结构定位：从列名列表里找到 tenant_id 的位置，再看那个位置绑的是哪个参数。
 */

function runsWithoutThrowing(sql, values, tenantId = TENANT) {
  return withTenantScope(echoClient(), { tenantId }, async (scoped) => {
    await scoped.query(sql, values)
  })
}

test('结构定位：tenant_id 挪到第三个参数仍能拦下跨租户写入', async () => {
  const original = upsertFor(OTHER)
  // 列顺序与参数顺序一起换：tenant_id 变成第三列、绑定 $3
  const sql = original.text.replace(
    '(tenant_id, platform, shop_key,',
    '(shop_key, platform, tenant_id,',
  )
  const values = [original.values[2], original.values[1], original.values[0], ...original.values.slice(3)]
  await assert.rejects(() => runsWithoutThrowing(sql, values), /写入目标与作用域不一致/)
})

test('结构定位：列顺序变化但同租户时不误报', async () => {
  const original = upsertFor(TENANT)
  const sql = original.text.replace(
    '(tenant_id, platform, shop_key,',
    '(shop_key, platform, tenant_id,',
  )
  const values = [original.values[2], original.values[1], original.values[0], ...original.values.slice(3)]
  await runsWithoutThrowing(sql, values)
})

test('结构定位：UPDATE 的 WHERE tenant_id 跨租户被拦', async () => {
  await assert.rejects(
    () => runsWithoutThrowing(
      "UPDATE platform_connections SET status = 'active' WHERE tenant_id = $1",
      [OTHER],
    ),
    /写入目标与作用域不一致/,
  )
})

test('结构定位：UPDATE 同租户放行', async () => {
  await runsWithoutThrowing(
    "UPDATE platform_connections SET status = 'active' WHERE tenant_id = $1",
    [TENANT],
  )
})

test('结构定位：无关表的 UUID 参数不拦', async () => {
  await runsWithoutThrowing('INSERT INTO other_table (id, x) VALUES ($1, $2)', [OTHER, 1])
})

test('结构定位：解析不出的写语句放行，交给 RLS 兜底', async () => {
  // CTE / 子查询形态解析不了。这里明确放行而不是误拦——
  // 宁可漏判由 RLS 兜住，也不能把正常写入拒掉。
  await runsWithoutThrowing(
    'INSERT INTO platform_connections SELECT * FROM staging WHERE tenant_id = $1',
    [OTHER],
  )
})
