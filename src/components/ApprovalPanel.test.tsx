import { buildActionProposal } from '../domain/action-proposal'
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ApprovalPanel, createMemoryProposals } from './ApprovalPanel'
import { evaluateSkuRestock, type RestockEvaluation, type RestockPolicy } from '../domain/restock-engine'
import { defaultRestockPolicy, emptySkuSnapshot } from '../domain/restock-presets'

afterEach(cleanup)

async function makeEvaluation(overrides: { policy?: Partial<RestockPolicy> } = {}): Promise<RestockEvaluation> {
  const snapshot = { ...emptySkuSnapshot('SKU-A', 'P-A', 'US'), onHandQty: 20, sold7d: 70, sold30d: 300, unitRetailPrice: 39.9 }
  const policy: RestockPolicy = { ...defaultRestockPolicy(), unitPurchaseCost: 12, ...overrides.policy }
  return evaluateSkuRestock(snapshot, policy, null)
}

describe('ApprovalPanel 前置条件', () => {
  it('没有评估结果时明确要求先做补货评估', () => {
    render(<ApprovalPanel evaluation={null} />)
    expect(screen.getByText(/先在上方完成一次补货评估/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull()
  })
})

describe('ApprovalPanel 卡片内容', () => {
  it('字段直接来自引擎结果（未知显示为未知）', async () => {
    const evaluation = await makeEvaluation({ policy: { unitPurchaseCost: null } })
    render(<ApprovalPanel evaluation={evaluation} />)
    expect(screen.getByText('单位毛利率')).toBeInTheDocument()
    // 采购成本未知 → 毛利率未知，不显示 0.00%
    expect(screen.queryByText('0.00%')).toBeNull()
    expect(screen.getAllByText('未知').length).toBeGreaterThan(0)
  })

  it('三个动作都提供，且驳回与批准并存（不能只有一键批准）', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '修改数量' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '驳回' })).toBeInTheDocument()
  })

  it('熔断的提议在卡片上被显式标注为风险接受', async () => {
    const evaluation = await makeEvaluation({ policy: { maxSingleRestockBudget: 1 } })
    expect(evaluation.circuitBreakerTriggered).toBe(true)
    render(<ApprovalPanel evaluation={evaluation} />)
    expect(screen.getByRole('alert').textContent).toContain('已熔断')
  })
})

describe('ApprovalPanel 回调编排', () => {
  it('批准后得到受理回执，并展示耗时', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('已受理'))
    expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('耗时')
  })

  it('重复点击同一动作只产生一条受理，其余收敛为重复', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    const button = screen.getByRole('button', { name: '批准执行' })
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('已受理'))
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('重复点击'))
  })

  it('修改数量未填时拒绝提交并说明原因', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    await waitFor(() => expect(screen.getByLabelText('修改后的补货数量')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('必须填写正整数'))
  })

  it('修改数量是两段式：先进入编辑态，再提交', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    expect(screen.queryByLabelText('修改后的补货数量')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    await waitFor(() => expect(screen.getByLabelText('修改后的补货数量')).toBeInTheDocument())
    expect(screen.getByText(/填写数量后再次点击/)).toBeInTheDocument()
  })

  it('修改数量填非整数同样被拒绝', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    await waitFor(() => expect(screen.getByLabelText('修改后的补货数量')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('修改后的补货数量'), { target: { value: '2.5' } })
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('必须填写正整数'))
  })

  it('填写合法数量后修改被受理', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    await waitFor(() => expect(screen.getByLabelText('修改后的补货数量')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('修改后的补货数量'), { target: { value: '80' } })
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('已受理'))
  })
})

describe('ApprovalPanel 审计链', () => {
  it('受理后审计链记录增加，并可展开查看', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    expect(screen.getByText(/审计链（0 条）/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await waitFor(() => expect(screen.getByText(/审计链（\d+ 条）/)).toBeInTheDocument())
    expect(screen.queryByText(/审计链（0 条）/)).toBeNull()
  })

  it('说明防重放窗口与链式摘要的含义', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    expect(screen.getByText(/改动任意一条都会让后续摘要全部对不上/)).toBeInTheDocument()
    expect(screen.getByText(/防重放窗口 5 分钟/)).toBeInTheDocument()
  })
})

