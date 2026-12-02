import { useEffect, useMemo, useRef, useState } from 'react'
import { buildInsightReport } from './domain/analysis'
import type { AnalysisStage, DatasetBundle, EvidenceRef } from './domain/types'
import { currencyForMarket, marketLabel } from './domain/labels'
import { scopeDataset, type MarketScope } from './domain/scope'
import type { CategoryPreset } from './fixtures/categories'
import { buildCompetitorSnapshot } from './domain/market'
import { initialCostSet } from './domain/cost-scenario'
import { productScenarioKey } from './domain/product-pricing'
import { buildReportExport, reportSchemaVersion } from './domain/report-export'
import { WorkspaceUtilityPanel } from './components/WorkspaceUtilityPanel'
import { evidenceBindingNote, provenanceSummary } from './domain/provenance'
import { WorkspaceShell, type WorkspaceStep } from './components/WorkspaceShell'
import { DataPreparation } from './components/DataPreparation'
import { DecisionOverview } from './components/DecisionOverview'
import { EvidenceDrawer, type EvidenceSelection } from './components/EvidenceDrawer'
import { EvidenceWorkspace } from './components/EvidenceWorkspace'
import { lazy, Suspense } from 'react'
import { workspaceDatabase, workspaceBackup, readWorkspaceBackup } from './domain/workspace'
import { BatchRunNotice } from './components/BatchRunNotice'
import { ReportView } from './components/ReportView'
import { CostScenarioPanel } from './components/CostScenarioPanel'
import { emptyTariffDraft } from './domain/tariff-draft'
const TariffFormPanel = lazy(() => import('./components/TariffFormPanel').then(m => ({ default: m.TariffFormPanel })))
import { draftFromInput, draftReadyToEvaluate, loadTariffDraft, saveTariffDraft, tariffDraftFreshness } from './domain/tariff-draft'
import { defaultRestockPolicy, emptySkuSnapshot } from './domain/restock-presets'
const RestockPanel = lazy(() => import('./components/RestockPanel').then(m => ({ default: m.RestockPanel })))
const ApprovalPanel = lazy(() => import('./components/ApprovalPanel').then(m => ({ default: m.ApprovalPanel })))

/**
 * 解读文案端口：走后端代理，key 永远不进浏览器。
 *
 * 模块级常量而不是内联箭头函数——内联会让每次渲染都产生新引用，
 * ApprovalPanel 的 effect 就会无限重跑。
 */
const explainPort: ExplainerPort = async ({ payload, signal }) => {
  const response = await fetch('/api/explain-restock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 只声明期望的提示词版本，不发送内容：提示词是服务端资产，
    // 由客户端提供等于把服务端的付费 key 开放成任意指令执行通道。
    body: JSON.stringify({ promptVersion: RESTOCK_EXPLAINER_PROMPT_VERSION, payload }),
    signal,
  })
  if (!response.ok) throw new Error(`代理返回 ${response.status}`)
  const body = await response.json() as { output?: unknown }
  if (body.output === undefined) throw new Error('代理未返回 output')
  return body.output
}
import { evaluateSkuRestock, type RestockEvaluation, type RestockPolicy } from './domain/restock-engine'
import type { ExplainerPort } from './domain/restock-explain-runner'
import { RESTOCK_EXPLAINER_PROMPT_VERSION } from './domain/restock-explainer'
import { validateAnalysisRun } from './domain/analysis-run'
import { ReportArchiveTools } from './components/ReportArchiveTools'
import { useWorkspaceState } from './hooks/useWorkspaceState'
import { useAnalysisArchive } from './hooks/useAnalysisArchive'
import { useComplianceState } from './hooks/useComplianceState'
import { useAiGateway } from './hooks/useAiGateway'
import { useConceptImages } from './hooks/useConceptImages'
import { useAnalysisRunner } from './hooks/useAnalysisRunner'
import type { ConceptImageState } from './hooks/useConceptImages'

const analysisStages: Array<{ id: AnalysisStage; label: string }> = [
  { id: 'validation', label: '数据校验' },
  { id: 'themes', label: '主题识别' },
  { id: 'binding', label: '证据绑定' },
  { id: 'scoring', label: '机会评分' },
  { id: 'compliance', label: '合规检查' },
  { id: 'report', label: '报告生成' },
]

const conceptImageStorageKey = 'qling-concept-images'

function storeConceptImages(images: Record<string, { imageId?: string }>) {
  const stored = Object.fromEntries(Object.entries(images).flatMap(([conceptId, image]) => (
    image.imageId ? [[conceptId, image.imageId]] : []
  )))
  sessionStorage.setItem(conceptImageStorageKey, JSON.stringify(stored))
}

function evidenceMarket(evidence: EvidenceRef, dataset: DatasetBundle) {
  if (evidence.evidenceType === 'policy') return dataset.policies.find((item) => item.policyId === evidence.recordId)?.market
  const productId = evidence.evidenceType === 'product'
    ? evidence.recordId
    : dataset.reviews.find((item) => item.reviewId === evidence.recordId)?.productId
  return dataset.products.find((item) => item.productId === productId)?.market
}

