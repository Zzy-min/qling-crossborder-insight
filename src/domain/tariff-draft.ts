import { z } from 'zod'
import { tariffInputSchema, type TariffInput, type TariffMarket } from './tariff-engine'

/**
 * 税费估算草稿的本地存储契约。
 *
 * 设计决定：草稿**不进入工作区快照**，存在 settings 键值表里。理由有三条：
 * 1. 快照是审计对象（进备份、进历史报告、参与指纹），草稿不是——它没有确认过。
 * 2. 把未确认的税率塞进快照，用户导出备份时会以为"这些税率已经配置好"了。
 * 3. 快照结构每加一层字段就要动 Dexie 迁移与 200+ 条既有断言，收益不抵风险。
 *
 * 因此这里的存储带显式的 updatedAt 与 source 标记，任何回读都能回答
 * "这个税率是谁在什么时候填的、有没有确认过"。
 */

export const TARIFF_DRAFT_STORAGE_VERSION = 'qling-tariff-draft/1' as const

/** 草稿确认状态。只有 confirmed 才允许被当作"已配置"。 */
export const tariffDraftConfirmationSchema = z.enum(['draft', 'confirmed'])
export type TariffDraftConfirmation = z.infer<typeof tariffDraftConfirmationSchema>

/**
 * 草稿态的输入契约。
 *
 * 与 `tariffInputSchema` 的唯一差别是 `entryDate` 允许为空字符串：
 * 用户刚打开表单时确实还没填报关日期，这不是错误，只是未填。
 * 一旦要拿去计算，仍必须通过引擎的严格契约——这里的宽松只到"能存"为止。
 */
const draftInputSchema = tariffInputSchema.extend({ entryDate: z.string().max(10) })

export const tariffDraftRecordSchema = z.object({
  schemaVersion: z.literal(TARIFF_DRAFT_STORAGE_VERSION),
  /** 绑定到具体商品，避免 A 商品的税率被 B 商品误用。 */
  productId: z.string().min(1).max(200),
  market: z.enum(['US', 'EU', 'JP', 'UK']),
  /** 草稿输入本身，沿用引擎的严格契约。 */
  input: draftInputSchema,
  confirmation: tariffDraftConfirmationSchema,
  /** 最后修改时间（ISO 字符串），用于提示"这份草稿有多旧"。 */
  updatedAt: z.string().datetime(),
}).strict()

export type TariffDraftRecord = z.infer<typeof tariffDraftRecordSchema>

/** settings 表里的键名。带前缀，避免与其他设置项相撞。 */
export function tariffDraftKey(productId: string, market: TariffDraftRecord['market']): string {
  return `tariff-draft:${market}:${productId}`
}

export const TARIFF_DRAFT_KEY_PREFIX = 'tariff-draft:'

/**
 * 序列化为 settings 可存字符串。
 *
 * 刻意用 canonical 风格（键顺序固定）以便同一份草稿永远得到同一文本，
 * 后续若要给它算指纹，不必再改存储格式。
 */
export function serializeTariffDraft(record: TariffDraftRecord): string {
  const parsed = tariffDraftRecordSchema.parse(record)
  return JSON.stringify({
    schemaVersion: parsed.schemaVersion,
    productId: parsed.productId,
    market: parsed.market,
    confirmation: parsed.confirmation,
    updatedAt: parsed.updatedAt,
    input: parsed.input,
  })
}

/**
 * 反序列化。任何不合法内容一律返回 null 而不是抛错——
 * 一条坏掉的草稿不应该让整个工作区打不开，它只是没被恢复而已。
 */
export function parseTariffDraft(raw: string | null | undefined): TariffDraftRecord | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    const parsed = tariffDraftRecordSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/**
 * 判断草稿是否足够"新"，超过阈值提示用户复核。
 * 税率会随法规变化，一份 90 天前的草稿不该被默认可信。
 */
export const TARIFF_DRAFT_STALE_MS = 90 * 24 * 60 * 60 * 1000

export function tariffDraftFreshness(record: TariffDraftRecord, now: number = Date.now()): {
  stale: boolean
  ageDays: number
  note: string
} {
  const updated = Date.parse(record.updatedAt)
  if (!Number.isFinite(updated)) return { stale: true, ageDays: 0, note: '草稿时间无法解析，请重新填写。' }
  const ageDays = Math.floor((now - updated) / (24 * 60 * 60 * 1000))
  const stale = now - updated > TARIFF_DRAFT_STALE_MS
  return {
    stale,
    ageDays,
    note: stale
      ? `这份税费草稿已 ${ageDays} 天未更新，税率可能已变化，请复核后再参考。`
      : `草稿更新于 ${ageDays} 天前。`,
  }
}

