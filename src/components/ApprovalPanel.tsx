import { useEffect, useMemo, useState } from 'react'
import type { RestockEvaluation, RestockPolicy } from '../domain/restock-engine'
import { buildActionProposal, type ActionProposal } from '../domain/action-proposal'
import {
  CALLBACK_BUDGET_MS,
  REPLAY_WINDOW_MS,
  buildApprovalCard,
  handleApprovalCallback,
  type ApprovalAction,
  type ApprovalReceipt,
  type AuditEvent,
  type AuditLedger,
  type IdempotencyStore,
  type ProposeLookup,
  type QueuePort,
} from '../domain/approval-orchestrator.mjs'
import { canonicalJson, sha256Hex } from '../domain/digest.mjs'
import { explainRestock, immediateExplainer, type ExplainerResult } from '../domain/restock-explain-runner'

/**
 * 审批面板。
 *
 * 这一版刻意做成**本地演练**形态：审计链、幂等存储、队列全部用内存实现，
 * 不接真实飞书/钉钉，也不发任何网络请求。目的是让"人在环上"这条链路
 * 可以在界面里被完整走一遍并被测试覆盖——接真实 IM 是部署期的事。
 *
 * 需要强调的是：这里的"批准"不会下单，也不会写工作区数据。
 * 它只证明编排逻辑跑通、审计链连续、幂等生效。
 */

/** 内存审计链：与生产实现同构（连续哈希），便于验证链路完整性。 */
export function createMemoryLedger(): AuditLedger & { events: AuditEvent[] } {
  const events: AuditEvent[] = []
  const digests = new Map<string, string>()
  return {
    events,
    async lastDigest(tenantId: string) {
      return digests.get(tenantId) ?? 'genesis'
    },
    async append(event) {
      const previousDigest = digests.get(event.tenantId) ?? 'genesis'
      const sequence = events.filter((item) => item.tenantId === event.tenantId).length + 1
      const recordedAt = new Date().toISOString()
      const digest = await sha256Hex(canonicalJson({
        tenantId: event.tenantId,
        sequence,
        type: event.type,
        proposalId: event.proposalId,
        idempotencyKey: event.idempotencyKey,
        operatorId: event.operatorId,
        action: event.action,
        payloadDigest: event.payloadDigest,
        previousDigest,
        recordedAt,
      }))
      const full: AuditEvent = { ...event, sequence, previousDigest, digest, recordedAt }
      events.push(full)
      digests.set(event.tenantId, digest)
      return full
    },
  }
}

/** 内存幂等存储：claim 是同步原子的，模拟 Redis SET NX。 */
export function createMemoryIdempotency(): IdempotencyStore & { size: () => number } {
  const receipts = new Map<string, ApprovalReceipt>()
  const claimed = new Set<string>()
  const key = (tenantId: string, k: string) => `${tenantId}::${k}`
  return {
    size: () => receipts.size,
    async get(tenantId, k) { return receipts.get(key(tenantId, k)) ?? null },
    async put(tenantId, k, receipt) { receipts.set(key(tenantId, k), receipt) },
    async claim(tenantId, k) {
      const composite = key(tenantId, k)
      if (claimed.has(composite)) return false
      claimed.add(composite)
      return true
    },
  }
}

/** 内存队列：只记录投递，不执行。 */
export function createMemoryQueue(): QueuePort & { jobs: unknown[] } {
  const jobs: unknown[] = []
  return { jobs, async enqueue(job) { jobs.push(job) } }
}

/**
 * 提议状态：演练期间单条提议，批准后即不可再批。
 *
 * 除了状态还要记 `revisedQty`。改数量的意义就是那个数字——
 * 只记一条「改过」而不记改成多少，等于什么都没记。
 */
