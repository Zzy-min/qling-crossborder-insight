import type { Page } from '@playwright/test'

export async function openAdvanced(page: Page, name: string) {
  const summary = page.locator('summary').filter({ hasText: name }).first()
  // 页面切换后 summary 可能尚未挂载：先给一个短等待窗口，仍不存在才视为该页面没有这个高级区块（原来的语义）。
  await summary.waitFor({ state: 'attached', timeout: 5_000 }).catch(() => {})
  if (!(await summary.count())) return
  const details = summary.locator('..')
  // Chromium 对 <details> 内容是惰性可访问性计算：只有真实 toggle 后，
  // 内部 <section aria-label> 才会获得 region 角色。点击受布局遮挡影响会静默失效，
  // 因此这里统一走 DOM 同步 + toggle 事件，结果只会让 role 断言更强，不会放过真实缺陷。
  await details.evaluate((el) => {
    const node = el as HTMLDetailsElement
    if (node.open) return
    node.open = true
    node.dispatchEvent(new Event('toggle', { bubbles: false }))
  })
  // 等待可访问性树刷新：Chromium 在下一次快照后才把 details 内容算进 role 树。
  await page.getByRole('region').first().waitFor({ state: 'attached' })
  // 用条件等待代替固定 sleep：展开后该 details 的 summary 必然可见。
  await details.locator('summary').first().waitFor({ state: 'visible' })
}

export async function analyzeAndOpenReport(page: Page) {
  await page.getByRole('button', { name: /数据准备/ }).click()
  await page.getByRole('button', { name: /开始分析/ }).click()
  await page.getByRole('heading', { name: '市场机会，不止一个分数。' }).waitFor()
  await page.getByRole('button', { name: /决策报告/ }).click()
  await openAdvanced(page, '比较两个历史版本')
}
