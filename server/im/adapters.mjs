import {
  SignatureError,
  buildIdempotencyKey,
  normalizeAction,
  verifyDingTalkSignature,
  verifyFeishuSignature,
} from './contract.mjs'
import { handleApprovalCallback, CALLBACK_BUDGET_MS } from '../../src/domain/approval-orchestrator.mjs'

/**
 * 飞书 / 钉钉审批回调适配器。
 *
 * 两个平台都实现同一个 `handleInbound(event)` 形状，差异只在：
 * 验签算法、payload 字段名、回包格式。
 *
 * ── 1.5 秒红线的真实含义 ──
 * 不是"尽快"，而是**回调路径上不允许出现任何外部 IO 的等待**：
 * 不调 LLM、不调电商 API、不等队列消费完成。它们全部交给 Worker。
 * 本文件里唯一被 await 的是内存/Redis 级的审计写入与队列投递。
 *
 * 如果哪天要在这里加一个"顺便查一下库存"，红线就破了——
 * 所以下面有个 budget 计时器，超预算会记入告警字段而不是静默变慢。
 */

/** 回包状态。厂商对 status 的取值不同，各自映射。 */
const FEISHU_ACCEPTED = { status: 'accepted', message: '已受理，执行中' }

/**
 * @param {object} options
 * @param {object} options.deps  handleApprovalCallback 的依赖（ledger/queue/idempotency/proposals）
 * @param {string} options.encryptKey 飞书事件 encrypt key
 * @param {number} [options.budgetMs] 回包预算，默认取编排层常量
 * @param {() => number} [options.now]
 * @param {(entry: object) => void} [options.onBudgetExceeded] 超预算回调（打点/告警）
 */

/**
 * 把平台上送的毫秒时间戳换算成「本机可信的 issuedAt」。
 *
 * 为什么不直接用平台时间戳：编排器的防重放窗口是拿它和本机 now() 做比较的。
 * 两个独立时钟必然有偏差，实测平台快 2 分钟就会让**所有合法回调**被判成
 * rejected_expired——用户点一次审批，卡片一动不动，日志里全是「超出防重放窗口」。
 *
 * 所以这里只做一件事：**只用平台时间戳判断「这条消息有多旧」**，
 * 而「有多旧」的基准必须是本机时间。平台时间跑到未来的部分一律按 0 算，
 * 因为那说明两边时钟对不齐，不是消息真的来自未来。
 *
 * 极旧的仍在编排器里被拒——防重放要防的是重放，不是时钟。
 */
function trustedIssuedAt(platformValue, nowMs) {
  const value = Number(platformValue)
  if (!Number.isFinite(value)) return nowMs
  const age = nowMs - value
  // 平台时间在将来（age < 0）：时钟对不齐，当作「就是现在」
  if (age < 0) return nowMs
  return value
}
export function createFeishuAdapter(options) {
  /**
   * **构造时就校验传输层，不要等到第一次发送。**
   *
   * 原来 sendCard / updateCard 各自在运行时检查 `options.transport?.send`，
   * 而专门做这件事的 assertTransportShape 从来没被调用过。
   * 后果最典型的形态：漏配 update 时卡片能发出去，但点完审批按钮永远停在
   * 「执行中」——错误在回写时才抛，而且被 writeBackCard 的 catch 吞成一条审计，
   * 界面上什么都看不出来。
   */
  if (options.transport !== undefined) assertTransportShape(options.transport)
  const budgetMs = options.budgetMs ?? CALLBACK_BUDGET_MS
  const now = options.now ?? (() => Date.now())

  return {
    platform: 'feishu',

    /**
     * 处理一次飞书卡片回调。
     *
     * @param {object} event
     * @param {string} event.body 原始 body 字符串（验签必须用原始串，不能先 JSON.parse 再 stringify）
     * @param {object} event.headers { 'x-lark-request-timestamp', 'x-lark-request-nonce', 'x-lark-signature' }
     * @param {string} event.tenantId
     */
    async handleInbound(event) {
      const startedAt = now()
      const headers = event.headers ?? {}
      const timestamp = headers['x-lark-request-timestamp'] ?? headers['X-Lark-Request-Timestamp']
      const nonce = headers['x-lark-request-nonce'] ?? headers['X-Lark-Request-Nonce']
      const signature = headers['x-lark-signature'] ?? headers['X-Lark-Signature']

      // 1) 验签。失败立即拒绝，且不落审计——未通过签名的请求不是有效操作。
      verifyFeishuSignature({ timestamp, nonce, body: event.body, encryptKey: options.encryptKey, signature })

      const payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body
      const actionValue = payload?.action?.value ?? {}
      const action = normalizeAction(actionValue.actionKey)
      if (!action) throw new SignatureError(`未知的审批动作：${String(actionValue.actionKey)}`, 'malformed_callback')

      const operatorId = payload?.operator?.open_id ?? payload?.open_id
      if (typeof operatorId !== 'string' || operatorId === '') {
        throw new SignatureError('回调缺少操作人标识', 'malformed_callback')
      }

      // 2) 归一成编排器入参。
      // proposalId 同样不能是空的：它会被拼进 `qling:proposal:${tenant}:${id}`，
      // undefined 会变成字符串 "undefined"，形成一个所有缺值回调共用的假提议。
      const proposalId = actionValue.proposalId
      if (typeof proposalId !== 'string' || proposalId === '') {
        throw new SignatureError('回调缺少提议标识', 'malformed_callback')
      }
      /**
       * 租户必须明确，**不能回落到 'default'**。
       *
       * 回落看起来"让流程更健壮"，实际是把所有缺租户的回调
       * 全塞进同一个命名空间：提议状态互相覆盖、审计链混在一起、
       * 幂等键跨租户相撞。而且它不会报错——只在数据已经串了之后
       * 才被人发现。
       *
       * 缺租户说明卡片构造或事件投递出了问题，这是配置错误，
       * 应当立刻失败并暴露出来。
       */
      const tenantId = event.tenantId ?? actionValue.tenantId
      if (typeof tenantId !== 'string' || tenantId === '') {
        throw new SignatureError('回调缺少租户标识', 'malformed_callback')
      }
      const input = {
        tenantId,
        proposalId,
        action,
        quantity: action === 'modify' ? Number(payload?.action?.value?.quantity ?? NaN) : null,
        operatorId,
        idempotencyKey: buildIdempotencyKey({ tenantId, proposalId, operatorId, action }),
        issuedAt: trustedIssuedAt(payload?.event_time, now()),
      }

      // 3) 交给编排器。它内部已保证：幂等优先、防重放、审计、入队、立即返回。
      const receipt = await handleApprovalCallback(input, options.deps)

      const elapsedMs = now() - startedAt
      if (elapsedMs > budgetMs) options.onBudgetExceeded?.({ platform: 'feishu', elapsedMs, budgetMs, proposalId })

      // 4) 飞书要求的回包结构。
      return {
        body: { ...FEISHU_ACCEPTED, message: receipt.message, status: receipt.status === 'accepted' ? 'accepted' : receipt.status },
        receipt,
        elapsedMs,
      }
    },

    /** 推送审批卡片。返回 messageId 供后续回写。 */
    async pushCard({ chatId, card }) {
      if (!options.transport?.send) throw new Error('缺少 IM 传输实现（transport.send）')
      return options.transport.send({ chatId, card })
    },

    /** 执行完成后回写卡片。 */
    async updateCard({ messageId, card }) {
      if (!options.transport?.update) throw new Error('缺少 IM 传输实现（transport.update）')
      return options.transport.update({ messageId, card })
    },
  }
}

