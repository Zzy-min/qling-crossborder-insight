import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CsvValidationError, parseReviewCsvDetailed } from '../domain/csv'
import { currencyForMarket } from '../domain/labels'
import { buildPricingScenario, pricingSeed } from '../domain/market'
import { initialProductPricing, pricingForProduct, productScenarioKey } from '../domain/product-pricing'
import { scopeDataset, type MarketScope } from '../domain/scope'
import type { PricingAssumptions } from '../domain/market'
import type { DatasetBundle } from '../domain/types'
import { readWorkspaceBackup, workspaceBackup, workspaceDatabase } from '../domain/workspace'
import type { WorkspaceSnapshotV3 as WorkspaceSnapshot } from '../domain/workspace'
import { CATEGORY_PRESETS, type CategoryPreset } from '../fixtures/categories'
import { sampleDataset } from '../fixtures/usbCChargers'
import type { DatasetImportResult } from '../components/DatasetImport'
import type { CostSet } from '../domain/cost-scenario'

export interface ImportErrorDetail { summary: string; detail: string }

/**
 * 工作区 / 数据集 / 定价草稿的状态机，逐行搬自原 App.tsx：
 * 恢复与写时保存、演示类别切换、CSV 导入、市场切换与定价初值、快照与备份恢复。
 * 文案、校验先后、保存版本号（saveRevision）与串行队列语义保持不变。
 */
