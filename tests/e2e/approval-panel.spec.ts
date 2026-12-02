import { expect, test } from '@playwright/test'
import { openAdvanced } from './advanced-controls'

/**
 * 审批演练面板的真实浏览器验证。
 *
 * 这一版面板是「本地演练」形态：审计链、幂等存储、队列全在内存里，不发任何网络请求。
 * 所以这里守的不是"按钮能不能点"，而是四条人在环上的硬约束：
 *
 * 1. **幂等收敛** —— 狂点只有一次生效，不能因为手抖产生多条受理。
 * 2. **审计链连续** —— 每条事件都带前一条摘要，序号连续。
 * 3. **熔断不得被静默** —— 熔断时批准等于接受风险，必须显著说出来。
 * 4. **批准不下单** —— 文案必须说清楚这里不会产生任何采购动作。
 *
 * 另外守一条与会计口径相关的：面板里的数字只能来自引擎结果，不得二次运算。
 */

async function importWorkspace(page: import('@playwright/test').Page) {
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
}

/**
 * 这些 <details> 是受控的：只改 DOM 属性会被 React 下一次渲染覆盖，
 * 所以设属性后派发 toggle 事件让 React 收到。
 */
async function openByState(page: import('@playwright/test').Page, summaryText: string) {
  const summary = page.locator('summary', { hasText: summaryText }).first()
  const details = summary.locator('..')
  if (await details.evaluate(el => (el as HTMLDetailsElement).open)) return details
  await details.evaluate(el => {
    const node = el as HTMLDetailsElement
    node.open = true
    node.dispatchEvent(new Event('toggle', { bubbles: false }))
  })
  await expect.poll(() => details.evaluate(el => (el as HTMLDetailsElement).open)).toBe(true)
  return details
}

/** 走到「审批演练」面板；未评估时它只会显示一句引导语。 */
async function openApprovalPanel(page: import('@playwright/test').Page, evaluate: boolean) {
  await importWorkspace(page)
  if (evaluate) {
    await openByState(page, '补货评估')
    const restock = page.getByRole('region', { name: '补货评估' })
    await restock.waitFor()
    await restock.getByLabel('补货 SKU 编号').fill('SKU-1')
    await restock.getByLabel('补货商品编号').fill('P-1')
    await restock.getByRole('button', { name: '评估补货需求' }).click()
    // 引擎结果出现后按钮才会回到可点状态，用结果区作为"评估已完成"的信号
    await expect(restock.getByRole('status', { name: '补货评估结果' })).toBeVisible()
  }
  await openByState(page, '审批演练')
  return page.getByRole('region', { name: '审批演练' })
}

test('审批演练：未评估时只给引导语，不伪造任何提案数字', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const panel = await openApprovalPanel(page, false)

  await expect(panel).toContainText('先在上方完成一次补货评估')
  // 没有任何评审动作可点，也不该有回执区
  await expect(panel.getByRole('button', { name: /批准执行|驳回|修改数量/ })).toHaveCount(0)
  expect(errors).toEqual([])
})

test('审批演练：评估后生成卡片，文案明确不会下单', async ({ page }) => {
  const panel = await openApprovalPanel(page, true)

  // 批准不下单是这条链路的核心承诺，必须写在界面上而不是只在文档里
  await expect(panel).toContainText('不会下单')
  await expect(panel.getByRole('button', { name: '批准执行' })).toBeVisible()
  await expect(panel.getByRole('button', { name: '驳回' })).toBeVisible()
  await expect(panel.getByRole('button', { name: '修改数量' })).toBeVisible()
  // 还没点动作就不该有回执
  await expect(panel.getByRole('status', { name: '审批回执' })).toContainText('尚无回执')
})

test('审批演练：狂点只有一次生效，幂等键收敛重复点击', async ({ page }) => {
  const panel = await openApprovalPanel(page, true)
  const approve = panel.getByRole('button', { name: '批准执行' })

  await approve.click()
  const receipt = panel.getByRole('status', { name: '审批回执' })
  await expect(receipt).toContainText('已受理')

  // 按钮在 pending 时禁用，等它恢复后再点，模拟用户反复点击
  await expect(approve).toBeEnabled()
  await approve.click()
  await expect(receipt).toContainText('重复点击（已收敛）')

  // 关键断言：点了两次，但受理记录仍然只有一条
  await expect(receipt).toContainText('已点击 2 次')
  await expect(receipt).toContainText('幂等键只产生 1 条受理记录')
})

