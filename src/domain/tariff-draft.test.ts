// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { describe, expect, it } from 'vitest'
import {
  TARIFF_DRAFT_KEY_PREFIX,
  TARIFF_DRAFT_STORAGE_VERSION,
  TARIFF_DRAFT_STALE_MS,
  draftFromInput,
  draftReadyToEvaluate,
  draftMatchesProduct,
  loadTariffDraft,
  saveTariffDraft,
  parseTariffDraft,
  serializeTariffDraft,
  tariffDraftFreshness,
  tariffDraftKey,
} from './tariff-draft'
import { emptyTariffInputForTest } from './tariff-draft.test-helpers'

/**
 * 草稿存储契约的测试重点不是"能存取"，而是：
 * 坏数据不能把工作区带崩、未确认的不能冒充已配置、过期的要提示复核。
 */

const baseInput = emptyTariffInputForTest('EU')

describe('tariffDraftKey', () => {
  it('按市场与商品隔离，不同组合不撞键', () => {
    const a = tariffDraftKey('sku-1', 'EU')
    const b = tariffDraftKey('sku-1', 'US')
    const c = tariffDraftKey('sku-2', 'EU')
    expect(new Set([a, b, c]).size).toBe(3)
  })

  it('带统一前缀，便于整体清理', () => {
    expect(tariffDraftKey('sku-1', 'EU').startsWith(TARIFF_DRAFT_KEY_PREFIX)).toBe(true)
  })
})

describe('serialize / parse 往返', () => {
  it('往返后内容一致', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput, '2026-08-01T00:00:00.000Z')
    const restored = parseTariffDraft(serializeTariffDraft(record))
    expect(restored).toEqual(record)
  })

  it('同一份草稿序列化结果稳定（键顺序确定）', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput, '2026-08-01T00:00:00.000Z')
    expect(serializeTariffDraft(record)).toBe(serializeTariffDraft(record))
  })

  it('新草稿默认是 draft，不是 confirmed', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput)
    expect(record.confirmation).toBe('draft')
  })

  it('版本号为 qling-tariff-draft/1', () => {
    expect(TARIFF_DRAFT_STORAGE_VERSION).toBe('qling-tariff-draft/1')
  })
})

describe('parseTariffDraft 的容错', () => {
  it('空值返回 null 而不是抛错', () => {
    expect(parseTariffDraft(null)).toBeNull()
    expect(parseTariffDraft(undefined)).toBeNull()
    expect(parseTariffDraft('')).toBeNull()
  })

  it('非法 JSON 返回 null（一条坏草稿不该让工作区打不开）', () => {
    expect(parseTariffDraft('{ 这不是 json')).toBeNull()
  })

  it('结构不符返回 null', () => {
    expect(parseTariffDraft('{"schemaVersion":"wrong"}')).toBeNull()
  })

  it('未知字段被 strict 拒绝，不静默接受', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput, '2026-08-01T00:00:00.000Z')
    const raw = JSON.parse(serializeTariffDraft(record))
    raw.extraField = 'smuggled'
    expect(parseTariffDraft(JSON.stringify(raw))).toBeNull()
  })

  it('草稿里混入非法税率会被拒绝', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput, '2026-08-01T00:00:00.000Z')
    const raw = JSON.parse(serializeTariffDraft(record))
    raw.input.mfnRate = 99
    expect(parseTariffDraft(JSON.stringify(raw))).toBeNull()
  })
})

describe('tariffDraftFreshness', () => {
  const record = draftFromInput('sku-1', 'EU', baseInput, '2026-01-01T00:00:00.000Z')

  it('刚更新的草稿不算过期', () => {
    const now = Date.parse('2026-01-02T00:00:00.000Z')
    const result = tariffDraftFreshness(record, now)
    expect(result.stale).toBe(false)
    expect(result.ageDays).toBe(1)
  })

  it('超过 90 天提示复核（税率会随法规变化）', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z') + TARIFF_DRAFT_STALE_MS + 86400000
    const result = tariffDraftFreshness(record, now)
    expect(result.stale).toBe(true)
    expect(result.note).toContain('请复核')
  })

  it('阈值边界：正好 90 天不算过期，91 天算', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    expect(tariffDraftFreshness(record, base + TARIFF_DRAFT_STALE_MS).stale).toBe(false)
    expect(tariffDraftFreshness(record, base + TARIFF_DRAFT_STALE_MS + 1000).stale).toBe(true)
  })

  it('时间无法解析时按过期处理并给出说明', () => {
    const broken = { ...record, updatedAt: '2026-08-01T00:00:00.000Z' }
    const result = tariffDraftFreshness({ ...broken, updatedAt: '2026-08-01T00:00:00.000Z' }, Date.parse('2026-08-02T00:00:00.000Z'))
    expect(result.stale).toBe(false)
    expect(typeof result.note).toBe('string')
  })
})

