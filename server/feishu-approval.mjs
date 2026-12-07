import { createHash } from 'node:crypto'
import { FeishuWsChannel } from '@qlingzzy/qling-sdk/channels'
import { createFeishuAdapter } from './im/adapters.mjs'

export { FeishuWsChannel }

function signFeishuPayload({ timestamp, nonce, encryptKey, body }) {
  return createHash('sha256').update(`${timestamp ?? ''}${nonce ?? ''}${encryptKey}${body ?? ''}`).digest('hex')
}

/**
 * Bridges Qling's `FeishuWsChannel` (local WSClient long-connection transport, no public HTTPS domain)
 * directly into Crossborder Insight's `createFeishuAdapter` (1.5s budget, idempotency, tenant isolation,
 * and SHA-256 audit ledger).
 */
export function createFeishuWsApprovalBridge({
  channel,
  encryptKey,
  deps,
  budgetMs,
  now = () => Date.now(),
  onBudgetExceeded,
  onError,
}) {
  if (!channel) throw new Error('createFeishuWsApprovalBridge requires channel')
  if (!encryptKey) throw new Error('createFeishuWsApprovalBridge requires encryptKey')

  const transport = typeof channel.asAdapterTransport === 'function'
    ? channel.asAdapterTransport()
    : {
        send: (card) => channel.sendCard(card),
        update: (messageId, card) => channel.updateCard(messageId, card),
      }

  const adapter = createFeishuAdapter({
    deps,
    encryptKey,
    budgetMs,
    now,
    onBudgetExceeded,
    transport,
  })

  async function handleWsCardAction(payload) {
    const rawEvent = payload?.rawEvent && typeof payload.rawEvent === 'object' ? payload.rawEvent : {}
    const actionValue = payload?.rawValue ?? {}
    const normalizedActionKey =
      actionValue.actionKey ??
      (payload?.decision === 'allow' ? 'approve' : payload?.decision === 'deny' ? 'reject' : undefined)

    const bodyObj = {
      ...rawEvent,
      action: {
        ...(rawEvent.action ?? {}),
        value: {
          ...actionValue,
          ...(normalizedActionKey ? { actionKey: normalizedActionKey } : {}),
        },
      },
      ...(payload?.operatorId && !rawEvent.operator ? { operator: { open_id: payload.operatorId } } : {}),
      ...(payload?.messageId ? { open_message_id: payload.messageId } : {}),
    }
    const rawBody = JSON.stringify(bodyObj)
    const timestamp = String(now())
    const nonce = `ws-${timestamp}-${Math.random().toString(36).slice(2, 8)}`
    const signature = signFeishuPayload({ timestamp, nonce, encryptKey, body: rawBody })

    return adapter.handleInbound({
      body: rawBody,
      tenantId: payload?.tenantId ?? actionValue.tenantId,
      headers: {
        'x-lark-request-timestamp': timestamp,
        'x-lark-request-nonce': nonce,
        'x-lark-signature': signature,
      },
    })
  }

  return {
    channel,
    adapter,
    handleWsCardAction,
    async start() {
      await channel.start()
    },
    async stop() {
      await channel.stop()
    },
    onError,
  }
}
