import { readFile } from 'node:fs/promises'
import { expect, gotoReport, historyCount, importWorkspace, startLocalAnalysis, test } from '../guard'
import { installBailianMock } from '../mock-bailian'
import { openAdvanced } from '../../e2e/advanced-controls'

const PRODUCTS = 'tests/swarm/fixtures/gan-products.csv'
const REVIEWS = 'tests/swarm/fixtures/gan-reviews.csv'

test('P1 新手卖家走完主流程', async ({ page, guard }) => {
  await installBailianMock(page)
  await page.goto('/')
  await openAdvanced(page, '工作区设置')
  await openAdvanced(page, '字段映射模板')
  await guard.step('打开应用')

  await importWorkspace(page, PRODUCTS, REVIEWS)
  await guard.step('导入商品与评论')

  await startLocalAnalysis(page)
  await expect(page.getByRole('heading', { name: '市场机会，不止一个分数。' })).toBeVisible()
  await guard.step('开始分析后进入机会页')

  await page.getByLabel('售价', { exact: true }).fill('49.99')
  await expect(page.getByLabel('售价', { exact: true })).toHaveValue('49.99')
  await guard.step('改售价 49.99')

  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')
  await expect(page.locator('.history-list li')).toHaveCount(1)
  await expect(page.getByText('分析存档已保存到本机')).toBeVisible()
  await guard.step('决策报告与历史 +1')

  const jsonDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出证据 JSON' }).click()
  const json = await jsonDownload
  expect(json.suggestedFilename()).toMatch(/^qling-insight-\d{4}-\d{2}-\d{2}\.json$/)
  const payload = JSON.parse(await readFile((await json.path())!, 'utf8'))
  expect(payload.schemaVersion).toBe('1.2')
  expect(payload.category).toBe('用户商品集合')

  const memoDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: /导出高管备忘录/ }).click()
  const memo = await memoDownload
  expect(memo.suggestedFilename()).toMatch(/^qling-executive-memo-\d{4}-\d{2}-\d{2}\.html$/)
  const memoHtml = await readFile((await memo.path())!, 'utf8')
  expect(memoHtml).toContain(payload.evidenceIntegrity.digest.toUpperCase())

  await guard.step('导出证据 JSON 与高管备忘录')

  // 全程守卫 0 违规：由 afterEach 统一断言，此处无需再显式断言。
  expect(await historyCount(page)).toBe(1)
})
