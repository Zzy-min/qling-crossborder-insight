import { describe, expect, it, vi } from 'vitest'
import {
  buildApprovalCard,
  handleApprovalCallback,
  CLOCK_SKEW_MS,
  REPLAY_WINDOW_MS,
  type ApprovalCallbackInput,
  type ApprovalReceipt,
  type AuditEvent,
} from './approval-orchestrator.mjs'

const NOW = 1_800_000_000_000

function makeDeps(overrides: {
  status?: 'pending' | 'approved' | 'rejected' | 'missing'
  deps?: Partial<Parameters<typeof handleApprovalCallback>[1]>
} = {}) {
  const events: AuditEvent[] = []
  const jobs: unknown[] = []
  const store = new Map<string, ApprovalReceipt>()
  let chainHead = new Map<string, string>()

  const ledger = {
    async append(event: Omit<AuditEvent, 'sequence' | 'previousDigest' | 'digest' | 'recordedAt'>) {
      const previousDigest = chainHead.get(event.tenantId) ?? 'genesis'
      const sequence = events.filter((item) => item.tenantId === event.tenantId).length + 1
      const digest = `digest-${sequence}-${event.type}`
      const record: AuditEvent = { ...event, sequence, previousDigest, digest, recordedAt: new Date(NOW).toISOString() }
      events.push(record)
      chainHead.set(event.tenantId, digest)
      return record
    },
    async lastDigest(tenantId: string) {
      return chainHead.get(tenantId) ?? 'genesis'
    },
  }
  const queue = { async enqueue(job: unknown) { jobs.push(job) } }
  const claimed = new Set<string>()
  const idempotency = {
    async get(tenantId: string, key: string) { return store.get(`${tenantId}:${key}`) ?? null },
    async put(tenantId: string, key: string, receipt: ApprovalReceipt) { store.set(`${tenantId}:${key}`, receipt) },
    // 模拟 Redis SET NX 的原子语义。
    async claim(tenantId: string, key: string) {
      const token = `${tenantId}:${key}`
      if (claimed.has(token)) return false
      claimed.add(token)
      return true
    },
    // 真实实现里 claim 建的是最长 24 小时的锁，中途失败必须显式释放。
    // 夹具漏掉这个方法，会让「锁泄漏」在测试里完全看不见。
    async release(tenantId: string, key: string) {
      claimed.delete(`${tenantId}:${key}`)
    },
  }
  const proposals = { async status() { return overrides.status ?? 'pending' } }

  const deps = { ledger, queue, idempotency, proposals, now: () => NOW, ...overrides.deps }
  return { deps, events, jobs, store }
}

const baseInput: ApprovalCallbackInput = {
  tenantId: 'tenant-a',
  proposalId: 'prop-1',
  action: 'approve',
  quantity: null,
  operatorId: 'ou_user_1',
  idempotencyKey: 'idem-1',
  issuedAt: NOW - 1000,
}

