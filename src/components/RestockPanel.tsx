import { useMemo, useState } from 'react'
import type { TariffInput } from '../domain/tariff-engine'
import {
  restockEngineVersion,
  restockLimitations,
  restockPolicySchema,
  skuInventorySnapshotSchema,
  type RestockEvaluation,
  type RestockPolicy,
} from '../domain/restock-engine'
import { emptySkuSnapshot, marketCurrency, type RestockMarket } from '../domain/restock-presets'

/**
 * 补货评估表单。
 *
 * 设计上刻意把"输入"与"结论"分开：
 * - 输入区允许任意草稿（包括不合法值），因为用户是按顺序填的，中途非法是常态。
 * - 结论区只展示引擎真实返回值，绝不为了好看而补齐数字。
 *
 * 熔断原因放在最上方而不是埋在明细里——如果资金或毛利越线，
 * 那是这张卡片上最重要的一句话，不该让人滚动才看见。
 */


export interface RestockPanelProps {
  /** 观察到的引擎结果；null 表示尚未评估。由上层执行 evaluateSkuRestock。 */
  evaluation: RestockEvaluation | null
  /** 评估进行中。 */
  evaluating?: boolean
  /** 评估失败原因。 */
  error?: string | null
  snapshot: ReturnType<typeof emptySkuSnapshot>
  onSnapshot: (next: ReturnType<typeof emptySkuSnapshot>) => void
  policy: RestockPolicy
  onPolicy: (next: RestockPolicy) => void
  /** 触发评估。不传则不显示按钮。 */
  onEvaluate?: () => void
  /** 当前可用的税费输入；用于告知用户毛利是否已计入税费。 */
  tariffInput?: TariffInput | null
}

type NumberField = 'onHandQty' | 'inboundQty' | 'sold7d' | 'sold30d' | 'unitRetailPrice'

const snapshotLabels: Record<NumberField, string> = {
  onHandQty: '当前可售库存',
  inboundQty: '在途数量（已下单未入库）',
  sold7d: '近 7 日已售',
  sold30d: '近 30 日已售',
  unitRetailPrice: '当前零售单价',
}

const verdictLabels: Record<RestockEvaluation['verdict'], string> = {
  restock: '建议补货',
  watch: '观察',
  sufficient: '库存充足',
  unknown: '无法判断',
}

