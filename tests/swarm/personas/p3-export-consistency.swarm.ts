import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { expect, gotoReport, startLocalAnalysis, test } from '../guard'
import { installBailianMock } from '../mock-bailian'
import { openAdvanced } from '../../e2e/advanced-controls'

const PRODUCTS = 'tests/swarm/fixtures/gan-products.csv'

const attack = 'Charger gets hot. <img src=x onerror="window.__swarmCompromised=true"><script>window.__swarmCompromised=true</script>'
const quoted = `"${attack.replaceAll('"', '""')}"`
const reviewsCsv = `reviewId,productId,locale,rating,title,body,reviewedAt,verifiedPurchase,sourceUrl\nswarm-r1,gan-65w-a,en-US,2,Warm,Charger gets warm under load.,2026-07-20,true,https://example.com/reviews/swarm-r1\nswarm-unsafe-1,gan-65w-a,en-US,1,Hot,${quoted},2026-07-01,true,https://example.com/reviews/swarm-unsafe-1`

async function importWithBuffer(page: import('@playwright/test').Page) {
  await page.getByLabel('商品 CSV', { exact: true }).setInputFiles(resolve(PRODUCTS))
  await page.getByLabel('评论 CSV', { exact: true }).setInputFiles({ name: 'mixed-reviews.csv', mimeType: 'text/csv', buffer: Buffer.from(reviewsCsv) })
  await page.getByRole('button', { name: '读取字段', exact: true }).click()
  await page.getByRole('button', { name: '校验并预览' }).click()
  await expect(page.getByText(/预览：/)).toBeVisible()
  await page.getByRole('checkbox', { name: /我有权使用这些数据/ }).check()
  await page.getByRole('button', { name: '确认导入工作区' }).click()
  await expect(page.getByText('已保存到本机；不会上传或包含 API 密钥')).toBeVisible()
}

test('P3 导出一致性与离线安全', async ({ page, context, guard }) => {
  await installBailianMock(page)
  await page.goto('/')
  await openAdvanced(page, '工作区设置')
  await openAdvanced(page, '字段映射模板')

  await importWithBuffer(page)
  await startLocalAnalysis(page)
  await guard.step('完成分析')

  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')

  const jsonDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出证据 JSON' }).click()
  const payload = JSON.parse(await readFile((await (await jsonDownload).path())!, 'utf8'))
  expect(createHash('sha256').update(payload.evidencePayload).digest('hex')).toBe(payload.evidenceDigest)
  expect(payload.evidenceIntegrity.algorithm).toBe('SHA-256')

  const memoDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: /导出高管备忘录/ }).click()
  const memoHtml = await readFile((await (await memoDownload).path())!, 'utf8')
  expect(memoHtml).toContain(payload.evidenceIntegrity.digest.toUpperCase())
  expect(memoHtml).toContain(payload.scenarioDigest.toUpperCase())
  expect(memoHtml).not.toContain('<script>window.__swarmCompromised=true</script>')
  expect(memoHtml).toContain('&lt;script&gt;window.__swarmCompromised=true&lt;/script&gt;')
  await guard.step('导出并校验 JSON/HTML 指纹')

  // 离线打开：无外部请求、无脚本执行。
  const external: string[] = []
  const offline = await context.newPage()
  await offline.route('**/*', (route) => { external.push(route.request().url()); return route.abort() })
  await offline.setContent(memoHtml)
  // eslint-disable-next-line no-restricted-properties -- 离线打开备忘录后留出固定窗口，确认没有外链请求或脚本执行；要观察的是「什么都没发生」，不能改成等某个元素出现。
  await offline.waitForTimeout(400)
  expect(external.filter((u) => !u.startsWith('data:')).length).toBe(0)
  expect(await offline.evaluate(() => document.querySelectorAll('script, [onerror], [onclick]').length)).toBe(0)
  expect(await offline.evaluate(() => (window as unknown as Record<string, unknown>).__swarmCompromised)).toBeUndefined()
  await offline.close()
  await guard.step('离线打开无外呼无脚本')

  // 第二次分析 → 历史比较 JSON。
  await page.getByRole('button', { name: /数据准备/ }).first().click()
  await startLocalAnalysis(page)
  await gotoReport(page)
  await openAdvanced(page, '比较两个历史版本')
  await expect(page.locator('.history-list li')).toHaveCount(2)

  const a = page.getByLabel('比较参照运行')
  await a.selectOption({ index: 1 })
  const b = page.getByLabel('比较对照运行')
  await b.selectOption({ index: 2 })
  await page.getByLabel('比较商品').selectOption({ index: 1 })
  await page.getByRole('button', { name: '核验并比较历史分析' }).click()
  const compareDownload = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载历史比较 JSON' }).click()
  const comparePayload = JSON.parse(await readFile((await (await compareDownload).path())!, 'utf8'))
  expect(comparePayload.schemaVersion).toBeTruthy()
  expect(comparePayload.digest).toMatch(/^[0-9a-f]{64}$/)
  await guard.step('历史比较 JSON 导出')
})