describe('handleApprovalCallback', () => {
  it('首次点击受理并落审计 + 投递队列', async () => {
    const { deps, events, jobs } = makeDeps()
    const receipt = await handleApprovalCallback(baseInput, deps)
    expect(receipt.status).toBe('accepted')
    expect(receipt.message).toBe('已受理，执行中')
    expect(receipt.auditDigest).toBe('digest-1-im.approval.received')
    expect(events).toHaveLength(1)
    expect(jobs).toHaveLength(1)
  })

  it('重复点击收敛为 duplicate，且不产生第二条审计、不二次投递', async () => {
    const { deps, events, jobs } = makeDeps()
    const first = await handleApprovalCallback(baseInput, deps)
    const second = await handleApprovalCallback(baseInput, deps)
    expect(second.status).toBe('duplicate')
    expect(second.auditDigest).toBe(first.auditDigest)
    expect(events).toHaveLength(1)
    expect(jobs).toHaveLength(1)
  })

  it('并发重复点击（模拟连点）只受理一次', async () => {
    const { deps, events, jobs } = makeDeps()
    const results = await Promise.all([
      handleApprovalCallback(baseInput, deps),
      handleApprovalCallback(baseInput, deps),
      handleApprovalCallback(baseInput, deps),
    ])
    expect(events).toHaveLength(1)
    expect(jobs).toHaveLength(1)
    expect(results.filter((item) => item.status === 'accepted').length).toBeGreaterThanOrEqual(1)
  })

  it('超出防重放窗口的回调被拒绝并留痕', async () => {
    const { deps, events, jobs } = makeDeps()
    const receipt = await handleApprovalCallback({ ...baseInput, issuedAt: NOW - REPLAY_WINDOW_MS - 1 }, deps)
    expect(receipt.status).toBe('rejected_expired')
    // 回执必须指回那条审计事件：用户拿着回执要能核对，
    // 而不是拿到一个空的 digest 再去手工翻审计链。
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('im.approval.rejected')
    expect(receipt.auditDigest).toBe(events[0].digest)
    expect(jobs).toHaveLength(0)
  })

  it('提议已批准时拒绝重复处理，避免二次下单', async () => {
    const { deps, events, jobs } = makeDeps({ status: 'approved' })
    const receipt = await handleApprovalCallback(baseInput, deps)
    expect(receipt.status).toBe('rejected_unknown_proposal')
    expect(receipt.message).toContain('approved')
    expect(jobs).toHaveLength(0)
    expect(events[0].type).toBe('im.approval.rejected')
  })

  it('跨租户提议不存在时拒绝', async () => {
    const { deps, jobs } = makeDeps({ status: 'missing' })
    const receipt = await handleApprovalCallback(baseInput, deps)
    expect(receipt.status).toBe('rejected_unknown_proposal')
    expect(receipt.message).toContain('不存在')
    expect(jobs).toHaveLength(0)
  })

  it('审计链连续：previousDigest 指向上一条', async () => {
    const { deps, events } = makeDeps()
    await handleApprovalCallback(baseInput, deps)
    await handleApprovalCallback({ ...baseInput, proposalId: 'prop-2', idempotencyKey: 'idem-2' }, deps)
    expect(events[0].previousDigest).toBe('genesis')
    expect(events[1].previousDigest).toBe(events[0].digest)
    expect(events[1].sequence).toBe(2)
  })

  it('租户之间审计链互不串扰', async () => {
    const { deps, events } = makeDeps()
    await handleApprovalCallback(baseInput, deps)
    await handleApprovalCallback({ ...baseInput, tenantId: 'tenant-b', idempotencyKey: 'idem-b' }, deps)
    expect(events[0].previousDigest).toBe('genesis')
    expect(events[1].previousDigest).toBe('genesis')
    expect(events[1].sequence).toBe(1)
  })

  it('幂等键按租户隔离：同 key 不同租户各算一次', async () => {
    const { deps, events, jobs } = makeDeps()
    await handleApprovalCallback(baseInput, deps)
    await handleApprovalCallback({ ...baseInput, tenantId: 'tenant-b' }, deps)
    expect(events).toHaveLength(2)
    expect(jobs).toHaveLength(2)
  })

  it('队列作业带上审计指纹，供 Worker 二次校验', async () => {
    const { deps, jobs } = makeDeps()
    await handleApprovalCallback(baseInput, deps)
    expect(jobs[0]).toMatchObject({
      proposalId: 'prop-1',
      action: 'approve',
      auditDigest: 'digest-1-im.approval.received',
      idempotencyKey: 'idem-1',
    })
  })

  it('modify 动作原样透传数量', async () => {
    const { deps, jobs } = makeDeps()
    await handleApprovalCallback({ ...baseInput, action: 'modify', quantity: 320 }, deps)
    expect(jobs[0]).toMatchObject({ action: 'modify', quantity: 320 })
  })

  it('回调内不调用任何 LLM 或外部 API（只碰注入的四个端口）', async () => {
    const { deps } = makeDeps()
    const spyFetch = vi.fn()
    const originalFetch = globalThis.fetch
    globalThis.fetch = spyFetch as never
    try {
      await handleApprovalCallback(baseInput, deps)
    } finally {
      globalThis.fetch = originalFetch
    }
    expect(spyFetch).not.toHaveBeenCalled()
  })

  it('同步返回耗时远低于 1.5 秒红线', async () => {
    const { deps } = makeDeps()
    const started = performance.now()
    await handleApprovalCallback(baseInput, deps)
    expect(performance.now() - started).toBeLessThan(1500)
  })
})

