import {
  KillSwitchController,
  evaluateGovernanceGate,
  AUTHORIZATION_TIER_RANK,
} from '@qlingzzy/qling-sdk/guard'
import { evaluateRestockGuard } from './platform-connectors/guard.mjs'

export { KillSwitchController, AUTHORIZATION_TIER_RANK }

/**
 * Two-stage deterministic action guard combining:
 *   Stage 1: Qling `KillSwitchController` + governance tier gate (global & per-tenant emergency halt).
 *   Stage 2: Crossborder `evaluateRestockGuard` (maxQty, budget, positive unit contribution margin).
 *
 * Stage 1 always runs before Stage 2; if killed or unauthorized, Stage 2 is not even needed.
 */
export function evaluateDoubleActionGuard({
  tenantId,
  toolName = 'inventory_write',
  approvedQty,
  guard,
  killSwitch,
  tenantKillSwitches,
  maxTier,
}) {
  if (killSwitch) {
    const globalGate = evaluateGovernanceGate(toolName, {}, {
      killSwitch,
      maxAuthTier: maxTier,
    })
    if (!globalGate.allowed) {
      return {
        verdict: 'blocked',
        stage: 'kill_switch',
        tier: globalGate.tier,
        reasons: [globalGate.reason || '全局熔断开关已触发，禁止执行库存写操作'],
      }
    }
  }

  if (tenantId && tenantKillSwitches && typeof tenantKillSwitches.get === 'function') {
    const tenantSwitch = tenantKillSwitches.get(tenantId)
    if (tenantSwitch) {
      const tenantGate = evaluateGovernanceGate(toolName, {}, {
        killSwitch: tenantSwitch,
        maxAuthTier: maxTier,
      })
      if (!tenantGate.allowed) {
        return {
          verdict: 'blocked',
          stage: 'kill_switch',
          tier: tenantGate.tier,
          reasons: [tenantGate.reason || `租户 ${tenantId} 已触发熔断开关`],
        }
      }
    }
  }

  const restockResult = evaluateRestockGuard({ approvedQty, guard })
  if (restockResult.verdict === 'blocked') {
    return {
      verdict: 'blocked',
      stage: 'restock_guard',
      reasons: restockResult.reasons,
    }
  }

  return {
    verdict: 'allowed',
    stage: 'passed',
    reasons: [],
  }
}

export function createActionGuard({
  killSwitch = new KillSwitchController(),
  tenantKillSwitches = new Map(),
  maxTier,
} = {}) {
  return {
    killSwitch,
    tenantKillSwitches,
    evaluate(input) {
      return evaluateDoubleActionGuard({
        ...input,
        killSwitch,
        tenantKillSwitches,
        maxTier: input.maxTier ?? maxTier,
      })
    },
  }
}
