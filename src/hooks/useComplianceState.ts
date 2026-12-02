import { useEffect, useMemo, useRef, useState } from 'react'
import { buildComplianceSummary, complianceReviewBackup } from '../domain/compliance-review'
import type { ComplianceReview } from '../domain/compliance-review'
import type { AnalysisRun } from '../domain/analysis-run'
import { workspaceDatabase } from '../domain/workspace'

/**
 * 合规复核：读取、保存、统计与未保存备份（原 App.tsx 同名逻辑逐行搬移）。
 * 阻断条件（未加载 / 保存中 / 本工作区存在未保存记录）保持原样，
 * 并以 ref 提供给备份与导出复用同一对象比较。
 */
export function useComplianceState({ workspaceId, historicalRun }: { workspaceId: string | null; historicalRun: AnalysisRun | null }) {
  const [complianceReviews, setComplianceReviews] = useState<ComplianceReview[]>([])
  const [complianceStatus, setComplianceStatus] = useState('')
  const [complianceLoaded, setComplianceLoaded] = useState(false)
  const [complianceSaving, setComplianceSaving] = useState(false)
  const [failedComplianceReviews, setFailedComplianceReviews] = useState<Record<string, ComplianceReview>>({})
  const complianceBusy = useRef(false)
  const workspaceIdentity = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    workspaceIdentity.current = workspaceId
    setComplianceReviews([])
    setComplianceLoaded(false)
    setComplianceStatus('正在读取合规复核…')
    if (!workspaceId) return
    void workspaceDatabase.listAnalysisRuns(workspaceId).then(async (runs) => {
      const compliance = await workspaceDatabase.listComplianceReviews(workspaceId, runs)
      if (!active) return
      setComplianceReviews(compliance); setComplianceLoaded(true); setComplianceStatus('合规复核已读取；仅已保存记录参与统计')
    }).catch(() => { if (active) setComplianceStatus('合规复核未就绪；完整备份与历史报告导出已阻止') })
    return () => { active = false }
  }, [workspaceId])

  const selectedComplianceReviews = useMemo(() => historicalRun ? complianceReviews.filter(record => record.runId === historicalRun.id) : [], [historicalRun, complianceReviews])
  const complianceSummary = useMemo(() => historicalRun && complianceLoaded ? buildComplianceSummary(historicalRun, selectedComplianceReviews) : undefined, [historicalRun, complianceLoaded, selectedComplianceReviews])
  const failedComplianceReview = historicalRun ? failedComplianceReviews[historicalRun.id] : undefined
  const complianceGate = useMemo(() => ({ blocked: !!workspaceId && (!complianceLoaded || complianceSaving || Object.values(failedComplianceReviews).some(record => record.workspaceId === workspaceId)), records: complianceReviews }), [workspaceId, complianceLoaded, complianceSaving, failedComplianceReviews, complianceReviews])
  const complianceGateRef = useRef(complianceGate)
  complianceGateRef.current = complianceGate

  async function persistCompliance(record: ComplianceReview) {
    if (complianceBusy.current || workspaceIdentity.current !== record.workspaceId) return
    complianceBusy.current = true; setComplianceSaving(true); setComplianceStatus('合规复核保存中，尚未计入统计')
    try {
      await workspaceDatabase.saveComplianceReview(record)
      if (workspaceIdentity.current !== record.workspaceId) return
      setFailedComplianceReviews(current => { const next = { ...current }; delete next[record.runId]; return next })
      setComplianceReviews(current => [...current.filter(entry => entry.id !== record.id), record])
      setComplianceStatus('合规复核已保存到本机；原分析、评分与建议未改写')
    } catch {
      setFailedComplianceReviews(current => ({ ...current, [record.runId]: record }))
      if (workspaceIdentity.current === record.workspaceId) setComplianceStatus('合规复核未保存：存储失败、额度不足或修订冲突。尚未计入统计；可重试或下载未保存备份。')
    } finally { complianceBusy.current = false; setComplianceSaving(false) }
  }

  function backupFailedCompliance() {
    if (!failedComplianceReview || !historicalRun) return
    try {
      const content = complianceReviewBackup(historicalRun, [...selectedComplianceReviews, failedComplianceReview])
      const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
      const link = document.createElement('a'); link.href = url; link.download = 'qling-unsaved-compliance-backup-v1.json'; link.click(); URL.revokeObjectURL(url)
      setComplianceStatus('已发起未保存合规复核备份下载；不表示已写入数据库，含私有资料')
    } catch { setComplianceStatus('未保存合规备份未导出：修订链或内容校验失败，请保留当前数据并核对') }
  }

  return {
    complianceReviews, setComplianceReviews, complianceStatus, setComplianceStatus, complianceLoaded, setComplianceLoaded, complianceSaving,
    failedComplianceReviews, complianceBusy, complianceGate, complianceGateRef, selectedComplianceReviews,
    complianceSummary, failedComplianceReview, persistCompliance, backupFailedCompliance,
  }
}