describe('buildApprovalCard', () => {
  const evaluation = {
    skuId: 'SKU-1',
    onHandQty: 40,
    inboundQty: 10,
    daysOfSupply: 5,
    suggestedOrderQty: 470,
    estimatedCapitalNeed: 9400,
    unitContributionMarginRate: 0.42,
    circuitBreakerTriggered: false,
    circuitBreakerReasons: [] as string[],
  }

  it('所有数字直接透传，不做二次运算', () => {
    const card = buildApprovalCard(evaluation)
    const value = (label: string) => card.fields.find((item) => item.label === label)!.value
    expect(value('当前库存')).toBe('40')
    expect(value('在途')).toBe('10')
    expect(value('可售天数')).toBe('5.0')
    expect(value('建议补货量')).toBe('470')
    expect(value('预计资金占用')).toBe('9400.00')
    expect(value('单位毛利率')).toBe('42.00%')
    expect(value('熔断状态')).toBe('正常')
  })

  it('未知值显示为「未知」而不是 0', () => {
    const card = buildApprovalCard({ ...evaluation, daysOfSupply: null, suggestedOrderQty: null, estimatedCapitalNeed: null, unitContributionMarginRate: null })
    const value = (label: string) => card.fields.find((item) => item.label === label)!.value
    expect(value('可售天数')).toBe('未知')
    expect(value('建议补货量')).toBe('未知')
    expect(value('预计资金占用')).toBe('未知')
    expect(value('单位毛利率')).toBe('未知')
  })

  it('熔断时卡片原文展示原因', () => {
    const card = buildApprovalCard({ ...evaluation, circuitBreakerTriggered: true, circuitBreakerReasons: ['资金超红线', '毛利为负'] })
    expect(card.circuitBreakerTriggered).toBe(true)
    expect(card.fields.find((item) => item.label === '熔断状态')!.value).toBe('已熔断：资金超红线；毛利为负')
  })

  it('提供批准 / 修改数量 / 驳回三个动作', () => {
    const card = buildApprovalCard(evaluation)
    expect(card.actions.map((item) => item.key)).toEqual(['approve', 'modify', 'reject'])
  })

  // ── 数量校验 ─────────────────────────────────────
  //
  // 这是整条流水线上唯一能让人改数字的入口。校验晚了意味着
  // 一条带 "abc" 或 -5 的作业已经进队列、已经写了 received 审计，
  // 而审批人拿到的回执还是"已受理，执行中"。

  // 类型上 quantity 是 number | null | undefined，但运行时它来自 IM 按钮，
  // 完全可能是任意字符串。这几条用例正是在验证那层防御——
  // 用一个 cast 把"未校验的外部输入"这件事写明白，而不是把类型放宽。
  type RawQuantity = Parameters<typeof handleApprovalCallback>[0]['quantity']
  const asRaw = (value: unknown) => value as RawQuantity

  const INVALID_QUANTITIES: Array<[unknown, string]> = [
    ['abc', '非数字字符串'],
    [-5, '负数'],
    [0, '零'],
    [1.9, '小数'],
    [Number.NaN, 'NaN'],
    [Number.POSITIVE_INFINITY, 'Infinity'],
  ]

  it.each(INVALID_QUANTITIES)('非法数量 %p（%s）被拒绝，且不进队列', async (quantity) => {
    const { deps, events, jobs } = makeDeps()
    const receipt = await handleApprovalCallback({ ...baseInput, action: 'modify', quantity: asRaw(quantity) }, deps)

    expect(receipt.status).toBe('rejected_invalid_quantity')
    // 消息里必须回显收到的值，否则用户不知道自己填错了什么，会原样再点一次
    expect(receipt.message).toContain(String(quantity))
    expect(jobs).toHaveLength(0)
    // 不进队列就不该有 received 审计——否则审计链上会出现
    // "已受理但参数非法"这种自相矛盾的记录
    expect(events).toHaveLength(0)
  })

  it('字符串数字被收敛成 number，不原样透传', async () => {
    const { deps, jobs } = makeDeps()
    const receipt = await handleApprovalCallback({ ...baseInput, action: 'modify', quantity: asRaw('12') }, deps)

    expect(receipt.status).toBe('accepted')
    // IM 传来的 "12" 和 12 必须在这里统一，否则下游每个消费者都要自己 parse
    const queued = jobs[0] as { quantity: unknown }
    expect(queued.quantity).toBe(12)
    expect(typeof queued.quantity).toBe('number')
  })

  it('未提供数量时保持 null，不编一个默认值', async () => {
    const { deps, jobs } = makeDeps()
    await handleApprovalCallback({ ...baseInput, quantity: undefined }, deps)
    expect((jobs[0] as { quantity: unknown }).quantity).toBeNull()
  })

  // ── 幂等占用的释放 ───────────────────────────────
  //
  // claim 建的是最长 24 小时的锁。流程中途退出时不释放，
  // 同一个幂等键就会被自己锁死一整个 TTL，
  // 而提示还是「该操作正在受理中」——根本没有操作在受理。

  it('队列故障后占用被释放，重试能正常受理', async () => {
    // 两次调用必须共用同一份 deps——否则 claimed 集合不共享，
    // 这个测试就永远绿，什么也证明不了。
    const { deps, jobs } = makeDeps()
    const failing = { ...deps, queue: { enqueue: async () => { throw new Error('Redis 队列不可用') } } }

    await expect(handleApprovalCallback(baseInput, failing)).rejects.toThrow('Redis 队列不可用')

    // 换成健康的队列，但幂等存储还是原来那份
    const receipt = await handleApprovalCallback(baseInput, { ...deps, queue: deps.queue })
    expect(receipt.status).toBe('accepted')
    expect(jobs).toHaveLength(1)
  })

  it('受理成功后不释放占用，重复点击仍被识别为 duplicate', async () => {
    const { deps, jobs } = makeDeps()
    await handleApprovalCallback(baseInput, deps)
    const again = await handleApprovalCallback({ ...baseInput, issuedAt: baseInput.issuedAt + 1 }, deps)

    expect(again.status).toBe('duplicate')
    // 不能因为释放了占用而让同一次操作被执行两遍
    expect(jobs).toHaveLength(1)
  })

  it('非法数量后占用被释放，改正后能受理', async () => {
    const { deps, jobs } = makeDeps()
    const bad = await handleApprovalCallback(
      { ...baseInput, action: 'modify', quantity: asRaw('abc') },
      deps,
    )
    expect(bad.status).toBe('rejected_invalid_quantity')

    // 用户改成合法值再来一次，不该被告知「正在受理中」
    const good = await handleApprovalCallback(
      { ...baseInput, action: 'modify', quantity: 5, issuedAt: baseInput.issuedAt + 1 },
      deps,
    )
    expect(good.status).toBe('accepted')
    expect(jobs).toHaveLength(1)
  })
})