export function createMemoryProposals(
  initial: 'pending' | 'approved' | 'rejected' | 'missing' = 'pending',
  /**
   * 提议的完整记录。
   *
   * 之前这里只存 status 和 revisedQty —— 那两样足够驱动演练界面，
   * 但不足以让服务端执行：执行侧要读 guard（确定性红线校验依据）。
   * 不带 guard 的提议到了服务端会被一律拒绝，所以记录必须从这里就完整。
   */
  record: ActionProposal | null | (() => ActionProposal | null) = null,
) {
  let status = initial
  let revisedQty: number | null = null
  return {
    current: () => status,
    currentQty: () => revisedQty,
    /** 供测试与调试取回完整记录。 */
    currentRecord: () => (typeof record === 'function' ? record() : record),
    set: (next: typeof initial, qty?: number | null) => {
      status = next
      // undefined = 保持原样（批准时不该把之前改的数量清掉）
      if (qty !== undefined) revisedQty = qty
    },
    async status(_tenantId: string, _proposalId: string) { return status },
  } satisfies ProposeLookup & {
    current: () => typeof initial
    currentQty: () => number | null
    currentRecord: () => ActionProposal | null
    set: (next: typeof initial, qty?: number | null) => void
  }
}

export interface ApprovalPanelProps {
  evaluation: RestockEvaluation | null
  /** 演练租户与操作人，便于审计链展示。 */
  tenantId?: string
  operatorId?: string
  /**
   * 解读文案的模型端口。不传则只用确定性兜底文案。
   *
   * 之所以做成注入而不是内部 fetch：审批面板要能在纯本地环境下被测试，
   * 而且「要不要联网」是调用方的决定，不该由展示组件替它做主。
   */
  explainPort?: import('../domain/restock-explain-runner').ExplainerPort
  /**
   * 补货策略。传了才会生成带 guard 的完整提议。
   *
   * 不传时界面仍然可演练，但提议记录缺少 guard，到了服务端会被拒绝执行——
   * 这是有意的：没有策略就没有红线，没有红线就不该真的改库存。
   */
  policy?: RestockPolicy
  platform?: string
  shopKey?: string
}

const actionLabels: Record<ApprovalAction, string> = {
  approve: '批准执行',
  modify: '修改数量',
  reject: '驳回',
}

const receiptTone: Record<ApprovalReceipt['status'], string> = {
  accepted: '已受理',
  duplicate: '重复点击（已收敛）',
  rejected_expired: '已拒绝：超出防重放窗口',
  rejected_unknown_proposal: '已拒绝：提议状态不允许',
  rejected_invalid_quantity: '已拒绝：数量必须是正整数',
}

