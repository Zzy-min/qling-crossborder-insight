import { useState } from 'react'
import {
  evaluateTariff,
  tariffEngineVersion,
  tariffLimitations,
  type TariffInput,
  type TariffMarket,
  type TariffResult,
} from '../domain/tariff-engine'
import { emptyTariffDraft, suggestedCurrency } from '../domain/tariff-draft'
// 保留原本从组件导入的调用方，避免一次性改动多处。
export { emptyTariffDraft }

type RateField = 'mfnRate' | 'additionalDutyRate' | 'vatRate' | 'vatBaseFactor' | 'returnRate'
type AmountField = 'declaredValuePerUnit' | 'extraFixedCostPerShipment'
type IntField = 'distinctTariffItems' | 'unitsInShipment'

const rateLabels: Record<RateField, string> = {
  mfnRate: 'MFN / 基础关税税率',
  additionalDutyRate: '附加关税税率（如 Section 301）',
  vatRate: '进口增值税 / 消费税税率',
  vatBaseFactor: 'VAT 计税基数系数（JP 常见 0.6）',
  returnRate: '预估退货率',
}

const amountLabels: Record<AmountField, string> = {
  declaredValuePerUnit: '单件申报价值（非零售价）',
  extraFixedCostPerShipment: '额外固定费用 / 整票',
}

const intLabels: Record<IntField, string> = {
  distinctTariffItems: '品项数（同税则号 + 同品名）',
  unitsInShipment: '本票件数',
}

export interface TariffFormPanelProps {
  /** 当前草稿；由上层持有，保证与历史报告绑定。 */
  value: TariffInput
  onChange: (next: TariffInput) => void
  /**
   * 保存草稿。不传则不显示保存按钮（测试与纯展示场景）。
   * 保存是**显式动作**——不给自动保存，因为未核对的税率被静默落库最危险。
   */
  onSave?: (next: TariffInput) => void | Promise<void>
  /** 草稿的最后更新时间；无值表示尚未保存到本机。 */
  savedAt?: string | null
  /** 草稿是否已被用户确认为可信（非草稿态）。 */
  confirmation?: 'draft' | 'confirmed'
  onConfirm?: (next: TariffInput) => void | Promise<void>
  /** 上一次保存失败的原因，由上层传入。 */
  saveError?: string | null
}

/**
 * 税费估算输入表单。
 *
 * 设计要点：
 * - 每个费率都有「未知」开关，未知时输入框禁用，绝不预填。
 * - 计算结果只作为参考附注展示，不改写任何成本字段。
 * - 非法输入当场拒绝并说明原因，而不是静默落一个错误数字。
 */
