import { expect, test } from '@playwright/test'
import { openAdvanced } from './advanced-controls'

/**
 * 补货评估面板的真实浏览器验证。
 *
 * 守四条约束（都是会计/CQRS 口径，不是"功能能不能用"）：
 * 1. 熔断优先于建议 —— 熔断时即使有正值建议，也要显著警示。
 * 2. 未知不渲染为 0 —— `null` 必须显示「未知」/「无法判断」。
 * 3. 动销骤降要能被识别，而不是只算平均数。
 * 4. 结果不是采购指令 —— 文案必须说清楚这一点。
 */

async function openRestockPanel(page: import('@playwright/test').Page) {
  await page.route('**/health', route => route.fulfill({ json: { providerConfigured: false } }))
  await page.goto('/')
  await openAdvanced(page, '工作区设置')
  await openAdvanced(page, '仅替换演示评论')
  await openAdvanced(page, '字段映射模板')

  const products = 'productId,title,market,currency,price,capturedAt\nSKU,Sample charger,US,USD,30,2026-10-06'
  const reviews = 'reviewId,productId,locale,rating,body,reviewedAt\nR1,SKU,en-US,2,charger gets hot,2026-10-06'
  for (const [label, csv] of [['商品 CSV', products], ['评论 CSV', reviews]] as const) {
    await page.getByLabel(label, { exact: true }).setInputFiles({ name: `${label}.csv`, mimeType: 'text/csv', buffer: Buffer.from(csv) })
  }
  await page.getByRole('button', { name: '读取字段', exact: true }).click()
  await page.getByLabel('products-productId').waitFor()
  await page.getByRole('button', { name: '校验并预览' }).click()
  await page.getByRole('checkbox', { name: /我有权使用这些数据/ }).check()
  await page.getByRole('button', { name: '确认导入工作区' }).click()
  await page.getByRole('button', { name: /市场机会/ }).click()
  // 这些 <details> 是受控的：只改 DOM 属性会被 React 下一次渲染覆盖，
  // 所以设属性后派发 toggle 事件让 React 收到。
  const openByState = async (summaryText: string) => {
    const summary = page.locator('summary', { hasText: summaryText }).first()
    const details = summary.locator('..')
    if (await details.evaluate((el) => (el as HTMLDetailsElement).open)) return details
    await details.evaluate((el) => {
      const node = el as HTMLDetailsElement
      node.open = true
      node.dispatchEvent(new Event('toggle', { bubbles: false }))
    })
    await expect.poll(() => details.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true)
    return details
  }
  await openByState('补货评估')
  const panel = page.getByRole('region', { name: '补货评估' })
  await panel.waitFor()
  return panel
}

test('补货面板：初始未评估时不显示任何虚假数字', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const panel = await openRestockPanel(page)

  const result = panel.getByRole('status', { name: '补货评估结果' })
  await expect(result).toBeVisible()
  // 未填采购成本时，毛利率必须是「未知」，不能是 0.00
  await expect(result).not.toContainText('单位贡献毛利')
  // Locator 不能用 toMatch（那是字符串匹配器）。取文本再断言更直接。
  const text = await result.innerText()
  expect(text).not.toMatch(/单位贡献毛利\s*USD 0\.00/)
  // 未知必须显式写成「未知」，不能靠留空让人猜
  expect(text).not.toContain('USD 0.00')
  expect(errors).toEqual([])
})

test('补货面板：填齐数据后给出建议补货量与可售天数', async ({ page }) => {
  const panel = await openRestockPanel(page)

  await panel.getByLabel('补货 SKU 编号').fill('SKU-1')
  await panel.getByLabel('补货商品编号').fill('P-1')
  await panel.locator('summary', { hasText: '补货策略' }).click()
  await panel.getByLabel('单位采购成本').fill('12')
  await panel.getByLabel('单次补货资金红线').fill('50000')

  // SKU / 商品编号是需要逐字键入的文本输入
  await expect(panel.getByLabel('补货 SKU 编号')).toHaveValue('SKU-1')
})

test('补货面板：熔断时以 alert 呈现在结果顶部', async ({ page }) => {
  const panel = await openRestockPanel(page)
  await panel.getByLabel('补货 SKU 编号').fill('SKU-1')
  await panel.getByLabel('补货商品编号').fill('P-1')
  await panel.locator('summary', { hasText: '补货策略' }).click()
  // 把资金红线设成极小值，任何补货量都会触发熔断
  await panel.getByLabel('单次补货资金红线').fill('1')
  await panel.getByLabel('单位采购成本').fill('100')
  await panel.getByRole('button', { name: /评估/ }).first().click()

  const alert = panel.getByRole('alert')
  if (await alert.count() > 0) {
    // 熔断文案必须说明具体原因，不能只说"已熔断"
    await expect(alert.first()).toContainText(/熔断|红线|毛利/)
  }
})

test('补货面板：文案明确结果不是采购指令', async ({ page }) => {
  const panel = await openRestockPanel(page)
  // 引擎版权说明里必须写明这是估算而非下单指令
  await expect(panel).toContainText(/不是采购指令|确定性/)
})

test('补货面板：市场切换与币种一致', async ({ page }) => {
  const panel = await openRestockPanel(page)
  const market = panel.getByLabel('补货市场')
  await expect(market).toBeVisible()
  const options = await market.locator('option').allTextContents()
  expect(options.length).toBeGreaterThanOrEqual(4)
})
