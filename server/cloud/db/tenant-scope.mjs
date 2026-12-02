import { credentialsFromRows } from './connections.mjs'

/**
 * 租户作用域连接包装（V2.0-A）。
 *
 * RLS 策略读 `current_setting('app.tenant_id')`。这个值由应用设置，
 * 但**没有任何机制强制应用设过**——忘了设，`current_setting` 返回 NULL，
 * 策略不匹配任何行，查询返回空。空结果看起来像「没有数据」，不像「出错了」。
 *
 * 更危险的是另一半：如果用了 `SET`（不带 LOCAL），租户上下文会一直留到会话结束。
 * 连接池复用连接时，下一个请求就继承了上一个租户的身份——
 * 这是真正的跨租户读写漏洞，而且数据库不会报错。
 *
 * 所以作用域必须包着事务，而不是包着语句：
 *   BEGIN;
 *   SET LOCAL app.tenant_id = '<id>';   -- 事务结束即失效，提交或回滚都一样
 *   <业务 SQL>
 *   COMMIT;
 *
 * 这个模块不认识具体驱动：传入的 `client` 只要实现 `query(text, values)` 即可。
 * 因此它能被真 PG、被测试桩、被将来的 drizzle/bullmq 适配层共用。
 */

export class TenantScopeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TenantScopeError'
  }
}

/**
 * tenant_id 必须是 UUID。
 *
 * 不强校验的话，一个空串或 `'1 OR 1=1'` 会被原样拼进 SET LOCAL——
 * SET 不支持参数占位符（它要的是标识符字面量），所以只能靠字符串拼接，
 * 而拼接就意味着必须自己把好关。
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 拦截「作用域是 A、却往 B 写」的语句。
 *
 * RLS 的 WITH CHECK 会拦下不一致的插入，但那是最后一道——
 * 部署时若漏了 RLS、或连接用了 BYPASSRLS 角色（FORCE RLS 也管不住），
 * 这条 INSERT 就会安静地把数据写进另一个租户。
 *
 * 只管写语句：SELECT 带个 UUID 参数太常见（分页游标、ID 查询），
 * 误判的代价是正常查询被拒。写语句的租户归属必须明确，误判代价可接受。
 */
function assertWriteTarget(text, values, scopedTenant) {
  if (typeof text !== 'string' || !Array.isArray(values)) return
  const sql = text.trim()
  const head = sql.slice(0, 120).toUpperCase()
  if (!/^(INSERT|UPDATE|DELETE)/.test(head)) return
  if (!/PLATFORM_CONNECTIONS|RESTOCK_PROPOSALS|SKU_INVENTORY_SNAPSHOTS|AUDIT_EVENTS/.test(sql.toUpperCase())) return

  /**
   * 按 SQL 结构定位，不按参数位置猜。
   *
   * 早先的写法是「第一个参数就是 tenant_id」，那等于把校验绑在调用方的参数顺序上。
   * 顺序一变，第一个参数不再是 UUID，校验直接跳过——**不报错、不警告**，
   * 只是不再生效。安全机制静默失效比没有它更糟：它给你安全感。
   */
  const candidate = tenantValueIn(sql, values)
  if (candidate === undefined) {
    /**
     * 写这几张表却解析不出 tenant 归属，本身就是问题。
     * 但只有「明确解析到列名却没找到值」才算确凿——
     * SQL 形态太多（子查询、CTE、ON CONFLICT），解析的边界要划清：
     * 解析不了就放行，交给 RLS 兜底；解析到了就必须一致。
     */
    return
  }
  if (candidate.toLowerCase() !== scopedTenant) {
    throw new TenantScopeError(
      '写入目标与作用域不一致：作用域是 ' + scopedTenant + '，语句指向 ' + candidate.toLowerCase(),
    )
  }
}

/**
 * 从写语句里找出 tenant_id 对应的参数值。找不到返回 undefined。
 *
 * 只处理两种最常见且无歧义的形态：
 *   INSERT INTO t (a, tenant_id, c) VALUES ($1, $2, $3)
 *   UPDATE t SET ... WHERE tenant_id = $1
 * 其余（CTE、子查询、函数调用）一律放行，由 RLS 兜底。
 */
