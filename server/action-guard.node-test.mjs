import test from 'node:test'
import assert from 'node:assert/strict'
import { KillSwitchController, createActionGuard, evaluateDoubleActionGuard } from './action-guard.mjs'
import { createExecutionService } from './im/execution-service.mjs'

function makeGuard({ maxQty, unitPurchaseCost, maxSingleRestockBudget, unitContributionMargin }) {
  return { maxQty, unitPurchaseCost, maxSingleRestockBudget, unitContributionMargin }
}

test('evaluateDoubleActionGuard blocks on global and per-tenant kill switch before restock math', () => {
  const globalSwitch = new KillSwitchController({ env: { QLING_KILL_SWITCH: '1' } })
  const guard = makeGuard({ maxQty: 100, unitPurchaseCost: 10, maxSingleRestockBudget: 2000, unitContributionMargin: 5 })

  const blockedGlobal = evaluateDoubleActionGuard({
    tenantId: 't-1',
    approvedQty: 10,
    guard,
    killSwitch: globalSwitch,
  })
  assert.equal(blockedGlobal.verdict, 'blocked')
  assert.equal(blockedGlobal.stage, 'kill_switch')

  const tenantSwitch = new KillSwitchController({ env: {} })
  tenantSwitch.engage('tenant-frozen', 'operator')
  const actionGuard = createActionGuard({
    killSwitch: new KillSwitchController({ env: {} }),
    tenantKillSwitches: new Map([['t-frozen', tenantSwitch]]),
  })

  assert.equal(actionGuard.evaluate({ tenantId: 't-frozen', approvedQty: 10, guard }).stage, 'kill_switch')
  assert.equal(actionGuard.evaluate({ tenantId: 't-ok', approvedQty: 10, guard }).verdict, 'allowed')
  assert.equal(actionGuard.evaluate({ tenantId: 't-ok', approvedQty: 500, guard }).stage, 'restock_guard')
})

test('createExecutionService blocks execution and writes audit event when killSwitch is active', async () => {
  const killSwitch = new KillSwitchController({ env: {} })
  killSwitch.engage('emergency halt', 'ops')

  const auditEvents = []
  let connectorCalled = false
  const connectors = {
    shopify: {
      fetchInventorySnapshots: async () => [],
      fetchOrderVelocity: async () => ({}),
      executeApprovedInventoryUpdate: async () => {
        connectorCalled = true
        return {}
      },
    },
  }
  const guard = makeGuard({ maxQty: 100, unitPurchaseCost: 10, maxSingleRestockBudget: 2000, unitContributionMargin: 5 })
  const service = createExecutionService({
    connectors,
    killSwitch,
    ledger: {
      has: async () => true,
      append: async (ev) => auditEvents.push(ev),
    },
    store: { get: async () => null, set: async () => {} },
    proposals: {
      get: async () => ({
        proposalId: 'prop-1',
        tenantId: 't-1',
        status: 'approved',
        shopKey: 'shop-1',
        skuId: 'SKU-1',
        revisedQty: 10,
        guard,
      }),
    },
  })

  const result = await service.execute({
    tenantId: 't-1',
    platform: 'shopify',
    proposalId: 'prop-1',
    shopKey: 'shop-1',
    skuId: 'SKU-1',
    approvalAuditDigest: 'a'.repeat(64),
  })
  assert.equal(result.status, 'rejected')
  assert.equal(result.stage, 'kill_switch')
  assert.equal(connectorCalled, false)
  assert.equal(auditEvents.length, 1)
  assert.equal(auditEvents[0].type, 'execution_blocked_by_kill_switch')
})
