// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyTariffDraft, TariffFormPanel } from './TariffFormPanel'
import type { TariffInput } from '../domain/tariff-engine'

afterEach(cleanup)

interface HarnessProps {
  initial?: TariffInput
  onValue?: (value: TariffInput) => void
  onSave?: (next: TariffInput) => void | Promise<void>
  onConfirm?: (next: TariffInput) => void | Promise<void>
  savedAt?: string | null
  confirmation?: 'draft' | 'confirmed'
  saveError?: string | null
}

function Harness({ initial, onValue, onSave, onConfirm, savedAt, confirmation, saveError }: HarnessProps) {
  const [value, setValue] = useState<TariffInput>(initial ?? emptyTariffDraft('US'))
  return <TariffFormPanel
    value={value}
    onChange={next => { setValue(next); onValue?.(next) }}
    onSave={onSave}
    onConfirm={onConfirm}
    savedAt={savedAt}
    confirmation={confirmation}
    saveError={saveError}
  />
}

describe('emptyTariffDraft', () => {
  it('所有费率默认为 null，绝不预填默认税率', () => {
    const draft = emptyTariffDraft('EU')
    expect(draft.mfnRate).toBeNull()
    expect(draft.additionalDutyRate).toBeNull()
    expect(draft.vatRate).toBeNull()
    expect(draft.vatBaseFactor).toBeNull()
    expect(draft.returnRate).toBeNull()
    expect(draft.originCountry).toBeNull()
    expect(draft.extraFixedCostPerShipment).toBeNull()
  })

  it('按市场给出建议币种（可编辑，不是结论）', () => {
    expect(emptyTariffDraft('US').currency).toBe('USD')
    expect(emptyTariffDraft('EU').currency).toBe('EUR')
    expect(emptyTariffDraft('JP').currency).toBe('JPY')
    expect(emptyTariffDraft('UK').currency).toBe('GBP')
  })
})

describe('TariffFormPanel', () => {
  it('初始草稿态提示待补，而不是报错或显示 0', () => {
    render(<Harness />)
    const result = screen.getByRole('status', { name: '税费估算结果' })
    expect(result.textContent).toContain('待补')
    expect(result.textContent).toContain('不会代入默认税率')
    expect(result.textContent).not.toContain('0.00 / 件')
  })

  it('填了日期但费率仍未知时报未知并逐条列出原因', () => {
    render(<Harness initial={{ ...emptyTariffDraft('EU'), entryDate: '2026-08-01' }} />)
    const result = screen.getByRole('status', { name: '税费估算结果' })
    expect(within(result).getByText(/未知（存在缺失项）/)).toBeInTheDocument()
    expect(result.textContent).toContain('无法计算的原因')
    expect(result.textContent).not.toContain('EUR 0.00 / 件')
  })

  it('填写完整后给出可估算结论与分项表', () => {
    const draft: TariffInput = {
      ...emptyTariffDraft('US'),
      entryDate: '2026-08-01',
      declaredValuePerUnit: 20,
      mfnRate: 0.075,
      additionalDutyRate: 0,
      originCountry: 'VN',
    }
    render(<Harness initial={draft} />)
    const result = screen.getByRole('status', { name: '税费估算结果' })
    expect(within(result).getByText('可估算')).toBeInTheDocument()
    expect(result.textContent).toContain('USD 1.50 / 件')
    const rows = within(result).getAllByRole('row')
    expect(rows.length).toBeGreaterThan(1)
  })

  it('切换市场会同步切换建议币种', () => {
    const spy = vi.fn()
    render(<Harness onValue={spy} />)
    fireEvent.change(screen.getByLabelText('税费市场'), { target: { value: 'JP' } })
    expect(spy).toHaveBeenCalled()
    const last = spy.mock.calls.at(-1)![0] as TariffInput
    expect(last.market).toBe('JP')
    expect(last.currency).toBe('JPY')
  })

  it('拒绝超出 0–1 的税率并给出可读提示', () => {
    const spy = vi.fn()
    render(<Harness onValue={spy} />)
    fireEvent.click(screen.getByText(/税率与附加参数/))
    fireEvent.change(screen.getByLabelText('MFN / 基础关税税率输入'), { target: { value: '7.5' } })
    expect(screen.getByRole('alert')).toHaveTextContent('0 到 1 之间')
    expect(spy).not.toHaveBeenCalled()
  })

  it('清空税率输入会回到未知而不是 0', () => {
    const spy = vi.fn()
    const draft: TariffInput = { ...emptyTariffDraft('US'), entryDate: '2026-08-01', mfnRate: 0.075 }
    render(<Harness initial={draft} onValue={spy} />)
    fireEvent.click(screen.getByText(/税率与附加参数/))
    fireEvent.change(screen.getByLabelText('MFN / 基础关税税率输入'), { target: { value: '' } })
    const last = spy.mock.calls.at(-1)![0] as TariffInput
    expect(last.mfnRate).toBeNull()
  })

  it('拒绝负的申报价值', () => {
    const spy = vi.fn()
    render(<Harness onValue={spy} />)
    fireEvent.change(screen.getByLabelText('单件申报价值（非零售价）输入'), { target: { value: '-5' } })
    expect(screen.getByRole('alert')).toHaveTextContent('不能为负数')
    expect(spy).not.toHaveBeenCalled()
  })

  it('拒绝非正整数件数', () => {
    const spy = vi.fn()
    render(<Harness onValue={spy} />)
    fireEvent.change(screen.getByLabelText('本票件数输入'), { target: { value: '0' } })
    expect(screen.getByRole('alert')).toHaveTextContent('大于 0 的整数')
    expect(spy).not.toHaveBeenCalled()
  })

  it('原产国只接受两位大写字母', () => {
    const spy = vi.fn()
    render(<Harness onValue={spy} />)
    fireEvent.click(screen.getByText(/税率与附加参数/))
    fireEvent.change(screen.getByLabelText('原产国输入'), { target: { value: 'C' } })
    expect(screen.getByRole('alert')).toHaveTextContent('两位大写字母')
    expect(spy).not.toHaveBeenCalled()
  })

  it('清空报关日期会回到待补草稿态，而不是伪造错误', () => {
    const spy = vi.fn()
    render(<Harness initial={{ ...emptyTariffDraft('US'), entryDate: '2026-08-01' }} onValue={spy} />)
    fireEvent.change(screen.getByLabelText('税费报关日期'), { target: { value: '' } })
    const last = spy.mock.calls.at(-1)![0] as TariffInput
    expect(last.entryDate).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('status', { name: '税费估算结果' }).textContent).toContain('待补')
  })

  it('始终声明不替代报关行归类', () => {
    render(<Harness />)
    expect(screen.getByRole('region', { name: '税费估算输入' }).textContent).toContain('不替代报关行归类')
  })

  it('展示引擎限制清单', () => {
    const draft: TariffInput = { ...emptyTariffDraft('US'), entryDate: '2026-08-01', declaredValuePerUnit: 20, mfnRate: 0.075, additionalDutyRate: 0, originCountry: 'VN' }
    render(<Harness initial={draft} />)
    const result = screen.getByRole('status', { name: '税费估算结果' })
    expect(result.textContent).toContain('不是报关结论')
    expect(result.textContent).toContain('不判定归类')
  })
})

