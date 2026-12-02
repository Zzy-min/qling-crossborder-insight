import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApiServer } from './app.mjs'

/**
 * POST /api/proposals/:id/execute —— 全系统唯一真正改线上库存的入口。
 *
 * 这一组测的是「谁能调、什么时候存在、状态码怎么分」，
 * 执行逻辑本身在 execution-service.node-test.mjs 里。
 */

async function start(options = {}) {
  const server = createApiServer({
    apiKey: 'provider-key',
    fetcher: async () => { throw new Error('SHOULD_NOT_CALL_UPSTREAM') },
    logger: () => {},
    ...options,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { base: 'http://127.0.0.1:' + server.address().port, server }
}

const POST = (body, headers = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

/** 只关心路由传了什么，不关心怎么执行。 */
function stubService(result) {
  const calls = []
  return {
    calls,
    platforms: () => ['ebay'],
    async execute(input) { calls.push(input); return result },
  }
}

test('没装配执行服务时 404', async () => {
  const { base, server } = await start({ adminSecret: 'adm' })
  try {
    const response = await fetch(base + '/api/proposals/p1/execute', POST({ tenantId: 't1' }, { 'x-qling-admin': 'adm' }))
    assert.equal(response.status, 404)
  } finally { server.close() }
})

test('没配 adminSecret 时 404，不变成任意人可写库存的入口', async () => {
  const { base, server } = await start({ executionService: stubService({ status: 'executed' }) })
  try {
    const response = await fetch(base + '/api/proposals/p1/execute', POST({ tenantId: 't1' }))
    assert.equal(response.status, 404)
  } finally { server.close() }
})

test('口令不对 401，且执行服务一次都没被调用', async () => {
  const service = stubService({ status: 'executed' })
  const { base, server } = await start({ adminSecret: 'adm', executionService: service })
  try {
    const response = await fetch(base + '/api/proposals/p1/execute', POST({ tenantId: 't1' }, { 'x-qling-admin': 'wrong' }))
    assert.equal(response.status, 401)
    assert.equal(service.calls.length, 0)
  } finally { server.close() }
})

test('口令正确才执行，并把路径里的提议标识传下去', async () => {
  const service = stubService({ status: 'executed', receipt: { appliedQty: 5 } })
  const { base, server } = await start({ adminSecret: 'adm', executionService: service })
  try {
    const response = await fetch(base + '/api/proposals/p%201/execute', POST(
      { tenantId: 't1', platform: 'ebay' },
      { 'x-qling-admin': 'adm' },
    ))
    assert.equal(response.status, 200)
    assert.equal(service.calls[0].proposalId, 'p 1', '路径里的提议标识要解码')
    assert.equal(service.calls[0].tenantId, 't1')
  } finally { server.close() }
})

test('缺 tenantId 400，且不调执行服务', async () => {
  const service = stubService({ status: 'executed' })
  const { base, server } = await start({ adminSecret: 'adm', executionService: service })
  try {
    const response = await fetch(base + '/api/proposals/p1/execute', POST({}, { 'x-qling-admin': 'adm' }))
    assert.equal(response.status, 400)
    assert.equal(service.calls.length, 0)
  } finally { server.close() }
})

test('状态码按语义分：rejected/blocked 409，failed 502', async () => {
  for (const [status, expected] of [['rejected', 409], ['blocked', 409], ['failed', 502], ['already-executed', 200]]) {
    const service = stubService({ status })
    const { base, server } = await start({ adminSecret: 'adm', executionService: service })
    try {
      const response = await fetch(base + '/api/proposals/p1/execute', POST({ tenantId: 't1' }, { 'x-qling-admin': 'adm' }))
      assert.equal(response.status, expected, status + ' 应为 ' + expected)
    } finally { server.close() }
  }
})

test('执行服务抛异常时 500，且不回显内部信息', async () => {
  const service = { platforms: () => [], async execute() { throw new Error('店铺 shop-secret-xyz 的令牌失效') } }
  const { base, server } = await start({ adminSecret: 'adm', executionService: service })
  try {
    const response = await fetch(base + '/api/proposals/p1/execute', POST({ tenantId: 't1' }, { 'x-qling-admin': 'adm' }))
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.error, 'internal_error')
    // 错误信息里可能带店铺名或令牌线索，不能回给调用方
    assert.ok(!JSON.stringify(body).includes('shop-secret-xyz'))
  } finally { server.close() }
})

test('GET 不走执行路由', async () => {
  const service = stubService({ status: 'executed' })
  const { base, server } = await start({ adminSecret: 'adm', executionService: service })
  try {
    const response = await fetch(base + '/api/proposals/p1/execute', { headers: { 'x-qling-admin': 'adm' } })
    assert.notEqual(response.status, 200)
    assert.equal(service.calls.length, 0)
  } finally { server.close() }
})

test('Bearer 头也可以带口令', async () => {
  const service = stubService({ status: 'executed' })
  const { base, server } = await start({ adminSecret: 'adm', executionService: service })
  try {
    const response = await fetch(base + '/api/proposals/p1/execute', POST({ tenantId: 't1' }, { authorization: 'Bearer adm' }))
    assert.equal(response.status, 200)
  } finally { server.close() }
})