export function RestockPanel({
  evaluation,
  evaluating = false,
  error,
  snapshot,
  onSnapshot,
  policy,
  onPolicy,
  onEvaluate,
  tariffInput,
}: RestockPanelProps) {
  const [fieldError, setFieldError] = useState('')

  /** 输入不完整时的提示，不阻止用户继续编辑。 */
  const incomplete = useMemo(() => {
    const issues: string[] = []
    if (snapshot.skuId.trim() === '') issues.push('SKU 编号')
    if (snapshot.productId.trim() === '') issues.push('商品编号')
    return issues
  }, [snapshot.skuId, snapshot.productId])

  const setInt = (key: NumberField, raw: string) => {
    if (raw === '') { onSnapshot({ ...snapshot, [key]: 0 }); return }
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0) {
      setFieldError(`${snapshotLabels[key]} 必须是非负数字。`)
      return
    }
    if (key !== 'unitRetailPrice' && !Number.isInteger(value)) {
      setFieldError(`${snapshotLabels[key]} 必须是整数件数。`)
      return
    }
    setFieldError('')
    onSnapshot({ ...snapshot, [key]: value })
  }

  const setPolicyNumber = (key: keyof RestockPolicy, raw: string, integer = false) => {
    if (raw === '') {
      // 采购成本清空 = 回到未知，不是回到 0。
      if (key === 'unitPurchaseCost') { onPolicy({ ...policy, unitPurchaseCost: null }); setFieldError(''); return }
      setFieldError('这一项不能为空。')
      return
    }
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 0) {
      setFieldError('这一项必须是非负数字。')
      return
    }
    if (integer && !Number.isInteger(value)) {
      setFieldError('这一项必须是整数。')
      return
    }
    const candidate = { ...policy, [key]: value }
    const parsed = restockPolicySchema.safeParse(candidate)
    if (!parsed.success) {
      setFieldError(`这一项超出允许范围：${parsed.error.issues[0]?.message ?? '不合法'}`)
      return
    }
    setFieldError('')
    onPolicy(parsed.data)
  }

  const snapshotParsed = skuInventorySnapshotSchema.safeParse(snapshot)
  const canEvaluate = onEvaluate !== undefined && incomplete.length === 0 && snapshotParsed.success && !evaluating

  return (
    <section className="restock-panel" aria-label="补货评估">
      <p className="restock-intro">
        补货量由确定性公式计算（平滑日均销量 × 覆盖天数 − 可售 − 在途），
        引擎版本 <code>{restockEngineVersion}</code>。结果不是采购指令，下单前需人工确认供应商报价与交期。
      </p>

      {fieldError && <p role="alert">{fieldError}</p>}

      <div className="restock-row">
        <label>SKU 编号
          <input aria-label="补货 SKU 编号" value={snapshot.skuId} onChange={event => onSnapshot({ ...snapshot, skuId: event.target.value })} />
        </label>
        <label>商品编号
          <input aria-label="补货商品编号" value={snapshot.productId} onChange={event => onSnapshot({ ...snapshot, productId: event.target.value })} />
        </label>
        <label>市场
          <select aria-label="补货市场" value={snapshot.market} onChange={event => {
            const market = event.target.value as RestockMarket
            onSnapshot({ ...snapshot, market, currency: marketCurrency[market] })
          }}>
            <option value="US">美国</option>
            <option value="EU">欧盟</option>
            <option value="JP">日本</option>
            <option value="UK">英国</option>
          </select>
        </label>
      </div>

      <div className="restock-row">
        {(Object.keys(snapshotLabels) as NumberField[]).map(key => (
          <label key={key}>{snapshotLabels[key]}
            <input
              type="number"
              min={0}
              aria-label={snapshotLabels[key]}
              value={String(snapshot[key])}
              onChange={event => setInt(key, event.target.value)}
            />
          </label>
        ))}
      </div>

      <details>
        <summary>补货策略（覆盖天数 / 提前期 / 红线）</summary>
        <div className="restock-row">
          <label>目标可售天数
            <input type="number" min={1} aria-label="目标可售天数" value={String(policy.targetDaysOfSupply)}
              onChange={event => setPolicyNumber('targetDaysOfSupply', event.target.value)} />
          </label>
          <label>采购提前期（天）
            <input type="number" min={0} aria-label="采购提前期" value={String(policy.leadTimeDays)}
              onChange={event => setPolicyNumber('leadTimeDays', event.target.value)} />
          </label>
          <label>安全库存天数
            <input type="number" min={0} aria-label="安全库存天数" value={String(policy.safetyBufferDays)}
              onChange={event => setPolicyNumber('safetyBufferDays', event.target.value)} />
          </label>
          <label>最小起订量
            <input type="number" min={1} aria-label="最小起订量" value={String(policy.minimumOrderQty)}
              onChange={event => setPolicyNumber('minimumOrderQty', event.target.value, true)} />
          </label>
          <label>单次补货资金红线
            <input type="number" min={0} aria-label="单次补货资金红线" value={String(policy.maxSingleRestockBudget)}
              onChange={event => setPolicyNumber('maxSingleRestockBudget', event.target.value)} />
          </label>
          <label>单位采购成本（留空表示未知）
            <input type="number" min={0} aria-label="单位采购成本"
              value={policy.unitPurchaseCost === null ? '' : String(policy.unitPurchaseCost)}
              placeholder="未知"
              onChange={event => setPolicyNumber('unitPurchaseCost', event.target.value)} />
          </label>
          <label>动销突增倍数阈值
            <input type="number" min={1} step="0.1" aria-label="动销突增倍数阈值" value={String(policy.surgeThreshold)}
              onChange={event => setPolicyNumber('surgeThreshold', event.target.value)} />
          </label>
          <label>动销骤降比例阈值
            <input type="number" min={0} max={1} step="0.05" aria-label="动销骤降比例阈值" value={String(policy.dropThreshold)}
              onChange={event => setPolicyNumber('dropThreshold', event.target.value)} />
          </label>
        </div>
        {policy.unitPurchaseCost === null && (
          <p>采购成本留空时，毛利与毛利率按「未知」处理，不会算成 0——那样会让亏本的补货看起来有利润。</p>
        )}
        {tariffInput === null && (
          <p>未关联税费输入，毛利计算不含进口税。这可能高估毛利，请在上方税费面板补齐后再判断。</p>
        )}
      </details>

      {onEvaluate && (
        <button type="button" onClick={onEvaluate} disabled={!canEvaluate}>
          {evaluating ? '评估中…' : '评估补货需求'}
        </button>
      )}
      {onEvaluate && incomplete.length > 0 && (
        <p>请先填写：{incomplete.join('、')}。</p>
      )}

      {error && <p role="alert">{error}</p>}

      <div className="restock-result" role="status" aria-label="补货评估结果">
        {evaluation === null && !evaluating && <p>尚未评估。填写库存与销量后点击上方按钮。</p>}
        {evaluating && <p>正在计算…</p>}
        {evaluation !== null && (
          <>
            {evaluation.circuitBreakerTriggered && (
              <div className="restock-breaker" role="alert">
                <strong>已触发熔断：当前不建议按建议量下单。</strong>
                <ul>
                  {evaluation.circuitBreakerReasons.map(reason => <li key={reason}>{reason}</li>)}
                </ul>
              </div>
            )}
            <p>
              结论：<strong>{verdictLabels[evaluation.verdict]}</strong>
              {evaluation.surge && <span> · 动销突增</span>}
              {evaluation.drop && <span> · 动销骤降</span>}
            </p>
            <dl>
              <div><dt>平滑日均销量</dt><dd>{evaluation.velocity.toFixed(3)} 件/天</dd></div>
              <div><dt>可售天数（含在途）</dt><dd>{evaluation.daysOfSupply === null ? '无法计算' : `${evaluation.daysOfSupply.toFixed(1)} 天`}</dd></div>
              <div><dt>建议补货量</dt><dd>{evaluation.suggestedOrderQty === null ? '无法判断' : `${evaluation.suggestedOrderQty} 件`}</dd></div>
              <div><dt>预计资金占用</dt><dd>{evaluation.estimatedCapitalNeed === null ? '未知' : `${snapshot.currency} ${evaluation.estimatedCapitalNeed.toFixed(2)}`}</dd></div>
              <div><dt>单位贡献毛利</dt><dd>{evaluation.unitContributionMargin === null ? '未知' : `${snapshot.currency} ${evaluation.unitContributionMargin.toFixed(2)}`}</dd></div>
              <div><dt>毛利率</dt><dd>{evaluation.unitContributionMarginRate === null ? '未知' : `${(evaluation.unitContributionMarginRate * 100).toFixed(1)}%`}</dd></div>
            </dl>
            {evaluation.tariff !== null && (
              <p>
                已计入单件税费：
                {evaluation.tariff.totalPerUnit === null
                  ? '未知（部分税率缺失，毛利按未知处理）'
                  : `${evaluation.tariff.currency} ${evaluation.tariff.totalPerUnit.toFixed(2)}`}
              </p>
            )}
            <ul>
              {evaluation.limitations.map(item => <li key={item}>{item}</li>)}
            </ul>
            <p className="restock-digest">结果指纹：<code>{evaluation.resultDigest}</code></p>
          </>
        )}
      </div>

      <details>
        <summary>引擎固定限制清单</summary>
        <ul>{restockLimitations.map(item => <li key={item}>{item}</li>)}</ul>
      </details>
    </section>
  )
}