export function ApprovalPanel({ evaluation, tenantId = 'local-tenant', operatorId = 'local-operator', explainPort, policy, platform = 'ebay', shopKey = 'local-shop' }: ApprovalPanelProps) {
  const [ledger] = useState(() => createMemoryLedger())
  const [idempotency] = useState(() => createMemoryIdempotency())
  const [queue] = useState(() => createMemoryQueue())
  /**
   * 完整提议记录。
   *
   * 有 evaluation 且给了 policy 时才生成 —— guard 需要两者的输出。
   * useMemo 而不是 useState：evaluation 变了，提议的 guard 必须跟着变，
   * 否则会出现「卡片换了 SKU，红线还是上一单的」。
   */
  const proposal = useMemo(
    () => (evaluation && policy
      ? buildActionProposal({ tenantId, platform, shopKey, evaluation, policy })
      : null),
    [evaluation, policy, tenantId, platform, shopKey],
  )
  /**
   * 传进去的是 getter，不是 proposal 的值。
   *
   * createMemoryProposals 是 useState 的初始值，只求值一次。直接传值的话，
   * 面板挂载时 evaluation 往往是 null（用户还没点评估），记录就被钉死在 null，
   * 之后 evaluation 到位、proposal 重算了，记录仍然是 null ——
   * 那条提议永远不带 guard，执行侧一律拒绝。
   *
   * 传 getter 就没有这个时间差：每次读都拿当前那份。
   */
  const [proposals] = useState(() => createMemoryProposals('pending', () => proposal))
  const [receipts, setReceipts] = useState<ApprovalReceipt[]>([])
  const [pendingAction, setPendingAction] = useState<ApprovalAction | null>(null)
  const [quantity, setQuantity] = useState('')
  /** 修改数量是两段式：先进入编辑态，填好再提交。不能只靠 pendingAction 判断。 */
  const [modifyMode, setModifyMode] = useState(false)
  const [elapsedMs, setElapsedMs] = useState<number | null>(null)
  const [error, setError] = useState('')
  /** 固定幂等键，用于演示"狂点只有一次生效"。 */
  const [clickCount, setClickCount] = useState(0)
  const [explainer, setExplainer] = useState<ExplainerResult | null>(null)

  /**
   * 解读文案：先同步给兜底，再异步换模型版本。
   *
   * 顺序很重要——兜底文案是本地算的，能立刻显示；
   * 如果先空白等网络，审批人就得盯着空气看。
   */
  useEffect(() => {
    if (!evaluation) { setExplainer(null); return }
    setExplainer(immediateExplainer(evaluation))
    if (!explainPort) return
    const controller = new AbortController()
    let active = true
    void explainRestock(evaluation, explainPort, { signal: controller.signal }).then(result => {
      // 组件已卸载或评估已换，丢弃过期结果，避免旧文案盖住新结论。
      if (active) setExplainer(result)
    })
    return () => { active = false; controller.abort() }
  }, [evaluation, explainPort])

  const card = useMemo(() => (evaluation ? buildApprovalCard({
    skuId: evaluation.skuId,
    onHandQty: evaluation.onHandQty,
    inboundQty: evaluation.inboundQty,
    daysOfSupply: evaluation.daysOfSupply,
    suggestedOrderQty: evaluation.suggestedOrderQty,
    estimatedCapitalNeed: evaluation.estimatedCapitalNeed,
    unitContributionMarginRate: evaluation.unitContributionMarginRate,
    circuitBreakerTriggered: evaluation.circuitBreakerTriggered,
    circuitBreakerReasons: evaluation.circuitBreakerReasons,
  }) : null), [evaluation])

  if (!evaluation || !card) {
    return (
      <section aria-label="审批演练">
        <p>先在上方完成一次补货评估，审批卡片会基于真实的引擎结果生成。</p>
      </section>
    )
  }

  const submit = async (action: ApprovalAction) => {
    setError('')
    if (action !== 'modify' && modifyMode) setModifyMode(false)
    /**
     * 数量只算一次。
     *
     * 原来这里在两处各写了一遍 `Number(quantity)`——一处用于校验、
     * 一处用于提交。当下两者恰好相同，但任何一次改动都可能让它们分叉，
     * 而分叉的后果是「校验通过的值」和「提交出去的值」不是同一个。
     */
    let normalizedQty: number | null = null
    if (action === 'modify') {
      // 第一段：进入编辑态，先让用户填数量。
      if (!modifyMode) { setModifyMode(true); return }
      const parsed = Number(quantity)
      if (quantity.trim() === '' || !Number.isInteger(parsed) || parsed <= 0) {
        setError('修改数量时必须填写正整数。')
        return
      }
      normalizedQty = parsed
    }
    setClickCount((count) => count + 1)
    setPendingAction(action)
    const startedAt = performance.now()
    try {
      const receipt = await handleApprovalCallback({
        tenantId,
        proposalId: `proposal-${evaluation.skuId}`,
        action,
        quantity: normalizedQty,
        operatorId,
        // 每次点击都复用同一个幂等键：这正是"用户狂点"的真实形态。
        idempotencyKey: `${tenantId}:${evaluation.skuId}:review`,
        issuedAt: Date.now(),
      }, {
        ledger,
        queue,
        idempotency,
        proposals,
      })
      setElapsedMs(performance.now() - startedAt)
      setReceipts((current) => [receipt, ...current].slice(0, 5))
      if (receipt.status === 'accepted' && action === 'modify') setModifyMode(false)
      /**
       * 只有受理成功才推进状态；modify 让提议留在 pending。
       *
       * 这与 worker 侧（im-action-exec.mjs）保持同一套语义：
       * modify 是「记下新数量，等重新审批」，不是终态。
       * 演练界面若在这里把 modify 当终态处理，用户会以为改完就生效了。
       */
      if (receipt.status === 'accepted') {
        proposals.set(
          action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'pending',
          // approve / reject 传 undefined = 不清掉之前记录的数量
          normalizedQty ?? undefined,
        )
      }
    } catch (caught) {
      setError(caught instanceof Error ? `回调失败：${caught.message}` : '回调失败')
    } finally {
      setPendingAction(null)
    }
  }

  return (
    <section aria-label="审批演练">
      <p>
        以下卡片由引擎结果直接生成，本函数不做第二次运算。这里的「批准」<strong>不会下单</strong>，
        也不会写工作区数据——它验证的是编排、幂等与审计链，接真实 IM 属于部署期工作。
      </p>

      <div className="approval-card">
        <h4>{card.title}</h4>
        {explainer && (
          <div className="approval-explainer" role="note" aria-label="解读文案">
            <p><strong>{explainer.output.headline}</strong></p>
            <p>{explainer.output.rationale}</p>
            {explainer.output.riskNotice && <p>{explainer.output.riskNotice}</p>}
            {explainer.source === 'model' ? (
              <p className="approval-explainer-source">以上文案由模型生成，数字已校验一致性。</p>
            ) : explainer.degradedReason ? (
              <p className="approval-explainer-source">
                已退回确定性兜底文案（{explainer.degradedReason}）。数字仍来自引擎，可放心据此判断。
              </p>
            ) : (
              <p className="approval-explainer-source">确定性兜底文案（未启用模型解读）。</p>
            )}
          </div>
        )}
        {card.circuitBreakerTriggered && (
          <p role="alert">
            <strong>该提议已熔断，批准会被审计记录为风险接受。</strong>
          </p>
        )}
        <dl>
          {card.fields.map(field => (
            <div key={field.label}><dt>{field.label}</dt><dd>{field.value}</dd></div>
          ))}
        </dl>
        <div className="approval-actions">
          {card.actions.map(action => (
            <button
              key={action.key}
              type="button"
              disabled={pendingAction !== null}
              onClick={() => void submit(action.key)}
            >
              {pendingAction === action.key ? '处理中…' : actionLabels[action.key]}
            </button>
          ))}
        </div>
        {modifyMode ? (
          <label>修改后的数量
            <input
              type="number"
              min={1}
              aria-label="修改后的补货数量"
              value={quantity}
              onChange={event => setQuantity(event.target.value)}
            />
          </label>
        ) : null}
        {modifyMode && <p>填写数量后再次点击「修改数量」提交；点其他动作则按该动作处理。</p>}
        {error && <p role="alert">{error}</p>}
      </div>

      <div role="status" aria-label="审批回执">
        {receipts.length === 0 && <p>尚无回执。点击上方任一动作会走一次完整回调编排。</p>}
        {receipts.length > 0 && (
          <>
            <p>
              最近一次回执：<strong>{receiptTone[receipts[0]!.status]}</strong> · {receipts[0]!.message}
              {elapsedMs !== null && <> · 耗时 {elapsedMs.toFixed(0)} ms（预算 {CALLBACK_BUDGET_MS} ms）</>}
            </p>
            {clickCount > 1 && idempotency.size() === 1 && (
              <p>已点击 {clickCount} 次，幂等键只产生 {idempotency.size()} 条受理记录——重复点击被收敛。</p>
            )}
            <ul>
              {receipts.map((receipt, index) => (
                <li key={`${receipt.receivedAtMs}-${index}`}>
                  {receiptTone[receipt.status]}：{receipt.message}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      <details>
        <summary>审计链（{ledger.events.length} 条）</summary>
        <p>
          每条记录都带前一条的摘要，改动任意一条都会让后续摘要全部对不上。
          防重放窗口 {Math.round(REPLAY_WINDOW_MS / 60000)} 分钟。
        </p>
        <ul>
          {ledger.events.map(event => (
            <li key={event.digest}>
              #{event.sequence} {event.type} · {event.action} · {event.digest.slice(0, 12)}…
            </li>
          ))}
        </ul>
      </details>
    </section>
  )
}
