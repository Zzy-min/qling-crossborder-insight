/**
 * 真实 Redis 集成测试（V2.0-A）。
 *
 * 假服务端（test-support/fake-redis.mjs）验证的是**协议实现**：编码、分帧、流水线。
 * 它故意只实现了几条命令，`PX`/`EX` 这类**过期语义它根本不处理**——
 * SET 的 options 被读出来只为了判断 NX，其余直接丢掉。
 *
 * 于是有一整类缺陷只在这个灰区里存在：过期时间写错、单位写错、
 * 键没有真正被回收。假服务端一律绿灯，真 Redis 才看得出差别。
 *
 * 这个文件不进 `test:server`——它依赖容器在跑。单独 `npm run test:redis`。
 */

import { RedisClient } from '../server/im/redis-queue.mjs'

const URL = process.env.QLING_REDIS_URL ?? 'redis://127.0.0.1:56379'

let failures = 0
let checks = 0

function check(label, actual, expected) {
  checks += 1
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log((ok ? '  PASS ' : '  FAIL ') + label + (ok ? '' : ' | 期望 ' + JSON.stringify(expected) + ' 实际 ' + JSON.stringify(actual)))
  if (!ok) failures += 1
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const client = new RedisClient({ url: URL })
await client.connect()

async function reset() {
  const keys = await client.command('KEYS', 'qling:*')
  if (Array.isArray(keys) && keys.length > 0) await client.command('DEL', ...keys)
  const probe = await client.command('KEYS', 'probe:*')
  if (Array.isArray(probe) && probe.length > 0) await client.command('DEL', ...probe)
}

await reset()

console.log('1. 基础命令往返')
await client.command('SET', 'probe:k', 'v')
check('SET/GET', await client.command('GET', 'probe:k'), 'v')
check('GET 不存在的键返回 null', await client.command('GET', 'probe:none'), null)
check('INCR 从 0 起算', await client.command('INCR', 'probe:n'), 1)
check('INCR 递增', await client.command('INCR', 'probe:n'), 2)

console.log('2. 过期语义（假服务端覆盖不到）')
await client.command('SET', 'probe:px', 'v', 'PX', '120')
check('PX 内立即可读', await client.command('GET', 'probe:px'), 'v')
await sleep(300)
check('PX 到期后消失', await client.command('GET', 'probe:px'), null)

console.log('3. NX 语义')
check('首次 NX 成功', await client.command('SET', 'probe:nx', '1', 'NX', 'PX', '5000'), 'OK')
check('重复 NX 被拒', await client.command('SET', 'probe:nx', '2', 'NX', 'PX', '5000'), null)
check('NX 失败不覆盖原值', await client.command('GET', 'probe:nx'), '1')
check('DEL 返回删除数量', await client.command('DEL', 'probe:nx'), 1)

console.log('4. 列表语义')
await client.command('LPUSH', 'probe:q', 'a')
await client.command('LPUSH', 'probe:q', 'b')
check('BRPOP 从表尾弹出（先 LPUSH 的先出）', await client.command('BRPOP', 'probe:q', '1'), ['probe:q', 'a'])
check('BRPOP 取下一个', await client.command('BRPOP', 'probe:q', '1'), ['probe:q', 'b'])
check('空列表 BRPOP 返回 null', await client.command('BRPOP', 'probe:q', '1'), null)

console.log('5. 提议读写')
const { createRedisProposals, createRedisExecutionStore } = await import('../server/im/redis-queue.mjs')
const proposals = createRedisProposals(client)
const TENANT = '11111111-1111-4111-8111-111111111111'
await proposals.set(TENANT, 'p-real-1', 'pending', 10)
const readBack = await proposals.get(TENANT, 'p-real-1')
check('提议写回后可读', readBack?.status, 'pending')
check('提议数量无损', readBack?.revisedQty, 10)

console.log('6. 执行回执的原子占位（并发只写一次）')
const store = createRedisExecutionStore(client)
const key = 'qling:exec:' + TENANT + ':p-race:' + 'a'.repeat(64)
const claims = await Promise.all([store.claim(key), store.claim(key), store.claim(key)])
check('三个并发占位只有一个成功', claims.filter(Boolean).length, 1)
await store.release(key)
check('释放后可以重新占位', await store.claim(key), true)
await store.release(key)

console.log('7. 占位有 TTL，不会永久锁死')
const ttlKey = 'qling:exec:' + TENANT + ':p-ttl:' + 'b'.repeat(64)
check('占位成功', await store.claim(ttlKey, { ttlMs: 120 }), true)
check('占位期间不可重复占位', await store.claim(ttlKey), false)
await sleep(300)
check('TTL 过后占位自动失效', await store.claim(ttlKey), true)
await store.release(ttlKey)
/**
 * 必须真正关掉连接。
 *
 * `quit()` 内部改成 socket.destroy() 之后才会立刻释放句柄；
 * 早先它只调 socket.end()（半关闭），等对端关——而 Redis 不会主动关，
 * 于是脚本打印完「全部通过」就挂在那儿，必须外部 kill。
 */
client.quit()

console.log('')
if (failures > 0) {
  console.log('失败 ' + failures + ' / ' + checks)
  process.exit(1)
}
console.log('全部通过 ' + checks + ' / ' + checks)