import { Suspense, lazy } from 'react'
import type { ComplianceReview, ComplianceSummary } from '../domain/compliance-review'
import type { HumanReview, ReviewSummary } from '../domain/human-review'
import type { TaskAttachment, ValidationTask, ValidationSummary } from '../domain/validation-task'
import type { AnalysisRun } from '../domain/analysis-run'
import type { QuoteAnchor, ReviewSentiment } from '../domain/types'
import type { HistoryEntry } from './AnalysisHistory'
import type { ProxyProvider } from '../providers/provider'
import { AnalysisHistory } from './AnalysisHistory'
import { AnalysisComparisonPanel } from './AnalysisComparisonPanel'
import { ComplianceReviewPanel } from './ComplianceReviewPanel'
import { ReviewPanel } from './ReviewPanel'
import { ValidationTaskPanel } from './ValidationTaskPanel'

const SavedConceptImages = lazy(() => import('./SavedConceptImages').then(module => ({ default: module.SavedConceptImages })))

/**
 * 报告存档工具区：历史记录、合规复核、语义复核、验证任务与已保存概念图。
 * 整块从 App.tsx 原样搬出——JSX 结构与条件、提示文案、aria 角色逐一保持原样。
 */
export function ReportArchiveTools(props: {
  workspaceId: string | null | undefined
  history: HistoryEntry[]
  historyStatus: string
  historyLoaded: boolean
  historicalRun: AnalysisRun | null
  complianceSummary?: ComplianceSummary
  complianceSaving: boolean
  complianceLoaded: boolean
  failedComplianceReview?: ComplianceReview
  complianceStatus: string
  reviewSummary?: ReviewSummary
  reviewSaving: boolean
  reviewStatus: string
  failedReview?: HumanReview
  taskSummary?: ValidationSummary
  taskFiles: TaskAttachment[]
  taskSaving: boolean
  taskStatus: string
  failedTask?: { record: ValidationTask; files: TaskAttachment[] }
  workspaceIdentityCurrent: string | null
  proxyProvider: ProxyProvider
  aiConfigured: boolean
  onlineEnabled: boolean
  aiStatus: string
  providerOrigin: string
  onOpenRun: (run: AnalysisRun) => void
  onRetryRun: (run: AnalysisRun) => void
  onBackupRun: (run: AnalysisRun) => void
  onCurrent: () => void
  onSaveCompliance: (record: ComplianceReview) => void
  onRetryCompliance: (record: ComplianceReview) => void
  onBackupCompliance: () => void
  onSaveReview: (themeId: string, anchor: QuoteAnchor, decision: HumanReview['decision'], sentiment: ReviewSentiment | null, reason: string) => void
  onRetryReview: (record: HumanReview) => void
  onBackupReview: () => void
  onSaveTask: (task: ValidationTask, files: TaskAttachment[]) => void
  onRetryTask: (record: ValidationTask, files: TaskAttachment[]) => void
  onBackupTask: () => void
  onImageIncompleteChange: (value: boolean) => void
}) {
  const {
    workspaceId, history, historyStatus, historyLoaded, historicalRun,
    complianceSummary, complianceSaving, complianceLoaded, failedComplianceReview, complianceStatus,
    reviewSummary, reviewSaving, reviewStatus, failedReview,
    taskSummary, taskFiles, taskSaving, taskStatus, failedTask,
    aiConfigured, onlineEnabled, aiStatus,
  } = props
  const workspace = workspaceId ? { id: workspaceId } : null
  return (
    <>
      {workspace && <>
        <AnalysisHistory entries={history} status={historyStatus} selectedId={historicalRun?.id} onOpen={(run) => { props.onOpenRun(run) }} onRetry={props.onRetryRun} onBackup={props.onBackupRun} onCurrent={props.onCurrent} />
        <details className="advanced-section no-print"><summary>比较两个历史版本（高级）</summary><AnalysisComparisonPanel key={`comparison-${workspace.id}`} entries={history} disabled={!historyLoaded} /></details>
        {historicalRun && <div className="analysis-notice" role="status">正在查看历史快照：{historicalRun.report.generatedAt}。原文、成本和版本来自当时输入，不覆盖当前草稿。存档指纹 {historicalRun.archiveDigest.slice(0, 16)}</div>}
        {historicalRun && complianceSummary && history.some(entry => entry.run.id === historicalRun.id && entry.status === 'saved') && <details className="advanced-section no-print" open key={`compliance-${historicalRun.id}`}><summary>合规复核 · 人工适用性记录</summary><ComplianceReviewPanel run={historicalRun} summary={complianceSummary} disabled={complianceSaving || !complianceLoaded} failed={!!failedComplianceReview} status={complianceStatus} onSave={record => { if (!props.failedComplianceReview) props.onSaveCompliance(record) }} onRetry={() => { if (failedComplianceReview) props.onRetryCompliance(failedComplianceReview) }} onBackup={props.onBackupCompliance} /></details>}
        {historicalRun && reviewSummary && <details className="advanced-section no-print"><summary>评论语义人工复核（高级）</summary><ReviewPanel key={historicalRun.id} run={historicalRun} summary={reviewSummary} disabled={reviewSaving || !historyLoaded || !history.some((entry) => entry.run.id === historicalRun.id && entry.status === 'saved')} status={reviewStatus} failed={!!failedReview} onSave={props.onSaveReview} onRetry={() => { if (props.failedReview) props.onRetryReview(props.failedReview) }} onBackup={props.onBackupReview} /></details>}
        {historicalRun && taskSummary && <details className="advanced-section no-print"><summary>验证任务（高级）</summary><ValidationTaskPanel key={`tasks-${historicalRun.id}`} run={historicalRun} summary={taskSummary} files={taskFiles} busy={taskSaving || !historyLoaded || !history.some(entry => entry.run.id === historicalRun.id && entry.status === 'saved')} failed={!!failedTask} status={taskStatus} onSave={(task, files) => { if (props.workspaceIdentityCurrent === task.workspaceId && !props.failedTask) props.onSaveTask(task, files ?? []) }} onRetry={() => { if (props.failedTask) props.onRetryTask(props.failedTask.record, props.failedTask.files ?? []) }} onBackup={props.onBackupTask} /></details>}
        {historicalRun && <details className="advanced-section no-print"><summary>已保存概念图（实验性）</summary><Suspense fallback={<p role="status">正在加载本机图片工具</p>}><SavedConceptImages key={historicalRun.id} run={historicalRun} provider={props.proxyProvider} enabled={aiConfigured && onlineEnabled && aiStatus !== 'running' && history.some(entry => entry.run.id === historicalRun.id && entry.status === 'saved')} destination={props.providerOrigin} onIncompleteChange={props.onImageIncompleteChange} /></Suspense></details>}
        {!historicalRun && <p className="analysis-notice">分析形成结果后自动存档一次。点击已保存记录的“查看历史报告”开始复核；当前预测报告不套用其他运行的人工决定。</p>}
        {!!workspace && (!complianceLoaded || complianceSaving || !!failedComplianceReview) && <p role="alert" className="analysis-notice">{complianceStatus}；合规未就绪时不导出完整历史报告。</p>}
        {(reviewSaving || failedReview) && <p role="alert" className="analysis-notice">{reviewStatus}</p>}
        {(taskSaving || failedTask) && <p role="alert" className="analysis-notice">{taskStatus}</p>}
      </>}
    </>
  )
}
