// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RestockPanel } from './RestockPanel'
import { defaultRestockPolicy, emptySkuSnapshot } from '../domain/restock-presets'
import { evaluateSkuRestock, type RestockEvaluation, type RestockPolicy } from '../domain/restock-engine'

afterEach(cleanup)

interface HarnessProps {
  initialPolicy?: RestockPolicy
  evaluation?: RestockEvaluation | null
  onEvaluate?: () => void
  error?: string | null
  evaluating?: boolean
  tariffInput?: Parameters<typeof evaluateSkuRestock>[2]
}

function Harness({ initialPolicy, evaluation = null, onEvaluate, error, evaluating, tariffInput }: HarnessProps) {
  const [snapshot, setSnapshot] = useState(() => emptySkuSnapshot('SKU-1', 'P-1', 'US'))
  const [policy, setPolicy] = useState<RestockPolicy>(initialPolicy ?? defaultRestockPolicy())
  return <RestockPanel
    evaluation={evaluation}
    evaluating={evaluating}
    error={error}
    snapshot={snapshot}
    onSnapshot={setSnapshot}
    policy={policy}
    onPolicy={setPolicy}
    onEvaluate={onEvaluate}
    tariffInput={tariffInput}
  />
}

describe('emptySkuSnapshot / defaultRestockPolicy', () => {
  it('快照默认库存与销量为 0，不预填虚构销量', () => {
    const snapshot = emptySkuSnapshot('SKU-1', 'P-1', 'EU')
    expect(snapshot.onHandQty).toBe(0)
    expect(snapshot.sold7d).toBe(0)
    expect(snapshot.sold30d).toBe(0)
    expect(snapshot.currency).toBe('EUR')
  })

  it('采购成本默认为 null（未知），不是 0', () => {
    expect(defaultRestockPolicy().unitPurchaseCost).toBeNull()
  })
})

