/**
 * 审批卡片渲染的类型声明。
 *
 * cards.mjs 是跨运行时共享实现（服务端 Node 与浏览器共用），
 * 因此用 .mjs + 手写声明的既有模式，而不是为了类型去引入构建步骤。
 *
 * 这里刻意**不**从 src/domain 反向导入：卡片层只依赖「引擎算完的结果形状」，
 * 不依赖引擎本身的实现，否则服务端会被拖进 TS 编译链。
 */

/** 卡片上一个数值字段。value 已经是渲染好的字符串——渲染层不做数字加工。 */
export interface ApprovalCardField {
  label: string
  value: string
}

/** 卡片上的一个动作按钮。key 是机器可读的（approve/modify/reject），label 才是中文。 */
export interface ApprovalCardAction {
  key: 'approve' | 'modify' | 'reject'
  label: string
}

/** 卡片模型。与 src/domain/approval-orchestrator 的 buildApprovalCard 输出一致。 */
export interface ApprovalCardModel {
  title: string
  circuitBreakerTriggered: boolean
  fields: ApprovalCardField[]
  actions: ApprovalCardAction[]
}

/** 渲染上下文：按钮回传值需要它，不依赖按钮文案（文案会被本地化）。 */
export interface CardRenderContext {
  proposalId: string
  tenantId: string
  currency?: string
}

/** 执行结果回写卡片时用的上下文。 */
export interface CardUpdateInput {
  card: { title: string }
  result: {
    status: 'executed' | 'failed'
    message: string
    appliedQty: number | null
    auditDigest: string
  }
}

export function renderFeishuCard(card: ApprovalCardModel, context: CardRenderContext): Record<string, unknown>
export function renderDingTalkCard(card: ApprovalCardModel, context: CardRenderContext): Record<string, unknown>
export function renderFeishuUpdateCard(input: CardUpdateInput): Record<string, unknown>
export function renderDingTalkUpdateCard(input: CardUpdateInput): Record<string, unknown>
