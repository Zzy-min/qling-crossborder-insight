import { basename, resolve } from 'node:path'
import { expect, gotoReport, importWorkspace, startLocalAnalysis, test } from '../guard'
import { installBailianMock } from '../mock-bailian'
import { openAdvanced } from '../../e2e/advanced-controls'

const PRODUCTS = 'tests/swarm/fixtures/gan-products.csv'
const REVIEWS = 'tests/swarm/fixtures/gan-reviews.csv'

test('P2 导入异常数据不破坏工作区', async ({ page, guard }) => {
  await installBailianMock(page)
  await page.goto('/')
  await openAdvanced(page, '工作区设置')
  await openAdvanced(page, '仅替换演示评论')
  await openAdvanced(page, '字段映射模板')

  await importWorkspace(page, PRODUCTS, REVIEWS)
  await startLocalAnalysis(page)
  await guard.step('建立基线工作区与报告')

  // 逐个导入异常数据，验证可读错误 + 原工作区不被替换 + 无白屏。
  const cases = [
    { file: 'tests/swarm/fixtures/personal-data.csv', expect: '不接受个人信息字段' },
    { file: 'tests/swarm/fixtures/unknown-product.csv', expect: '未在当前商品数据中找到' },
    { file: 'tests/swarm/fixtures/duplicate-reviewid.csv', expect: '重复但内容不一致' },
    { file: 'tests/swarm/fixtures/empty.csv', expect: '至少需要表头和一行数据' },
    { file: 'tests/swarm/fixtures/header-only.csv', expect: '至少需要表头和一行数据' },
    { file: 'tests/swarm/fixtures/not-csv.txt', expect: '缺少必填字段' },
  ]

  for (const c of cases) {
    await page.getByRole('button', { name: /数据准备/ }).first().click()
    await page.getByLabel('预置商品评论 CSV', { exact: true }).setInputFiles(resolve(c.file))
    await expect(page.getByRole('alert').first()).toContainText(c.expect)
    await expect(page.getByText('用户工作区 · gan-products.csv').first()).toBeVisible()
    await guard.step(`异常导入：${basename(c.file)}`)
  }

  // 超长单元格（动态生成，> 5000 字符）
  const longBody = 'x'.repeat(5001)
  const longCsv = `reviewId,productId,locale,rating,title,body,reviewedAt,verifiedPurchase,sourceUrl\nswarm-long,gan-65w-a,en-US,2,Long,${longBody},2026-07-01,true,fixture:swarm/long`
  await page.getByRole('button', { name: /数据准备/ }).first().click()
  await page.getByLabel('预置商品评论 CSV', { exact: true }).setInputFiles({ name: 'long-cell.csv', mimeType: 'text/csv', buffer: Buffer.from(longCsv) })
  await expect(page.getByRole('alert').first()).toContainText('单元格不得超过')
  await guard.step('异常导入：超长单元格')

  // 损坏备份 JSON
  await page.getByLabel('恢复工作区备份').setInputFiles(resolve('tests/swarm/fixtures/corrupt-backup.json'))
  await expect(page.getByText('备份恢复未生效，原工作区保持不变')).toBeVisible()
  await guard.step('异常导入：损坏备份 JSON')

  // 原报告仍保留。
  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')
  await expect(page.locator('.history-list li')).toHaveCount(1)
  await guard.step('原报告保留')
})
