import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRestockMissionRunner } from './mission-runner.mjs'

test('createRestockMissionRunner scans connectors, runs deterministic restock, emits AG-UI SSE frames and A2UI surfaces', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qling-mission-'))
  try {
    const sseFrames = []
    const emittedProposals = []
    const runner = createRestockMissionRunner({
      stateDir: dir,
      connectors: {
        shopify: {
          fetchInventorySnapshots: async () => [
            { sku: 'SKU-LOW', onHandQty: 3, inboundQty: 0 },
            { sku: 'SKU-OK', onHandQty: 500, inboundQty: 0 },
          ],
          fetchOrderVelocity: async () => ({ 'SKU-LOW': 70, 'SKU-OK': 7 }),
        },
      },
      evaluateRestock: (snap) => {
        if (snap.sku === 'SKU-LOW') {
          return { suggestedOrderQty: 80, circuitBreakerTriggered: false, circuitBreakerReasons: [] }
        }
        return { suggestedOrderQty: 0, circuitBreakerTriggered: false, circuitBreakerReasons: [] }
      },
      onProposal: async (proposal, surface) => {
        emittedProposals.push({ proposal, surface })
      },
      onSseFrame: (frame, event) => {
        sseFrames.push({ frame, event })
      },
    })

    const res = await runner.runScanOnce({
      tenantId: 'tenant-1',
      platform: 'shopify',
      shopKey: 'demo.myshopify.com',
      windowDays: 7,
    })

    assert.equal(res.scanned, 2)
    assert.equal(res.proposals.length, 1)
    assert.equal(res.proposals[0].skuId, 'SKU-LOW')
    assert.equal(emittedProposals.length, 1)
    assert.equal(emittedProposals[0].surface.name, 'a2ui.surface_update')
    assert.ok(emittedProposals[0].surface.value.surfaceId.startsWith('approval-'))
    assert.equal(sseFrames.length, 2)
    assert.ok(sseFrames[0].frame.includes('data: '))
    assert.equal(sseFrames[0].event.type, 'RUN_STARTED')
    assert.equal(sseFrames[1].event.type, 'RUN_FINISHED')

    const stop = runner.startSchedule({
      intervalMs: 60_000,
      tenantId: 'tenant-1',
      platform: 'shopify',
      shopKey: 'demo.myshopify.com',
    })
    stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
