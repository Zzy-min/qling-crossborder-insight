import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 库存执行链路必须在**真实启动路径**上装得起来。
 *
 * 单测能证明 assemble() 的逻辑对，证明不了 index.mjs 有没有调它。
 * §51/§53/§54/§58 都是同一类问题：模块写好了，启动路径上没人接。
 * 所以这一组真的起进程、真的连 Redis、真的读日志。
 */

const CRLF = String.fromCharCode(13, 10)
const DOLLAR = 36
const STAR = 42

function createFakeRedis() {
  const CRLF = String.fromCharCode(13, 10)
  const DOLLAR = 36, STAR = 42
  
  function parse(buf) {
    if (buf[0] !== STAR) return null
    const e = buf.indexOf(CRLF); if (e === -1) return null
    const n = Number(buf.subarray(1, e).toString()); let off = e + 2
    const args = []
    for (let i = 0; i < n; i++) {
      if (buf[off] !== DOLLAR) return null
      const s = buf.indexOf(CRLF, off); if (s === -1) return null
      const len = Number(buf.subarray(off + 1, s).toString())
      const b = s + 2
      if (buf.length < b + len + 2) return null
      args.push(buf.subarray(b, b + len).toString()); off = b + len + 2
    }
    return { args, bytes: off }
  }
  
  const bulk = v => (v === null ? '$' + -1 + CRLF : '$' + Buffer.byteLength(v) + CRLF + v + CRLF)
  const int = v => ':' + v + CRLF
  
  const server = createServer(sock => {
    sock.on('error', () => {})
    let acc = Buffer.alloc(0)
    sock.on('data', chunk => {
      acc = Buffer.concat([acc, chunk])
      for (;;) {
        const req = parse(acc); if (!req) break
        acc = acc.subarray(req.bytes)
        const [cmd, ...a] = req.args
        sock.on('error', () => {})  // 子进程被 kill 后这里必然 ECONNRESET，不是被测行为
      const c = cmd.toUpperCase()
        let out
        if (c === 'PING') out = '+PONG' + CRLF
        else if (c === 'SET') { store.set(a[0], a[1]); out = '+OK' + CRLF }
        else if (c === 'GET') out = bulk(store.get(a[0]) ?? null)
        else if (c === 'DEL') out = int(store.delete(a[0]) ? 1 : 0)
        else if (c === 'INCR') { const v = Number(store.get(a[0]) ?? 0) + 1; store.set(a[0], String(v)); out = int(v) }
        else if (c === 'LPUSH') { store.set(a[0], a[1]); out = int(1) }
        else if (c === 'BRPOP') out = '*-1' + CRLF
        else out = '+OK' + CRLF
        sock.write(out)
      }
    })
  })
  
  
  return { listen: () => new Promise(r => server.listen(0, '127.0.0.1', () => r('redis://127.0.0.1:' + server.address().port))), close: () => server.close() }
}

/** 起一次进程，等它打出预期日志或超时。 */
async function runOnce(env, waitMs = 3000) {
  const fake = createFakeRedis()
  const url = await fake.listen()
  const child = spawn(process.execPath, ['server/index.mjs'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', REDIS_URL: url, BAILIAN_API_KEY: '', QLING_TOKEN_SECRET: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { out += d })
  await new Promise(r => setTimeout(r, waitMs))
  child.kill()
  // 子进程可能已经退出，exit 事件不会再发——等不到是正常情况。
  try { await new Promise(r => child.once('exit', r)) } catch { /* 已退出 */ }
  fake.close()
  return out
}

function credsModule(platform, shopKey) {
  const dir = mkdtempSync(join(tmpdir(), 'qling-creds-'))
  const file = join(dir, 'creds.mjs')
  writeFileSync(file, 'export default [{ platform: ' + JSON.stringify(platform) + ', shopKey: ' + JSON.stringify(shopKey)
    + ', accessToken: \'tok-test\', refreshToken: null, expiresAtMs: null }]')
  return file
}

test('装配：平台 + 凭据 + Redis 齐全时启用执行', async () => {
  const out = await runOnce({ QLING_EXECUTION_PLATFORMS: 'ebay', QLING_CREDENTIALS_MODULE: credsModule('ebay', 'shop-a') })
  assert.match(out, /库存执行已启用：ebay/)
})

test('装配：没配平台时明确说不启用，并提到端点 404', async () => {
  const out = await runOnce({ QLING_EXECUTION_PLATFORMS: '', QLING_CREDENTIALS_MODULE: '' })
  assert.match(out, /未配置 QLING_EXECUTION_PLATFORMS/)
  assert.match(out, /404/)
})

test('装配：配了平台没配凭据模块，说清楚缺的是凭据', async () => {
  const out = await runOnce({ QLING_EXECUTION_PLATFORMS: 'ebay', QLING_CREDENTIALS_MODULE: '' })
  assert.match(out, /QLING_CREDENTIALS_MODULE/)
})

test('装配：凭据模块路径不存在时明确报错，但 HTTP 照常起', async () => {
  const out = await runOnce({ QLING_EXECUTION_PLATFORMS: 'ebay', QLING_CREDENTIALS_MODULE: './nope-missing.mjs' })
  assert.match(out, /库存执行装配失败/)
  // 坏配置不该把读接口一起带走
  assert.match(out, /listening on/)
})

test('装配：相对路径按工作目录解析，不是按库文件位置', async () => {
  const out = await runOnce({ QLING_EXECUTION_PLATFORMS: 'ebay', QLING_CREDENTIALS_MODULE: credsModule('ebay', 'shop-rel') })
  assert.ok(!/Cannot find module/.test(out), '相对路径被解析到了 server/ 下面：' + out.slice(0, 300))
  assert.match(out, /库存执行已启用/)
})