describe('草稿持久化交互', () => {
  it('没有 onSave 时不显示保存按钮（纯展示场景不制造假动作）', () => {
    render(<Harness />)
    expect(screen.queryByRole('button', { name: /保存草稿/ })).toBeNull()
  })

  it('给出 onSave 后显示保存按钮，点击后调用并显示已保存', async () => {
    const onSave = vi.fn(async () => {})
    render(<Harness onSave={onSave} />)
    const button = screen.getByRole('button', { name: /保存草稿到本机/ })
    fireEvent.click(button)
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: /已保存到本机/ })).toBeInTheDocument())
  })

  it('未确认时明确告知草稿不会进入工作区快照', () => {
    render(<Harness onSave={async () => {}} confirmation="draft" />)
    expect(screen.getByRole('status', { name: '草稿保存状态' }).textContent).toContain('不会进入工作区快照')
  })

  it('已确认时状态文字随之改变', () => {
    render(<Harness onSave={async () => {}} confirmation="confirmed" />)
    expect(screen.getByRole('status', { name: '草稿保存状态' }).textContent).toContain('已由你确认为可信填写')
  })

  it('未填报关日期时禁止标记为已核对，并解释原因', () => {
    render(<Harness onSave={async () => {}} onConfirm={async () => {}} />)
    const confirmButton = screen.getByRole('button', { name: '标记为已核对' })
    expect(confirmButton).toBeDisabled()
    expect(screen.getByText(/填写报关日期后才能标记为已核对/)).toBeInTheDocument()
  })

  it('填了报关日期后允许标记为已核对', () => {
    render(<Harness initial={{ ...emptyTariffDraft('EU'), entryDate: '2026-08-01' }} onSave={async () => {}} onConfirm={async () => {}} />)
    expect(screen.getByRole('button', { name: '标记为已核对' })).toBeEnabled()
  })

  it('已确认的草稿不再显示标记按钮（避免重复确认）', () => {
    render(<Harness onSave={async () => {}} onConfirm={async () => {}} confirmation="confirmed" />)
    expect(screen.queryByRole('button', { name: '标记为已核对' })).toBeNull()
  })

  it('保存失败的原因会显示出来，不被吞掉', () => {
    render(<Harness onSave={async () => {}} saveError="草稿保存失败：IndexedDB 配额不足" />)
    expect(screen.getByRole('alert').textContent).toContain('IndexedDB 配额不足')
  })

  it('显示上次保存时间', () => {
    render(<Harness onSave={async () => {}} savedAt="2026-08-01T04:00:00.000Z" />)
    expect(screen.getByRole('status', { name: '草稿保存状态' }).textContent).toContain('本机最近保存')
  })

  it('保存后再编辑，撤回「已保存」提示（内容已与存下的不同）', async () => {
    render(<Harness onSave={async () => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /保存草稿到本机/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /已保存到本机/ })).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('单件申报价值（非零售价）'), { target: { value: '12.5' } })
    await waitFor(() => expect(screen.getByRole('button', { name: /保存草稿到本机/ })).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /已保存到本机/ })).toBeNull()
  })

  it('保存过程中按钮禁用，避免重复提交', async () => {
    let release: () => void = () => {}
    const onSave = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    render(<Harness onSave={onSave} />)
    const button = screen.getByRole('button', { name: /保存草稿到本机/ })
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByRole('button', { name: /保存中/ })).toBeDisabled())
    release()
    await waitFor(() => expect(screen.getByRole('button', { name: /已保存到本机/ })).toBeInTheDocument())
    expect(onSave).toHaveBeenCalledTimes(1)
  })
})

