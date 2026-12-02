import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/**
 * 对外监听却没有鉴权，必须拒绝启动。
 *
 * 原来只推一条警告，服务照常跑。警告只在启动瞬间出现一次，
 * 之后 /health 如实回答 authRequired: false —— 而这个回答和
 * 「本机开发模式」一模一样。真正的区别只活在那行日志里。
 *
 * 一个持有付费 API key、又没有身份校验的端口，暴露出去就是替别人付费。
 */

const here = dirname(fileURLToPath(import.meta.url))
const entry = join(here, 'index.mjs')

function run(env, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, PORT: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })

    let settled = false
    const finish = (code) => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      resolve({ code, out })
    }
    child.on('exit', (code) => finish(code))
    // 还活着说明启动成功了
    setTimeout(() => finish(null), timeoutMs)
  })
}

test('对外监听且无密钥：拒绝启动，退出码 1', async () => {
  const { code, out } = await run({ HOST: '0.0.0.0', QLING_TOKEN_SECRET: '', QLING_ALLOW_INSECURE_BIND: '' })
  assert.equal(code, 1)
  assert.match(out, /拒绝启动/)
  // 要告诉人怎么办，不能只说「不行」
  assert.match(out, /QLING_ALLOW_INSECURE_BIND=1/)
})

test('对外监听且无密钥，但显式放行：能启动，并明确警告', async () => {
  const { code, out } = await run({ HOST: '0.0.0.0', QLING_TOKEN_SECRET: '', QLING_ALLOW_INSECURE_BIND: '1' })
  assert.equal(code, null, '应当仍在运行')
  assert.match(out, /已放行无鉴权的对外监听/)
})

test('对外监听但配了密钥：正常启动', async () => {
  const { code } = await run({ HOST: '0.0.0.0', QLING_TOKEN_SECRET: 'a-very-long-secret-key-16', QLING_ALLOW_INSECURE_BIND: '' })
  assert.equal(code, null, '应当仍在运行')
})

test('回环地址不要求密钥', async () => {
  const { code } = await run({ HOST: '127.0.0.1', QLING_TOKEN_SECRET: '', QLING_ALLOW_INSECURE_BIND: '' })
  assert.equal(code, null, '应当仍在运行')
})

// ── 启动日志必须说真话 ──────────────────────────────
//
// 「未配置 REDIS_URL：审批队列使用内存实现」这句话是假的：
// 内存队列根本不存在，实际情况是没有队列，/api/im/* 一律 404。
// 配了 FEISHU_ENCRYPT_KEY 却不提一句，运维会把 404 当成路由写错了。

test('配了 IM 密钥但没有 REDIS_URL：明确说 IM 回调不会启用', async () => {
  const { out } = await run({ FEISHU_ENCRYPT_KEY: 'k', REDIS_URL: '', IM_TRANSPORT_MODULE: '' })
  assert.match(out, /已配置 IM 密钥但未配置 REDIS_URL/)
  assert.match(out, /404/)
})

test('配了 IM 密钥但没有传输实现：明确说卡片发不出去', async () => {
  const { out } = await run({ FEISHU_ENCRYPT_KEY: 'k', REDIS_URL: '', IM_TRANSPORT_MODULE: '' })
  assert.match(out, /IM_TRANSPORT_MODULE/)
})

test('未配 REDIS_URL 时不能声称「使用内存实现」', async () => {
  const { out } = await run({ REDIS_URL: '' })
  // 内存队列并不存在。说它在用，等于把人往错误方向带。
  assert.ok(!out.includes('审批队列使用内存实现'), '日志在描述一个不存在的实现')
  assert.match(out, /审批队列未启用/)
})

test('完全没配 IM 相关变量时不追着人喊', async () => {
  const { out } = await run({ FEISHU_ENCRYPT_KEY: '', DINGTALK_APP_SECRET: '', REDIS_URL: '' })
  assert.ok(!out.includes('已配置 IM 密钥但未配置'))
})
