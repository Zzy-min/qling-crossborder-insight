import { useMemo, useState } from 'react'
import { buildCompetitorSnapshot } from '../domain/market'
import { buildReportExport, reportSchemaVersion } from '../domain/report-export'
import { readWorkspaceArchiveWithImages, workspaceArchiveBackupWithImages } from '../domain/workspace-images'
import { workspaceDatabase } from '../domain/workspace'
import type { useWorkspaceState } from './useWorkspaceState'
import type { useAnalysisRunner } from './useAnalysisRunner'
import type { useAiGateway } from './useAiGateway'
import type { useAnalysisArchive } from './useAnalysisArchive'
import type { useConceptImages } from './useConceptImages'
import type { useComplianceState } from './useComplianceState'

type Workspace = ReturnType<typeof useWorkspaceState>
type Runner = ReturnType<typeof useAnalysisRunner>
type Gateway = ReturnType<typeof useAiGateway>
type Archive = ReturnType<typeof useAnalysisArchive>
type Images = ReturnType<typeof useConceptImages>
type Compliance = ReturnType<typeof useComplianceState>

/** 触发浏览器下载（沿用原 App.tsx 的 objectURL + a.click 写法）。 */
function download(content: string, filename: string, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * 跨域编排：在线许可、参考图生成、完整备份/恢复与报告导出。
 * 这些流程要同时读写工作区、分析运行器、AI 网关、存档与合规状态；
 * 集中在一个 Hook 后 App.tsx 只剩"调用 Hook + 组装视图"，分支文案与原实现逐行一致。
 */
export function useAppOrchestration({ workspaceState, runner, gateway, archive, compliance, images, reviewStatus }: {
  workspaceState: Workspace
  runner: Runner
  gateway: Gateway
  archive: Archive
  compliance: Compliance
  images: Images
  reviewStatus: { set: (message: string) => void }
}) {
  const { workspace, marketScope, sourceLabel, selectedCategory, pricingScenario, backupBusy, saveQueue, saveRevision, applyWorkspace, currentSnapshot, setImportError, scopedDataset, patch } = workspaceState
  // 便于阅读的别名：两份状态都通过各自的 patch 派生 setter 暴露。
  const setBackupInProgress = (value: boolean) => patch({ backupInProgress: value })
  const setStorageStatus = (value: string) => patch({ storageStatus: value })
  const { report, analysisVersion, analysisController, cancelAiRun } = runner
  const { aiStatus, setAiStatus, aiConfigured, proxyProvider, providerOrigin, apiBase } = gateway
  const { history, historicalRun, historyLoaded, humanReviews, validationTasks, taskFiles, reviewSaving, failedReviews, taskSaving, failedTasks, workspaceIdentity, reviewSummary, taskSummary, failedReview, failedTask } = archive
  const { complianceReviews, setComplianceStatus, complianceLoaded, complianceSaving, failedComplianceReviews, complianceBusy, complianceGate, complianceGateRef, complianceSummary } = compliance
  const { conceptImages, storeReady, setImageState, dropRunningImages, reportSelection, imageIncomplete, imageIncompleteRef, setImageIncomplete } = images

  const [onlineEnabled, setOnlineEnabled] = useState(false)
  const setReviewStatus = reviewStatus.set

  const competitorSnapshots = useMemo(() => {
    const groups = scopedDataset.products.reduce((result, product) => {
      const group = result.get(product.currency) ?? []
      group.push(product)
      result.set(product.currency, group)
      return result
    }, new Map<string, typeof scopedDataset.products>())
    return [...groups.values()].map(buildCompetitorSnapshot)
  }, [scopedDataset.products])

  async function generateConceptImage(conceptId: string) {
    const concept = report.visualConcepts?.find((item) => item.id === conceptId)
    if (!concept || workspace || !aiConfigured || !onlineEnabled || concept.citableReviewIds.length === 0) return
    const version = analysisVersion.current
    setImageState(conceptId, { status: 'running' })
    try {
      const result = await proxyProvider.generateConceptImage({ prompt: concept.imagePrompt, reviewIds: concept.citableReviewIds })
      if (analysisVersion.current !== version) return
      storeReady(conceptId, result.imageUrl, result.imageId)
    } catch {
      if (analysisVersion.current !== version) return
      setImageState(conceptId, { status: 'error', message: '参考图生成失败，文字概念仍可使用。' })
    }
  }

  /** 撤销在线许可：中止运行、清空阶段与仍在生成中的占位（已完成图片保留）。 */
  function revokeOnlineConsent() {
    cancelAiRun()
    setAiStatus(aiConfigured ? 'ready' : 'offline')
    dropRunningImages()
  }

  async function exportWorkspace() {
    if (complianceGateRef.current.blocked || complianceBusy.current) { setStorageStatus('完整备份未导出：合规复核读取/保存未完成或存在未保存记录，请重试或单独下载备份。'); return }
    const complianceContext = complianceGateRef.current
    if (imageIncomplete) { setStorageStatus('完整备份未导出：图片操作未完成或图片尚未保存，请先取消、重试保存或下载未保存图片备份。'); return }
    const snapshot = currentSnapshot()
    if (!snapshot || backupBusy.current) return
    if (!historyLoaded) { setStorageStatus('备份未导出：历史尚未读取完成或读取失败，避免缺失历史'); return }
    if (reviewSaving || Object.values(failedReviews).some((record) => record.workspaceId === snapshot.id)) { setStorageStatus('备份未导出：存在尚未保存的复核，请等待保存或单独下载未保存复核'); return }
    if (taskSaving || Object.values(failedTasks).some(entry => entry.record.workspaceId === snapshot.id)) { setStorageStatus('完整备份未导出：存在未保存验证任务，请先重试或下载该任务备份'); return }
    const version = analysisVersion.current
    backupBusy.current = true; setBackupInProgress(true)
    try {
      const storedImages = await workspaceDatabase.listConceptImages(snapshot.id)
      const content = await workspaceArchiveBackupWithImages(snapshot, history.map(entry => entry.run), humanReviews, validationTasks, taskFiles, storedImages, complianceReviews)
      if (workspaceIdentity.current !== snapshot.id || analysisVersion.current !== version || complianceGateRef.current !== complianceContext || complianceBusy.current) return
      download(content, complianceReviews.length ? 'qling-workspace-backup-v7.json' : storedImages.length ? 'qling-workspace-backup-v6.json' : validationTasks.length ? 'qling-workspace-backup-v5.json' : 'qling-workspace-backup-v4.json')
    } catch (caught) {
      if (workspaceIdentity.current === snapshot.id) setStorageStatus(`完整备份未导出：${caught instanceof Error ? caught.message : '读取或校验失败'}；未遗漏图片或删除数据，可分别下载分析和单张图片备份`)
    } finally { backupBusy.current = false; setBackupInProgress(false) }
  }

  async function restoreBackup(file?: File) {
    if (!file) return
    const revision = saveRevision.current
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('备份不得超过 20 MB')
      const bundle = await readWorkspaceArchiveWithImages(await file.text())
      if (revision !== saveRevision.current) return
      const snapshot = { ...bundle.workspace, id: crypto.randomUUID() }
      const restore = saveQueue.current.catch(() => {}).then(() => workspaceDatabase.restoreArchive(snapshot, bundle.analysisRuns, () => revision === saveRevision.current, bundle.humanReviews, bundle.validationTasks, bundle.taskAttachments, bundle.conceptImages, bundle.complianceReviews))
      saveQueue.current = restore.catch(() => {})
      await restore
      if (revision !== saveRevision.current) return
      applyWorkspace(snapshot)
    } catch (caught) {
      if (revision !== saveRevision.current) return
      setImportError({ summary: '备份恢复未生效，原工作区保持不变', detail: caught instanceof Error ? caught.message : '备份格式错误' })
    }
  }

  async function exportReport() {
    if (historicalRun && (complianceGateRef.current.blocked || complianceBusy.current)) { setComplianceStatus('报告未导出：合规复核尚未读取/保存完成或存在未保存记录'); return }
    const complianceContext = complianceGateRef.current
    if (imageIncomplete) { setReviewStatus('报告未导出：图片操作未完成或尚未保存，请先取消或下载未保存图片备份。'); return }
    const saved = historicalRun
    const version = analysisVersion.current
    if (saved && (!historyLoaded || reviewSaving || failedReview || taskSaving || failedTask)) { setReviewStatus('报告未导出：复核或任务读取/保存未完成，避免导出缺失决定；未保存记录可单独下载'); return }
    const payload = {
      ...buildReportExport(saved?.report ?? report, saved?.input ?? { category: workspace ? '用户商品集合' : selectedCategory.name, sourceLabel, marketScope, dataset: scopedDataset, pricingScenario }),
      competitorSnapshots: saved ? [...new Set(saved.input.dataset.products.map((product) => product.currency))].map((currency) => buildCompetitorSnapshot(saved.input.dataset.products.filter((product) => product.currency === currency))) : competitorSnapshots,
      ...(saved ? { analysisRunId: saved.id, archiveDigest: saved.archiveDigest, archivedAt: saved.createdAt, analysisOutcome: saved.outcome } : {}),
      ...(reviewSummary ? { humanReview: reviewSummary } : {}),
      ...(taskSummary?.records.length ? { validationTasks: taskSummary } : {}),
      ...(complianceSummary?.records.length ? { complianceReview: complianceSummary } : {}),
    }
    try {
      let imageReport: import('../domain/concept-image-report').ConceptImageReport | undefined
      if (saved) {
        const { loadConceptImageReport } = await import('../domain/concept-image-report')
        imageReport = await loadConceptImageReport(saved)
        if (workspaceIdentity.current !== saved.workspaceId || analysisVersion.current !== version || imageIncompleteRef.current || reportSelection.current !== saved.id || complianceGateRef.current !== complianceContext || complianceBusy.current) return
      }
      const output = { ...payload, ...(imageReport?.images.length ? { imageReport } : {}), schemaVersion: reportSchemaVersion(payload.schemaVersion, { humanReview: !!reviewSummary, validationTasks: !!taskSummary?.records.length, imageReport: !!imageReport?.images.length, complianceReview: !!complianceSummary?.records.length }) }
      const content = JSON.stringify(output, null, 2)
      if (new TextEncoder().encode(content).byteLength > 20 * 1024 * 1024) throw new Error('报告超过 20 MiB')
      download(content, `qling-insight-${report.generatedAt.slice(0, 10)}.json`)
    } catch { setReviewStatus('报告未导出：图片校验失败或整包超过 20 MiB；未悄悄遗漏图片，原数据保留。') }
  }

  return {
    onlineEnabled, setOnlineEnabled, revokeOnlineConsent, generateConceptImage,
    exportWorkspace, restoreBackup, exportReport, competitorSnapshots,
    conceptImages, storeReady, setImageState, dropRunningImages, reportSelection, imageIncomplete, setImageIncomplete,
    complianceReviews, complianceLoaded, complianceSaving, failedComplianceReviews, complianceBusy, complianceGate,
    complianceSummary, history, historicalRun, humanReviews, validationTasks, taskFiles, reviewSummary, taskSummary,
    failedReview, failedTask, reviewSaving, failedReviews, taskSaving, failedTasks, workspaceIdentity,
    analysisController, aiStatus, aiConfigured, proxyProvider, providerOrigin, apiBase,
  }
}