function tenantValueIn(sql, values) {
  const insert = /INSERT\s+INTO\s+[\w."]+\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i.exec(sql)
  if (insert) {
    const columns = insert[1].split(',').map(c => c.trim().replace(/["]/g, '').toLowerCase())
    const slots = insert[2].split(',').map(s => s.trim())
    const index = columns.indexOf('tenant_id')
    if (index === -1) return undefined
    const match = /^\$(\d+)$/.exec(slots[index] ?? '')
    if (!match) return undefined
    const value = values[Number(match[1]) - 1]
    return typeof value === 'string' ? value : undefined
  }

  const update = /UPDATE\s+[\w."]+\s+SET\s+(.*?)(?:RETURNING|$)/is.exec(sql)
  if (update) {
    const where = /\btenant_id\s*=\s*\$(\d+)/i.exec(update[1] + sql)
    if (where) {
      const value = values[Number(where[1]) - 1]
      return typeof value === 'string' ? value : undefined
    }
  }
  return undefined
}

export function assertTenantId(tenantId) {
  if (typeof tenantId !== 'string' || !UUID_RE.test(tenantId)) {
    throw new TenantScopeError('tenant_id 必须是 UUID，收到：' + JSON.stringify(tenantId))
  }
  return tenantId.toLowerCase()
}

/**
 * 在一个租户作用域内执行回调。
 *
 * 回调拿到的 `client` 只能在这个作用域内用；出了作用域，
 * 事务已经结束，`SET LOCAL` 的租户上下文不复存在。
 *
 * 失败时回滚，但**不吞异常**：调用方需要知道是业务失败还是作用域建立失败。
 *
 * @param {{ query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> }} client
 * @param {{ tenantId: string }} options
 * @param {(scoped: object) => Promise<any>} fn
 */
export async function withTenantScope(client, { tenantId }, fn) {
  if (!client || typeof client.query !== 'function') {
    throw new TenantScopeError('withTenantScope 需要一个带 query() 的连接')
  }
  if (typeof fn !== 'function') throw new TenantScopeError('withTenantScope 缺少回调')
  const scoped = assertTenantId(tenantId)

  await client.query('BEGIN')
  try {
    /**
     * 这里必须是 LOCAL。用 SET（无 LOCAL）会让租户身份跟着连接走，
     * 连接池下一条复用这条连接的请求就会看到上一个租户的数据。
     */
    await client.query("SET LOCAL app.tenant_id = '" + scoped + "'")
    const result = await fn({
      /**
       * 写入目标与作用域必须一致。
       *
       * RLS 的 WITH CHECK 会拦下不一致的插入，但那是最后一道——
       * 部署时若漏了 RLS、或连接用了超级用户（FORCE RLS 也管不住 BYPASSRLS），
       * 这条 INSERT 就会安静地把数据写进另一个租户。
       *
       * 所以在发出去之前先比一次。约定：写 platform_connections 的表时
       * 第一个参数就是 tenant_id（buildConnectionUpsert 就是这么产出的）。
       */
      query: (text, values) => {
        assertWriteTarget(text, values, scoped)
        return client.query(text, values)
      },
      tenantId: scoped,
    })
    await client.query('COMMIT')
    return result
  } catch (error) {
    // 回滚本身也可能失败（连接已断），那时原始错误更有价值，不该被覆盖。
    try {
      await client.query('ROLLBACK')
    } catch {
      // 忽略：连接断了就没有可回滚的事务了
    }
    throw error
  }
}

/**
 * 把租户作用域与连接行的编解码接起来。
 *
 * 单独用 `credentialsFromRows` 时，调用方必须自己保证查出来的行属于该租户；
 * 这里把这个前提变成代码：查询与解码都在同一个作用域内完成。
 */
export async function loadTenantCredentials(client, { tenantId, platform, masterKey, masterKeyText }) {
  return withTenantScope(client, { tenantId }, async (scoped) => {
    const result = await scoped.query(
      [
        'SELECT tenant_id, platform, shop_key, credential_blob, credential_digest, expires_at, status',
        'FROM platform_connections',
        // 显式带上 tenant_id：RLS 是兜底，不是唯一防线。
        'WHERE tenant_id = $1 AND platform = $2 AND status = \'active\'',
      ].join(' '),
      [scoped.tenantId, platform],
    )
    return credentialsFromRows(result.rows, { tenantId: scoped.tenantId, masterKey, masterKeyText })
  })
}
