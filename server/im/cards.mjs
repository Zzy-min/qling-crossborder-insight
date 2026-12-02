/**
 * 审批卡片的厂商渲染。
 *
 * 输入统一是 ApprovalCardModel（src/domain/approval-orchestrator.ts），
 * 输出是各平台卡片 JSON。**这里不做任何数字加工**——卡片上的每个值
 * 都来自引擎，渲染层只负责摆放。
 *
 * 三个动作的 value 里带 `proposalId` 与 `actionKey`，回调解析时直接取用，
 * 不依赖按钮文案（文案会被本地化、会被改）。
 */

/** 熔断时用红色标题，正常用蓝色。让审批人一眼看出来该不该点。 */
const FEISHU_TEMPLATE_RED = 'red'
const FEISHU_TEMPLATE_BLUE = 'blue'

/**
 * 飞书交互卡片（schema 2.0 简化版）。
 *
 * 字段用列布局而不是纯文本：审批卡片是拿来快速判断的，
 * 排版对齐能让「建议补 710 件 / 资金 8520」这种关键数字更快被读到。
 */
export function renderFeishuCard(card, { proposalId, tenantId, currency = 'CNY' }) {
  const elements = [
    {
      tag: 'div',
      text: { tag: 'lark_md', content: card.fields.map((field) => `**${field.label}**：${field.value}`).join('\n') },
    },
  ]
  if (card.circuitBreakerTriggered) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: '**⚠ 该提议已熔断。批准会被审计记录为风险接受。**' },
    })
  }
  // 审批人第一眼必须看到「点了会发生什么」。
  // 批准不等于下单——这条边界如果只写在文档里，用户会在出错之后才知道。
  elements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: '批准仅记录决策并写入审计链，不会下单；采购仍需人工在下游系统确认。' }],
  })
  elements.push({
    tag: 'action',
    actions: card.actions.map((action) => ({
      tag: 'button',
      text: { tag: 'plain_text', content: action.label },
      type: action.key === 'approve' ? 'primary' : action.key === 'reject' ? 'danger' : 'default',
      value: { proposalId, tenantId, actionKey: action.key, currency },
    })),
  })
  return {
    config: { wide_screen_mode: true },
    header: {
      template: card.circuitBreakerTriggered ? FEISHU_TEMPLATE_RED : FEISHU_TEMPLATE_BLUE,
      title: { tag: 'plain_text', content: card.title },
    },
    elements,
  }
}

/**
 * 钉钉 ActionCard。
 *
 * 钉钉的按钮是整体的 btns 数组，最多展示 3 个——正好对应我们的三个动作。
 * 它不支持 lark_md，只能用 markdown 文本，因此字段自己拼。
 */
export function renderDingTalkCard(card, { proposalId, tenantId, currency = 'CNY' }) {
  const lines = card.fields.map((field) => `- **${field.label}**：${field.value}`)
  if (card.circuitBreakerTriggered) {
    lines.push('', '> ⚠ 该提议已熔断。批准会被审计记录为风险接受。')
  }
  return {
    msgtype: 'actionCard',
    actionCard: {
      title: card.title,
      text: lines.join('\n'),
      btnOrientation: '0',
      btns: card.actions.slice(0, 3).map((action) => ({
        title: action.label,
        actionURL: `dingtalk://dingtalkclient/page/link?proposalId=${encodeURIComponent(proposalId)}&actionKey=${action.key}&tenantId=${encodeURIComponent(tenantId)}&currency=${currency}`,
      })),
    },
  }
}

/**
 * Worker 执行完成后的回写卡片。
 *
 * 回写必须带 SHA-256 审计指纹——这是"这次改动确实经过了审批"的唯一凭证。
 * 没有指纹的回写等于让审批人相信一个无法验证的结论。
 */
/**
 * 回写卡片的公共取值。
 *
 * 这两个渲染器跑在 worker 的错误恢复路径上——它们本身抛异常，
 * 后果不是"卡片长得不好看"，而是**用户什么都收不到**：
 * updateCard 抛错会被 catch 成 im.card.update-failed，
 * 一张本该显示"已记录批准"的卡片就此消失。
 *
 * 所以这里一律给出保底值，绝不让渲染失败传染到通知链。
 */
function safeDigest(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function safeMessage(value) {
  return typeof value === 'string' && value.length > 0 ? value : '（无附加说明）'
}

export function renderFeishuUpdateCard({ card, result }) {
  /**
   * 三态，不是二态。
   *
   * `revised` 表示审批人改了数量、提议仍在等待重新审批。
   * 落进「未批准」会让群里以为这个提议被否了——而实际上它还在队列里。
   * 颜色也要区分：红色代表「结束且不通过」，`revised` 还没结束。
   */
  const ok = result.status === 'executed'
  const revised = result.status === 'revised'
  const digest = safeDigest(result.auditDigest)
  // 指纹缺失时必须明说，不能显示一个看起来像指纹的占位符。
  // 审计指纹的意义是可核对，伪造一个"像"的反而更危险。
  const digestShort = digest ? digest.slice(0, 16) + '…' : '（缺失）'
  /**
   * 标题只写「已批准 / 未批准」，不写「已执行」。
   *
   * 这个 worker 的职责边界很清楚：它**只落决策、不碰电商 API**，
   * 库存一个都没动。写「已执行」会让群里所有人以为补货已经下出去了——
   * 而实际上还要有人去下游系统下单。这种误解的代价是缺货，
   * 而且是在盘点时才发现。
   */
  return {
    config: { wide_screen_mode: true },
    header: {
      template: ok ? 'green' : revised ? 'orange' : 'red',
      title: { tag: 'plain_text', content: `${card.title} · ${ok ? '已记录批准' : revised ? '数量已修改，待重新审批' : '未批准'}` },
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: safeMessage(result.message) } },
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: `**批准数量**：${result.appliedQty ?? '未知'}\n**审计指纹**：${digestShort}`,
        },
      },
      { tag: 'hr' },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: '决策已写入审计链。系统未下单，采购仍需在下游系统人工确认。' }],
      },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: digest ? `完整指纹 ${digest}` : '审计指纹缺失：无法核对，请联系运维检查作业参数。' }],
      },
    ],
  }
}

export function renderDingTalkUpdateCard({ card, result }) {
  // 三态同飞书侧：revised 既不是批准也不是驳回。
  const ok = result.status === 'executed'
  const revised = result.status === 'revised'
  const digest = safeDigest(result.auditDigest)
  return {
    msgtype: 'actionCard',
    actionCard: {
      title: `${card.title} · ${ok ? '已记录批准' : revised ? '数量已修改，待重新审批' : '未批准'}`,
      text: [
        safeMessage(result.message),
        '',
        `- **批准数量**：${result.appliedQty ?? '未知'}`,
        `- **审计指纹**：${digest ? `${digest.slice(0, 16)}…` : '（缺失）'}`,
        // 与飞书卡片保持同一句话：两个平台的说法不一致，用户会以为行为也不同。
        '> 决策已写入审计链。系统未下单，采购仍需在下游系统人工确认。',
      ].join('\n'),
      // 指纹缺失时不给跳转按钮——点进去什么也查不到，只会让人以为系统坏了。
      ...(digest ? { singleTitle: '查看完整审计', singleURL: `dingtalk://dingtalkclient/page/link?auditDigest=${digest}` } : {}),
    },
  }
}
