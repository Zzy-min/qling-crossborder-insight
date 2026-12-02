import { readFile } from 'node:fs/promises'
import { expect, gotoReport, importWorkspace, startLocalAnalysis, test } from '../guard'
import { installBailianMock } from '../mock-bailian'
import { openAdvanced } from '../../e2e/advanced-controls'

const PRODUCTS = 'tests/swarm/fixtures/gan-products.csv'
const REVIEWS = 'tests/swarm/fixtures/gan-reviews.csv'

// 刷新后「已从本机恢复」状态出现在「工作区设置」折叠面板内，且随后会被自动保存
// 状态覆盖为「已保存到本机」。二者都证明已从本机恢复（而非演示模式）。
async function assertRestored(page: import('@playwright/test').Page) {
  await openAdvanced(page, '工作区设置')
  const status = page.locator('section[aria-label="本地工作区保存"] p[role=status]')
  await expect(status).toBeVisible()
  await expect.poll(async () => (await status.innerText()).trim(), { timeout: 15_000 }).toMatch(/已从本机恢复|已保存到本机/)
  await expect(page.getByText('用户工作区 · gan-products.csv').first()).toBeVisible()
}

test('P4 刷新恢复与备份还原', async ({ page, guard }) => {
  await installBailianMock(page)
  await page.goto('/')
  await openAdvanced(page, '工作区设置')
  await openAdvanced(page, '字段映射模板')

  await importWorkspace(page, PRODUCTS, REVIEWS)
  await startLocalAnalysis(page)
  await page.getByLabel('到岸成本', { exact: true }).fill('10')
  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')
  await expect(page.locator('.history-list li')).toHaveCount(1)
  await guard.step('分析并编辑成本，历史 1 条')

  await page.reload()
  await assertRestored(page)
  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')
  await expect(page.locator('.history-list li')).toHaveCount(1)
  await guard.step('第一次刷新：已从本机恢复，历史不变')

  await page.reload()
  await assertRestored(page)
  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')
  await expect(page.locator('.history-list li')).toHaveCount(1)
  await guard.step('第二次刷新：历史仍不变')

  const backupDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出工作区 JSON 备份' }).click()
  const backupContent = await readFile((await (await backupDownload).path())!, 'utf8')
  const backup = JSON.parse(backupContent)
  expect(backup.schemaVersion).toBe('qling-workspace-backup/4')
  expect(backup.workspace.pricing.landedCost).toBe(10)
  expect(backupContent).not.toMatch(/apiKey|authorization|accessToken/i)
  await guard.step('导出工作区备份')

  // 改数据
  await page.getByRole('button', { name: /市场机会/ }).first().click()
  await page.getByLabel('到岸成本', { exact: true }).fill('99')
  await expect(page.getByLabel('到岸成本', { exact: true })).toHaveValue('99')
  await guard.step('改到岸成本为 99')

  // 恢复备份
  await page.getByLabel('恢复工作区备份').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(backupContent) })
  await expect(page.getByText('用户工作区 · gan-products.csv').first()).toBeVisible()

  await page.getByRole('button', { name: /市场机会/ }).first().click()
  await expect(page.getByLabel('到岸成本', { exact: true })).toHaveValue('10')
  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')
  await expect(page.locator('.history-list li')).toHaveCount(1)
  await guard.step('恢复备份：成本与历史一致')
})