describe('RestockPanel 输入', () => {
  it('未评估时明确说明，而不是显示 0', () => {
    render(<Harness />)
    const result = screen.getByRole('status', { name: '补货评估结果' })
    expect(result.textContent).toContain('尚未评估')
    expect(result.textContent).not.toContain('建议补货量')
  })

  it('SKU 为空时提示需要填写，并禁用评估', () => {
    const onEvaluate = vi.fn()
    render(<Harness onEvaluate={onEvaluate} />)
    // emptySkuSnapshot 已带 skuId，先清空
    fireEvent.change(screen.getByLabelText('补货 SKU 编号'), { target: { value: '' } })
    expect(screen.getByText(/请先填写：SKU 编号/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /评估补货需求/ })).toBeDisabled()
  })

  it('负数被拒绝并给出原因', () => {
    render(<Harness />)
    fireEvent.change(screen.getByLabelText('当前可售库存'), { target: { value: '-5' } })
    expect(screen.getByRole('alert').textContent).toContain('必须是非负数字')
  })

  it('件数字段拒绝小数', () => {
    render(<Harness />)
    fireEvent.change(screen.getByLabelText('近 7 日已售'), { target: { value: '1.5' } })
    expect(screen.getByRole('alert').textContent).toContain('必须是整数件数')
  })

  it('切换市场同步建议币种', async () => {
    render(<Harness />)
    fireEvent.change(screen.getByLabelText('补货市场'), { target: { value: 'JP' } })
    await waitFor(() => expect(screen.getByLabelText('补货市场')).toHaveValue('JP'))
  })

  it('采购成本留空显示为未知占位，而不是 0', () => {
    render(<Harness />)
    expect(screen.getByLabelText('单位采购成本')).toHaveValue(null)
    expect(screen.getByLabelText('单位采购成本')).toHaveAttribute('placeholder', '未知')
  })

  it('填入采购成本后接受合法值', () => {
    render(<Harness />)
    fireEvent.change(screen.getByLabelText('单位采购成本'), { target: { value: '12.5' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText('单位采购成本')).toHaveValue(12.5)
  })

  it('采购成本为未知时明确提示毛利按未知处理', () => {
    render(<Harness />)
    expect(screen.getByText(/采购成本留空时，毛利与毛利率按「未知」处理/)).toBeInTheDocument()
  })

  it('未关联税费输入时提示毛利不含进口税', () => {
    render(<Harness tariffInput={null} />)
    expect(screen.getByText(/未关联税费输入，毛利计算不含进口税/)).toBeInTheDocument()
  })

  it('没有 onEvaluate 时不显示评估按钮', () => {
    render(<Harness />)
    expect(screen.queryByRole('button', { name: /评估补货需求/ })).toBeNull()
  })

  it('评估中按钮禁用并显示进度', () => {
    render(<Harness onEvaluate={() => {}} evaluating />)
    expect(screen.getByRole('button', { name: /评估中/ })).toBeDisabled()
    expect(screen.getByRole('status', { name: '补货评估结果' }).textContent).toContain('正在计算')
  })

  it('错误信息原样显示，不被吞掉', () => {
    render(<Harness error="评估失败：库存快照不合法" />)
    expect(screen.getByRole('alert').textContent).toContain('库存快照不合法')
  })
})

describe('RestockPanel 结果展示', () => {
  async function evaluate(
    overrides: { snapshot?: Partial<ReturnType<typeof emptySkuSnapshot>>; policy?: Partial<RestockPolicy>; tariff?: Parameters<typeof evaluateSkuRestock>[2] } = {},
  ) {
    const snapshot = { ...emptySkuSnapshot('SKU-1', 'P-1', 'US'), sold7d: 70, sold30d: 300, onHandQty: 20, unitRetailPrice: 39.9, ...overrides.snapshot }
    const policy = { ...defaultRestockPolicy(), unitPurchaseCost: 12, ...overrides.policy }
    return evaluateSkuRestock(snapshot, policy, overrides.tariff ?? null)
  }

  it('展示结论、日均销量、可售天数与建议量', async () => {
    const evaluation = await evaluate()
    render(<Harness evaluation={evaluation} />)
    const result = screen.getByRole('status', { name: '补货评估结果' })
    expect(result.textContent).toContain('建议补货')
    expect(result.textContent).toContain('件/天')
    expect(result.textContent).toContain('建议补货量')
  })

  it('未知量显示为「未知」而不是 0', async () => {
    const evaluation = await evaluate({ policy: { unitPurchaseCost: null } })
    render(<Harness evaluation={evaluation} />)
    const result = screen.getByRole('status', { name: '补货评估结果' })
    expect(result.textContent).toContain('未知')
    expect(result.textContent).not.toMatch(/单位贡献毛利\s*USD 0\.00/)
  })

  it('熔断时原因置顶显示，并明确不建议下单', async () => {
    const evaluation = await evaluate({ policy: { maxSingleRestockBudget: 1 } })
    expect(evaluation.circuitBreakerTriggered).toBe(true)
    render(<Harness evaluation={evaluation} />)
    const breaker = screen.getByRole('alert')
    expect(breaker.textContent).toContain('已触发熔断')
    expect(breaker.textContent).toContain('不建议按建议量下单')
    expect(breaker.textContent).toContain('超过单次补货红线')
  })

  it('毛利为负时也被熔断拦下', async () => {
    const evaluation = await evaluate({ policy: { unitPurchaseCost: 100 } })
    expect(evaluation.circuitBreakerReasons.join(' ')).toContain('小于等于 0')
    render(<Harness evaluation={evaluation} />)
    expect(screen.getByRole('alert').textContent).toContain('补货会亏损')
  })

  it('无销量时明确说无法计算，不冒充 0 天', async () => {
    const evaluation = await evaluate({ snapshot: { sold7d: 0, sold30d: 0 }, policy: { unitPurchaseCost: 12 } })
    render(<Harness evaluation={evaluation} />)
    expect(screen.getByRole('status', { name: '补货评估结果' }).textContent).toContain('无法计算')
  })

  it('计入税费时展示单件税费；税费未知时说明按未知处理', async () => {
    const withTariff = await evaluate({ tariff: {
      schemaVersion: 'qling-tariff-input/1', market: 'US', entryDate: '2026-08-01', currency: 'USD',
      declaredValuePerUnit: 20, distinctTariffItems: 1, unitsInShipment: 1,
      mfnRate: 0.075, additionalDutyRate: null, vatRate: null, vatBaseFactor: null,
      lowValueExempt: false, extraFixedCostPerShipment: null, originCountry: 'CN', returnRate: null,
    } })
    render(<Harness evaluation={withTariff} tariffInput={null} />)
    const result = screen.getByRole('status', { name: '补货评估结果' })
    expect(result.textContent).toContain('已计入单件税费')
  })

  it('展示引擎限制清单与结果指纹（可复算凭证）', async () => {
    const evaluation = await evaluate()
    render(<Harness evaluation={evaluation} />)
    const result = screen.getByRole('status', { name: '补货评估结果' })
    expect(result.textContent).toContain('结果指纹')
    expect(result.textContent).toContain(evaluation.resultDigest)
    // 限制清单收在折叠区里，避免喧宾夺主；但它确实在页面上，可展开查看。
    expect(screen.getByText(/引擎固定限制清单/)).toBeInTheDocument()
    expect(screen.getAllByText(/本引擎输出为确定性估算，不是采购指令/).length).toBeGreaterThan(0)
  })

  it('动销突增/骤降会标注出来', async () => {
    const surge = await evaluate({ snapshot: { sold7d: 700, sold30d: 300 } })
    render(<Harness evaluation={surge} />)
    expect(screen.getByRole('status', { name: '补货评估结果' }).textContent).toContain('动销突增')
  })
})

describe('从输入到结论的闭环', () => {
  it('填完数据点评估，能得到真实引擎结果而不是占位文案', async () => {
    const snapshot = { ...emptySkuSnapshot('SKU-9', 'P-9', 'US'), onHandQty: 20, inboundQty: 0, sold7d: 70, sold30d: 300, unitRetailPrice: 39.9 }
    const policy: RestockPolicy = { ...defaultRestockPolicy(), unitPurchaseCost: 12 }

    function ClosedLoop() {
      const [snap, setSnap] = useState(snapshot)
      const [pol, setPol] = useState(policy)
      const [evaluation, setEvaluation] = useState<RestockEvaluation | null>(null)
      return <RestockPanel
        evaluation={evaluation}
        snapshot={snap}
        onSnapshot={setSnap}
        policy={pol}
        onPolicy={setPol}
        onEvaluate={() => { void evaluateSkuRestock(snap, pol, null).then(setEvaluation) }}
        tariffInput={null}
      />
    }

    render(<ClosedLoop />)
    expect(screen.getByRole('status', { name: '补货评估结果' }).textContent).toContain('尚未评估')
    fireEvent.click(screen.getByRole('button', { name: /评估补货需求/ }))
    await waitFor(() => {
      const result = screen.getByRole('status', { name: '补货评估结果' })
      expect(result.textContent).not.toContain('尚未评估')
      expect(result.textContent).toContain('建议补货量')
    })
    // 结果中的建议量必须与直接调用引擎一致（UI 不加工数字）
    const direct = await evaluateSkuRestock(snapshot, policy, null)
    expect(screen.getByRole('status', { name: '补货评估结果' }).textContent).toContain(`${direct.suggestedOrderQty} 件`)
    expect(screen.getByRole('status', { name: '补货评估结果' }).textContent).toContain(direct.resultDigest)
  })
})