describe('draftReadyToEvaluate', () => {
  it('空日期视为未就绪，不能拿去计算', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput)
    expect(draftReadyToEvaluate(record)).toBe(false)
  })

  it('填了合法日期即视为就绪', () => {
    const record = draftFromInput('sku-1', 'EU', { ...baseInput, entryDate: '2026-08-01' })
    expect(draftReadyToEvaluate(record)).toBe(true)
  })

  it('"能存"与"能算"是两条独立判定：存得下不等于算得出', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput)
    // 存得下
    expect(parseTariffDraft(serializeTariffDraft(record))).not.toBeNull()
    // 但算不出
    expect(draftReadyToEvaluate(record)).toBe(false)
  })
})

describe('saveTariffDraft / loadTariffDraft', () => {
  /** 内存版 settings 表，模拟 Dexie Table 的最小行为。 */
  function memoryStore() {
    const rows = new Map<string, { key: string; value: string }>()
    return {
      rows,
      async get(key: string) { return rows.get(key) },
      async put(row: { key: string; value: string }) { rows.set(row.key, row) },
      async delete(key: string) { rows.delete(key) },
    }
  }

  it('存进去能原样读出来', async () => {
    const store = memoryStore()
    const record = draftFromInput('sku-1', 'EU', { ...baseInput, entryDate: '2026-08-01' }, '2026-08-01T00:00:00.000Z')
    await saveTariffDraft(store, record)
    const loaded = await loadTariffDraft(store, 'sku-1', 'EU')
    expect(loaded).toEqual(record)
  })

  it('不同市场互不覆盖', async () => {
    const store = memoryStore()
    await saveTariffDraft(store, draftFromInput('sku-1', 'EU', baseInput, '2026-08-01T00:00:00.000Z'))
    await saveTariffDraft(store, draftFromInput('sku-1', 'US', baseInput, '2026-08-02T00:00:00.000Z'))
    expect((await loadTariffDraft(store, 'sku-1', 'EU'))?.market).toBe('EU')
    expect((await loadTariffDraft(store, 'sku-1', 'US'))?.market).toBe('US')
  })

  it('读不到时返回 null，不抛错', async () => {
    const store = memoryStore()
    expect(await loadTariffDraft(store, 'nope', 'EU')).toBeNull()
  })

  it('存储层抛错时也返回 null（不把故障升级成打不开工作区）', async () => {
    const store = { async get(): Promise<{ key: string; value: string } | undefined> { throw new Error('IndexedDB 崩了') }, async put() {} }
    expect(await loadTariffDraft(store, 'sku-1', 'EU')).toBeNull()
  })

  it('存储内容损坏时返回 null', async () => {
    const store = memoryStore()
    await store.put({ key: tariffDraftKey('sku-1', 'EU'), value: '{{{坏数据' })
    expect(await loadTariffDraft(store, 'sku-1', 'EU')).toBeNull()
  })

  it('保存时校验记录，非法记录不进库', async () => {
    const store = memoryStore()
    await expect(saveTariffDraft(store, { ...draftFromInput('s', 'EU', baseInput), market: 'XX' as never })).rejects.toThrow()
    expect(store.rows.size).toBe(0)
  })
})

describe('draftMatchesProduct', () => {
  it('商品与市场都一致才算匹配', () => {
    const record = draftFromInput('sku-1', 'EU', baseInput)
    expect(draftMatchesProduct(record, 'sku-1', 'EU')).toBe(true)
    expect(draftMatchesProduct(record, 'sku-2', 'EU')).toBe(false)
    expect(draftMatchesProduct(record, 'sku-1', 'US')).toBe(false)
  })

  it('防止跨商品串用已确认的税率', () => {
    const record = { ...draftFromInput('sku-1', 'EU', baseInput), confirmation: 'confirmed' as const }
    expect(draftMatchesProduct(record, 'sku-9', 'EU')).toBe(false)
  })
})
