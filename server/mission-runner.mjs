import {
  MissionManager,
  formatAgUiSseFrame,
  buildA2UiApprovalSurface,
  mapExecutionEventToAgUi,
} from '@qlingzzy/qling-sdk/mission'

export { MissionManager, formatAgUiSseFrame, buildA2UiApprovalSurface, mapExecutionEventToAgUi }

/**
 * Scheduled restock anomaly scanner backed by Qling `MissionManager` and AG-UI/A2UI protocol.
 *
 * Fetches inventory snapshots and order velocity from existing Shopify/eBay connectors,
 * runs deterministic restock evaluation, emits AG-UI SSE frames + A2UI approval surfaces,
 * and hands generated proposals to `onProposal` (never executes writes autonomously).
 */
export function createRestockMissionRunner({
  stateDir,
  connectors = {},
  evaluateRestock,
  onProposal,
  onSseFrame,
  now = () => Date.now(),
}) {
  if (typeof evaluateRestock !== 'function') {
    throw new Error('createRestockMissionRunner requires evaluateRestock function')
  }
  const manager = new MissionManager(stateDir)
  let timer = null

  function emit(event) {
    if (typeof onSseFrame === 'function') {
      onSseFrame(formatAgUiSseFrame(event), event)
    }
  }

  async function runScanOnce({
    tenantId,
    platform,
    shopKey,
    policy = {},
    windowDays = 7,
  }) {
    const connector = connectors[platform]
    if (!connector) {
      throw new Error(`未装配平台连接器：${platform}`)
    }

    const mission = await manager.createMission(
      `restock-scan:${tenantId}:${platform}:${shopKey}`,
      { maxIterations: 1, priority: 'normal' },
    )
    const runId = mission.id
    emit(
      mapExecutionEventToAgUi({
        type: 'run_started',
        runId,
        timestamp: now(),
        payload: { tenantId, platform, shopKey },
      }),
    )

    try {
      const [snapshots, velocityMap] = await Promise.all([
        connector.fetchInventorySnapshots(shopKey),
        connector.fetchOrderVelocity(shopKey, windowDays),
      ])

      const proposals = []
      const surfaces = []
      for (const snap of snapshots) {
        const sold = Number(velocityMap?.[snap.sku] ?? velocityMap?.[snap.skuId] ?? 0)
        const evaluation = evaluateRestock({
          ...snap,
          sold7d: windowDays === 7 ? sold : Math.round((sold / windowDays) * 7),
          sold30d: windowDays === 30 ? sold : Math.round((sold / windowDays) * 30),
        }, policy)

        if (evaluation?.suggestedOrderQty > 0 || evaluation?.circuitBreakerTriggered) {
          const proposal = {
            proposalId: `prop-${runId}-${snap.sku}`,
            tenantId,
            platform,
            shopKey,
            skuId: snap.sku,
            evaluation,
          }
          proposals.push(proposal)
          const surface = buildA2UiApprovalSurface({
            requestId: proposal.proposalId,
            toolName: 'inventory_restock_proposal',
            reason: evaluation.circuitBreakerTriggered
              ? `触发熔断：${(evaluation.circuitBreakerReasons ?? []).join('；')}`
              : `建议补货 ${evaluation.suggestedOrderQty} 件`,
            args: {
              tenantId,
              platform,
              shopKey,
              skuId: snap.sku,
              suggestedOrderQty: evaluation.suggestedOrderQty,
            },
          })
          surfaces.push(surface)
          if (typeof onProposal === 'function') {
            await onProposal(proposal, surface)
          }
        }
      }

      await manager.updateStatus(mission.id, 'completed', {
        summary: `Scanned ${snapshots.length} SKUs, emitted ${proposals.length} proposals`,
      })
      emit(
        mapExecutionEventToAgUi({
          type: 'run_finished',
          runId,
          timestamp: now(),
          payload: { scanned: snapshots.length, proposalCount: proposals.length },
        }),
      )

      return {
        missionId: mission.id,
        scanned: snapshots.length,
        proposals,
        surfaces,
      }
    } catch (error) {
      await manager.updateStatus(mission.id, 'failed', {
        summary: error instanceof Error ? error.message : String(error),
      })
      emit(
        mapExecutionEventToAgUi({
          type: 'run_error',
          runId,
          timestamp: now(),
          payload: { message: error instanceof Error ? error.message : String(error) },
        }),
      )
      throw error
    }
  }

  function startSchedule({ intervalMs = 3_600_000, ...scanParams }) {
    if (timer) clearInterval(timer)
    timer = setInterval(() => {
      void runScanOnce(scanParams).catch(() => {})
    }, intervalMs)
    timer.unref()
    return () => stopSchedule()
  }

  function stopSchedule() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  return {
    manager,
    runScanOnce,
    startSchedule,
    stopSchedule,
  }
}
