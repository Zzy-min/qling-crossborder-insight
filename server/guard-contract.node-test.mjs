import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateRestockGuard } from './platform-connectors/guard.mjs'

/**
 * 前后端红线契约对齐。
 *
 * 前端 src/domain/action-proposal.ts 生成 guard，服务端 guard.mjs 校验它。
 * 两边的字段名必须一一对应——名字打错不会报错，只会让某一项检查永远读不到，
 * 于是那条红线悄悄失效。这类漂移靠读代码发现不了，只能靠构造真实数据对拍。
 *
 * 由于 Node 不能直接 import .ts，这里用前端模块的**输出形状**（字段名与语义）
 * 构造同样的对象，验证服务端读得懂。形状一旦改名，这里会红。
 */

/** 与 src/domain/action-proposal.ts 的 ProposalGuard 一致。 */
function frontendGuard(overrides = {}) {
  return { maxQty: 240, unitPurchaseCost: 12.5, maxSingleRestockBudget: 5000, unitContributionMargin: 22.4, ...overrides }
}

test('契约：前端生成的 guard 字段名服务端全都认得', () => {
  const r = evaluateRestockGuard({ approvedQty: 120, guard: frontendGuard() })
  assert.equal(r.verdict, 'ok', '前端正常 guard 被服务端拒了：' + r.reasons.join('；'))
})

test('契约：前端 guard 的数量上限确实生效', () => {
  const r = evaluateRestockGuard({ approvedQty: 241, guard: frontendGuard() })
  assert.equal(r.verdict, 'blocked')
  assert.match(r.reasons[0], /超过单次上限 240/)
})

test('契约：前端搬来的 unitPurchaseCost 被用于资金校验', () => {
  // 先放开数量上限，单独验资金那条：400 * 12.5 = 5000，正好等于红线，应当放行
  assert.equal(evaluateRestockGuard({ approvedQty: 400, guard: frontendGuard({ maxQty: 1000 }) }).verdict, 'ok')
  const over = evaluateRestockGuard({ approvedQty: 500, guard: frontendGuard({ maxQty: 1000 }) })
  assert.equal(over.verdict, 'blocked')
  assert.match(over.reasons[0], /资金占用 6250\.00/)
})

test('契约：前端搬来的 unitContributionMargin 被用于毛利校验', () => {
  const r = evaluateRestockGuard({ approvedQty: 10, guard: frontendGuard({ unitContributionMargin: -1 }) })
  assert.equal(r.verdict, 'blocked')
  assert.match(r.reasons[0], /毛利/)
})

test('契约：前端毛利未知（null）时服务端不编造数字', () => {
  const r = evaluateRestockGuard({ approvedQty: 10, guard: frontendGuard({ unitContributionMargin: null }) })
  // null 不等于 0，不该触发「毛利 <= 0」那条
  assert.equal(r.verdict, 'ok')
})

test('契约：字段名打错会让红线静默失效（这条测试就是防它的）', () => {
  // 把 maxQty 写成 maxQuantity：服务端读不到就会退回「未设置上限」并warning
  const typo = { maxQuantity: 240, unitPurchaseCost: 12.5, maxSingleRestockBudget: 5000, unitContributionMargin: 22.4 }
  const r = evaluateRestockGuard({ approvedQty: 100000, guard: typo })
  assert.equal(r.verdict, 'blocked', '成本算出的资金占用仍然能拦住，但……')
  // ……上限那一条已经失效了，只能靠资金红线兜底。这正是字段名漂移的后果。
  assert.ok(!r.reasons.some(x => x.includes('超过单次上限')), '上限没生效却说生效了')
})