export function createDingTalkAdapter(options) {
  // 同飞书侧：构造时就把传输层形状钉住。
  if (options.transport !== undefined) assertTransportShape(options.transport)
  const budgetMs = options.budgetMs ?? CALLBACK_BUDGET_MS
  const now = options.now ?? (() => Date.now())

  return {
    platform: 'dingtalk',

    async handleInbound(event) {
      const startedAt = now()
      const payload = typeof event.body === 'string' ? JSON.parse(event.body) : event.body
      const headers = event.headers ?? {}

      // 钉钉 Stream 的签名在 payload 里而不是 header。
      verifyDingTalkSignature({
        timestamp: payload?.timestamp ?? headers.timestamp,
        sign: payload?.sign ?? headers.sign,
        appSecret: options.appSecret,
      })

      const action = normalizeAction(payload?.actionKey ?? payload?.action)
      if (!action) throw new SignatureError(`未知的审批动作：${String(payload?.actionKey)}`, 'malformed_callback')
      const operatorId = payload?.operatorId ?? payload?.userId
      if (typeof operatorId !== 'string' || operatorId === '') {
        throw new SignatureError('回调缺少操作人标识', 'malformed_callback')
      }

      const proposalId = payload?.proposalId
      if (typeof proposalId !== 'string' || proposalId === '') {
        throw new SignatureError('回调缺少提议标识', 'malformed_callback')
      }
      // 同飞书侧：缺租户是配置错误，不能静默塞进 'default'。
      const tenantId = event.tenantId ?? payload?.tenantId
      if (typeof tenantId !== 'string' || tenantId === '') {
        throw new SignatureError('回调缺少租户标识', 'malformed_callback')
      }
      const input = {
        tenantId,
        proposalId,
        action,
        quantity: action === 'modify' ? Number(payload?.quantity ?? NaN) : null,
        operatorId,
        idempotencyKey: buildIdempotencyKey({ tenantId, proposalId, operatorId, action }),
        issuedAt: trustedIssuedAt(payload?.timestamp, now()),
      }

      const receipt = await handleApprovalCallback(input, options.deps)
      const elapsedMs = now() - startedAt
      if (elapsedMs > budgetMs) options.onBudgetExceeded?.({ platform: 'dingtalk', elapsedMs, budgetMs, proposalId })

      // 钉钉要求在 3 秒内返回，且必须是 { status: 'ok' } 形式，否则会重推。
      return {
        body: { status: 'ok', message: receipt.message },
        receipt,
        elapsedMs,
      }
    },

    async pushCard({ chatId, card }) {
      if (!options.transport?.send) throw new Error('缺少 IM 传输实现（transport.send）')
      return options.transport.send({ chatId, card })
    },

    async updateCard({ messageId, card }) {
      if (!options.transport?.update) throw new Error('缺少 IM 传输实现（transport.update）')
      return options.transport.update({ messageId, card })
    },
  }
}

/**
 * 长连接装配入口。
 *
 * 真实部署时 transport 由 `@larksuiteoapi/node-sdk` 的 WSClient 与
 * `dingtalk-stream` 提供；本仓库不把它们列为依赖，因为：
 * - 没有真实凭据时它们无法连接，只会让 CI 变慢；
 * - 传输层是最容易替换的一层，编排与卡片逻辑才是核心资产。
 *
 * 因此这里只声明形状，实例化交给部署环境注入。
 */
export function assertTransportShape(transport) {
  for (const method of ['send', 'update']) {
    if (typeof transport?.[method] !== 'function') {
      throw new Error(`传输实现缺少方法：${method}`)
    }
  }
  return transport
}