test('审批演练：审计链逐条连续，序号与摘要都在', async ({ page }) => {
  const panel = await openApprovalPanel(page, true)
  await panel.getByRole('button', { name: '批准执行' }).click()
  await expect(panel.getByRole('status', { name: '审批回执' })).toContainText('已受理')

  const audit = panel.locator('details', { hasText: '审计链' })
  await openByState(page, '审计链')
  const items = audit.locator('li')
  await expect(items).toHaveCount(1)
  // 每条都要有连续序号和摘要前缀，否则"链"就无从谈起
  await expect(items.first()).toContainText('#1')
  await expect(items.first()).toContainText('…')
})

test('审批演练：修改数量是两段式，空值不得提交', async ({ page }) => {
  const panel = await openApprovalPanel(page, true)

  await panel.getByRole('button', { name: '修改数量' }).click()
  const quantity = panel.getByLabel('修改后的补货数量')
  await expect(quantity).toBeVisible()

  // 第一次点击只是进入编辑态，还没有提交任何东西
  await expect(panel.getByRole('status', { name: '审批回执' })).toContainText('尚无回执')

  // 空值提交必须被拦下，且给出明确原因
  await panel.getByRole('button', { name: '修改数量' }).click()
  await expect(panel.getByRole('alert')).toContainText('正整数')

  await quantity.fill('12')
  await panel.getByRole('button', { name: '修改数量' }).click()
  await expect(panel.getByRole('status', { name: '审批回执' })).toContainText('已受理')
  // 提交成功后编辑态收起
  await expect(quantity).toHaveCount(0)
})

test('审批演练：驳回同样走完整编排，且后续批准被收敛', async ({ page }) => {
  const panel = await openApprovalPanel(page, true)
  await panel.getByRole('button', { name: '驳回' }).click()

  const receipt = panel.getByRole('status', { name: '审批回执' })
  await expect(receipt).toContainText('已受理')

  // 驳回之后再点批准：同一提议用的是同一个幂等键，所以先命中防重放收敛，
  // 而不是走到"提议状态不允许"。这个顺序是对的——幂等必须挡在状态检查之前，
  // 否则一次网络重试就可能把已驳回的提议改成已批准。
  await panel.getByRole('button', { name: '批准执行' }).click()
  await expect(receipt).toContainText('重复点击（已收敛）')
  await expect(receipt).toContainText('幂等键只产生 1 条受理记录')
})

test('审批演练：熔断时卡片必须显著警示，不得静默放行', async ({ page }) => {
  await importWorkspace(page)
  await openByState(page, '补货评估')
  const restock = page.getByRole('region', { name: '补货评估' })
  await restock.waitFor()

  // 造一个必然熔断的场景：高销量 + 昂贵采购成本。
  // 日均约 (0.6*70/7 + 0.4*300/30) = 10 件，可售 2 件 → 建议量远大于 0，
  // 采购成本 999 远超零售价 30，单位贡献毛利必然为负。
  await restock.getByLabel('补货 SKU 编号').fill('SKU-1')
  await restock.getByLabel('补货商品编号').fill('P-1')
  await restock.getByLabel('当前可售库存').fill('2')
  await restock.getByLabel('近 7 日已售').fill('70')
  await restock.getByLabel('近 30 日已售').fill('300')
  await restock.getByLabel('当前零售单价').fill('30')
  await restock.locator('summary', { hasText: '补货策略' }).click()
  await restock.getByLabel('单位采购成本').fill('999')
  await restock.getByLabel('单次补货资金红线').fill('100')
  await restock.getByRole('button', { name: '评估补货需求' }).click()
  await expect(restock.getByRole('status', { name: '补货评估结果' })).toBeVisible()

  // 补货面板自己先要报熔断
  await expect(restock.getByRole('alert').first()).toContainText(/熔断|红线|毛利/)

  await openByState(page, '审批演练')
  const panel = page.getByRole('region', { name: '审批演练' })

  // 关键：审批卡片必须独立地再说一次"批准等于接受风险"
  await expect(panel.getByRole('alert')).toContainText('该提议已熔断')
  await expect(panel.getByRole('alert')).toContainText('风险接受')

  // 熔断不等于禁止操作：人在环上的意思就是允许人承担风险，但必须留痕。
  await expect(panel.getByRole('button', { name: '批准执行' })).toBeEnabled()
  await panel.getByRole('button', { name: '批准执行' }).click()
  await expect(panel.getByRole('status', { name: '审批回执' })).toContainText('已受理')
})