export function TariffFormPanel({
  value,
  onChange,
  onSave,
  savedAt,
  confirmation = 'draft',
  onConfirm,
  saveError,
}: TariffFormPanelProps) {
  const [error, setError] = useState('')
  const [saving, setSaving] = useState<'idle' | 'saving'>('idle')
  // 「刚刚保存过」是一次性反馈，不能当成持续状态——否则用户会以为后续改动也存好了。
  const [justSaved, setJustSaved] = useState(false)

  /** 显式保存：不自动落库，避免未核对的税率被静默当成已配置。 */
  const handleSave = async () => {
    if (!onSave) return
    setSaving('saving')
    setJustSaved(false)
    try {
      await onSave(value)
      setJustSaved(true)
    } finally {
      setSaving('idle')
    }
  }
  const handleConfirm = async () => {
    if (!onConfirm) return
    setSaving('saving')
    setJustSaved(false)
    try {
      await onConfirm(value)
      setJustSaved(true)
    } finally {
      setSaving('idle')
    }
  }
  const [expanded, setExpanded] = useState(false)
  /**
   * 草稿态（尚未填报关日期）不应显示成"算不出来"这种坏消息。
   * 这里区分两种情况：日期未填 → 提示待补；日期已填但输入非法 → 报错。
   */
  const draftPending = !/^\d{4}-\d{2}-\d{2}$/.test(value.entryDate)
  const result: TariffResult | null = draftPending
    ? null
    : (() => {
        try {
          return evaluateTariff(value)
        } catch {
          return null
        }
      })()

  /**
   * 落草稿。
   *
   * 这里**不**用 evaluateTariff 当校验器：草稿态（如尚未填报关日期）本来就算不出
   * 结果，用它做门禁会把所有修改都挡掉。字段级合法性已在各 setter 里逐项检查，
   * 引擎负责的是"结果是否可用"，不是"输入能否保存"。
   */
  const patch = (next: Partial<TariffInput>) => {
    setError('')
    // 一改动，之前的「已保存」就不再成立，必须撤回这个提示。
    setJustSaved(false)
    onChange({ ...value, ...next } as TariffInput)
  }

  const setRate = (key: RateField, raw: string) => {
    if (raw === '') {
      patch({ [key]: null } as Partial<TariffInput>)
      return
    }
    const amount = Number(raw)
    if (!Number.isFinite(amount) || amount < 0 || amount > 1) {
      setError(`${rateLabels[key]} 必须是 0 到 1 之间的数字（例如 7.5% 输入 0.075）。`)
      return
    }
    patch({ [key]: amount } as Partial<TariffInput>)
  }

  const setAmount = (key: AmountField, raw: string) => {
    if (raw === '') {
      if (key === 'declaredValuePerUnit') {
        setError('单件申报价值不能为空；如需表示未知，请填写 0 并视为待补。')
        return
      }
      patch({ [key]: null } as Partial<TariffInput>)
      return
    }
    const amount = Number(raw)
    if (!Number.isFinite(amount) || amount < 0) {
      setError(`${amountLabels[key]} 不能为负数。`)
      return
    }
    patch({ [key]: amount } as Partial<TariffInput>)
  }

  const setInt = (key: IntField, raw: string) => {
    const amount = Number(raw)
    if (!Number.isInteger(amount) || amount < 1) {
      setError(`${intLabels[key]} 必须是大于 0 的整数。`)
      return
    }
    patch({ [key]: amount } as Partial<TariffInput>)
  }

  const perUnit = result?.status === 'estimated' ? result.totalPerUnit : null

  return (
    <section className="ledger-section tariff-inputs" aria-label="税费估算输入">
      <div className="section-title">
        <div><span>TARIFF ESTIMATE</span><h2>关税与进口税估算</h2></div>
      </div>
      <p>
        所有费率默认为<strong>未知</strong>，引擎不会代入任何默认税率。估算仅作参考附注，
        <strong>不写入成本字段，也不替代报关行归类</strong>（引擎 {tariffEngineVersion}）。
      </p>
      {error && <p role="alert">{error}</p>}

      <div className="tariff-row">
        <label>市场
          <select aria-label="税费市场" value={value.market} onChange={event => {
            const market = event.target.value as TariffMarket
            // 切市场时同步建议币种，但用户之后仍可手改。
            patch({ market, currency: suggestedCurrency(market) })
          }}>
            <option value="US">美国</option>
            <option value="EU">欧盟</option>
            <option value="JP">日本</option>
            <option value="UK">英国</option>
          </select>
        </label>
        <label>币种
          <select aria-label="税费币种" value={value.currency} onChange={event => patch({ currency: event.target.value as TariffInput['currency'] })}>
            <option value="USD">USD</option>
            <option value="EUR">EUR</option>
            <option value="JPY">JPY</option>
            <option value="GBP">GBP</option>
          </select>
        </label>
        <label>报关 / 计税日期
          <input type="date" aria-label="税费报关日期" value={value.entryDate} onChange={event => {
            const raw = event.target.value
            // 日期一律通过 patch 落草稿；清空即回到"待补"状态，不制造假错误。
            patch({ entryDate: raw })
          }} />
        </label>
      </div>

      <div className="tariff-row">
        {(Object.keys(amountLabels) as AmountField[]).map(key => (
          <label key={key}>{amountLabels[key]}
            <input type="number" min={0} step="any" aria-label={`${amountLabels[key]}输入`}
              value={value[key] ?? ''} onChange={event => setAmount(key, event.target.value)} />
          </label>
        ))}
        {(Object.keys(intLabels) as IntField[]).map(key => (
          <label key={key}>{intLabels[key]}
            <input type="number" min={1} step="1" aria-label={`${intLabels[key]}输入`}
              value={value[key]} onChange={event => setInt(key, event.target.value)} />
          </label>
        ))}
      </div>

      <details className="advanced-section" open={expanded} onToggle={event => setExpanded((event.target as HTMLDetailsElement).open)}>
        <summary>税率与附加参数（未知即留空）</summary>
        <div className="tariff-row">
          {(Object.keys(rateLabels) as RateField[]).map(key => (
            <label key={key}>
              <span>{rateLabels[key]}　{value[key] === null || value[key] === undefined ? '（未知）' : ''}</span>
              <input
                type="number" min={0} max={1} step="any"
                aria-label={`${rateLabels[key]}输入`}
                placeholder="未知"
                value={value[key] ?? ''}
                onChange={event => setRate(key, event.target.value)}
              />
            </label>
          ))}
        </div>
        <div className="tariff-row">
          <label>原产国（ISO-3166 alpha-2，如 CN）
            <input maxLength={2} aria-label="原产国输入" value={value.originCountry ?? ''} onChange={event => {
              const raw = event.target.value.toUpperCase()
              if (raw && !/^[A-Z]{2}$/.test(raw)) { setError('原产国必须是两位大写字母，例如 CN。'); return }
              patch({ originCountry: raw || null })
            }} />
          </label>
          <label className="tariff-checkbox">
            <input type="checkbox" aria-label="低价豁免" checked={value.lowValueExempt === true}
              onChange={event => patch({ lowValueExempt: event.target.checked })} />
            已确认适用低价豁免
          </label>
        </div>
      </details>

      <div className="tariff-result" role="status" aria-label="税费估算结果">
        {result === null && (
          <p>
            {draftPending
              ? '待补：填写报关日期后开始估算。当前所有费率仍为未知，引擎不会代入默认税率。'
              : '输入不完整或非法，暂无法估算。'}
          </p>
        )}
        {result !== null && (
          <>
            <p>
              估算状态：<strong>{result.status === 'estimated' ? '可估算' : '未知（存在缺失项）'}</strong>
              {perUnit !== null && <> ；参考税费 <strong>{result.currency} {perUnit.toFixed(2)} / 件</strong></>}
            </p>
            {result.unknownReasons.length > 0 && <p>无法计算的原因：{result.unknownReasons.join('；')}</p>}
            <table>
              <caption>分项（整票 / 单件）</caption>
              <thead><tr><th>项目</th><th>整票</th><th>单件</th><th>依据</th></tr></thead>
              <tbody>
                {result.lines.map(line => (
                  <tr key={line.id}>
                    <td>{line.label}</td>
                    <td>{line.amountPerShipment === null ? '未知' : line.amountPerShipment.toFixed(2)}</td>
                    <td>{line.amountPerUnit === null ? '未知' : line.amountPerUnit.toFixed(2)}</td>
                    <td>{line.basis}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul>
              {tariffLimitations.map(item => <li key={item}>{item}</li>)}
            </ul>
          </>
        )}
      </div>

      {(onSave || onConfirm) && (
        <div className="tariff-draft-state">
          <p role="status" aria-label="草稿保存状态">
            {confirmation === 'confirmed'
              ? '当前这份税率已由你确认为可信填写。'
              : '当前是未确认的草稿。草稿不会进入工作区快照，也不会被当作"已配置的税率"。'}
            {savedAt && <> 本机最近保存：{new Date(savedAt).toLocaleString('zh-CN')}。</>}
          </p>
          {saveError && <p role="alert">{saveError}</p>}
          <div className="tariff-draft-actions">
            {onSave && (
              <button type="button" onClick={() => void handleSave()} disabled={saving !== 'idle'}>
                {saving === 'saving' ? '保存中…' : justSaved ? '已保存到本机' : '保存草稿到本机'}
              </button>
            )}
            {onConfirm && confirmation !== 'confirmed' && (
              <button type="button" onClick={() => void handleConfirm()} disabled={saving !== 'idle' || draftPending}>
                标记为已核对
              </button>
            )}
          </div>
          {onConfirm && confirmation !== 'confirmed' && draftPending && (
            <p>填写报关日期后才能标记为已核对——没有日期的税率无法确定适用哪一版法规。</p>
          )}
        </div>
      )}
    </section>
  )
}