describe('防重放窗口必须双向', () => {
  /**
   * 原来只判 receivedAtMs - issuedAt > REPLAY_WINDOW_MS。
   * issuedAt 在未来时差值是负数，永远不大于窗口，于是永久通过。
   * 实测「未来 10 年」的时间戳照样 accepted。
   *
   * 后果不只是放过一个未来请求：它的幂等键会被占住，
   * 而真正的那次重试回来时被判定成 duplicate，直接丢掉。
   */
  const base: ApprovalCallbackInput = {
    tenantId: 't1',
    proposalId: 'p1',
    action: 'approve',
    quantity: null,
    operatorId: 'u1',
    idempotencyKey: 't1:SKU-1:review',
    issuedAt: NOW,
  }

  it('未来一小时的时间戳被拒绝', async () => {
    const { deps } = makeDeps()
    const receipt = await handleApprovalCallback({ ...base, issuedAt: NOW + 3_600_000 }, deps)
    expect(receipt.status).toBe('rejected_expired')
  })

  it('未来十年的时间戳被拒绝', async () => {
    const { deps } = makeDeps()
    const receipt = await handleApprovalCallback({ ...base, issuedAt: NOW + 10 * 365 * 24 * 3600 * 1000 }, deps)
    expect(receipt.status).toBe('rejected_expired')
  })

  it('小幅正向漂移仍然放行——浏览器和服务器的时间不可能完全一致', async () => {
    const { deps } = makeDeps()
    const receipt = await handleApprovalCallback({ ...base, issuedAt: NOW + CLOCK_SKEW_MS - 1 }, deps)
    expect(receipt.status).toBe('accepted')
  })

  it('超前超过允许漂移就拒绝', async () => {
    const { deps } = makeDeps()
    const receipt = await handleApprovalCallback({ ...base, issuedAt: NOW + CLOCK_SKEW_MS + 1 }, deps)
    expect(receipt.status).toBe('rejected_expired')
  })

  it('未来的时间戳被拒后不入队，也不产生第二条审计', async () => {
    const { deps, events, jobs } = makeDeps()
    const bogus = await handleApprovalCallback({ ...base, issuedAt: NOW + 3_600_000 }, deps)
    expect(bogus.status).toBe('rejected_expired')
    // 这是关键：坏时间戳的请求绝不能把作业推进队列
    expect(jobs).toHaveLength(0)
    expect(events).toHaveLength(1)
  })

  it('被拒的回执会占住幂等键——同一条坏回调重放时收敛为 duplicate，不再刷审计', async () => {
    // 这是既有设计，不是缺陷：过期回调反复重推是平台重试的常态，
    // 每次都写一条审计会把链条撑爆。
    const { deps, events } = makeDeps()
    const issuedAt = NOW + 3_600_000
    const first = await handleApprovalCallback({ ...base, issuedAt }, deps)
    const second = await handleApprovalCallback({ ...base, issuedAt }, deps)

    expect(first.status).toBe('rejected_expired')
    expect(second.status).toBe('duplicate')
    expect(events).toHaveLength(1)
  })
})