export function App() {
  // 工作区 / 数据集 / 定价草稿状态机已收敛到 useWorkspaceState。
  const ws = useWorkspaceState()
  const {
    selectedCategory, setSelectedCategory, dataset, setDataset, marketScope, setMarketScope,
    sourceLabel, setSourceLabel, deduplicatedCount, setDeduplicatedCount, importError, setImportError,
    workspace, storageStatus, setStorageStatus, storageReady, setStorageReady, backupInProgress, setBackupInProgress,
    costSets, setCostSets, price, setPrice, landedCost, setLandedCost, platformRate, setPlatformRate, adRate, setAdRate,
    pricingCurrency, setPricingCurrency, fixedLaunchCost, setFixedLaunchCost, pricingProductId, setPricingProductId,
    scopedDataset, pricingProduct, pricingScenario, backupBusy, saveQueue, saveRevision, scenarioHistory,
    lastRealWorkspace, setWorkspace, applyWorkspace, currentSnapshot, importDataset, handleCsvFile,
    resetDemo, selectPricingProduct, selectPricingCurrency,
  } = ws
  const [activeStep, setActiveStep] = useState<WorkspaceStep>('data')
  const [selection, setSelection] = useState<EvidenceSelection | null>(null)
  const workspaceIdentity = useRef<string | null>(null)
  const fixtureReport = useMemo(() => buildInsightReport(scopedDataset, undefined, { deduplicatedCount }), [scopedDataset, deduplicatedCount])

  const [onlineEnabled, setOnlineEnabled] = useState(false)
  const { proxyProvider, apiBase, aiConfigured, aiStatus, setAiStatus, providerOrigin } = useAiGateway()
  // 参考图与"图片未完成"状态已收敛到 useConceptImages。
  const { conceptImages, setConceptImages, forgetConceptImage, imageIncomplete, setImageIncomplete, imageIncompleteRef, reportSelection } = useConceptImages({ fixtureReport, apiBase })
  
  const competitorSnapshots = useMemo(() => {
    const groups = scopedDataset.products.reduce((result, product) => {
      const group = result.get(product.currency) ?? []
      group.push(product)
      result.set(product.currency, group)
      return result
    }, new Map<string, typeof scopedDataset.products>())
    return [...groups.values()].map(buildCompetitorSnapshot)
  }, [scopedDataset.products])

  const pricing = pricingScenario.result
  // 税费估算草稿：只服务参考附注，与成本字段解耦，绝不回写 landedCost / freightDuty。
  const [tariffDraft, setTariffDraft] = useState(() => emptyTariffDraft(pricingProduct && (pricingProduct.market === 'EU' || pricingProduct.market === 'JP' || pricingProduct.market === 'UK') ? pricingProduct.market : 'US'))
  const [tariffOpen, setTariffOpen] = useState(false)
  const [tariffSavedAt, setTariffSavedAt] = useState<string | null>(null)
  const [tariffConfirmation, setTariffConfirmation] = useState<'draft' | 'confirmed'>('draft')
  const [tariffSaveError, setTariffSaveError] = useState<string | null>(null)
  const [restockOpen, setRestockOpen] = useState(false)
  const [restockEvaluation, setRestockEvaluation] = useState<RestockEvaluation | null>(null)
  const [restockError, setRestockError] = useState<string | null>(null)
  const [restockBusy, setRestockBusy] = useState(false)
  const [restockSnapshot, setRestockSnapshot] = useState(() => emptySkuSnapshot('', '', 'US'))
  const [restockPolicy, setRestockPolicy] = useState<RestockPolicy>(defaultRestockPolicy)
  const tariffProductKey = pricingProduct ? `${pricingProduct.productId}:${pricingProduct.market}` : null
  // 只在商品/市场切换时读一次草稿，避免覆盖用户正在输入的内容。
  useEffect(() => {
    if (!pricingProduct) { setTariffSavedAt(null); setTariffConfirmation('draft'); return }
    let cancelled = false
    const market = pricingProduct.market === 'EU' || pricingProduct.market === 'JP' || pricingProduct.market === 'UK' ? pricingProduct.market : 'US'
    void (async () => {
      const record = await loadTariffDraft(workspaceDatabase.settings, pricingProduct.productId, market)
      if (cancelled) return
      if (!record) { setTariffSavedAt(null); setTariffConfirmation('draft'); return }
      setTariffDraft(record.input)
      setTariffSavedAt(record.updatedAt)
      setTariffConfirmation(record.confirmation)
    })()
    return () => { cancelled = true }
  }, [tariffProductKey])

  const tariffFreshnessNote = tariffSavedAt && tariffConfirmation === 'confirmed'
    ? tariffDraftFreshness(draftFromInput(pricingProduct?.productId ?? '', tariffDraft.market, tariffDraft, tariffSavedAt)).note
    : null

  /**
   * 补货评估：使用当前税费草稿（仅当其可计算时），否则明确按「未关联税费」处理。
   * 不自动代入任何默认税率——那会让毛利看起来比实际更好。
   */
  const handleEvaluateRestock = async () => {
    setRestockBusy(true)
    setRestockError(null)
    try {
      const tariffReady = draftReadyToEvaluate(draftFromInput(restockSnapshot.productId || 'unknown', tariffDraft.market, tariffDraft))
      const evaluation = await evaluateSkuRestock(
        restockSnapshot,
        restockPolicy,
        tariffReady ? tariffDraft : null,
      )
      setRestockEvaluation(evaluation)
    } catch (caught) {
      setRestockError(caught instanceof Error ? `补货评估失败：${caught.message}` : '补货评估失败')
    } finally {
      setRestockBusy(false)
    }
  }
  const handleSaveTariffDraft = async (next: typeof tariffDraft) => {
    if (!pricingProduct) return
    try {
      const record = await saveTariffDraft(workspaceDatabase.settings, draftFromInput(pricingProduct.productId, next.market, next))
      setTariffSavedAt(record.updatedAt)
      setTariffSaveError(null)
    } catch (caught) {
      setTariffSaveError(caught instanceof Error ? `草稿保存失败：${caught.message}` : '草稿保存失败')
    }
  }

  const handleConfirmTariffDraft = async (next: typeof tariffDraft) => {
    if (!pricingProduct) return
    if (!draftReadyToEvaluate(draftFromInput(pricingProduct.productId, next.market, next))) {
      setTariffSaveError('填写报关日期后才能标记为已核对。')
      return
    }
    try {
      const record = await saveTariffDraft(workspaceDatabase.settings, { ...draftFromInput(pricingProduct.productId, next.market, next), confirmation: 'confirmed' })
      setTariffSavedAt(record.updatedAt)
      setTariffConfirmation('confirmed')
      setTariffSaveError(null)
    } catch (caught) {
      setTariffSaveError(caught instanceof Error ? `草稿确认失败：${caught.message}` : '草稿确认失败')
    }
  }

  const costSet = pricingProduct ? costSets[productScenarioKey(pricingProduct)] : undefined
  // 历史 / 人工复核 / 验证任务三套存档已收敛到 useAnalysisArchive。
  const {
    history, setHistory, historyStatus, setHistoryStatus, historyLoaded, setHistoryLoaded, historicalRun, setHistoricalRun, humanReviews, setHumanReviews,
    reviewStatus, setReviewStatus, reviewSaving, failedReviews, validationTasks, taskFiles,
    taskStatus, setTaskStatus, taskSaving, failedTasks, setValidationTasks, setTaskFiles, reviewSummary, taskSummary,
    failedReview, failedTask, persistReview, saveReview, backupFailedReview, persistTask,
    backupFailedTask, recordAnalysis, persistRun, downloadRun,
  } = useAnalysisArchive({
    // 必须传 scopedDataset（已按市场过滤），不是原始 dataset：存档快照记录的是本次分析的数据范围，
    // 传原始数据会让 createAnalysisRun 的严格校验失败，导致历史永远存不进去。
    workspaceId: workspace?.id ?? null, sourceLabel, marketScope, dataset: scopedDataset, pricingScenario, costSet,
  })
  reportSelection.current = historicalRun?.id ?? null

  // 合规复核状态已收敛到 useComplianceState。
  const {
    complianceReviews, setComplianceReviews, complianceStatus, setComplianceStatus, complianceLoaded, setComplianceLoaded,
    complianceSaving, failedComplianceReviews, complianceBusy, complianceGate, complianceGateRef,
    complianceSummary, failedComplianceReview, persistCompliance, backupFailedCompliance,
  } = useComplianceState({ workspaceId: workspace?.id ?? null, historicalRun })

  useEffect(() => {
    let active = true
    workspaceIdentity.current = workspace?.id ?? null
    setHistory([])
    setHumanReviews([])
    setValidationTasks([])
    setTaskFiles([])
    setComplianceReviews([]); setComplianceLoaded(false); setComplianceStatus('正在读取合规复核…')
    setTaskStatus('正在读取验证任务…')
    setReviewStatus('正在读取复核记录…')
    setHistoryLoaded(false)
    setHistoricalRun(null)
    if (!workspace) { setHistoryStatus(''); return }
    setHistoryStatus('正在读取本机分析历史…')
    void workspaceDatabase.listAnalysisRuns(workspace.id).then(async (runs) => {
      const reviews = await workspaceDatabase.listHumanReviews(workspace.id, runs)
      const tasks = await workspaceDatabase.listValidationTasks(workspace.id, runs)
      const compliance = await workspaceDatabase.listComplianceReviews(workspace.id, runs)
      if (!active) return
      setHistory((current) => [...current, ...runs.filter((run) => !current.some((entry) => entry.run.id === run.id)).map((run) => ({ run, status: 'saved' as const }))])
      setHistoryStatus('分析历史已读取；当前报告仍按当前规则重建')
      setHistoryLoaded(true)
      setHumanReviews((current) => [...reviews, ...current.filter((record) => !reviews.some((existing) => existing.id === record.id))])
      setReviewStatus('复核记录已读取；只有成功保存的决定参与确认统计')
      setValidationTasks(tasks.tasks)
      setTaskFiles(tasks.attachments)
      setTaskStatus('验证任务已读取；状态为用户记录，未经独立核验')
      setComplianceReviews(compliance); setComplianceLoaded(true); setComplianceStatus('合规复核已读取；仅已保存记录参与统计')
    }).catch(() => { if (active) { setHistoryStatus('历史或复核读取失败；未删除已有存档，请勿清除浏览器数据'); setComplianceStatus('合规复核未就绪；完整备份与历史报告导出已阻止') } })
    return () => { active = false }
  }, [workspace?.id])

  complianceGateRef.current = complianceGate










  
  const canAnalyze = scopedDataset.products.length > 0 && scopedDataset.reviews.length > 0
  const onlineScopeSupported = !!workspace || (scopedDataset.reviews.length <= 1000 && new Blob([JSON.stringify(scopedDataset)]).size < 900_000)

  // 分析运行（本地舞台进度 + 百炼分批 + 取消/版本守卫）已收敛到 useAnalysisRunner。
  const runner = useAnalysisRunner({
    fixtureReport, scopedDataset, deduplicatedCount, canAnalyze, onlineScopeSupported, workspace,
    proxyProvider, aiConfigured, onlineEnabled, setAiStatus,
    onRecord: recordAnalysis,
    onOpportunity: () => setActiveStep('opportunity'),
    onResetRun: () => setHistoricalRun(null),
    onClearSelection: () => setSelection(null),
  })
  const {
    report, analysisStage, setAnalysisStage, analysisError,
    batchProgress, setBatchProgress, analysisVersion, analysisController, clearStageTimers,
    startLocalAnalysisProgress, runAiAnalysis,
  } = runner

  // 报告换代或 AI 状态变化时收回在线许可：绝不在用户未重新同意的情况下发送数据。
  useEffect(() => {
    setOnlineEnabled(false)
  }, [fixtureReport, aiConfigured])


  useEffect(() => {
    let active = true
    void workspaceDatabase.restore().then((snapshot) => {
      if (!active) return
      if (snapshot) applyWorkspace(snapshot)
      setStorageStatus(snapshot ? '已从本机恢复；报告按当前本地规则重新计算' : '演示模式；真实工作区独立保存')
    }).catch(() => {
      if (active) setStorageStatus('未保存：本地存储不可用，导入后请导出 JSON 备份')
    }).finally(() => { if (active) setStorageReady(true) })
    return () => { active = false }
  }, [])


  useEffect(() => {
    if (!workspace || !storageReady) return
    const snapshot = currentSnapshot()!
    const revision = ++saveRevision.current
    setStorageStatus('未保存：等待本地保存…')
    const timer = window.setTimeout(() => {
      saveQueue.current = saveQueue.current.catch(() => {}).then(async () => {
        if (revision !== saveRevision.current) return
        try {
          await workspaceDatabase.save(snapshot)
          if (revision === saveRevision.current) setStorageStatus('已保存到本机；不会上传或包含 API 密钥')
        } catch {
          if (revision === saveRevision.current) setStorageStatus('未保存：存储失败或额度不足，请导出 JSON 备份；内存数据仍可使用')
        }
      })
    }, 350)
    return () => window.clearTimeout(timer)
  }, [workspace, storageReady, dataset, deduplicatedCount, marketScope, pricingScenario, costSets])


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
      const { workspaceArchiveBackupWithImages } = await import('./domain/workspace-images')
      const images = await workspaceDatabase.listConceptImages(snapshot.id)
      const content = await workspaceArchiveBackupWithImages(snapshot, history.map(entry => entry.run), humanReviews, validationTasks, taskFiles, images, complianceReviews)
      if (workspaceIdentity.current !== snapshot.id || analysisVersion.current !== version || complianceGateRef.current !== complianceContext || complianceBusy.current) return
      const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = complianceReviews.length ? 'qling-workspace-backup-v7.json' : images.length ? 'qling-workspace-backup-v6.json' : validationTasks.length ? 'qling-workspace-backup-v5.json' : 'qling-workspace-backup-v4.json'
      link.click()
      URL.revokeObjectURL(url)
    } catch (caught) {
      if (workspaceIdentity.current === snapshot.id) setStorageStatus(`完整备份未导出：${caught instanceof Error ? caught.message : '读取或校验失败'}；未遗漏图片或删除数据，可分别下载分析和单张图片备份`)
    } finally { backupBusy.current = false; setBackupInProgress(false) }
  }

  async function restoreBackup(file?: File) {
    if (!file) return
    const revision = saveRevision.current
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('备份不得超过 20 MB')
      const { readWorkspaceArchiveWithImages } = await import('./domain/workspace-images')
      const archive = await readWorkspaceArchiveWithImages(await file.text())
      if (revision !== saveRevision.current) return
      const snapshot = { ...archive.workspace, id: crypto.randomUUID() }
      const restore = saveQueue.current.catch(() => {}).then(() => workspaceDatabase.restoreArchive(snapshot, archive.analysisRuns, () => revision === saveRevision.current, archive.humanReviews, archive.validationTasks, archive.taskAttachments, archive.conceptImages, archive.complianceReviews))
      saveQueue.current = restore.catch(() => {})
      await restore
      if (revision !== saveRevision.current) return
      applyWorkspace(snapshot)
      // 恢复备份等于换了一份工作区输入：回到数据准备页重新核对，
      // 否则用户会停留在旧报告页，看到的仍是恢复前的分析结论。
      setActiveStep('data')
    } catch (caught) {
      if (revision !== saveRevision.current) return
      setImportError({ summary: '备份恢复未生效，原工作区保持不变', detail: caught instanceof Error ? caught.message : '备份格式错误' })
    }
  }

  function handleSelectCategory(cat: CategoryPreset) {
    if (!storageReady) return
    const realSnapshot = currentSnapshot()
    if (realSnapshot) lastRealWorkspace.current = realSnapshot
    saveRevision.current += 1
    setWorkspace(null)
    setPricingProductId(null)
    scenarioHistory.current = {}
    setPlatformRate(0.15)
    setAdRate(0.12)
    setStorageStatus('演示模式；已保存的真实工作区未删除')
    saveQueue.current = saveQueue.current.catch(() => {}).then(async () => {
      if (realSnapshot) await workspaceDatabase.save(realSnapshot)
      await workspaceDatabase.useDemo()
    }).catch(() => setStorageStatus('未保存：切换前草稿保存失败；可恢复本次真实工作区并导出备份，重启可能恢复旧内容'))
    setSelectedCategory(cat)
    setDataset(cat.dataset)
    setSourceLabel(cat.id === 'usb-c-chargers' ? '内置演示样例' : cat.name)
    setPrice(cat.defaultPrice)
    setLandedCost(cat.defaultLandedCost)
    setPricingCurrency('USD')
    setFixedLaunchCost(2500)
    setDeduplicatedCount(0)
    setImportError(null)
    setMarketScope(cat.id === 'usb-c-chargers' ? 'BOTH' : 'ALL')
  }





  function handleMarketScope(scope: MarketScope) {
    if (!storageReady) return
    if (workspace) {
      const eligible = scopeDataset(dataset, scope).products
      const target = eligible.find((product) => product.productId === pricingProductId) ?? eligible[0]
      if (!target) return
      if (target.productId !== pricingProductId) selectPricingProduct(target)
      setMarketScope(scope)
      return
    }
    setMarketScope(scope)
    const currency = scope === 'EU' || scope === 'JP' || scope === 'UK' ? currencyForMarket(scope) : 'USD'
    if (currency !== pricingCurrency || workspace) selectPricingCurrency(currency, dataset, scope)
  }

  async function generateConceptImage(conceptId: string) {
    const concept = report.visualConcepts?.find((item) => item.id === conceptId)
    if (!concept || workspace || !aiConfigured || !onlineEnabled || concept.citableReviewIds.length === 0) return
    const version = analysisVersion.current
    setConceptImages((current: Record<string, ConceptImageState>) => ({ ...current, [conceptId]: { status: 'running' } }))
    try {
      const result = await proxyProvider.generateConceptImage({ prompt: concept.imagePrompt, reviewIds: concept.citableReviewIds })
      if (analysisVersion.current !== version) return
      setConceptImages((current: Record<string, ConceptImageState>) => {
        const next = { ...current, [conceptId]: { status: 'ready' as const, url: result.imageUrl, imageId: result.imageId } }
        storeConceptImages(next)
        return next
      })
    } catch {
      if (analysisVersion.current !== version) return
      setConceptImages((current: Record<string, ConceptImageState>) => ({ ...current, [conceptId]: { status: 'error', message: '参考图生成失败，文字概念仍可使用。' } }))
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
      ...buildReportExport(saved?.report ?? report, saved?.input ?? { category: workspace ? '用户商品集合' : selectedCategory.name, sourceLabel, marketScope, dataset: scopedDataset, pricingScenario, ...(costSet ? { costSet } : {}) }),
      competitorSnapshots: saved ? [...new Set(saved.input.dataset.products.map((product) => product.currency))].map((currency) => buildCompetitorSnapshot(saved.input.dataset.products.filter((product) => product.currency === currency))) : competitorSnapshots,
      ...(saved ? { analysisRunId: saved.id, archiveDigest: saved.archiveDigest, archivedAt: saved.createdAt, analysisOutcome: saved.outcome } : {}),
      ...(reviewSummary ? { humanReview: reviewSummary } : {}),
      ...(taskSummary?.records.length ? { validationTasks: taskSummary } : {}),
      ...(complianceSummary?.records.length ? { complianceReview: complianceSummary } : {}),
    }
    try {
    let imageReport: import('./domain/concept-image-report').ConceptImageReport | undefined
    if (saved) {
      const { loadConceptImageReport } = await import('./domain/concept-image-report')
      imageReport = await loadConceptImageReport(saved)
      if (workspaceIdentity.current !== saved.workspaceId || analysisVersion.current !== version || imageIncompleteRef.current || reportSelection.current !== saved.id || complianceGateRef.current !== complianceContext || complianceBusy.current) return
    }
    const output = { ...payload, ...(imageReport?.images.length ? { imageReport } : {}), schemaVersion: reportSchemaVersion(payload.schemaVersion, { humanReview: !!reviewSummary, validationTasks: !!taskSummary?.records.length, imageReport: !!imageReport?.images.length, complianceReview: !!complianceSummary?.records.length }) }
    const content = JSON.stringify(output, null, 2)
    if (new TextEncoder().encode(content).byteLength > 20 * 1024 * 1024) throw new Error('报告超过 20 MiB')
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `qling-insight-${report.generatedAt.slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    } catch { setReviewStatus('报告未导出：图片校验失败或整包超过 20 MiB；未悄悄遗漏图片，原数据保留。') }
  }

  function openTheme(index: number) {
    const theme = report.themes[index]
    if (!theme) return
    setSelection({
      title: theme.label,
      kind: '评论痛点',
      confidence: theme.evidenceLevel === 'quote-anchored/2' ? '原文锚点结构通过 · 语义待人工复核' : theme.evidence.length ? '旧版 ID 引用绑定 · 语义待人工复核' : '证据不足',
      explanation: `${theme.mentions} 条关键证据指向该体验问题。`,
      evidence: theme.evidence.map((item) => ({ ...item, excerpt: `${item.excerpt} · 市场 ${evidenceMarket(item, scopedDataset) ?? '未知'}` })),
    })
  }

  function openRisk(index: number) {
    const risk = report.complianceRisks[index]
    if (!risk) return
    setSelection({
      title: risk.label,
      kind: `${marketLabel(risk.market)}合规预警`,
      confidence: '已绑定政策资料 · 来源身份和适用性需人工复核',
      explanation: '系统只提示适用范围与措辞风险，不自动作出法律判断。',
      evidence: risk.evidence,
    })
  }

  function openMarketEvidence() {
    setSelection({
      title: '竞品价格带与市场验证',
      kind: '商品快照',
      confidence: scopedDataset.products.length ? '有商品快照支持 · 需补充实时验证' : '证据不足',
      explanation: '当前快照用于确定价格带和竞争位置，不代表实时市场，也不预测销量。',
      evidence: scopedDataset.products.map((product) => ({
        recordId: product.productId,
        evidenceType: 'product',
        capturedAt: product.capturedAt,
        sourceUrl: product.sourceUrl,
        excerpt: `${product.brand} · ${product.title} · ${product.currency} ${product.price} · 评分 ${product.rating ?? '未知'} · 平台评论总数 ${product.reviewCount ?? '未知'}`,
      })),
    })
  }

  function openScore(index: number) {
    const item = report.scoreContributions[index]
    if (!item) return
    const evidence = item.key === 'painIntensity' || item.key === 'improvementSpace'
      ? report.themes.flatMap((theme) => theme.evidence)
      : item.key === 'compliancePenalty' ? report.complianceRisks.flatMap((risk) => risk.evidence) : []
    setSelection({
      title: item.label,
      kind: '评分解释',
      confidence: evidence.length ? '确定性计算 · 有关联证据' : '确定性计算 · 间接数据',
      explanation: `原始分 ${item.rawScore}，${item.direction === 'subtract' ? '扣减' : '增加'}权重 ${Math.round(item.weight * 100)}%，加权贡献 ${item.weightedContribution}。输入：${item.detail}。模型不能直接修改该分项。`,
      evidence,
    })
  }

  const providerLabel = report.providerMode === 'bailian' ? '百炼增强' : aiStatus === 'fallback' ? '本地回退' : '本地规则'

  // Determine market control options based on dataset markets
  const marketOptions = useMemo(() => {
    const markets = new Set(dataset.products.map((p) => p.market))
    const order: MarketScope[] = workspace || markets.has('JP') || markets.has('UK')
      ? ['ALL', 'US', 'EU', 'JP', 'UK']
      : ['US', 'EU', 'BOTH']
    return order
      .filter((value) => value === 'ALL' || value === 'BOTH' || markets.has(value))
      .map((value) => [value, marketLabel(value)] as const)
  }, [dataset.products, workspace])

  return (
    <WorkspaceShell
      activeStep={activeStep}
      onStepChange={setActiveStep}
      sourceLabel={sourceLabel}
      marketScope={marketScope}
      providerLabel={providerLabel}
      report={report}
    >
      <div className="surface-toolbar no-print">
        <div className="market-control" role="group" aria-label="目标市场">
          <span>目标市场</span>
          {marketOptions.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={marketScope === value}
              onClick={() => handleMarketScope(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="ai-control">
          <span className={`ai-state ${aiStatus}`}>
            {aiStatus === 'checking'
              ? '检测代理…'
              : aiStatus === 'running'
                ? '百炼分析中'
                : aiStatus === 'ready'
                  ? '百炼可用'
                  : aiStatus === 'fallback'
                    ? '已回退本地规则'
                    : '离线可用'}
          </span>
          <button
            type="button"
            disabled={!aiConfigured || !onlineEnabled || aiStatus === 'running' || !canAnalyze || !onlineScopeSupported}
            onClick={() => void runAiAnalysis()}
          >
            {aiStatus === 'running' ? '分析中…' : '运行百炼增强'}
          </button>
          {aiStatus === 'running' && <button type="button" onClick={() => analysisController.current?.abort()}>取消在线分析</button>}
        </div>
      </div>

      <WorkspaceUtilityPanel storageStatus={storageStatus} onlineEnabled={onlineEnabled} source={workspace ? '用户提供 · 未独立核验' : '演示 / 来源待核验'}>
      <section className="analysis-notice no-print" aria-label="本地工作区保存">
        {!/未保存|失败|未导出|未就绪/.test(storageStatus) && <p role="status">{storageStatus}</p>}
        <div className="source-actions">
          <button type="button" disabled={!workspace || backupInProgress} onClick={() => void exportWorkspace()}>导出工作区 JSON 备份</button>
          <label>恢复工作区备份<input aria-label="恢复工作区备份" type="file" accept=".json,application/json" disabled={!storageReady} onChange={(event) => void restoreBackup(event.target.files?.[0])} /></label>
          <button type="button" disabled={!storageReady} onClick={() => {
            if (lastRealWorkspace.current) { applyWorkspace(lastRealWorkspace.current); return }
            void workspaceDatabase.workspaces.orderBy('updatedAt').last().then((snapshot) => {
            if (snapshot) applyWorkspace(readWorkspaceBackup(workspaceBackup(snapshot)))
            else setStorageStatus('本机没有保存的真实工作区')
          }).catch(() => setStorageStatus('未保存：本地工作区读取失败，当前数据未修改'))
          }}>恢复最近真实工作区</button>
        </div>
        <p>导入数据、逐商品成本草稿、分析存档与验证任务保存在本机；已保存图片纳入完整工作区备份，映射模板单独备份。任务与实验性参考图绑定已保存的历史报告；生图需分别确认在线处理和本次历史资料发送，提供商兼容性及图像语义尚待验证。刷新后的当前报告按当前规则重建，历史记录保留原报告。</p>
        {workspace?.legacyDraft && <p>旧 v1 范围成本保留在备份的 legacyDraft 中，未自动归给任何商品；新商品成本需单独填写。</p>}
        {workspace && <p>在线分析按商品/市场串行分批，每批最多 50 条并受上下文预算限制；可取消，部分失败不混入本地结论。超长单条资料在发送前明确拒绝，不截断。</p>}
        {!onlineScopeSupported && <p>演示范围超出旧版在线接口预算，仍可本地分析，不截断上传。</p>}
      </section>

      <section className="analysis-notice no-print" aria-label="在线数据发送许可">
        <label>
          <input type="checkbox" checked={onlineEnabled} disabled={!aiConfigured} onChange={(event) => {
            setOnlineEnabled(event.target.checked)
            if (!event.target.checked) {
              analysisVersion.current += 1
              analysisController.current?.abort()
              setBatchProgress(null)
              clearStageTimers()
              setAnalysisStage(null)
              setAiStatus(aiConfigured ? 'ready' : 'offline')
              setConceptImages((current: Record<string, ConceptImageState>) => Object.fromEntries(Object.entries(current).filter(([, image]) => image.status !== 'running')))
            }
          }} />
          同意本次在线处理（分析或参考图生成）
        </label>
        <p>默认仅本地处理。启用后，点击分析会发送当前范围的商品、评论全文与政策；点击出图会发送概念提示词和评论 ID。经代理 {apiBase} 转发至 {providerOrigin}。不发送密钥到浏览器；健康检查不包含数据。数据或市场切换后需重新同意。取消同意仅阻止后续调用，已发送数据无法撤回。</p>
      </section>
      <div className="analysis-notice" aria-label="数据来源与证据边界">
        <p>{provenanceSummary(report.provenance)}</p>
        <p>{evidenceBindingNote}</p>
      </div>
      </WorkspaceUtilityPanel>
      {workspace && (complianceSaving || Object.values(failedComplianceReviews).some(record => record.workspaceId === workspace.id) || (!complianceLoaded && historyStatus.includes('失败'))) && <p role="alert" className="analysis-notice">{complianceStatus}；请在历史合规工具中处理，未就绪时不导出完整备份与历史报告。</p>}

      {analysisStage && (() => {
        const stageLabel = analysisStages.find((item) => item.id === analysisStage)?.label
        const aiRunning = aiStatus === 'running'
        return (
          <div className="analysis-progress" role="status" aria-live="polite">
            <div>
              <strong>{aiRunning ? '真实模型推理中' : '正在构建证据化报告'}</strong>
              <span>{aiRunning ? `${stageLabel} · 通常需 10–60 秒，完成后自动进入市场机会` : stageLabel}</span>
            </div>
            <ol>
              {analysisStages.map((stage) => (
                <li
                  key={stage.id}
                  className={
                    analysisStages.findIndex((item) => item.id === stage.id) <=
                    analysisStages.findIndex((item) => item.id === analysisStage)
                      ? 'complete'
                      : ''
                  }
                >
                  <i />
                  {stage.label}
                </li>
              ))}
            </ol>
          </div>
        )
      })()}

      {analysisError && (
        <div className="analysis-notice" role="alert">
          <p>{analysisError}</p>
          {aiStatus === 'fallback' && aiConfigured && onlineEnabled && canAnalyze && (
            <button type="button" onClick={() => void runAiAnalysis()}>重试百炼分析</button>
          )}
        </div>
      )}
      {imageIncomplete && <p role="alert" className="analysis-notice">概念图片操作未完成或尚未保存；完整导出已阻止，请在历史图片工具中取消、重试保存或下载单张备份。</p>}
      {batchProgress && <div className="no-print"><BatchRunNotice run={batchProgress} offline={aiStatus === 'fallback'} /></div>}
      {/* 导入/备份恢复失败必须全局可见：导出与恢复按钮在报告页也有，
          只把提示挂在数据准备页会让用户在其它页恢复失败后看不到原因。 */}
      {importError && activeStep !== 'data' && (
        <div role="alert" className="analysis-notice no-print">
          <strong>{importError.summary}</strong>
          {importError.detail && <span>：{importError.detail}</span>}
        </div>
      )}
      {activeStep === 'data' && (
        <DataPreparation
          quality={report.dataQuality}
          sourceLabel={sourceLabel}
          error={importError}
          canAnalyze={canAnalyze}
          selectedCategoryId={workspace ? undefined : selectedCategory.id}
          onSelectCategory={handleSelectCategory}
          onFile={(file) => void handleCsvFile(file)}
          onReset={resetDemo}
          onAnalyze={startLocalAnalysisProgress}
          onDatasetImport={importDataset}
          importDisabled={!storageReady}
        />
      )}

      {activeStep === 'opportunity' && (
        <DecisionOverview
          report={report}
          snapshots={competitorSnapshots}
          price={price}
          landedCost={landedCost}
          pricing={pricing}
          fixedLaunchCost={fixedLaunchCost}
          onLaunchCost={(value) => setFixedLaunchCost(value === null ? null : Math.max(0, value))}
          platformRate={platformRate}
          adRate={adRate}
          onPlatformRate={(value) => setPlatformRate(value === null ? null : Math.max(0, Math.min(1, value)))}
          onAdRate={(value) => setAdRate(value === null ? null : Math.max(0, Math.min(1, value)))}
          realWorkspace={!!workspace}
          pricingProductId={pricingProductId}
          onPricingProduct={(productId) => {
            const product = scopedDataset.products.find((candidate) => candidate.productId === productId)
            if (product) selectPricingProduct(product)
          }}
          pricingCurrency={pricingCurrency}
          onPricingCurrency={selectPricingCurrency}
          onPrice={(value) => setPrice(Math.max(0.01, value || 0.01))}
          onCost={(value) => setLandedCost(value === null ? null : Math.max(0, value))}
          onOpenTheme={openTheme}
          onOpenScore={openScore}
          onOpenRisk={openRisk}
          conceptImages={conceptImages}
          onGenerateImage={(conceptId) => void generateConceptImage(conceptId)}
          onImageError={forgetConceptImage}
          imageGenerationEnabled={!workspace && aiConfigured && onlineEnabled && aiStatus !== 'running'}
        />
      )}

      {activeStep === 'evidence' && (
        <EvidenceWorkspace
          report={report}
          onOpenTheme={openTheme}
          onOpenMarket={openMarketEvidence}
          onOpenRisk={openRisk}
        />
      )}

      {activeStep === 'report' && (
        <ReportView
          report={historicalRun?.report ?? report}
          sourceLabel={historicalRun?.input.sourceLabel ?? sourceLabel}
          categoryName={historicalRun?.input.category ?? (workspace ? '用户商品集合' : selectedCategory.name)}
          marketScope={historicalRun?.input.marketScope ?? marketScope}
          onExport={() => exportReport()}
          onPrint={() => window.print()}
          onBack={() => setActiveStep('data')}
          conceptImages={historicalRun ? {} : conceptImages}
          pricingScenario={historicalRun?.input.pricingScenario ?? pricingScenario}
          costSet={historicalRun ? historicalRun.input.costSet : costSet}
          dataset={historicalRun?.input.dataset ?? scopedDataset}
          archive={historicalRun ? { id: historicalRun.id, digest: historicalRun.archiveDigest, savedAt: historicalRun.createdAt } : undefined}
          analysisRun={historicalRun ?? undefined}
          humanReview={reviewSummary}
          validationTasks={taskSummary}
          tools={<ReportArchiveTools
            workspaceId={workspace?.id}
            history={history}
            historyStatus={historyStatus}
            historyLoaded={historyLoaded}
            historicalRun={historicalRun}
            complianceSummary={complianceSummary}
            complianceSaving={complianceSaving}
            complianceLoaded={complianceLoaded}
            failedComplianceReview={failedComplianceReview}
            complianceStatus={complianceStatus}
            reviewSummary={reviewSummary}
            reviewSaving={reviewSaving}
            reviewStatus={reviewStatus}
            failedReview={failedReview}
            taskSummary={taskSummary}
            taskFiles={taskFiles}
            taskSaving={taskSaving}
            taskStatus={taskStatus}
            failedTask={failedTask}
            workspaceIdentityCurrent={workspaceIdentity.current}
            proxyProvider={proxyProvider}
            aiConfigured={aiConfigured}
            onlineEnabled={onlineEnabled}
            aiStatus={aiStatus}
            providerOrigin={providerOrigin}
            onOpenRun={(run) => { setHistoricalRun(validateAnalysisRun(run)); setSelection(null) }}
            onRetryRun={(run) => void persistRun(run)}
            onBackupRun={downloadRun}
            onCurrent={() => setHistoricalRun(null)}
            onSaveCompliance={(record) => { if (!failedComplianceReview) void persistCompliance(record) }}
            onRetryCompliance={(record) => { if (failedComplianceReview) void persistCompliance(record) }}
            onBackupCompliance={backupFailedCompliance}
            onSaveReview={saveReview}
            onRetryReview={(record) => { if (failedReview) void persistReview(record) }}
            onBackupReview={backupFailedReview}
            onSaveTask={(task, files) => { if (workspaceIdentity.current === task.workspaceId && !failedTask) void persistTask(task, files) }}
            onRetryTask={(record, files) => { if (failedTask) void persistTask(record, files) }}
            onBackupTask={backupFailedTask}
            onImageIncompleteChange={setImageIncomplete}
          />}
          complianceReview={complianceSummary}
          reviewIncomplete={imageIncomplete || (!!historicalRun && (!historyLoaded || reviewSaving || !!failedReview || taskSaving || !!failedTask || complianceGate.blocked))}
        />
      )}



      {activeStep === 'opportunity' && pricingProduct && (
        <details className="advanced-section" open={tariffOpen} onToggle={(event) => setTariffOpen((event.target as HTMLDetailsElement).open)}>
          <summary>关税与进口税估算 <small>所有费率默认未知 · 仅作参考附注，不写入成本字段{tariffFreshnessNote ? ` · ${tariffFreshnessNote}` : ''}</small></summary>
          <TariffFormPanel
            key={`tariff-${pricingProduct.productId}-${pricingProduct.market}`}
            value={tariffDraft}
            onChange={setTariffDraft}
            onSave={handleSaveTariffDraft}
            savedAt={tariffSavedAt}
            confirmation={tariffConfirmation}
            onConfirm={handleConfirmTariffDraft}
            saveError={tariffSaveError}
          />
        </details>
      )}

      {activeStep === 'opportunity' && (
        <details className="advanced-section">
          <summary>审批演练 <small>人在环上 · 本地演练不下单 · 幂等与审计链可见</small></summary>
          <Suspense fallback={<p>审批面板加载中…</p>}>
            <ApprovalPanel
              evaluation={restockEvaluation}
              explainPort={aiConfigured ? explainPort : undefined}
              /*
               * 策略必须传下去。
               *
               * ApprovalPanel 靠它生成提议里的 guard —— 服务端执行前的
               * 确定性红线校验依据。不传的话界面照样能演练，
               * 但生成的提议到了服务端会被一律拒绝：没有红线就没有执行。
               */
              policy={restockPolicy}
              /* 演练场景还没接真实店铺，用本地占位键，执行侧不会认。 */
              platform="ebay"
              shopKey={restockSnapshot.productId || 'local-shop'}
            />
          </Suspense>
        </details>
      )}
      {activeStep === 'opportunity' && pricingProduct && (
        <details className="advanced-section">
          <summary>高级成本模型 · 三情景与敏感性 <small>{pricingProduct.productId} · {costSet ? '基线 / 改良 / 压力草稿已配置，缺项仍未知' : '尚未配置'} · 敏感性{costSet?.sensitivity ? '已启用' : '未启用'}</small></summary>
          <CostScenarioPanel
            key={productScenarioKey(pricingProduct)}
            value={costSet ?? initialCostSet({ productId: pricingProduct.productId, market: pricingProduct.market, currency: pricingProduct.currency })}
            onChange={(value) => setCostSets((previous) => ({ ...previous, [productScenarioKey(pricingProduct)]: value }))}
          />
        </details>
      )}

      {activeStep === 'opportunity' && (
        <details className="advanced-section" open={restockOpen} onToggle={(event) => setRestockOpen((event.target as HTMLDetailsElement).open)}>
          <summary>补货评估 <small>确定性公式 · 熔断优先于建议 · 结果不是采购指令</small></summary>
          <RestockPanel
            evaluation={restockEvaluation}
            evaluating={restockBusy}
            error={restockError}
            snapshot={restockSnapshot}
            onSnapshot={setRestockSnapshot}
            policy={restockPolicy}
            onPolicy={setRestockPolicy}
            onEvaluate={() => void handleEvaluateRestock()}
            tariffInput={draftReadyToEvaluate(draftFromInput(restockSnapshot.productId || 'unknown', tariffDraft.market, tariffDraft)) ? tariffDraft : null}
          />
        </details>
      )}


      <EvidenceDrawer selection={selection} onClose={() => setSelection(null)} />
    </WorkspaceShell>
  )
}
