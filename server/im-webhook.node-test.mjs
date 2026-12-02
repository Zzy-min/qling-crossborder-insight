import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyInboundError, handleInboundRequest } from './im/webhook.mjs'
import { SignatureError } from './im/contract.mjs'

/**
 * 这一层的存在意义：让 SignatureError.code 真正被消费。
 *
 * 上一轮加了 code 却没有生产代码用它，等于没加。
 * 而「漏配密钥」被当成「签名不匹配」一拒了之，
 * 正是这类系统最难查的一种故障。
 */

test('分流：漏配密钥返回 500，不是我方的 4xx', () => {
  const result = classifyInboundError(new SignatureError('缺少 encrypt key，无法验签', 'missing_config'))
  // 401 会让运维以为对方发来的东西有问题，而其实是自己没配
  assert.equal(result.status, 500)
  assert.equal(result.body.error, 'server_misconfigured')
  assert.equal(result.level, 'error')
})

test('分流：签名不匹配返回 401，且不回显原因', () => {
  const result = classifyInboundError(new SignatureError('签名不匹配', 'signature_mismatch'))
  assert.equal(result.status, 401)
  // 告诉对方「你签名错了」等于给一个校验预言机
  assert.equal(result.body.error, 'invalid_signature')
  assert.equal(result.body.message, undefined)
})

test('分流：回调缺字段返回 400', () => {
  const result = classifyInboundError(new SignatureError('回调缺少租户标识', 'malformed_callback'))
  assert.equal(result.status, 400)
  assert.equal(result.body.error, 'invalid_callback')
})

test('分流：未知 code 一律按签名不可信处理', () => {
  const result = classifyInboundError(new SignatureError('something odd', 'weird_code'))
  assert.equal(result.status, 401)
  assert.equal(result.body.message, undefined)
})

test('分流：非签名错误返回 500，让平台重试', () => {
  const result = classifyInboundError(new Error('redis 连接断了'))
  // 验签已经过了，这次失败可能只是瞬时的——重试是对的
  assert.equal(result.status, 500)
  assert.equal(result.level, 'error')
  assert.match(result.message, /redis/)
})

test('处理：成功时返回 200 并原样透传 handler 结果', async () => {
  const response = await handleInboundRequest(async () => ({ status: 'accepted', message: '已受理' }), {})
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { status: 'accepted', message: '已受理' })
})

test('处理：5xx 带 message 供运维排查，4xx 不带', async () => {
  const misconfigured = await handleInboundRequest(
    async () => { throw new SignatureError('缺少 encrypt key', 'missing_config') }, {},
  )
  assert.equal(misconfigured.status, 500)
  // 自己人排查需要看得到原因
  assert.match(misconfigured.body.message, /encrypt key/)

  const forged = await handleInboundRequest(
    async () => { throw new SignatureError('签名不匹配', 'signature_mismatch') }, {},
  )
  assert.equal(forged.status, 401)
  assert.equal(forged.body.message, undefined)
})

test('处理：日志级别跟着类别走，配置错误必须能吵醒人', async () => {
  const lines = []
  const log = (level, message) => lines.push([level, message])

  await handleInboundRequest(async () => { throw new SignatureError('缺少加签密钥', 'missing_config') }, {}, log)
  await handleInboundRequest(async () => { throw new SignatureError('签名不匹配', 'signature_mismatch') }, {}, log)
  await handleInboundRequest(async () => { throw new Error('boom') }, {}, log)

  assert.deepEqual(lines.map(([level]) => level), ['error', 'warn', 'error'])
})
