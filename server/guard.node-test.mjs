import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateRestockGuard } from './platform-connectors/guard.mjs'

/**
 * 确定性红线。
 *
 * 这组测试守的是设计文档不变量 3 的第一道闸。前端的红线校验拦不住构造的 POST，
 * 所以这里的每一条失败路径都必须真的返回 blocked，并说明原因。
 */

const OK = { maxQty: 100, unitPurchaseCost: 5, maxSingleRestockBudget: 1000, unitContributionMargin: 3 }

test('红线：全绿时放行', () => {
  const r = evaluateRestockGuard({ approvedQty: 20, guard: OK })
  assert.equal(r.verdict, 'ok')
  assert.deepEqual(r.reasons, [])
})

test('红线：超数量上限阻断', () => {
  const r = evaluateRestockGuard({ approvedQty: 101, guard: OK })
  assert.equal(r.verdict, 'blocked')
  assert.match(r.reasons[0], /超过单次上限 100/)
})

test('红线：正好等于上限放行（边界不该误伤）', () => {
  // 上限是「最大可批」，等于上限是合法输入
  assert.equal(evaluateRestockGuard({ approvedQty: 100, guard: { ...OK, unitPurchaseCost: null, maxSingleRestockBudget: 1e9 } }).verdict, 'ok')
})

test('红线：超资金红线阻断', () => {
  const r = evaluateRestockGuard({ approvedQty: 300, guard: { ...OK, maxQty: 1000 } })
  assert.equal(r.verdict, 'blocked')
  assert.match(r.reasons[0], /资金占用 1500\.00 超过单次补货红线 1000\.00/)
})

test('红线：资金占用正好等于红线放行', () => {
  const r = evaluateRestockGuard({ approvedQty: 200, guard: { ...OK, maxQty: 1000 } })
  assert.equal(r.verdict, 'ok')
})

test('红线：毛利为负阻断', () => {
  const r = evaluateRestockGuard({ approvedQty: 10, guard: { ...OK, unitContributionMargin: -0.01 } })
  assert.equal(r.verdict, 'blocked')
  assert.match(r.reasons[0], /毛利 -0\.01 小于等于 0/)
})

test('红线：毛利正好为 0 也阻断（补货不赚钱就是不赚钱）', () => {
  const r = evaluateRestockGuard({ approvedQty: 10, guard: { ...OK, unitContributionMargin: 0 } })
  assert.equal(r.verdict, 'blocked')
})

test('红线：缺少 guard 一律阻断，不是放行', () => {
  // 「不知道红线在哪」不等于「没有红线」
  for (const guard of [undefined, null, 'x', 42]) {
    const r = evaluateRestockGuard({ approvedQty: 1, guard })
    assert.equal(r.verdict, 'blocked', 'guard=' + String(guard) + ' 竟然放行了')
    assert.match(r.reasons[0], /缺少策略快照/)
  }
})

test('红线：成本与资金红线都未知时阻断', () => {
  // 算不出占用金额，也没有上限兜底 —— 没有任何路径能拦住超量
  const r = evaluateRestockGuard({ approvedQty: 10, guard: { maxQty: undefined, unitPurchaseCost: null, maxSingleRestockBudget: null } })
  assert.equal(r.verdict, 'blocked')
  assert.match(r.reasons.join('；'), /无法评估执行风险/)
})

test('红线：单成本未知但有数量上限时放行并提醒', () => {
  const r = evaluateRestockGuard({ approvedQty: 10, guard: { maxQty: 100, unitPurchaseCost: null, maxSingleRestockBudget: 500 } })
  assert.equal(r.verdict, 'ok')
  assert.match(r.warnings.join('；'), /采购成本未知/)
})

test('红线：多条违规全部列出，不只报第一条', () => {
  // 审批人要一次看到所有问题，否则改完一个又弹一个
  const r = evaluateRestockGuard({ approvedQty: 9999, guard: { ...OK, unitContributionMargin: -5 } })
  assert.equal(r.verdict, 'blocked')
  assert.equal(r.reasons.length, 3)
})

test('红线：确定性——同样输入永远同样输出', () => {
  const a = evaluateRestockGuard({ approvedQty: 999, guard: OK })
  const b = evaluateRestockGuard({ approvedQty: 999, guard: OK })
  // 审计链上的判定必须可复现
  assert.deepEqual(a, b)
})

test('红线：不修改传入的策略对象', () => {
  const guard = { ...OK }
  const snapshot = JSON.stringify(guard)
  evaluateRestockGuard({ approvedQty: 999, guard })
  assert.equal(JSON.stringify(guard), snapshot)
})
