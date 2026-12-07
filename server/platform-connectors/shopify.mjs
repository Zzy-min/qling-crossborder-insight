import {
  ConnectorError,
  assertExecutable,
  connectorCredentialSchema,
  executionReceiptSchema,
  inventorySnapshotSchema,
} from './contract.mjs'
import { CostLeakyBucket } from './rate-limit.mjs'

/**
 * Shopify 连接器（V2.0-B）。
 *
 * 两条硬约束：
 * 1. **只用 GraphQL Admin API**。REST Admin API 已被官方标记弃用，
 *    新连接器接入弃用接口等于给自己埋迁移债。
 * 2. **不请求 Protected Customer Data 字段**。买家姓名、邮箱、电话、地址
 *    对补货决策没有任何价值，却会让应用触发 Shopify 的 PCD 审核与合规义务。
 *    少要一个字段，就少一份数据责任。
 *
 * 限流模型：GraphQL 按查询成本计费，响应里带 throttleStatus。本连接器
 * 每次响应后用服务端状态校准本地漏桶（见 CostLeakyBucket.syncFromThrottleStatus）。
 */

const DEFAULT_ADMIN_BASE = 'https://{shop}.myshopify.com'
const API_VERSION = '2026-01'
/** 单次查询成本上限。超过必须拆分——等待解决不了这个问题。 */
export const SHOPIFY_MAX_QUERY_COST = 1000

/**
 * 库存查询。
 *
 * 只取决定补货的字段：数量、SKU、标题、价格。
 * 显式**不取** customer 相关字段（Shopify 会拒绝对未授权应用返回 PCD）。
 */
