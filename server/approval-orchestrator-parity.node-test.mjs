import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, existsSync } from 'node:fs'
import { CALLBACK_BUDGET_MS, REPLAY_WINDOW_MS, buildApprovalCard, handleApprovalCallback } from '../src/domain/approval-orchestrator.mjs'

/**
 * approval-orchestrator 的跨运行时一致性。
 *
 * 背景：这个模块同时被前端（vitest/jsdom）与服务端（node --test）使用。
 * 为了让服务端能 import，实现被搬到 .mjs，类型另写在 .d.mts。
 *
 * 代价是**两份文件可能漂移**：改了 .mjs 忘了改 .d.mts，TypeScript 会继续
 * 用旧的类型签名通过编译，直到运行时才炸。这个测试守住那道门。
 */

test('.d.mts 声明的运行时成员与 .mjs 实际导出一一对应', async () => {
  const runtime = await import('../src/domain/approval-orchestrator.mjs')
  const runtimeExports = Object.keys(runtime).filter((key) => key !== 'default').sort()
  const dts = readFileSync(new URL('../src/domain/approval-orchestrator.d.mts', import.meta.url), 'utf8')

  // 只比较**运行时值**：function / const / class。
  // interface 与 type 编译后不存在，不该出现在运行时对象里——把它们算进来
  // 会把一个正确的实现判成错的（第一版就是这么写错的）。
  const declaredValues = [...dts.matchAll(/^export\s+declare\s+(?:async\s+)?(?:function|const|class)\s+(\w+)/gm)]
    .map((m) => m[1])
    .sort()
  assert.deepEqual(runtimeExports, declaredValues, '运行时导出与声明必须完全一致')

  // 另一侧：所有 interface/type 声明都必须在，否则类型使用方会缺定义。
  const declaredTypes = [...dts.matchAll(/^export\s+(?:interface|type)\s+(\w+)/gm)].map((m) => m[1])
  for (const name of ['ApprovalAction', 'ApprovalCallbackInput', 'AuditLedger', 'QueuePort', 'IdempotencyStore', 'ApprovalReceipt', 'ProposeLookup', 'CallbackDeps', 'ApprovalCardModel', 'AuditEvent']) {
    assert.ok(declaredTypes.includes(name), `缺少类型声明：${name}`)
  }
})

test('关键常量导出且取值符合契约', () => {
  assert.equal(CALLBACK_BUDGET_MS, 1500)
  assert.equal(REPLAY_WINDOW_MS, 5 * 60 * 1000)
})

test('编排函数是纯异步函数，不依赖浏览器 API', () => {
  assert.equal(typeof handleApprovalCallback, 'function')
  const source = readFileSync(new URL('../src/domain/approval-orchestrator.mjs', import.meta.url), 'utf8')
  for (const api of ['window.', 'document.', 'localStorage', 'navigator.']) {
    assert.equal(source.includes(api), false, `不得依赖浏览器 API：${api}`)
  }
})

test('buildApprovalCard 不做第二次运算：数字原样透传', () => {
  const card = buildApprovalCard({
    skuId: 'SKU-1', onHandQty: 20, inboundQty: 5, daysOfSupply: 3.14,
    suggestedOrderQty: 710, estimatedCapitalNeed: 8520.5, unitContributionMarginRate: 0.425,
    circuitBreakerTriggered: false, circuitBreakerReasons: [],
  })
  const byLabel = Object.fromEntries(card.fields.map((f) => [f.label, f.value]))
  assert.equal(byLabel['当前库存'], '20')
  assert.equal(byLabel['在途'], '5')
  assert.equal(byLabel['可售天数'], '3.1')
  assert.equal(byLabel['建议补货量'], '710')
  assert.equal(byLabel['预计资金占用'], '8520.50')
  assert.equal(byLabel['单位毛利率'], '42.50%')
})

test('未知量在卡片上显示「未知」而不是 0', () => {
  const card = buildApprovalCard({
    skuId: 'SKU-2', onHandQty: 0, inboundQty: 0, daysOfSupply: null,
    suggestedOrderQty: null, estimatedCapitalNeed: null, unitContributionMarginRate: null,
    circuitBreakerTriggered: false, circuitBreakerReasons: [],
  })
  const byLabel = Object.fromEntries(card.fields.map((f) => [f.label, f.value]))
  assert.equal(byLabel['可售天数'], '未知')
  assert.equal(byLabel['建议补货量'], '未知')
  assert.equal(byLabel['预计资金占用'], '未知')
  assert.equal(byLabel['单位毛利率'], '未知')
})

test('旧的 .ts 实现已移除，避免两份实现并存', () => {
  assert.equal(existsSync(new URL('../src/domain/approval-orchestrator.ts', import.meta.url)), false)
})