/**
 * 草稿能否拿去计算：只有填了合法报关日期才行。
 *
 * 这条检查把"能存"和"能算"明确分开——存储宽松是为了不丢用户输入，
 * 计算严格是为了不产出假结果。
 */
export function draftReadyToEvaluate(record: TariffDraftRecord): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(record.input.entryDate)
}

/** 把引擎输入包装成草稿记录（默认未确认）。 */
export function draftFromInput(
  productId: string,
  market: TariffDraftRecord['market'],
  input: TariffInput,
  updatedAt: string = new Date().toISOString(),
): TariffDraftRecord {
  return tariffDraftRecordSchema.parse({
    schemaVersion: TARIFF_DRAFT_STORAGE_VERSION,
    productId,
    market,
    input,
    confirmation: 'draft',
    updatedAt,
  })
}


/** 各市场建议币种。与引擎的市场定义保持同步。 */
const marketCurrency: Record<TariffMarket, TariffInput['currency']> = {
  US: 'USD',
  EU: 'EUR',
  JP: 'JPY',
  UK: 'GBP',
}

/**
 * 一份"什么都没填"的合法输入。
 *
 * 刻意让所有费率保持 null、报关日期保持空字符串——这里绝不预填任何默认税率。
 * 预填一个看起来合理的数字，比留空危险得多：用户会以为那是核对过的结果。
 */
export function suggestedCurrency(market: TariffMarket): TariffInput['currency'] {
  return marketCurrency[market]
}

export function emptyTariffDraft(market: TariffMarket = 'US', currency?: TariffInput['currency']): TariffInput {
  return {
    schemaVersion: 'qling-tariff-input/1',
    market,
    entryDate: '',
    currency: currency ?? suggestedCurrency(market),
    declaredValuePerUnit: 0,
    distinctTariffItems: 1,
    unitsInShipment: 1,
    mfnRate: null,
    additionalDutyRate: null,
    vatRate: null,
    vatBaseFactor: null,
    lowValueExempt: false,
    extraFixedCostPerShipment: null,
    originCountry: null,
    returnRate: null,
  }
}


/**
 * settings 键值表的最小接口。
 *
 * 只声明用到的那两个方法，避免领域层直接依赖 Dexie 的 Table 类型——
 * 这样换成内存实现（测试）或未来的服务端实现都不必改这里。
 */
export interface SettingsKeyValueStore {
  get(key: string): Promise<{ key: string; value: string } | undefined>
  put(row: { key: string; value: string }): Promise<unknown>
  delete?(key: string): Promise<unknown>
}

/** 保存草稿。返回实际写入的记录（含规范化后的 updatedAt）。 */
export async function saveTariffDraft(
  store: SettingsKeyValueStore,
  record: TariffDraftRecord,
): Promise<TariffDraftRecord> {
  const parsed = tariffDraftRecordSchema.parse(record)
  await store.put({ key: tariffDraftKey(parsed.productId, parsed.market), value: serializeTariffDraft(parsed) })
  return parsed
}

/**
 * 读取草稿。
 *
 * 读不到、读坏了都返回 null——调用方据此显示空草稿，
 * 而不是把"这条草稿坏了"升级成"工作区打不开"。
 */
export async function loadTariffDraft(
  store: SettingsKeyValueStore,
  productId: string,
  market: TariffDraftRecord['market'],
): Promise<TariffDraftRecord | null> {
  try {
    const row = await store.get(tariffDraftKey(productId, market))
    return parseTariffDraft(row?.value)
  } catch {
    return null
  }
}

/** 草稿与当前市场/商品不匹配时拒绝使用，避免串用。 */
export function draftMatchesProduct(
  record: TariffDraftRecord,
  productId: string,
  market: TariffDraftRecord['market'],
): boolean {
  return record.productId === productId && record.market === market
}

/** 列出所有草稿键（用于清理或迁移）。 */
export async function listTariffDraftKeys(store: { toArray?: () => Promise<Array<{ key: string }>> }): Promise<string[]> {
  if (!store.toArray) return []
  const rows = await store.toArray()
  return rows.map((row) => row.key).filter((key) => key.startsWith(TARIFF_DRAFT_KEY_PREFIX))
}