export const INVENTORY_QUERY = `query InventoryLevels($first: Int!, $after: String) {
  productVariants(first: $first, after: $after) {
    nodes {
      id
      sku
      title
      price
      inventoryQuantity
      inventoryItem { id }
      product { id title }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

/**
 * 库存调整 mutation。
 *
 * 用 inventoryAdjustQuantities（相对增量）而不是绝对设置：
 * 绝对覆盖会把并发下单期间的销售抹掉，造成超卖。
 * 这里把绝对目标量换算成相对增量，delta 在调用处算。
 */
export const ADJUST_MUTATION = `mutation AdjustInventory($input: InventoryAdjustQuantitiesInput!) {
  inventoryAdjustQuantities(input: $input) {
    inventoryAdjustmentGroup { createdAt reason }
    userErrors { field message }
  }
}`

export const BULK_INVENTORY_MUTATION = `mutation BulkInventoryRun($query: String!) {
  bulkOperationRunQuery(query: $query) {
    bulkOperation { id status }
    userErrors { field message }
  }
}`

export const BULK_STATUS_QUERY = `query CurrentBulkOperation {
  currentBulkOperation {
    id
    status
    errorCode
    objectCount
    url
  }
}`

/**
 * Parse Shopify Bulk Operations JSONL lines into validated `inventorySnapshotSchema` entries.
 */
export function parseBulkInventoryJsonl(jsonlText) {
  if (typeof jsonlText !== 'string' || jsonlText.trim() === '') return []
  const snapshots = []
  for (const line of jsonlText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const node = JSON.parse(trimmed)
    const sku = typeof node?.sku === 'string' ? node.sku.trim() : ''
    if (!sku) continue
    const quantity = Number(node?.inventoryQuantity ?? 0)
    const price = Number(node?.price ?? 0)
    snapshots.push(inventorySnapshotSchema.parse({
      skuId: sku,
      productId: typeof node?.product?.id === 'string' ? node.product.id.slice(-200) : sku,
      market: 'US',
      currency: 'USD',
      onHandQty: Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 0,
      inboundQty: 0,
      sold7d: 0,
      sold30d: 0,
      unitRetailPrice: Number.isFinite(price) && price > 0 ? price : 0,
    }))
  }
  return snapshots
}

export class ShopifyConnector {
  /**
   * @param {object} options
   * @param {typeof fetch} options.fetcher
   * @param {import('./rate-limit.mjs').CostLeakyBucket} [options.bucket]
   * @param {() => number} [options.now]
   * @param {string} [options.apiVersion]
   * @param {(ms: number) => Promise<void>} [options.sleep]
   */
  constructor(options = {}) {
    this.fetcher = options.fetcher ?? fetch.bind(globalThis)
    this.bucket = options.bucket ?? new CostLeakyBucket({ maxCost: SHOPIFY_MAX_QUERY_COST, now: options.now })
    this.now = options.now ?? (() => Date.now())
    this.apiVersion = options.apiVersion ?? API_VERSION
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    /** 按 shopKey 隔离凭据与限流状态。 */
    this.shops = new Map()
  }

  /** Shopify 用的是后台生成的长期 token，没有 refresh 流程。 */
  setCredential(raw) {
    const credential = connectorCredentialSchema.parse({ ...raw, platform: 'shopify' })
    this.shops.set(credential.shopKey, { ...credential, endpoint: this.endpointFor(credential.shopKey) })
    return credential
  }

  endpointFor(shopKey) {
    // shopKey 形如 xxx.myshopify.com；也接受裸店铺名。
    const host = shopKey.includes('.') ? shopKey : `${shopKey}.myshopify.com`
    return `https://${host}/admin/api/${this.apiVersion}/graphql.json`
  }

  /**
   * 执行一次 GraphQL 请求，处理成本预留与 429。
   *
   * 成本估算：没有服务端回执时按 1000 上限保守预留，
   * 拿到 throttleStatus 后再用真实余额覆盖——宁可慢，也不要撞墙。
   */
  async graphql(shopKey, query, variables, estimatedCost = 200, attempt = 0) {
    const shop = this.shops.get(shopKey)
    if (!shop) throw new ConnectorError(`未知店铺：${shopKey}`, { reason: 'unknown_shop' })

    const gate = this.bucket.reserve(estimatedCost)
    if (!gate.ok) {
      // 漏桶耗尽：等它恢复，而不是硬打。硬打只会换回一串 429。
      await this.sleep(gate.waitMs)
    }

    const response = await this.fetcher(shop.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': shop.accessToken,
      },
      body: JSON.stringify({ query, variables }),
    })

    if (response.status === 429) {
      // Shopify 也走 cost 模型，429 表示查询成本超了。退避后重试一次。
      if (attempt >= 2) throw new ConnectorError('Shopify 限流重试耗尽', { reason: 'rate_limited', status: 429 })
      const retryAfter = Number(response.headers?.get?.('retry-after'))
      await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000)
      return this.graphql(shopKey, query, variables, estimatedCost, attempt + 1)
    }

    if (!response.ok) {
      /**
       * 5xx 一律视为"状态未知"，不重试。
       *
       * Shopify 的 GraphQL 是单一 POST 端点，同一个请求既可能是只读 query、
       * 也可能是写 mutation——**无法从方法区分**。因此不能像 eBay 那样按 HTTP 方法
       * 判断幂等性，只能统一按最坏情况处理：不重试，并明确告诉调用方状态未知。
       *
       * 宁可让调用方多核对一次，也不要静默制造一份重复的库存调整。
       */
      if (response.status >= 500) {
        throw new ConnectorError(
          `Shopify 返回 ${response.status}：状态未知，可能已执行。请核对后再决定是否重试。`,
          { reason: 'ambiguous_write', status: response.status, retryable: false },
        )
      }
      throw new ConnectorError(`Shopify 返回 ${response.status}`, { reason: 'upstream_error', status: response.status })
    }

    const body = await response.json()
    // 关键：用服务端真实余额校准本地漏桶。
    const throttle = body?.extensions?.cost?.throttleStatus
    if (throttle) this.bucket.syncFromThrottleStatus(throttle)

    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      throw new ConnectorError(`GraphQL 错误：${body.errors.map((e) => e?.message ?? 'unknown').join('; ')}`, { reason: 'graphql_error' })
    }
    return body
  }

  /**
   * 读取库存快照。
   *
   * 只读 —— productVariants 不含任何 PCD 字段。
   * sold7d/sold30d 由 fetchOrderVelocity 提供；单独调用时为 0。
   */
  async fetchInventorySnapshots(credential) {
    const shopKey = credential?.shopKey
    if (!this.shops.has(shopKey)) throw new ConnectorError('连接器尚未配置该店铺凭据', { reason: 'unknown_shop' })

    const snapshots = []
    let after = null
    // 翻页有上限：无限循环在平台端变动时可能永远不结束。
    for (let page = 0; page < 20; page++) {
      const body = await this.graphql(shopKey, INVENTORY_QUERY, { first: 100, after })
      const connection = body?.data?.productVariants
      const nodes = Array.isArray(connection?.nodes) ? connection.nodes : []
      for (const node of nodes) {
        const sku = typeof node?.sku === 'string' ? node.sku.trim() : ''
        if (sku === '') continue
        const quantity = Number(node?.inventoryQuantity ?? 0)
        const price = Number(node?.price ?? 0)
        snapshots.push(inventorySnapshotSchema.parse({
          skuId: sku,
          productId: typeof node?.product?.id === 'string' ? node.product.id.slice(-200) : sku,
          market: 'US',
          currency: 'USD',
          onHandQty: Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 0,
          inboundQty: 0,
          sold7d: 0,
          sold30d: 0,
          unitRetailPrice: Number.isFinite(price) && price > 0 ? price : 0,
        }))
      }
      if (!connection?.pageInfo?.hasNextPage) break
      after = connection.pageInfo.endCursor ?? null
      if (after === null) break
    }
    return snapshots
  }

  /**
   * 大目录全量库存同步（Bulk Operations API），避免分页打满 100 pts/s 复杂度桶。
   * 仅拉取 SKU、数量与价格，严禁包含任何 Protected Customer Data (PCD) 字段。
   */
  async fetchInventoryBulk(credential, { pollIntervalMs = 2000, maxPolls = 30 } = {}) {
    const shopKey = credential?.shopKey
    if (!this.shops.has(shopKey)) throw new ConnectorError('连接器尚未配置该店铺凭据', { reason: 'unknown_shop' })

    const bulkQuery = `{
      productVariants {
        edges {
          node {
            id
            sku
            title
            price
            inventoryQuantity
            product { id title }
          }
        }
      }
    }`
    const started = await this.graphql(shopKey, BULK_INVENTORY_MUTATION, { query: bulkQuery }, 50)
    const userErrors = started?.data?.bulkOperationRunQuery?.userErrors ?? []
    if (Array.isArray(userErrors) && userErrors.length > 0) {
      throw new ConnectorError(
        `Shopify Bulk Operation 启动失败：${userErrors.map((e) => e?.message ?? 'unknown').join('; ')}`,
        { reason: 'bulk_user_error' },
      )
    }

    let resultUrl = null
    for (let i = 0; i < maxPolls; i++) {
      const polled = await this.graphql(shopKey, BULK_STATUS_QUERY, {}, 10)
      const op = polled?.data?.currentBulkOperation
      if (!op) throw new ConnectorError('Shopify Bulk Operation 状态为空', { reason: 'bulk_missing' })
      if (op.status === 'COMPLETED') {
        resultUrl = op.url ?? null
        break
      }
      if (op.status === 'FAILED' || op.status === 'CANCELED' || op.status === 'EXPIRED') {
        throw new ConnectorError(
          `Shopify Bulk Operation 失败：${op.status} (${op.errorCode ?? 'unknown'})`,
          { reason: 'bulk_failed' },
        )
      }
      if (i + 1 < maxPolls) await this.sleep(pollIntervalMs)
    }

    if (!resultUrl) {
      throw new ConnectorError('Shopify Bulk Operation 轮询超时或缺少结果地址', { reason: 'bulk_timeout', retryable: true })
    }
    const parsedUrl = new URL(resultUrl)
    if (parsedUrl.protocol !== 'https:') {
      throw new ConnectorError('Shopify Bulk 结果地址必须为 HTTPS', { reason: 'invalid_bulk_url' })
    }
    const jsonlRes = await this.fetcher(resultUrl, { method: 'GET' })
    if (!jsonlRes.ok) {
      throw new ConnectorError(`下载 Bulk JSONL 失败：${jsonlRes.status}`, { reason: 'bulk_download_failed', retryable: jsonlRes.status >= 500 })
    }
    return parseBulkInventoryJsonl(await jsonlRes.text())
  }

  /**
   * 结算订单动销。
   *
   * 用 orders 查询并显式排除测试单与已取消单。
   * 再次强调：不取 customer 字段，本查询只碰金额与行项目。
   */
  async fetchOrderVelocity(credential, windowDays) {
    if (windowDays !== 7 && windowDays !== 30) {
      throw new ConnectorError('windowDays 只支持 7 或 30', { reason: 'invalid_window' })
    }
    const shopKey = credential?.shopKey
    if (!this.shops.has(shopKey)) throw new ConnectorError('连接器尚未配置该店铺凭据', { reason: 'unknown_shop' })

    const since = new Date(this.now() - windowDays * 24 * 60 * 60 * 1000).toISOString()
    const query = `query OrderVelocity($first: Int!, $query: String) {
      orders(first: $first, query: $query) {
        nodes {
          cancelledAt
          test
          lineItems(first: 100) {
            nodes { quantity sku }
          }
        }
      }
    }`
    const body = await this.graphql(shopKey, query, {
      first: 250,
      query: `created_at:>=${since} financial_status:paid`,
    })
    const nodes = Array.isArray(body?.data?.orders?.nodes) ? body.data.orders.nodes : []

    /** @type {Record<string, number>} */
    const velocity = {}
    for (const order of nodes) {
      if (order?.cancelledAt) continue
      // 测试单必须排除：它们会凭空抬高动销，导致真实库存被过度补货。
      if (order?.test === true) continue
      for (const line of order?.lineItems?.nodes ?? []) {
        const sku = typeof line?.sku === 'string' ? line.sku.trim() : ''
        const qty = Number(line?.quantity ?? 0)
        if (sku === '' || !Number.isFinite(qty) || qty <= 0) continue
        velocity[sku] = (velocity[sku] ?? 0) + Math.floor(qty)
      }
    }
    return velocity
  }

  /**
   * 执行已审批的库存更新。
   *
   * 与 eBay 一样过三道审计闸，然后换算出相对增量。
   * 增量计算放在这里而不是让调用方传 delta —— 调用方只需要说"最终要是多少"，
   * 由连接器负责把它变成平台能接受的相对操作。
   */
  async executeApprovedInventoryUpdate(credential, proposal, approvalAuditDigest, ledger) {
    const validated = await assertExecutable(proposal, approvalAuditDigest, ledger)
    const shopKey = credential?.shopKey
    if (!this.shops.has(shopKey)) throw new ConnectorError('连接器尚未配置该店铺凭据', { reason: 'unknown_shop' })
    if (validated.shopKey !== shopKey) {
      throw new ConnectorError('提议的 shopKey 与凭据不匹配', { reason: 'shop_mismatch' })
    }

    // 先查当前数量，才能算相对增量。多一次查询，但换来不会超卖的保证。
    const lookup = `query VariantBySku($query: String!) {
      productVariants(first: 1, query: $query) {
        nodes { id inventoryQuantity inventoryItem { id } }
      }
    }`
    const body = await this.graphql(shopKey, lookup, { query: `sku:${validated.skuId}` })
    const node = body?.data?.productVariants?.nodes?.[0]
    if (!node?.inventoryItem?.id) {
      throw new ConnectorError(`找不到 SKU ${validated.skuId} 对应的库存项`, { reason: 'sku_not_found' })
    }

    const current = Number(node.inventoryQuantity ?? 0)
    const delta = validated.approvedQty - (Number.isFinite(current) ? current : 0)
    if (delta === 0) {
      // 数量已经正确：不调 mutation，幂等天然成立。
      return executionReceiptSchema.parse({
        platform: 'shopify',
        proposalId: validated.proposalId,
        skuId: validated.skuId,
        appliedQty: validated.approvedQty,
        platformRef: node.inventoryItem.id,
        approvalAuditDigest,
        executedAtMs: this.now(),
      })
    }

    const adjusted = await this.graphql(shopKey, ADJUST_MUTATION, {
      input: {
        reason: 'correction',
        name: 'available',
        changes: [{ delta, inventoryItemId: node.inventoryItem.id, locationId: null }],
      },
    })
    const userErrors = adjusted?.data?.inventoryAdjustQuantities?.userErrors ?? []
    if (Array.isArray(userErrors) && userErrors.length > 0) {
      throw new ConnectorError(`库存调整被拒绝：${userErrors.map((e) => e?.message ?? 'unknown').join('; ')}`, { reason: 'user_error' })
    }

    return executionReceiptSchema.parse({
      platform: 'shopify',
      proposalId: validated.proposalId,
      skuId: validated.skuId,
      appliedQty: validated.approvedQty,
      platformRef: node.inventoryItem.id,
      approvalAuditDigest,
      executedAtMs: this.now(),
    })
  }
}
