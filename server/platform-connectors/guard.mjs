/**
 * 确定性红线校验。
 *
 * ── 为什么执行前必须再算一遍 ──
 *
 * 前端 restock-engine 已经算过资金红线和毛利红线，审批人看到的卡片上写着
 * 「超过单次补货红线」。但那个结果只存在于**浏览器内存**里，
 * 它约束的是「点了按钮的人看到了什么」，约束不了「发给服务端的请求体」。
 *
 * 任何能构造 POST 的人都可以送一个 approvedQty=999999，而后端此前照单全收。
 * 设计文档不变量 3 要求的是「确定性红线校验 + 人工审批 + 审计留痕」，
 * 三道里缺了第一道，后两道就只是给一个已经失控的数字盖个章。
 *
 * ── 缺失策略等于拒绝，不等于放行 ──
 *
 * 「不知道红线在哪」和「没有红线」是两件事。前者意味着这个提议从未经过
 * 策略评估（或评估结果没被带进记录），此时执行一个未知风险的数量，
 * 恰恰是需要人工介入的场景。所以 missing guard -> blocked。
 *
 * ── 这里是纯函数 ──
 *
 * 不碰网络、不读时钟、不调 LLM。同样的输入永远得到同样的输出，
 * 这样审计链上的判定才可复现。
 */

/** 红线判定结果。`blocked` 一定带原因，`ok` 可能带提醒。 */
export function evaluateRestockGuard(input) {
  const { approvedQty, guard } = input

  if (!guard || typeof guard !== 'object') {
    return {
      verdict: 'blocked',
      reasons: ['提议缺少策略快照（guard）：无法确认资金与毛利红线，需重新生成提议'],
    }
  }

  const reasons = []
  const warnings = []

  /**
   * 数量上限。
   *
   * 与资金红线是两条独立的闸：即使采购成本未知（算不出资金占用），
   * 数量上限依然能拦住「一万件」这种明显失控的输入。
   */
  if (typeof guard.maxQty === 'number') {
    if (approvedQty > guard.maxQty) {
      reasons.push('批准数量 ' + approvedQty + ' 超过单次上限 ' + guard.maxQty)
    }
  } else {
    warnings.push('策略未设置数量上限（maxQty），只校资金与毛利')
  }

  /**
   * 资金红线。
   *
   * 采购成本未知时算不出占用金额——这不等于「占用为 0」。
   * 此时如果连预算红线都没配，就没有任何一道路径能拦住超量，
   * 必须当作阻断处理。
   */
  const unitCost = guard.unitPurchaseCost
  const budget = guard.maxSingleRestockBudget
  if (unitCost === null || unitCost === undefined) {
    warnings.push('采购成本未知：无法校验资金红线')
    if (!(typeof budget === 'number' && Number.isFinite(budget))) {
      reasons.push('采购成本与资金红线都未知：无法评估执行风险')
    }
  } else {
    const capitalNeed = approvedQty * unitCost
    if (typeof budget === 'number' && Number.isFinite(budget)) {
      if (capitalNeed > budget) {
        reasons.push('预计资金占用 ' + capitalNeed.toFixed(2) + ' 超过单次补货红线 ' + budget.toFixed(2))
      }
    } else {
      warnings.push('策略未设置资金红线（maxSingleRestockBudget）')
    }
  }

  /** 毛利红线：已知且非正时，补货本身就是亏损。 */
  const margin = guard.unitContributionMargin
  if (typeof margin === 'number' && Number.isFinite(margin) && margin <= 0) {
    reasons.push('单位贡献毛利 ' + margin.toFixed(2) + ' 小于等于 0，补货会亏损')
  }

  return reasons.length > 0
    ? { verdict: 'blocked', reasons }
    : { verdict: 'ok', reasons: [], warnings }
}