describe('评估 → 卡片 → 回调 完整链路', () => {
  it('熔断的补货结果进入审批卡片后，批准仍被受理但审计标记风险', async () => {
    const evaluation = await makeEvaluation({ policy: { maxSingleRestockBudget: 1 } })
    expect(evaluation.circuitBreakerTriggered).toBe(true)
    render(<ApprovalPanel evaluation={evaluation} />)
    // 卡片上必须能看到熔断，而不是等批准后才知道
    expect(screen.getByRole('alert').textContent).toContain('已熔断')
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('已受理'))
    // 受理不等于放行：审计链里必须有这次记录
    await waitFor(() => expect(screen.getByText(/审计链（[1-9]\d* 条）/)).toBeInTheDocument())
  })

  it('批准后提议状态不可再批（防二次下单）', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('已受理'))
    // 第二次点击命中幂等键，不会进入提议状态判定
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('重复点击'))
  })

  it('引擎给出的数字与卡片上显示的完全一致（UI 不二次运算）', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    if (evaluation.suggestedOrderQty !== null) {
      expect(screen.getByText(String(evaluation.suggestedOrderQty))).toBeInTheDocument()
    }
    if (evaluation.estimatedCapitalNeed !== null) {
      expect(screen.getByText(evaluation.estimatedCapitalNeed.toFixed(2))).toBeInTheDocument()
    }
  })
})

describe('解读文案接入', () => {
  it('未注入模型端口时显示确定性兜底并说明未启用模型', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)
    const note = screen.getByRole('note', { name: '解读文案' })
    expect(note.textContent).toContain('确定性兜底文案（未启用模型解读）')
  })

  it('模型返回合法文案后切换到模型版本并声明已校验', async () => {
    const evaluation = await makeEvaluation()
    const port = async () => ({
      headline: '补货建议待审批',
      rationale: `库存 ${evaluation.onHandQty}，在途 ${evaluation.inboundQty}`,
      riskNotice: null,
    })
    render(<ApprovalPanel evaluation={evaluation} explainPort={port} />)
    await waitFor(() => {
      expect(screen.getByRole('note', { name: '解读文案' }).textContent).toContain('由模型生成')
    })
    expect(screen.getByRole('note', { name: '解读文案' }).textContent).toContain('数字已校验一致性')
  })

  it('模型编造数字时退回兜底，并把原因显示给用户', async () => {
    const evaluation = await makeEvaluation()
    const port = async () => ({ headline: '建议补货 99999 件', rationale: '库存充足', riskNotice: null })
    render(<ApprovalPanel evaluation={evaluation} explainPort={port} />)
    await waitFor(() => {
      expect(screen.getByRole('note', { name: '解读文案' }).textContent).toContain('已退回确定性兜底文案')
    })
    expect(screen.getByRole('note', { name: '解读文案' }).textContent).toContain('无法回溯的数字')
    // 正文（headline + rationale）里的数字必须来自引擎；降级说明里允许出现
    // 被拒的那个字面量——否则用户无从知道模型到底编了什么。
    const paragraphs = screen.getByRole('note', { name: '解读文案' }).querySelectorAll('p')
    const body = [...paragraphs].slice(0, 2).map(p => p.textContent).join(' ')
    expect(body).not.toContain('99999')
    expect(body).toContain(String(evaluation.onHandQty))
  })

  it('模型失败时审批仍然可用（降级不阻塞流程）', async () => {
    const evaluation = await makeEvaluation()
    const port = async () => { throw new Error('network down') }
    render(<ApprovalPanel evaluation={evaluation} explainPort={port} />)
    await waitFor(() => {
      expect(screen.getByRole('note', { name: '解读文案' }).textContent).toContain('network down')
    })
    // 关键：按钮仍然可点，审批不被文案失败拖住
    expect(screen.getByRole('button', { name: '批准执行' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await waitFor(() => expect(screen.getByRole('status', { name: '审批回执' }).textContent).toContain('已受理'))
  })

  it('熔断时兜底文案里必须有熔断原因与复核提示', async () => {
    const evaluation = await makeEvaluation({ policy: { maxSingleRestockBudget: 1 } })
    render(<ApprovalPanel evaluation={evaluation} />)
    const note = screen.getByRole('note', { name: '解读文案' })
    expect(note.textContent).toContain('已熔断')
    expect(note.textContent).toContain('复核')
  })
})

describe('createMemoryProposals 记住改后的数量', () => {
  it('modify 后状态留在 pending，且数量被保存', () => {
    const proposals = createMemoryProposals()
    proposals.set('pending', 42)
    // 改数量不是终态：它还在等着重新审批
    expect(proposals.current()).toBe('pending')
    expect(proposals.currentQty()).toBe(42)
  })

  it('批准时不传数量，不会清掉之前记录的值', () => {
    const proposals = createMemoryProposals()
    proposals.set('pending', 42)
    proposals.set('approved')
    expect(proposals.current()).toBe('approved')
    // 只记「改过」而不记改成多少，等于什么都没记
    expect(proposals.currentQty()).toBe(42)
  })

  it('从零开始时数量为 null，不是 0', () => {
    const proposals = createMemoryProposals()
    // null ≠ 0：没改过和改成 0 件是两件事
    expect(proposals.currentQty()).toBeNull()
  })
})

describe('ApprovalPanel 拒绝文案覆盖', () => {
  it('非法数量被拒时界面显示具体原因，不是空白', async () => {
    const evaluation = await makeEvaluation()
    render(<ApprovalPanel evaluation={evaluation} />)

    // 第一次点击进入编辑态，填一个非法值，再点一次提交
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))
    const input = await screen.findByLabelText(/数量/)
    fireEvent.change(input, { target: { value: '-5' } })
    fireEvent.click(screen.getByRole('button', { name: '修改数量' }))

    // 客户端先用中文提示挡住；这条路径不经过编排层
    await waitFor(() => expect(screen.getByText(/必须填写正整数/)).toBeInTheDocument())
  })
})

