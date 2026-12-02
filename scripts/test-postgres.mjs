#!/usr/bin/env node
/**
 * 真实 PostgreSQL 集成测试（V2.0-A，Prompt 5 第 4 条）。
 *
 * 用 docker exec psql 执行 SQL，而不是引入 pg 驱动：
 * 运行时依赖只有 4 个（dexie/react/react-dom/zod），加驱动直接破线。
 * psql 已经在 postgres 镜像里，白用。
 *
 * 这个文件**不是** node:test 用例——它依赖容器在跑，
 * 放在 npm run test:pg 里单独执行，不混进 test:server。
 * 否则没装 docker 的机器上整套测试都会挂。
 */

import { execFileSync } from 'node:child_process'

const CONTAINER = process.env.QLING_PG_CONTAINER ?? 'qling-postgres'
const ADMIN_USER = 'qling_admin'
const APP_USER = 'qling_app'
const DB = 'qling'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'

let failures = 0
let checks = 0

function run(user, sql, { allowError = false } = {}) {
  const args = ['exec', '-i', CONTAINER, 'psql', '-U', user, '-d', DB, '-t', '-A', '-v', 'ON_ERROR_STOP=1']
  try {
    const out = execFileSync('docker', args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
    return { ok: true, out: out.trim() }
  } catch (error) {
    if (!allowError) throw error
    return { ok: false, out: String(error.stderr ?? error.message) }
  }
}

function scalar(user, sql) {
  // -t -A：只输出值，无表头无边框；多语句时取最后一个非空行
  /**
   * psql 会把 BEGIN/SET/COMMIT 也当成结果行输出，所以不能简单取最后一行。
   * 过滤掉事务控制词，剩下的才是真正的查询结果。
   */
  const noise = new Set(['BEGIN', 'COMMIT', 'ROLLBACK', 'SET', 'INSERT 0 1', 'DELETE 0', '']) 
  const out = run(user, sql).out.split(/\r?\n/).filter(line => !noise.has(line.trim()))
  return out.at(-1) ?? ''
}

function check(label, actual, expected) {
  checks += 1
  if (actual === expected) {
    console.log('  PASS ' + label)
  } else {
    failures += 1
    console.log('  FAIL ' + label + ' | 期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual))
  }
}

function checkMatch(label, actual, pattern) {
  checks += 1
  if (pattern.test(actual)) {
    console.log('  PASS ' + label)
  } else {
    failures += 1
    console.log('  FAIL ' + label + ' | 实际 ' + JSON.stringify(actual.slice(0, 160)))
  }
}

const NL = String.fromCharCode(10)
const SQ = String.fromCharCode(39)

function scoped(tenant, ...statements) {
  return ['BEGIN;', 'SET LOCAL app.tenant_id = ' + SQ + tenant + SQ + ';', ...statements, 'COMMIT;'].join(NL)
}

console.log('重置数据...')
// 清理用超级用户：qling_admin 刻意没有业务表的写权限，那是设计。
// audit_events 有 append-only 触发器，DELETE 会被 RAISE 挡住。
// 这不是障碍，是证据：连清理都必须先 ALTER TABLE DISABLE TRIGGER 才能删，
// 而那需要表 owner 特权——正是日常路径没有的东西。
// allowError 容忍「trigger 不存在」：注入测试删掉它之后，
// 清理仍要跑完，否则脚本崩在这里就看不到是哪条断言红了。
run('qling', 'ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_mutation;', { allowError: true })
run('qling', 'ALTER TABLE audit_events DISABLE TRIGGER audit_events_no_truncate;', { allowError: true })
run('qling', [
  'DELETE FROM audit_events;',
  'DELETE FROM restock_proposals;',
  'DELETE FROM sku_inventory_snapshots;',
  'DELETE FROM platform_connections;',
  'DELETE FROM tenants;',
].join(NL))

// 立刻恢复。DISABLE TRIGGER 是持久化 DDL，不恢复的话
// 后续所有 UPDATE/DELETE 都能通过 —— 而那正是本次要证明「做不到」的事。
run('qling', 'ALTER TABLE audit_events ENABLE TRIGGER audit_events_no_mutation;', { allowError: true })
run('qling', 'ALTER TABLE audit_events ENABLE TRIGGER audit_events_no_truncate;', { allowError: true })
run(ADMIN_USER, 'INSERT INTO tenants (id, slug, display_name) VALUES (' + SQ + TENANT_A + SQ + ',' + SQ + 'tenant-a' + SQ + ',' + SQ + 'A' + SQ + '), (' + SQ + TENANT_B + SQ + ',' + SQ + 'tenant-b' + SQ + ',' + SQ + 'B' + SQ + ');')

function insertOwnRow(tenant) {
  const shop = 'shop-' + tenant.slice(0, 4)
  const values = `VALUES (${SQ}${tenant}${SQ},${SQ}ebay${SQ},${SQ}${shop}${SQ},${SQ}v1.aa.bb.cc${SQ}, repeat(${SQ}a${SQ},64))`
  return scoped(tenant,
    'INSERT INTO platform_connections (tenant_id, platform, shop_key, credential_blob, credential_digest) ' + values + ';',
    'SELECT count(*) FROM platform_connections;',
  )
}

console.log(NL + '1. 应用角色写入自己租户的行')
check('A 写入后看到 1 行', scalar(APP_USER, insertOwnRow(TENANT_A)), '1')

console.log(NL + '2. 租户隔离（RLS 真正生效的核心证据）')
check('B 看不到 A 的行', scalar(APP_USER, scoped(TENANT_B, 'SELECT count(*) FROM platform_connections;')), '0')
check('无租户上下文看到 0 行', scalar(APP_USER, ['BEGIN;', 'SELECT count(*) FROM platform_connections;', 'COMMIT;'].join(NL)), '0')

console.log(NL + '3. 跨租户写入被拒（WITH CHECK）')
const crossWrite = run(APP_USER, scoped(TENANT_B,
  'INSERT INTO platform_connections (tenant_id, platform, shop_key, credential_blob, credential_digest) '
  + 'VALUES (' + SQ + TENANT_A + SQ + ',' + SQ + 'ebay' + SQ + ',' + SQ + 'sneaky' + SQ + ',' + SQ + 'v1.aa.bb.cc' + SQ + ', repeat(' + SQ + 'b' + SQ + ',64));',
), { allowError: true })
check('跨租户写入失败', crossWrite.ok, false)
checkMatch('原因是行级安全策略', crossWrite.out, /row-level security policy/)

console.log(NL + '4. 审计表不可篡改')
const tamper = run(APP_USER, 'UPDATE audit_events SET type = ' + SQ + 'tampered' + SQ + ' WHERE true;', { allowError: true })
check('应用角色 UPDATE 审计表失败', tamper.ok, false)
checkMatch('原因是权限不足', tamper.out, /permission denied/)
check('应用角色 DELETE 审计表失败', run(APP_USER, 'DELETE FROM audit_events WHERE true;', { allowError: true }).ok, false)

console.log(NL + '4b. 审计表的 append-only 触发器（REVOKE 拦不住超级用户，这个能）')
// REVOKE 只管得住没有被授权的角色。表 owner、超级用户随时能收回 REVOKE。
// 触发器是最后一道：它在行级 BEFORE UPDATE/DELETE 上直接 RAISE。
const H1 = SQ + 'c'.repeat(64) + SQ
const H2 = SQ + 'd'.repeat(64) + SQ
run('qling', scoped(TENANT_A,
  'INSERT INTO audit_events (tenant_id, sequence, type, previous_digest, digest) '
  + 'VALUES (' + SQ + TENANT_A + SQ + ', 9001, ' + SQ + 'probe' + SQ + ', ' + H1 + ', ' + H2 + ');',
))
check('超级用户能插入（append 本身允许）', scalar('qling', scoped(TENANT_A, 'SELECT count(*) FROM audit_events WHERE sequence = 9001;')), '1')
const suUpdate = run('qling', scoped(TENANT_A, 'UPDATE audit_events SET type = ' + SQ + 'tampered' + SQ + ' WHERE sequence = 9001;'), { allowError: true })
check('超级用户 UPDATE 被触发器拒绝', suUpdate.ok, false)
checkMatch('原因是 append-only 触发器，不是权限', suUpdate.out, /append-only: UPDATE is forbidden/)
const suDelete = run('qling', scoped(TENANT_A, 'DELETE FROM audit_events WHERE sequence = 9001;'), { allowError: true })
check('超级用户 DELETE 被触发器拒绝', suDelete.ok, false)
checkMatch('原因是 append-only 触发器', suDelete.out, /append-only: DELETE is forbidden/)
check('两次篡改尝试后行仍在', scalar('qling', scoped(TENANT_A, 'SELECT count(*) FROM audit_events WHERE sequence = 9001;')), '1')
check('内容未被改动', scalar('qling', scoped(TENANT_A, 'SELECT type FROM audit_events WHERE sequence = 9001;')), 'probe')
const suTruncate = run('qling', 'TRUNCATE audit_events;', { allowError: true })
check('超级用户 TRUNCATE 被触发器拒绝', suTruncate.ok, false)
checkMatch('原因是语句级 append-only 触发器', suTruncate.out, /append-only: TRUNCATE is forbidden/)
check('TRUNCATE 后行仍在', scalar('qling', scoped(TENANT_A, 'SELECT count(*) FROM audit_events WHERE sequence = 9001;')), '1')

console.log(NL + '5. 超级用户下 RLS 失效（记录这个坑，防止有人以为本地测过就算数）')
check('超级用户绕过 RLS，能看到 A 的行', scalar('qling', scoped(TENANT_B, 'SELECT count(*) FROM platform_connections;')), '1')

console.log(NL + '6. 角色属性')
check('qling_app 非超级用户且无 BYPASSRLS', scalar('qling', 'SELECT rolsuper || ' + SQ + ',' + SQ + ' || rolbypassrls FROM pg_roles WHERE rolname = ' + SQ + 'qling_app' + SQ + ';'), 'false,false')
check('qling_admin 非超级用户且无 BYPASSRLS', scalar('qling', 'SELECT rolsuper || ' + SQ + ',' + SQ + ' || rolbypassrls FROM pg_roles WHERE rolname = ' + SQ + 'qling_admin' + SQ + ';'), 'false,false')

console.log('')
if (failures > 0) {
  console.log('失败 ' + failures + ' / ' + checks)
  process.exit(1)
}
console.log('全部通过 ' + checks + ' / ' + checks)