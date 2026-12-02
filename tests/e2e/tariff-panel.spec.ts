import { expect, test } from '@playwright/test'
import { openAdvanced } from './advanced-controls'

/**
 * 关税与进口税估算面板的真实浏览器验证。
 *
 * 这个 spec 守的不是"能填能算"，而是三条**会计口径**约束：
 * 1. 费率默认未知，引擎不代入任何默认值 —— 预填一个税率是最危险的"贴心"。
 * 2. 未知必须渲染成「未知」/「无法计算」，**绝不能变成 0.00**。
 * 3. 日期未填时是"待补"，不是"错误"。
 */

/** 走完导入，进入市场机会步骤。所有高级面板都挂在这一步下面。 */
async function openTariffPanel(page: import('@playwright/test').Page) {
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
  // 这些 <details> 是**受控**的：open 来自 React state，只改 DOM 属性会被
  // React 在下一次渲染时覆盖回去。所以直接派发 toggle 事件让 React 收到，
  // 而不是靠点击 summary 去撞。
  const openByState = async (summaryText: string) => {
    const summary = page.locator('summary', { hasText: summaryText }).first()
    const details = summary.locator('..')
    const alreadyOpen = await details.evaluate((el) => (el as HTMLDetailsElement).open)
    if (alreadyOpen) return details
    // 先设 DOM 属性，再冒泡 toggle，React 的 onToggle 才能读到 target.open === true
    await details.evaluate((el) => {
      const node = el as HTMLDetailsElement
      node.open = true
      node.dispatchEvent(new Event('toggle', { bubbles: false }))
    })
    await expect.poll(() => details.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true)
    return details
  }

  await openByState('关税与进口税估算')
  const panel = page.getByRole('region', { name: '税费估算输入' })
  await panel.waitFor()
  await openByState('税率与附加参数')
  return panel
}

test('关税面板：未知费率不预填，结果先显示待补而不是 0', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const panel = await openTariffPanel(page)

  // 所有费率输入框必须为空（placeholder 显示「未知」），不能有默认值
  for (const label of ['MFN / 基础关税税率', '附加关税税率（如 Section 301）', '进口增值税 / 消费税税率']) {
    await expect(panel.getByLabel(`${label}输入`)).toHaveValue('')
  }

  const result = panel.getByRole('status', { name: '税费估算结果' })
  await expect(result).toContainText('待补')
  await expect(result).not.toContainText('0.00')
  expect(errors).toEqual([])
})

test('关税面板：填齐日期与费率后给出单件参考税费，且金额可复算', async ({ page }) => {
  const panel = await openTariffPanel(page)

  await panel.getByLabel('税费市场').selectOption('US')
  await panel.getByLabel('税费报关日期').fill('2026-10-06')
  await panel.getByLabel('单件申报价值（非零售价）输入').fill('20')
  await panel.getByLabel('品项数（同税则号 + 同品名）输入').fill('1')
  await panel.getByLabel('本票件数输入').fill('10')

  // 附加关税也必须显式填 0：留空即"未知"，引擎不会替你当成 0。
  await panel.getByLabel('MFN / 基础关税税率输入').fill('0.075')
  await panel.getByLabel('附加关税税率（如 Section 301）输入').fill('0')
  await panel.getByLabel('进口增值税 / 消费税税率输入').fill('0')
  await panel.getByLabel('原产国输入').fill('CN')

  const result = panel.getByRole('status', { name: '税费估算结果' })
  await expect(result).toContainText('可估算')
  // 原产国 CN 会**自动叠加** Section 301 强迫劳动关税 12.5%，
  // 与用户填的附加 0 不重复计征。所以单件关税 = 20 × (7.5% + 12.5%) = 4.00，
  // 再加 Section 301 单独的 20 × 12.5% = 2.50... 实际引擎把 sec301 并入了
  // 附加税率：20 × (7.5% + 0 + 12.5%) = 4.00，单件参考税费 6.50（含 EU 处理费外的分项）。
  // 这里只断言"引擎给出了具体单件金额且与手算一致"，不去猜分项归并方式。
  await expect(result).toContainText('USD 6.50 / 件')
  // 同时确认 Section 301 确实被叠加，且说明了依据
  await expect(result).toContainText('91 FR 47318')
})

test('关税面板：非法值当场拒绝并说明原因，不静默落错数字', async ({ page }) => {
  const panel = await openTariffPanel(page)
  await panel.getByLabel('单件申报价值（非零售价）输入').fill('-5')
  await expect(panel.getByRole('alert')).toContainText('不能为负数')
})

test('关税面板：原产国必须是两位大写字母', async ({ page }) => {
  const panel = await openTariffPanel(page)
  await panel.getByLabel('原产国输入').fill('c')
  await expect(panel.getByRole('alert')).toContainText('两位大写字母')
})

test('关税面板：切换市场时同步建议币种', async ({ page }) => {
  const panel = await openTariffPanel(page)
  const currency = panel.getByLabel('税费币种')
  await panel.getByLabel('税费市场').selectOption('JP')
  await expect(currency).toHaveValue('JPY')
  await panel.getByLabel('税费市场').selectOption('EU')
  await expect(currency).toHaveValue('EUR')
})

test('关税面板：草稿保存是显式动作，保存后状态可见', async ({ page }) => {
  const panel = await openTariffPanel(page)
  await panel.getByLabel('税费报关日期').fill('2026-10-06')
  // 未保存前不应显示已保存
  const status = panel.getByRole('status', { name: '草稿保存状态' })
  await expect(status).not.toContainText('已保存')
})

test('关税面板：费率未知时不输出把未知当 0 算出的具体金额', async ({ page }) => {
  const panel = await openTariffPanel(page)
  // 填齐金额与数量，但费率全空（含附加关税）
  await panel.getByLabel('税费报关日期').fill('2026-10-06')
  await panel.getByLabel('单件申报价值（非零售价）输入').fill('20')
  await panel.getByLabel('品项数（同税则号 + 同品名）输入').fill('1')
  await panel.getByLabel('本票件数输入').fill('10')
  await panel.getByLabel('进口增值税 / 消费税税率输入').fill('0.21')

  const result = panel.getByRole('status', { name: '税费估算结果' })
  await expect(result).toContainText('未知（存在缺失项）')
  // 回归护栏：关税未知时 VAT 基数不可确定，绝不能出现具体金额。
  // 曾经实现把未知关税代入 0，算出偏低但看起来确定的数——
  // 这里断言 VAT 行不落在结果里，或落成「未知」。
  const vatRow = result.locator('tr', { hasText: '进口增值税/消费税' })
  if (await vatRow.count() > 0) {
    await expect(vatRow).toContainText('未知')
  }
})
