import { resolve } from 'node:path'
import { expect, test } from './guard'
import { mulberry32 } from './rng'
import { installBailianMock } from './mock-bailian'

// Seeded chaos monkeys (brief §6). All randomness flows through mulberry32 —
// no Math.random — so a fixed seed reproduces the exact action log.

const SEED = Number(process.env.SWARM_SEED ?? '1')
const STEPS = 150
// 每次动作后固定静置，让应用的异步过渡（本地保存 debounce 350ms、百炼 mock 300ms）在
// 下一个动作前完成，保证同 seed 下动作日志可逐字复现。「开始分析」触发约 1s 的舞台动画
// 与页面跳转，单独给更长静置。
const SETTLE_MS = 500
const ANALYSIS_SETTLE_MS = 1200

const CLICK_SELECTOR = 'button, summary, a[href^="#"], input:not([type=file]):not([type=radio]), select, textarea, [role=tab]'
const TEXT_SELECTOR = 'input[type=text], input[type=number], textarea, select'
const FILE_SELECTOR = 'input[type=file]'

const INPUT_VALUES = ['', '-1', '0', '1e12', '49.99', '🔥 emoji', 'A'.repeat(200), '<script>window.__swarmX=1</script>']
const FILE_POOL = [
  'tests/swarm/fixtures/gan-products.csv',
  'tests/swarm/fixtures/gan-reviews.csv',
  'tests/swarm/fixtures/personal-data.csv',
  'tests/swarm/fixtures/duplicate-reviewid.csv',
  'tests/swarm/fixtures/header-only.csv',
  'public/samples/reviews-template.csv',
  'public/samples/products-seller-template.csv',
  'public/samples/reviews-seller-template.csv',
]
const KEYS = ['Escape', 'Tab']

interface Candidate { i: number; tag: string; text: string }

async function collect(page: import('@playwright/test').Page) {
  return page.evaluate(([clickSel, textSel, fileSel]) => {
    const pick = (sel: string, filter: (el: Element) => boolean) => Array.from(document.querySelectorAll(sel)).map((el, i) => ({ el, i }))
      .filter(({ el }) => filter(el))
      .map(({ el, i }) => ({ i, tag: el.tagName.toLowerCase(), text: (el.textContent || '').trim().slice(0, 40), label: el.getAttribute('aria-label') || '' }))
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && !(el as HTMLInputElement).disabled
    }
    const clickable = pick(clickSel, visible)
    const texts = pick(textSel, visible)
    const files = Array.from(document.querySelectorAll(fileSel)).map((el, i) => ({ i, label: el.getAttribute('aria-label') || el.getAttribute('name') || `file-${i}` }))
    return { clickable, texts, files }
  }, [CLICK_SELECTOR, TEXT_SELECTOR, FILE_SELECTOR] as const)
}

async function actClick(page: import('@playwright/test').Page, c: Candidate) {
  await page.evaluate(({ sel, i }) => {
    const el = Array.from(document.querySelectorAll(sel))[i] as HTMLElement | undefined
    if (!el) return
    el.scrollIntoView({ block: 'center', inline: 'center' })
    el.click()
  }, { sel: CLICK_SELECTOR, i: c.i })
}

async function actFill(page: import('@playwright/test').Page, c: Candidate, value: string) {
  await page.evaluate(({ sel, i, value }) => {
    const el = Array.from(document.querySelectorAll(sel))[i] as HTMLSelectElement | HTMLTextAreaElement | HTMLInputElement | undefined
    if (!el) return
    if (el.tagName === 'SELECT') {
      el.value = value
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
      setter.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }, { sel: TEXT_SELECTOR, i: c.i, value })
}

async function waitForShell(page: import('@playwright/test').Page) {
  await page.waitForSelector('.workspace-shell', { timeout: 10_000 }).catch(() => {})
}

async function runMonkey(page: import('@playwright/test').Page, guard: import('./guard').Guard, seed: number, viewport: { width: number; height: number }) {
  guard.seedValue = seed
  await page.setViewportSize(viewport)
  await installBailianMock(page)
  page.on('download', (download) => { void download.path().catch(() => {}) })
  await page.goto('/')
  await waitForShell(page)
  await guard.step('初始加载', { screenshot: true })

  const rng = mulberry32(seed)
  for (let n = 0; n < STEPS; n += 1) {
    const roll = rng() * 100
    let description = ''
    let act: () => Promise<void> = async () => {}
    if (roll < 60) {
      const { clickable } = await collect(page)
      if (clickable.length) {
        const c = clickable[Math.floor(rng() * clickable.length)]
        description = `click ${c.tag}#${c.i} "${c.text}"`
        act = async () => { await actClick(page, c) }
      } else {
        description = 'click (none)'
      }
    } else if (roll < 80) {
      const { texts } = await collect(page)
      if (texts.length) {
        const c = texts[Math.floor(rng() * texts.length)]
        const value = INPUT_VALUES[Math.floor(rng() * INPUT_VALUES.length)]
        description = `fill ${c.tag}#${c.i} "${value}"`
        act = async () => { await actFill(page, c, value) }
      } else {
        description = 'fill (none)'
      }
    } else if (roll < 85) {
      const { files } = await collect(page)
      if (files.length) {
        const f = files[Math.floor(rng() * files.length)]
        const path = FILE_POOL[Math.floor(rng() * FILE_POOL.length)]
        description = `file "${f.label}" <- ${path}`
        act = async () => { await page.locator(FILE_SELECTOR).nth(f.i).setInputFiles(resolve(path)).catch(() => {}) }
      } else {
        description = 'file (none)'
      }
    } else if (roll < 95) {
      const key = KEYS[Math.floor(rng() * KEYS.length)]
      description = `key ${key}`
      act = async () => { await page.keyboard.press(key) }
    } else if (roll < 98) {
      description = 'reload'
      act = async () => {
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
        await waitForShell(page)
      }
    } else {
      description = 'back'
      act = async () => {
        await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {})
        // 初始 about:blank 在历史里，goBack 可能退回空白页；退回则重新进入应用。
        const url = page.url()
        if (url === 'about:blank' || !url.includes('127.0.0.1:5182')) await page.goto('/').catch(() => {})
        await waitForShell(page)
      }
    }
    // 事件型违规归属“当前动作”：先设动作上下文再执行，使 pageerror 等带上动作序号与描述。
    guard.setIntervalContext(`${guard.id}·action#${n + 1} ${description}`)
    await act()
    guard.logAction(`${String(n + 1).padStart(3, '0')} ${description}`)
    // eslint-disable-next-line no-restricted-properties -- 混沌猴每步后的确定性静置（普通 500ms，「开始分析」1200ms），用来盖过本地保存 debounce 350ms 与百炼 mock 300ms；改成条件等待会改变同 seed 动作日志的可复现性。
    await page.waitForTimeout(description.includes('开始分析') ? ANALYSIS_SETTLE_MS : SETTLE_MS)
    await guard.step(`step ${n + 1}`, { screenshot: (n + 1) % 10 === 0 })
  }
}

test('M1 Chaos Monkey 桌面 1440×900', async ({ page, guard }) => {
  await runMonkey(page, guard, SEED, { width: 1440, height: 900 })
  expect(guard.actionLog.length).toBe(STEPS)
})

test('M2 Chaos Monkey 移动 390×844', async ({ page, guard }) => {
  await runMonkey(page, guard, SEED + 1, { width: 390, height: 844 })
  expect(guard.actionLog.length).toBe(STEPS)
})