export function useWorkspaceState() {
  const [state, setState] = useState(() => ({
    selectedCategory: CATEGORY_PRESETS[0] as CategoryPreset,
    dataset: sampleDataset as DatasetBundle,
    marketScope: 'BOTH' as MarketScope,
    sourceLabel: '内置演示样例',
    deduplicatedCount: 0,
    importError: null as ImportErrorDetail | null,
    workspace: null as WorkspaceSnapshot | null,
    storageStatus: '正在恢复本地工作区…',
    storageReady: false,
    backupInProgress: false,
    costSets: {} as Record<string, CostSet>,
    price: 39.99,
    landedCost: 18 as number | null,
    platformRate: 0.15 as number | null,
    adRate: 0.12 as number | null,
    pricingCurrency: 'USD' as 'USD' | 'EUR' | 'JPY' | 'GBP',
    fixedLaunchCost: 2500 as number | null,
    pricingProductId: null as string | null,
  }))
  const patch = useCallback((next: Partial<typeof state>) => setState((current) => ({ ...current, ...next })), [])
  const { selectedCategory, dataset, marketScope, sourceLabel, deduplicatedCount, importError, workspace, storageStatus, storageReady, backupInProgress, costSets, price, landedCost, platformRate, adRate, pricingCurrency, fixedLaunchCost, pricingProductId } = state

  // 与原 App.tsx 的 useState setter 同名同签名，便于逐行替换而不改调用点。
  const setSelectedCategory = (value: CategoryPreset) => patch({ selectedCategory: value })
  const setDataset = (value: DatasetBundle) => patch({ dataset: value })
  const setMarketScope = (value: MarketScope) => patch({ marketScope: value })
  const setSourceLabel = (value: string) => patch({ sourceLabel: value })
  const setDeduplicatedCount = (value: number) => patch({ deduplicatedCount: value })
  const setImportError = (value: ImportErrorDetail | null) => patch({ importError: value })
  const setWorkspaceValue = (value: WorkspaceSnapshot | null) => patch({ workspace: value })
  const setStorageStatus = (value: string) => patch({ storageStatus: value })
  const setStorageReady = (value: boolean) => patch({ storageReady: value })
  const setBackupInProgress = (value: boolean) => patch({ backupInProgress: value })
  const setCostSets = (value: Record<string, CostSet> | ((previous: Record<string, CostSet>) => Record<string, CostSet>)) => patch({ costSets: typeof value === 'function' ? value(costSets) : value })
  const setPrice = (value: number) => patch({ price: value })
  const setLandedCost = (value: number | null) => patch({ landedCost: value })
  const setPlatformRate = (value: number | null) => patch({ platformRate: value })
  const setAdRate = (value: number | null) => patch({ adRate: value })
  const setPricingCurrency = (value: 'USD' | 'EUR' | 'JPY' | 'GBP') => patch({ pricingCurrency: value })
  const setFixedLaunchCost = (value: number | null) => patch({ fixedLaunchCost: value })
  const setPricingProductId = (value: string | null) => patch({ pricingProductId: value })

  const backupBusy = useRef(false)
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  const saveRevision = useRef(0)
  const scenarioHistory = useRef<Record<string, PricingAssumptions>>({})
  const lastRealWorkspace = useRef<WorkspaceSnapshot | null>(null)
  const bridge = useRef<{ currentAnalysisVersion: () => number; goToStep: (step: string) => void }>({ currentAnalysisVersion: () => 0, goToStep: () => {} })
  const setBridge = useCallback((next: typeof bridge.current) => { bridge.current = next }, [])

  const scopedDataset = useMemo(() => scopeDataset(dataset, marketScope), [dataset, marketScope])
  const pricingProduct = workspace ? dataset.products.find((product) => product.productId === pricingProductId) : undefined
  const pricingScenario = useMemo(() => buildPricingScenario({ currency: pricingCurrency, price, landedCost, platformRate, adRate, fixedLaunchCost },
    pricingProduct ? { productId: pricingProduct.productId, market: pricingProduct.market, currency: pricingProduct.currency } : undefined),
  [pricingCurrency, price, landedCost, platformRate, adRate, fixedLaunchCost, pricingProduct])

  const applyWorkspace = useCallback((snapshot: WorkspaceSnapshot) => {
    saveRevision.current += 1
    scenarioHistory.current = { ...snapshot.productScenarios }
    patch({ workspace: snapshot, dataset: snapshot.dataset, sourceLabel: `用户工作区 · ${snapshot.name}`, deduplicatedCount: snapshot.deduplicatedCount,
      marketScope: snapshot.marketScope, costSets: snapshot.costSets ?? {}, pricingProductId: snapshot.pricingProductId, price: snapshot.pricing.price,
      landedCost: snapshot.pricing.landedCost, platformRate: snapshot.pricing.platformRate, adRate: snapshot.pricing.adRate,
      pricingCurrency: snapshot.pricing.currency, fixedLaunchCost: snapshot.pricing.fixedLaunchCost, importError: null })
    bridge.current.goToStep('data')
  }, [patch])

  // 挂载时恢复本机工作区；没有保存则保持演示数据集（与原 App 相同的一次性恢复）。
  useEffect(() => {
    let active = true
    void workspaceDatabase.restore().then((snapshot) => {
      if (!active) return
      if (snapshot) applyWorkspace(snapshot)
      patch({ storageStatus: snapshot ? '已从本机恢复；报告按当前本地规则重新计算' : '演示模式；真实工作区独立保存' })
    }).catch(() => { if (active) patch({ storageStatus: '未保存：本地存储不可用，导入后请导出 JSON 备份' }) })
      .finally(() => { if (active) patch({ storageReady: true }) })
    return () => { active = false }
  }, [applyWorkspace, patch])

  const currentSnapshot = useCallback((): WorkspaceSnapshot | null => {
    if (!workspace || !pricingProduct) return null
    return { ...workspace, updatedAt: new Date().toISOString(), dataset, deduplicatedCount, marketScope, pricing: pricingScenario.assumptions,
      pricingProductId: pricingProduct.productId,
      productScenarios: { ...scenarioHistory.current, [productScenarioKey(pricingProduct)]: pricingScenario.assumptions }, ...(Object.keys(costSets).length ? { costSets } : {}) }
  }, [workspace, pricingProduct, dataset, deduplicatedCount, marketScope, pricingScenario, costSets])

  // 写时保存：改动后 350ms 落库，排队串行；版本号变化即放弃过期写入。
  useEffect(() => {
    if (!workspace || !storageReady) return
    const snapshot = currentSnapshot()
    if (!snapshot) return
    const revision = ++saveRevision.current
    patch({ storageStatus: '未保存：等待本地保存…' })
    const timer = window.setTimeout(() => {
      saveQueue.current = saveQueue.current.catch(() => {}).then(async () => {
        if (revision !== saveRevision.current) return
        try {
          await workspaceDatabase.save(snapshot)
          if (revision === saveRevision.current) patch({ storageStatus: '已保存到本机；不会上传或包含 API 密钥' })
        } catch {
          if (revision === saveRevision.current) patch({ storageStatus: '未保存：存储失败或额度不足，请导出 JSON 备份；内存数据仍可使用' })
        }
      })
    }, 350)
    return () => window.clearTimeout(timer)
  }, [workspace, storageReady, currentSnapshot, patch])

  const importDataset = useCallback((result: DatasetImportResult) => {
    const product = result.dataset.products[0]
    applyWorkspace({ version: 3, id: crypto.randomUUID(), name: result.name, updatedAt: new Date().toISOString(), dataset: result.dataset,
      deduplicatedCount: result.deduplicatedCount, productMapping: result.productMapping, reviewMapping: result.reviewMapping, marketScope: 'ALL',
      pricing: initialProductPricing(product), scenarios: {}, pricingProductId: product.productId, productScenarios: {} })
  }, [applyWorkspace])

  async function handleCsvFile(file?: File) {
    if (!file || !storageReady) return
    const version = bridge.current.currentAnalysisVersion()
    try {
      const parsed = parseReviewCsvDetailed(await file.text(), new Set(dataset.products.map((product) => product.productId)))
      if (version !== bridge.current.currentAnalysisVersion()) return
      patch({ dataset: { ...dataset, reviews: parsed.reviews, provenance: { products: dataset.provenance?.products ?? 'unknown', reviews: 'user-provided', policies: dataset.provenance?.policies ?? 'unknown' } },
        deduplicatedCount: parsed.deduplicatedCount, sourceLabel: `本地 CSV · ${file.name}`, importError: null })
    } catch (caught) {
      if (version !== bridge.current.currentAnalysisVersion()) return
      const message = caught instanceof Error ? caught.message : 'CSV 解析失败'
      patch({ importError: { summary: caught instanceof CsvValidationError ? `第 ${caught.row} 行的 ${caught.field} 未通过校验` : '文件未通过数据门禁', detail: message } })
    }
  }

  function selectPricingProduct(product: { productId: string; market: string; currency: string; price: number }) {
    if (pricingProduct) scenarioHistory.current[productScenarioKey(pricingProduct)] = pricingScenario.assumptions
    const draft = pricingForProduct(product as never, scenarioHistory.current)
    patch({ pricingProductId: product.productId, pricingCurrency: draft.currency, price: draft.price, landedCost: draft.landedCost,
      fixedLaunchCost: draft.fixedLaunchCost, platformRate: draft.platformRate, adRate: draft.adRate })
  }

  function selectPricingCurrency(currency: 'USD' | 'EUR' | 'JPY' | 'GBP', source = dataset, scope = marketScope) {
    if (workspace) return
    if (currency === 'USD') {
      patch({ pricingCurrency: currency, price: selectedCategory.defaultPrice, landedCost: selectedCategory.defaultLandedCost, fixedLaunchCost: 2500 })
      return
    }
    const seed = pricingSeed(scopeDataset(source, scope).products, currency)
    patch({ pricingCurrency: currency, fixedLaunchCost: null, ...(seed ? { price: seed.price, landedCost: seed.landedCost } : {}) })
  }

  function handleMarketScope(scope: MarketScope) {
    if (!storageReady) return
    if (workspace) {
      const eligible = scopeDataset(dataset, scope).products
      const target = eligible.find((product) => product.productId === pricingProductId) ?? eligible[0]
      if (!target) return
      if (target.productId !== pricingProductId) selectPricingProduct(target)
      patch({ marketScope: scope })
      return
    }
    patch({ marketScope: scope })
    const currency = scope === 'EU' || scope === 'JP' || scope === 'UK' ? currencyForMarket(scope) : 'USD'
    if (currency !== pricingCurrency || workspace) selectPricingCurrency(currency, dataset, scope)
  }

  function handleSelectCategory(cat: CategoryPreset) {
    if (!storageReady) return
    const realSnapshot = currentSnapshot()
    if (realSnapshot) lastRealWorkspace.current = realSnapshot
    saveRevision.current += 1
    scenarioHistory.current = {}
    patch({ workspace: null, pricingProductId: null, platformRate: 0.15, adRate: 0.12, storageStatus: '演示模式；已保存的真实工作区未删除',
      selectedCategory: cat, dataset: cat.dataset, sourceLabel: cat.id === 'usb-c-chargers' ? '内置演示样例' : cat.name,
      price: cat.defaultPrice, landedCost: cat.defaultLandedCost, pricingCurrency: 'USD', fixedLaunchCost: 2500, deduplicatedCount: 0, importError: null,
      marketScope: cat.id === 'usb-c-chargers' ? 'BOTH' : 'ALL' })
    saveQueue.current = saveQueue.current.catch(() => {}).then(async () => {
      if (realSnapshot) await workspaceDatabase.save(realSnapshot)
      await workspaceDatabase.useDemo()
    }).catch(() => patch({ storageStatus: '未保存：切换前草稿保存失败；可恢复本次真实工作区并导出备份，重启可能恢复旧内容' }))
  }

  function resetDemo() {
    handleSelectCategory(CATEGORY_PRESETS[0])
  }

  async function restoreLatestRealWorkspace() {
    if (lastRealWorkspace.current) { applyWorkspace(lastRealWorkspace.current); return }
    await workspaceDatabase.workspaces.orderBy('updatedAt').last().then((snapshot) => {
      if (snapshot) applyWorkspace(readWorkspaceBackup(workspaceBackup(snapshot)))
      else patch({ storageStatus: '本机没有保存的真实工作区' })
    }).catch(() => patch({ storageStatus: '未保存：本地工作区读取失败，当前数据未修改' }))
  }

  return {
    selectedCategory, setSelectedCategory, dataset, setDataset, marketScope, setMarketScope, sourceLabel, setSourceLabel,
    deduplicatedCount, setDeduplicatedCount, importError, setImportError, workspace, storageStatus, setStorageStatus, storageReady, setStorageReady,
    setBackupInProgress, price, setPrice, landedCost, setLandedCost, platformRate, setPlatformRate, adRate, setAdRate,
    pricingCurrency, setPricingCurrency, fixedLaunchCost, setFixedLaunchCost, pricingProductId, setPricingProductId,
    backupInProgress, costSets, setCostSets,
    scopedDataset, pricingProduct, pricingScenario, backupBusy, saveQueue, saveRevision, scenarioHistory, lastRealWorkspace, patch,
    setWorkspace: (value: WorkspaceSnapshot | null) => setWorkspaceValue(value),
    applyWorkspace, currentSnapshot, importDataset, handleCsvFile, resetDemo, selectPricingProduct, selectPricingCurrency,
    handleMarketScope, handleSelectCategory, restoreLatestRealWorkspace, setBridge,
  }
}