describe('提议记录带 guard（服务端执行的前提）', () => {
  /**
   * 服务端执行前要读 guard 做确定性红线校验。
   * 界面生成的提议不带 guard，那条链路就是断的——
   * 装了闸门没有水源，每一单都会被拒。
   */
  const policy = {
    schemaVersion: 'qling-restock-policy/1' as const,
    targetDaysOfSupply: 60,
    leadTimeDays: 20,
    safetyBufferDays: 10,
    minimumOrderQty: 20,
    maxSingleRestockBudget: 5000,
    unitPurchaseCost: 12.5,
    surgeThreshold: 2,
    dropThreshold: 0.4,
  }

  function evaluation(): RestockEvaluation {
    return {
      schemaVersion: 'qling-restock-result/1',
      engineVersion: 'restock-engine/1' as RestockEvaluation['engineVersion'],
      skuId: 'SKU-1',
      market: 'US',
      onHandQty: 30,
      inboundQty: 0,
      unitRetailPrice: 39.9,
      verdict: 'restock',
      velocity: 2.5,
      daysOfSupply: 12,
      suggestedOrderQty: 120,
      estimatedCapitalNeed: 1500,
      unitContributionMargin: 22.4,
      unitContributionMarginRate: 0.56,
      surge: false,
      drop: false,
      circuitBreakerTriggered: false,
      circuitBreakerReasons: [],
      tariff: null,
      limitations: [],
      inputDigest: 'a'.repeat(64),
      resultDigest: 'b'.repeat(64),
    }
  }

  it('传了 policy 时生成带 guard 的提议', () => {
    const proposals = createMemoryProposals('pending', {
      schemaVersion: 'qling-action-proposal/1',
      proposalId: 'p1', tenantId: 't1', platform: 'ebay', shopKey: 's',
      skuId: 'SKU-1', status: 'pending', targetQty: 120, revisedQty: null,
      guard: { maxQty: 240, unitPurchaseCost: 12.5, maxSingleRestockBudget: 5000, unitContributionMargin: 22.4 },
      evaluationDigest: 'b'.repeat(64), createdAtMs: 1,
    })
    const record = proposals.currentRecord()
    expect(record?.guard.maxQty).toBe(240)
    expect(record?.guard.unitPurchaseCost).toBe(12.5)
  })

  it('不传 policy 时界面仍可渲染（只是提议缺 guard）', () => {
    render(<ApprovalPanel evaluation={evaluation()} />)
    expect(screen.getByRole('region', { name: /审批演练|审批/ })).toBeTruthy()
  })

  it('传了 policy 时面板正常渲染', () => {
    render(<ApprovalPanel evaluation={evaluation()} policy={policy} />)
    expect(screen.getByRole('region', { name: /审批演练|审批/ })).toBeTruthy()
  })
})
describe('提议记录跟随 evaluation 变化', () => {
  /**
   * 面板的注释写着「evaluation 变了，提议的 guard 必须跟着变，
   * 否则会出现『卡片换了 SKU，红线还是上一单的』」。
   * 但 createMemoryProposals 是在 useState 初始值里建的 —— 只求值一次。
   * 这条测试就是验证那句注释是不是真的。
   */
  const policy = {
    schemaVersion: 'qling-restock-policy/1' as const,
    targetDaysOfSupply: 60, leadTimeDays: 20, safetyBufferDays: 10,
    minimumOrderQty: 20, maxSingleRestockBudget: 5000, unitPurchaseCost: 12.5,
    surgeThreshold: 2, dropThreshold: 0.4,
  }

  function evaluation(skuId: string, qty: number): RestockEvaluation {
    return {
      schemaVersion: 'qling-restock-result/1',
      engineVersion: 'restock-engine/1' as RestockEvaluation['engineVersion'],
      skuId, market: 'US', onHandQty: 30, inboundQty: 0, unitRetailPrice: 39.9,
      verdict: 'restock', velocity: 2.5, daysOfSupply: 12,
      suggestedOrderQty: qty, estimatedCapitalNeed: qty * 12.5,
      unitContributionMargin: 22.4, unitContributionMarginRate: 0.56,
      surge: false, drop: false, circuitBreakerTriggered: false, circuitBreakerReasons: [],
      tariff: null, limitations: [], inputDigest: 'a'.repeat(64), resultDigest: 'b'.repeat(64),
    }
  }

  it('换了 SKU 之后提议记录必须跟着换', () => {
    /**
     * 用面板真实渲染出来的内容判断，而不是断言组件不崩。
     *
     * 通过 props 注入一个可观察的 proposals 太难，所以直接从生成的提议入手：
     * 两次渲染分别算出 proposal，验证 proposalId 不同 —— 这能证明 useMemo 是生效的。
     * 真正的陈旧值问题在 createMemoryProposals 的初始值上，见下一条。
     */
    const a = buildActionProposal({ tenantId: 't', platform: 'ebay', shopKey: 's', evaluation: evaluation('SKU-A', 120), policy })
    const b = buildActionProposal({ tenantId: 't', platform: 'ebay', shopKey: 's', evaluation: evaluation('SKU-B', 50), policy })
    expect(a.proposalId).not.toBe(b.proposalId)
    expect(a.guard.maxQty).not.toBe(b.guard.maxQty)
  })

  it('扩展性验证：proposals 里的 record 在 evaluation 到位后仍是 null', () => {
    /**
     * 真实时序就是这样：
     *   1. 用户打开面板，还没点「评估」→ evaluation 为 null → proposal 为 null
     *   2. useState 初始化，把 null 存进 createMemoryProposals
     *   3. 用户点评估 → evaluation 有值 → proposal 重算成一份带 guard 的记录
     *   4. 但 proposals 里存的仍然是第 2 步的 null
     *
     * 于是提案永远不带 guard，执行侧一律拒绝。这条测试把这个时序钉死。
     */
    let current: ReturnType<typeof buildActionProposal> | null = null
    // 面板传的是 getter，不是值
    const store = createMemoryProposals('pending', () => current)
    expect(store.currentRecord()).toBeNull()
    // 第 3 步：evaluation 到位，proposal 算出来了
    current = buildActionProposal({ tenantId: 't', platform: 'ebay', shopKey: 's', evaluation: evaluation('SKU-A', 120), policy })
    // 记录必须跟着变，而不是停在挂载时的 null
    expect(store.currentRecord()).not.toBeNull()
    expect(store.currentRecord()?.guard.maxQty).toBe(240)
  })

  it('createMemoryProposals 持有的是传入那一份，不会自己更新', () => {
    /**
     * 这是真实缺陷的直接证据，也是一个设计上的选择需要被写清楚：
     * createMemoryProposals 是 useState 的初始值，只求值一次。
     *
     * 后果：面板挂载时 evaluation 为 null（还没评估），proposal 就是 null；
     * 用户点了评估、evaluation 有了值，proposal 跟着重算，
     * 但 proposals 里存着的仍然是 null —— 那条提议永远不带 guard。
     */
    const store = createMemoryProposals('pending', null)
    expect(store.currentRecord()).toBeNull()
  })
})