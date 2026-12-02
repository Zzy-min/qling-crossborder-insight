import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { validateAnalysisRun, analysisRunBackup, createAnalysisRun } from '../domain/analysis-run'
import type { AnalysisRun } from '../domain/analysis-run'
import { buildReviewSummary, createHumanReview } from '../domain/human-review'
import type { HumanReview, ReviewSummary } from '../domain/human-review'
import { buildValidationTaskSummary } from '../domain/validation-task'
import type { TaskAttachment as TaskAttachmentRecord, ValidationTask as ValidationTaskRecord, ValidationSummary } from '../domain/validation-task'
import type { DatasetBundle, InsightReport, QuoteAnchor, ReviewSentiment } from '../domain/types'
import type { PricingScenario } from '../domain/market'
import type { CostSet } from '../domain/cost-scenario'
import type { HistoryEntry } from '../components/AnalysisHistory'
import { workspaceDatabase } from '../domain/workspace'

function downloadText(content: string, filename: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * 分析历史 + 人工复核 + 验证任务（原 App.tsx 三套 state/effect/保存逻辑逐行搬移）。
 * 三者在原实现由同一个 workspace.id effect 串行读取、共用 workspaceIdentity 与 historyLoaded 守卫，
 * 因此保留在同一 Hook，避免拆分改变读取顺序或守卫语义。
 */
export function useAnalysisArchive({
  workspaceId, sourceLabel, marketScope, dataset, pricingScenario, costSet,
}: {
  workspaceId: string | null
  sourceLabel: string
  marketScope: string
  dataset: DatasetBundle
  pricingScenario: PricingScenario
  costSet?: CostSet
}) {
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [historyStatus, setHistoryStatus] = useState('')
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [historicalRun, setHistoricalRun] = useState<AnalysisRun | null>(null)
  const [humanReviews, setHumanReviews] = useState<HumanReview[]>([])
  const [reviewStatus, setReviewStatus] = useState('')
  const [reviewSaving, setReviewSaving] = useState(false)
  const [failedReviews, setFailedReviews] = useState<Record<string, HumanReview>>({})
  const reviewBusy = useRef(false)
  const [validationTasks, setValidationTasks] = useState<ValidationTaskRecord[]>([])
  const [taskFiles, setTaskFiles] = useState<TaskAttachmentRecord[]>([])
  const [taskStatus, setTaskStatus] = useState('')
  const [taskSaving, setTaskSaving] = useState(false)
  const taskBusy = useRef(false)
  const [failedTasks, setFailedTasks] = useState<Record<string, { record: ValidationTaskRecord; files: TaskAttachmentRecord[] }>>({})
  const workspaceIdentity = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    workspaceIdentity.current = workspaceId
    setHistory([])
    setHumanReviews([])
    setValidationTasks([])
    setTaskFiles([])
    setTaskStatus('正在读取验证任务…')
    setReviewStatus('正在读取复核记录…')
    setHistoryLoaded(false)
    setHistoricalRun(null)
    if (!workspaceId) { setHistoryStatus(''); return }
    setHistoryStatus('正在读取本机分析历史…')
    void workspaceDatabase.listAnalysisRuns(workspaceId).then(async (runs) => {
      const reviews = await workspaceDatabase.listHumanReviews(workspaceId, runs)
      const tasks = await workspaceDatabase.listValidationTasks(workspaceId, runs)
      if (!active) return
      setHistory((current) => [...current, ...runs.filter((run) => !current.some((entry) => entry.run.id === run.id)).map((run) => ({ run, status: 'saved' as const }))])
      setHistoryStatus('分析历史已读取；当前报告仍按当前规则重建')
      setHistoryLoaded(true)
      setHumanReviews((current) => [...reviews, ...current.filter((record) => !reviews.some((existing) => existing.id === record.id))])
      setReviewStatus('复核记录已读取；只有成功保存的决定参与确认统计')
      setValidationTasks(tasks.tasks)
      setTaskFiles(tasks.attachments)
      setTaskStatus('验证任务已读取；状态为用户记录，未经独立核验')
    }).catch(() => { if (active) setHistoryStatus('历史或复核读取失败；未删除已有存档，请勿清除浏览器数据') })
    return () => { active = false }
  }, [workspaceId])

  const selectedReviews = useMemo(() => historicalRun ? humanReviews.filter((record) => record.runId === historicalRun.id) : [], [historicalRun, humanReviews])
  const reviewSummary: ReviewSummary | undefined = useMemo(() => historicalRun ? buildReviewSummary(historicalRun, selectedReviews) : undefined, [historicalRun, selectedReviews])
  const failedReview = historicalRun ? failedReviews[historicalRun.id] : undefined
  const selectedTasks = useMemo(() => historicalRun ? validationTasks.filter(task => task.runId === historicalRun.id) : [], [historicalRun, validationTasks])
  const taskSummary: ValidationSummary | undefined = useMemo(() => historicalRun ? buildValidationTaskSummary(historicalRun, selectedTasks) : undefined, [historicalRun, selectedTasks])
  const failedTask = historicalRun ? failedTasks[historicalRun.id] : undefined

  async function persistReview(record: HumanReview) {
    if (reviewBusy.current) return
    reviewBusy.current = true
    setReviewSaving(true)
    setReviewStatus('保存中，尚未确认；原预测保持不变')
    try {
      await workspaceDatabase.saveHumanReview(record)
      setFailedReviews((current) => { const next = { ...current }; delete next[record.runId]; return next })
      if (workspaceIdentity.current !== record.workspaceId) return
      setHumanReviews((current) => [...current.filter((existing) => existing.id !== record.id), record])
      setReviewStatus('复核已保存到本机；确认统计已更新，原预测与评分未改写')
    } catch {
      setFailedReviews((current) => ({ ...current, [record.runId]: record }))
      if (workspaceIdentity.current === record.workspaceId) setReviewStatus('复核未保存：存储失败或修订冲突。尚未计入确认统计；可重试或下载备份，冲突需刷新后重试。')
    } finally { reviewBusy.current = false; setReviewSaving(false) }
  }

  function saveReview(themeId: string, anchor: QuoteAnchor, decision: HumanReview['decision'], sentiment: ReviewSentiment | null, reason: string) {
    if (!historicalRun || !historyLoaded || reviewBusy.current || failedReview || !history.some((entry) => entry.run.id === historicalRun.id && entry.status === 'saved')) return
    try {
      const revision = Math.max(0, ...selectedReviews.map((record: HumanReview) => record.revision)) + 1
      void persistReview(createHumanReview(historicalRun, themeId, anchor, decision, sentiment, reason, revision))
    } catch { setReviewStatus('复核未保存：理由或引用格式不正确，原预测未改动') }
  }

  function backupFailedReview() {
    if (!failedReview || !historicalRun) return
    downloadText(JSON.stringify({ schemaVersion: 'qling-unsaved-review/1', saved: false, analysisRun: historicalRun, record: failedReview }, null, 2), 'qling-unsaved-review.json')
  }

  async function persistTask(record: ValidationTaskRecord, files: TaskAttachmentRecord[] = []) {
    if (taskBusy.current) return
    taskBusy.current = true; setTaskSaving(true); setTaskStatus('任务保存中，尚未更新已保存状态')
    try {
      await workspaceDatabase.saveValidationTask(record, files)
      setFailedTasks(current => { const next = { ...current }; delete next[record.runId]; return next })
      if (workspaceIdentity.current !== record.workspaceId) return
      setValidationTasks(current => [...current.filter(saved => saved.id !== record.id), record])
      setTaskFiles(current => [...current, ...files.filter(file => !current.some(saved => saved.id === file.id))])
      setTaskStatus('验证任务已保存到本机；原分析、假设及成本快照未改写')
    } catch {
      setFailedTasks(current => ({ ...current, [record.runId]: { record, files } }))
      if (workspaceIdentity.current === record.workspaceId) setTaskStatus('任务未保存：存储失败、额度不足或修订冲突；已保存状态未改变。可重试或下载未保存备份，冲突需刷新核对。')
    } finally { taskBusy.current = false; setTaskSaving(false) }
  }

  function backupFailedTask() {
    if (!failedTask || !historicalRun) return
    downloadText(JSON.stringify({ schemaVersion: 'qling-unsaved-task/1', saved: false, analysisRun: historicalRun, previousRecords: selectedTasks, previousFiles: taskFiles.filter(file => file.taskId === failedTask.record.taskId), ...failedTask }, null, 2), 'qling-unsaved-task.json')
  }

  async function persistRun(run: AnalysisRun) {
    if (workspaceIdentity.current === run.workspaceId) setHistory((entries) => entries.map((entry) => entry.run.id === run.id ? { ...entry, status: 'saving' } : entry))
    try {
      await workspaceDatabase.saveAnalysisRun(run)
      if (workspaceIdentity.current !== run.workspaceId) return
      setHistory((entries) => entries.map((entry) => entry.run.id === run.id ? { ...entry, status: 'saved' } : entry))
      setHistoryStatus('分析存档已保存到本机')
    } catch {
      if (workspaceIdentity.current !== run.workspaceId) return
      setHistory((entries) => entries.map((entry) => entry.run.id === run.id ? { ...entry, status: 'error' } : entry))
      setHistoryStatus('历史未保存：存储失败或额度不足，内存报告可单独下载备份')
    }
  }

  function recordAnalysis(savedReport: InsightReport, outcome: AnalysisRun['outcome']) {
    if (!workspaceId) return
    try {
      const run = createAnalysisRun(workspaceId, savedReport, { category: '用户商品集合', sourceLabel, marketScope, dataset, pricingScenario, ...(costSet ? { costSet } : {}) }, outcome)
      setHistory((entries) => [{ run, status: 'saving' }, ...entries])
      void persistRun(run)
    } catch { setHistoryStatus('历史未保存：当前输入或报告未通过存档校验，当前报告仍可查看') }
  }

  function downloadRun(run: AnalysisRun) {
    downloadText(analysisRunBackup(run), `qling-analysis-${run.id}.json`)
  }

  const openRun = useCallback((run: AnalysisRun) => setHistoricalRun(validateAnalysisRun(run)), [])

  return {
    history, setHistory, historyStatus, setHistoryStatus, historyLoaded, setHistoryLoaded, historicalRun, setHistoricalRun, humanReviews, setHumanReviews, reviewStatus, setReviewStatus, reviewSaving, reviewBusy,
    failedReviews, validationTasks, setValidationTasks, taskFiles, setTaskFiles, taskStatus, setTaskStatus, taskSaving, taskBusy, failedTasks, workspaceIdentity,
    selectedReviews, reviewSummary, failedReview, selectedTasks, taskSummary, failedTask,
    persistReview, saveReview, backupFailedReview, persistTask, backupFailedTask, persistRun, recordAnalysis, downloadRun, openRun,
  }
}
