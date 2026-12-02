import { expect, gotoReport, historyCount, importWorkspace, startLocalAnalysis, test } from '../guard'
import { installBailianMock, type BailianMockState } from '../mock-bailian'
import { openAdvanced } from '../../e2e/advanced-controls'

const PRODUCTS = 'tests/swarm/fixtures/gan-products.csv'
const REVIEWS = 'tests/swarm/fixtures/gan-reviews.csv'

test.use({ viewport: { width: 390, height: 844 } })

test('P5 在线增强（mock 百炼，移动视口）', async ({ page, guard }) => {
  const mockState: BailianMockState = { mode: 'normal', delayMs: 300, calls: 0 }
  await installBailianMock(page, mockState)
  await page.goto('/')
  await openAdvanced(page, '工作区设置')
  await openAdvanced(page, '字段映射模板')

  await importWorkspace(page, PRODUCTS, REVIEWS)
  await startLocalAnalysis(page)
  await expect(page.getByText('百炼可用')).toBeVisible()
  await guard.step('本地分析完成，百炼已配置')

  await page.getByRole('checkbox', { name: /同意本次在线处理/ }).check()

  // 点击后先等请求真正发出（运行已启动），再等按钮恢复可用（运行结束）。
  // 这样不依赖转瞬即逝的「分析中…」文案，对快速失败（500/超时）也稳定。
  const runOnline = async (afterStart?: () => Promise<void>) => {
    const before = mockState.calls ?? 0
    await page.getByRole('button', { name: '运行百炼增强' }).click()
    await expect.poll(() => mockState.calls ?? 0, { timeout: 10_000 }).toBeGreaterThan(before)
    if (afterStart) await afterStart()
    // 单步预算 15s：mock 模式下（含 500/超时回退）都能在此时间内完成。
    await expect(page.getByRole('button', { name: '运行百炼增强' })).toBeEnabled({ timeout: 12_000 })
  }

  const checkHistory = async (expected: number) => {
    await gotoReport(page)
    await openAdvanced(page, '比较两个历史版本')
    await expect.poll(() => historyCount(page), { timeout: 15_000 }).toBe(expected)
  }

  // 变体 ① 正常：在线增强，报告热替换为在线模式。
  mockState.mode = 'normal'
  mockState.delayMs = 300
  await runOnline()
  await expect(page.getByRole('definition').filter({ hasText: '百炼增强' })).toBeVisible()
  await checkHistory(2)
  await expect(page.locator('.history-list li').first()).toContainText('在线增强')
  await guard.step('变体① 正常在线增强，历史 2')

  // 变体 ② 延迟 3s 期间连点 3 次：历史不因连点重复。
  mockState.mode = 'normal'
  mockState.delayMs = 3000
  await runOnline(async () => {
    for (let i = 0; i < 3; i += 1) {
      await page.getByRole('button', { name: '分析中…' }).click({ force: true, timeout: 800 }).catch(() => {})
      // eslint-disable-next-line no-restricted-properties -- 3s 延迟变体里把三次强制点击隔开 120ms，避免同一次点击被当成连点；间隔是场景设定，不是在等 UI 条件。
      await page.waitForTimeout(120)
    }
  })
  await checkHistory(3)
  await guard.step('变体② 延迟连点不重复，历史 3')

  // 变体 ③ 返回 500：保留本地报告 + 可读错误，不白屏。
  mockState.mode = 'fail500'
  mockState.delayMs = 0
  await runOnline()
  await expect(page.locator('.ai-state')).toHaveText('已回退本地规则')
  await expect(page.getByRole('alert').filter({ hasText: /回退|暂不可用|失败/ }).first()).toBeVisible()
  await checkHistory(4)
  await guard.step('变体③ 500 回退，历史 4')

  // 变体 ④ 超时：同样回退，不白屏。
  mockState.mode = 'timeout'
  mockState.delayMs = 0
  await runOnline()
  await expect(page.locator('.ai-state')).toHaveText('已回退本地规则')
  await checkHistory(5)
  await guard.step('变体④ 超时回退，历史 5')
})
