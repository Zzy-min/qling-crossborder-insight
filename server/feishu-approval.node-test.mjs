import test from 'node:test'
import assert from 'node:assert/strict'
import { FeishuWsChannel, createFeishuWsApprovalBridge } from './feishu-approval.mjs'
import { sha256Hex } from './im/contract.mjs'

function makeInMemoryDeps() {
  const events = []
  const digests = new Map()
  const receipts = new Map()
  const claimed = new Set()
  const jobs = []
  const ledger = {
    events,
    async lastDigest(tenantId) { return digests.get(tenantId) ?? 'genesis' },
    async append(event) {
      const previousDigest = digests.get(event.tenantId) ?? 'genesis'
      const sequence = events.filter((item) => item.tenantId === event.tenantId).length + 1
      const recordedAt = new Date().toISOString()
      const body = { ...event, sequence, previousDigest, recordedAt }
      const d = sha256Hex(JSON.stringify(body))
      events.push({ ...body, digest: d })
      digests.set(event.tenantId, d)
      return { ...body, digest: d }
    },
  }
  const idempotency = {
    async get(t, k) { return receipts.get(`${t}::${k}`) ?? null },
    async put(t, k, r) { receipts.set(`${t}::${k}`, r) },
    async claim(t, k) {
      const key = `${t}::${k}`
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    },
    async release(t, k) { claimed.delete(`${t}::${k}`) },
  }
  const queue = { jobs, async enqueue(job) { jobs.push(job) } }
  const proposals = { async status() { return 'pending' } }
  return { ledger, idempotency, queue, proposals, events, jobs }
}

test('FeishuWsChannel + createFeishuWsApprovalBridge handles card actions locally without public webhook', async () => {
  const deps = makeInMemoryDeps()
  const sent = []
  const updated = []
  let wsTrigger = null

  let bridge
  const channel = new FeishuWsChannel({
    sendCard: async (card) => {
      sent.push(card)
      return { messageId: 'om_ws_1' }
    },
    updateCard: async (messageId, card) => {
      updated.push({ messageId, card })
    },
    wsClientFactory: ({ onCardAction }) => {
      wsTrigger = onCardAction
      return { start: async () => {}, close: async () => {} }
    },
    onCardAction: async (payload) => bridge.handleWsCardAction(payload),
  })

  bridge = createFeishuWsApprovalBridge({
    channel,
    encryptKey: 'feishu-ws-encrypt-key',
    deps,
  })

  await bridge.start()
  const res = await wsTrigger({
    action: {
      value: {
        actionKey: 'approve',
        proposalId: 'prop-ws-1',
        tenantId: 't-ws',
      },
    },
    operator: { open_id: 'ou_seller_1' },
    context: { open_message_id: 'om_ws_1' },
  })

  assert.equal(res.body.status, 'accepted')
  assert.equal(deps.jobs.length, 1)
  assert.equal(deps.events.length, 1)
  await bridge.stop()
})
