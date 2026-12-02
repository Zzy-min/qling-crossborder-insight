import { useCallback, useEffect, useRef, useState } from 'react'
import { EvidenceContractError, ProxyProvider } from '../providers/provider'
import { buildInsightReport, buildInsightReportFromAnalysis } from '../domain/analysis'
import { AnalysisBatchCache, analyzeBatches, completedBatchDataset, BatchPlanError } from '../domain/analysis-batch'
import type { DatasetBundle, AnalysisStage, BatchRun, InsightReport } from '../domain/types'

export const analysisStages: Array<{ id: AnalysisStage; label: string }> = [
  { id: 'validation', label: '数据校验' },
  { id: 'themes', label: '主题识别' },
  { id: 'binding', label: '证据绑定' },
  { id: 'scoring', label: '机会评分' },
  { id: 'compliance', label: '合规检查' },
  { id: 'report', label: '报告生成' },
]

/**
 * 分析运行器：本地舞台式进度、百炼在线分批分析、取消与版本守卫。
 * 逐行搬自原 App.tsx（analysisVersion / analysisController / stageTimers / batchCache 与 runAiAnalysis），
 * onRecord 写入历史存档，onOpportunity 成功后进入 02 页，onResetRun 清空当前历史选择。
 */
export function useAnalysisRunner({
  fixtureReport, scopedDataset, deduplicatedCount, canAnalyze, onlineScopeSupported, workspace,
  proxyProvider, aiConfigured, onlineEnabled, setAiStatus,
  onRecord, onOpportunity, onResetRun, onClearSelection,
}: {
  fixtureReport: InsightReport
  scopedDataset: DatasetBundle
  deduplicatedCount: number
  canAnalyze: boolean
  onlineScopeSupported: boolean
  workspace: unknown
  proxyProvider: ProxyProvider
  aiConfigured: boolean
  onlineEnabled: boolean
  setAiStatus: (value: 'checking' | 'offline' | 'ready' | 'running' | 'fallback') => void
  onRecord: (report: InsightReport, outcome: 'local' | 'online' | 'offline-fallback') => void
  onOpportunity: () => void
  onResetRun: () => void
  onClearSelection: () => void
}) {
  const [report, setReport] = useState<InsightReport>(fixtureReport)
  const [analysisStage, setAnalysisStage] = useState<AnalysisStage | null>(null)
  const [analysisError, setAnalysisError] = useState('')
  const [batchProgress, setBatchProgress] = useState<BatchRun | null>(null)
  const analysisVersion = useRef(0)
  const analysisController = useRef<AbortController | null>(null)
  const cacheRef = useRef<AnalysisBatchCache | null>(null)
  if (!cacheRef.current) cacheRef.current = new AnalysisBatchCache()
  const batchCache = cacheRef.current
  const stageTimers = useRef<number[]>([])

  const clearStageTimers = useCallback(() => {
    stageTimers.current.forEach(window.clearTimeout)
    stageTimers.current = []
  }, [])

  useEffect(() => () => { clearStageTimers(); analysisController.current?.abort() }, [clearStageTimers])

  useEffect(() => {
    analysisVersion.current += 1
    analysisController.current?.abort()
    setBatchProgress(null)
    clearStageTimers()
    setAnalysisStage(null)
    setReport(fixtureReport)
    setAiStatus(aiConfigured ? 'ready' : 'offline')
    setAnalysisError('')
    onClearSelection()
  }, [fixtureReport, aiConfigured, clearStageTimers])

  /** 本地确定性分析的舞台式进度：纯视觉演示，播完即进入 02 页。 */
  function startLocalAnalysisProgress() {
    if (!canAnalyze) return
    const requestVersion = ++analysisVersion.current
    analysisController.current?.abort()
    setBatchProgress(null)
    const localReport = buildInsightReport(scopedDataset, undefined, { deduplicatedCount })
    onResetRun()
    clearStageTimers()
    analysisStages.forEach((stage, index) => {
      stageTimers.current.push(window.setTimeout(() => setAnalysisStage(stage.id), index * 150))
    })
    stageTimers.current.push(window.setTimeout(() => {
      if (analysisVersion.current !== requestVersion) return
      setAnalysisStage(null)
      setReport(localReport)
      onRecord(localReport, 'local')
      onOpportunity()
    }, analysisStages.length * 150 + 120))
  }

  /** 真实百炼请求的进度：阶段轮播只为提示流程位置，完成/失败由真实请求生命周期驱动。 */
  function startAiProgress() {
    clearStageTimers()
    analysisStages.forEach((stage, index) => {
      stageTimers.current.push(window.setTimeout(() => setAnalysisStage(stage.id), index * 4000))
    })
  }

  async function runAiAnalysis() {
    if (!onlineEnabled || !aiConfigured || !canAnalyze || !onlineScopeSupported) return
    const requestVersion = analysisVersion.current + 1
    analysisVersion.current = requestVersion
    analysisController.current?.abort()
    const controller = new AbortController()
    analysisController.current = controller
    setBatchProgress(null)
    onResetRun()
    setAiStatus('running')
    setAnalysisError('')
    if (!workspace) startAiProgress()
    try {
      if (workspace) {
        await proxyProvider.isConfigured()
        if (analysisVersion.current !== requestVersion) return
        const cacheIdentity = proxyProvider.model && proxyProvider.promptVersion && proxyProvider.providerOrigin ? { model: proxyProvider.model, promptVersion: proxyProvider.promptVersion, providerOrigin: proxyProvider.providerOrigin } : undefined
        const result = await analyzeBatches(scopedDataset, proxyProvider, { signal: controller.signal, cache: batchCache, cacheIdentity, onProgress: (progress) => { if (analysisVersion.current === requestVersion) setBatchProgress(progress) } })
        if (analysisVersion.current !== requestVersion) return
        clearStageTimers()
        setAnalysisStage(null)
        if (result.analysis) {
          const completed = completedBatchDataset(scopedDataset, result.run)
          const enhanced = { ...buildInsightReportFromAnalysis(completed, result.analysis, 'bailian', undefined, { deduplicatedCount }), batchRun: result.run }
          setReport(enhanced)
          onRecord(enhanced, 'online')
          setAiStatus('ready')
          setAnalysisError(result.run.status !== 'completed' ? '在线运行未完整完成：仅展示成功批次，未完成范围保留在批次明细；没有混入本地规则。' : '')
          onOpportunity()
        } else if (result.run.status === 'cancelled') {
          setAiStatus('ready')
          setAnalysisError('已取消：没有成功批次，原报告未改写；已发送的数据无法撤回。')
        } else {
          const fallback = { ...buildInsightReport(scopedDataset, undefined, { deduplicatedCount }), batchRun: result.run }
          setReport(fallback)
          onRecord(fallback, 'offline-fallback')
          setAiStatus('fallback')
          setAnalysisError(result.run.batches.some((batch) => batch.error === 'evidence-contract') ? '模型引用未通过原文锚点校验，已回退本地规则；无效在线结论未保存。' : '全部在线批次失败，当前为明确标识的全范围本地回退；批次失败范围保留在报告。')
        }
        return
      }
      const analysis = await proxyProvider.analyze(scopedDataset, { protocolVersion: 1, signal: controller.signal })
      if (analysisVersion.current !== requestVersion) return
      clearStageTimers()
      setAnalysisStage(null)
      const enhancedReport = buildInsightReportFromAnalysis(scopedDataset, analysis, proxyProvider.mode, undefined, { deduplicatedCount })
      setReport(enhancedReport)
      onRecord(enhancedReport, 'online')
      setAiStatus('ready')
      onOpportunity()
    } catch (caught) {
      if (analysisVersion.current !== requestVersion) return
      clearStageTimers()
      setAnalysisStage(null)
      if (caught instanceof BatchPlanError || controller.signal.aborted) {
        setAiStatus('ready')
        setAnalysisError(caught instanceof BatchPlanError ? caught.message : '已取消在线请求，原报告未改写。')
        return
      }
      const fallbackReport = buildInsightReport(scopedDataset, undefined, { deduplicatedCount })
      setReport(fallbackReport)
      onRecord(fallbackReport, 'offline-fallback')
      setAiStatus('fallback')
      const message = caught instanceof Error ? caught.message : ''
      setAnalysisError(caught instanceof EvidenceContractError ? '模型引用未通过原文锚点校验，已回退本地规则；无效在线结论未保存。' : /timeout|超时/i.test(message) ? '百炼请求超时，已安全回退到本地确定性分析。' : '百炼服务暂不可用，已安全回退到本地确定性分析。')
    } finally { if (analysisController.current === controller) analysisController.current = null }
  }

  /** 撤销在线许可：中止当前运行并清空阶段。 */
  function cancelAiRun() {
    analysisVersion.current += 1
    analysisController.current?.abort()
    setBatchProgress(null)
    clearStageTimers()
    setAnalysisStage(null)
  }

  return {
    report, setReport, analysisStage, setAnalysisStage, analysisError, setAnalysisError, batchProgress, setBatchProgress,
    analysisVersion, analysisController, batchCache, clearStageTimers, startLocalAnalysisProgress, startAiProgress,
    runAiAnalysis, cancelAiRun,
  }
}
