import { expect, test as base, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { consume500, consumeAbort } from './mock-bailian'

// Unified guard fixture for every swarm member (brief §4). Auto-installs:
//  1. pageerror listener
//  2. console.error listener (whitelist below)
//  3. unhandledrejection (via addInitScript → window.__swarmErrors)
//  4. same-origin / api-base response status >= 500 (mock-marked 500s exempt)
//  5. requestfailed (aborts + mock-marked aborts exempt)
//  6. white-screen check (app shell + body text length) after each step()
//  7. history invariant: no duplicate (fingerprint + timestamp) entries per workspace
//  8. per-step timeout
// It also stubs window.print (records calls) and auto-dismisses dialogs.
//
// Event-driven violations (pageerror / console.error / http-5xx / requestfailed
// / unhandledrejection) are attributed to the "current interval": the span after
// the previous step() and before the next one, labelled `ID·after#N·<step>` for
// personas, or `ID·action#N <desc>` for the monkeys.

export interface Violation { rule: string; detail: string; step?: string }
export interface StepRecord { name: string; ms: number; screenshot?: string; bodyLen: number }
export interface SwarmMemberResult {
  id: string
  durationMs: number
  violations: Violation[]
  warnings: string[]
  steps: StepRecord[]
  actionLog: string[]
  seed?: number
  note?: string
}

// console.error whitelist. Each entry must have a documented reason and must
// never mask a real failure (genuine 5xx are still caught by the response
// listener below).
const CONSOLE_ERROR_WHITELIST: RegExp[] = [
  // Chrome 会对任何失败的网络资源（404/500/abort）打印 "Failed to load resource: …"。
  // 这些属网络层错误，已由 response(>=500) 与 requestfailed 守卫单独判定；
  // 404 不构成违规，故此处统一放行，避免把浏览器资源加载日志误判为 JS 错误。
  // 真正的 5xx 与 requestfailed 仍会被对应规则抓到。
  /^Failed to load resource:/,
]

const OUT_DIR = (process.env.SWARM_OUT_DIR ?? join('artifacts', 'swarm', 'latest')).replace(/\\/g, '/')
const activeGuards = new Map<string, Guard>()

function ensureDir(dir: string) {
  try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
}

function sanitize(name: string) {
  return name.replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'step'
}

export class Guard {
  id = ''
  violations: Violation[] = []
  warnings: string[] = []
  steps: StepRecord[] = []
  actionLog: string[] = []
  notes: string[] = []
  seedValue?: number
  startedAt = Date.now()
  private stepIndex = 0
  private reportedDuplicateKeys = new Set<string>()
  private unhandledSeen = 0
  private intervalLabel = ''
  private lastStepAt = Date.now()

  constructor(private page: Page, private stepTimeoutMs = 15_000) {}

  /** The interval label used to attribute event-driven violations. */
  private stepContext(): string {
    return this.intervalLabel || this.id || 'swarm'
  }

  private install() {
    const page = this.page
    page.on('pageerror', (error) => this.violate('pageerror', error.message, this.stepContext()))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text()
        if (!CONSOLE_ERROR_WHITELIST.some((re) => re.test(text))) this.violate('console.error', text, this.stepContext())
      } else if (msg.type() === 'warning') {
        this.warnings.push(msg.text())
      }
    })
    page.on('response', (response) => {
      const status = response.status()
      if (status >= 500) {
        const url = response.url()
        if (consume500(url)) return // mock-marked deliberate 500
        this.violate('http-5xx', `HTTP ${status} ${url}`, this.stepContext())
      }
    })
    page.on('requestfailed', (request) => {
      const url = request.url()
      const err = request.failure()?.errorText ?? ''
      if (err.includes('ERR_ABORTED')) return // app cancelled its own request
      if (consumeAbort(url)) return // mock-marked deliberate abort
      this.violate('requestfailed', `${err || 'unknown'} ${url}`, this.stepContext())
    })
    page.on('dialog', (dialog) => { void dialog.dismiss().catch(() => {}) })
  }

  async init() {
    await this.page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>
      if (!Array.isArray(w.__swarmErrors)) w.__swarmErrors = []
      if (!Array.isArray(w.__swarmPrintCalls)) w.__swarmPrintCalls = []
      window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason
        const text = reason instanceof Error ? reason.message : String(reason)
        ;(w.__swarmErrors as string[]).push(text)
      })
      window.print = () => { ;(w.__swarmPrintCalls as number[]).push(Date.now()) }
    })
  }

  violate(rule: string, detail: string, step?: string) {
    this.violations.push({ rule, detail, step: step ?? this.stepContext() })
  }

  note(note: string) {
    this.notes.push(note)
  }

  logAction(description: string) {
    this.actionLog.push(description)
  }

  /** Override the interval label (used by the monkeys to carry the action). */
  setIntervalContext(label: string) {
    this.intervalLabel = label
  }

  private async readState() {
    return this.page.evaluate(async () => {
      const w = window as unknown as Record<string, unknown>
      const bodyLen = document.body.innerText.length
      const shell = !!document.querySelector('.workspace-shell') && !!document.querySelector('.process-rail')
      const unhandled = Array.isArray(w.__swarmErrors) ? [...(w.__swarmErrors as string[])] : []
      let runs: Array<{ id: string; workspaceId: string; archiveDigest: string; evidenceDigest: string; generatedAt: string }> = []
      try {
        runs = await new Promise((resolveRuns) => {
          const req = indexedDB.open('qling-seller-workspaces')
          req.onerror = () => resolveRuns([])
          req.onsuccess = () => {
            try {
              const db = req.result
              if (!db.objectStoreNames.contains('analysisRuns')) { resolveRuns([]); return }
              const tx = db.transaction('analysisRuns', 'readonly')
              const getAll = tx.objectStore('analysisRuns').getAll()
              getAll.onsuccess = () => resolveRuns((getAll.result ?? []).map((r) => ({
                id: (r as Record<string, unknown>).id,
                workspaceId: (r as Record<string, unknown>).workspaceId,
                archiveDigest: (r as Record<string, unknown>).archiveDigest,
                evidenceDigest: (r as Record<string, unknown>).evidenceDigest,
                generatedAt: ((r as { report?: { generatedAt?: string } }).report?.generatedAt ?? ''),
              })))
              getAll.onerror = () => resolveRuns([])
            } catch { resolveRuns([]) }
          }
        })
      } catch { runs = [] }
      return { bodyLen, shell, unhandled, runs }
    })
  }

  private checkWhiteScreen(state: { shell: boolean; bodyLen: number }, stepName: string) {
    if (!state.shell || state.bodyLen <= 50) this.violate('white-screen', `shell=${state.shell} bodyLen=${state.bodyLen}`, stepName)
  }

  private checkUnhandled(state: { unhandled: string[] }, stepName: string) {
    const fresh = state.unhandled.slice(this.unhandledSeen)
    this.unhandledSeen = state.unhandled.length
    for (const err of fresh) this.violate('unhandledrejection', err, stepName)
  }

  private checkHistoryDuplicates(runs: Array<{ workspaceId: string; evidenceDigest: string; generatedAt: string }>, stepName: string) {
    const counts = new Map<string, number>()
    for (const run of runs) {
      // 同一工作区内，同一份报告（相同指纹+时间戳）被存两次 → 重复。
      // 按 workspaceId 区分：备份恢复会用新的工作区 id 重新落库同一份运行，
      // 跨工作区的相同指纹+时间戳是合法恢复，不算重复。
      const key = `fingerprint:${run.workspaceId}|${run.evidenceDigest}|${run.generatedAt}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    for (const [key, n] of counts) {
      if (n > 1 && !this.reportedDuplicateKeys.has(key)) {
        this.reportedDuplicateKeys.add(key)
        this.violate('history-duplicate', `指纹+时间戳重复（${key}）`, stepName)
      }
    }
  }

  async step(name: string, opts: { screenshot?: boolean } = {}) {
    const index = this.stepIndex++
    const stepName = `${this.id}·${index + 1}·${name}`
    const wantShot = opts.screenshot !== false
    const intervalMs = Date.now() - this.lastStepAt
    const record: StepRecord = { name, ms: intervalMs, bodyLen: 0 }
    try {
      const state = await this.readState()
      record.bodyLen = state.bodyLen
      this.checkWhiteScreen(state, stepName)
      this.checkUnhandled(state, this.stepContext())
      this.checkHistoryDuplicates(state.runs, stepName)
      if (index > 0 && intervalMs > this.stepTimeoutMs) this.violate('step-timeout', `${name} 区间用时 ${intervalMs}ms（>${this.stepTimeoutMs}ms）`, stepName)
      if (intervalMs > 3000) this.warnings.push(`单步较慢：${name} ${intervalMs}ms`)
      if (wantShot) {
        const dir = `${OUT_DIR}/screens/${this.id}`
        ensureDir(dir)
        const file = `${dir}/${String(index).padStart(3, '0')}-${sanitize(name)}.png`
        await this.page.screenshot({ path: file, fullPage: false })
        record.screenshot = `screens/${this.id}/${String(index).padStart(3, '0')}-${sanitize(name)}.png`
      }
    } catch (error) {
      this.violate('step-error', error instanceof Error ? error.message : String(error), stepName)
    }
    this.steps.push(record)
    this.lastStepAt = Date.now()
    this.intervalLabel = `${this.id}·after#${index + 1}·${name}`
  }

  /** Final invariant check + failure screenshot, called from afterEach when the
   *  test body itself failed (e.g. an expect timeout), so a blank screen is
   *  still surfaced as a white-screen violation rather than only a timeout. */
  async finalCheck(reason: string) {
    try {
      const dir = `${OUT_DIR}/screens/${this.id}`
      ensureDir(dir)
      const file = `${dir}/failure-${sanitize(reason)}.png`
      await this.page.screenshot({ path: file, fullPage: false })
      this.steps.push({ name: `FAILURE:${reason}`, ms: 0, bodyLen: 0, screenshot: `screens/${this.id}/failure-${sanitize(reason)}.png` })
    } catch { /* ignore screenshot failures */ }
    try {
      const state = await this.readState()
      this.checkWhiteScreen(state, `${this.id}·FAILURE·${reason}`)
      this.checkUnhandled(state, this.stepContext())
      this.checkHistoryDuplicates(state.runs, `${this.id}·FAILURE·${reason}`)
    } catch (error) {
      this.violate('step-error', error instanceof Error ? error.message : String(error), `${this.id}·FAILURE·${reason}`)
    }
  }

  finish(): SwarmMemberResult {
    return {
      id: this.id,
      durationMs: Date.now() - this.startedAt,
      violations: this.violations,
      warnings: [...new Set(this.warnings)],
      steps: this.steps,
      actionLog: this.actionLog,
      seed: this.seedValue ?? (process.env.SWARM_SEED ? Number(process.env.SWARM_SEED) : undefined),
      note: this.notes.length ? this.notes.join('; ') : undefined,
    }
  }
}

export const test = base.extend<{ guard: Guard }>({
  guard: async ({ page }, use, testInfo) => {
    const guard = new Guard(page)
    guard.id = testInfo.title.split(/\s+/)[0]
    guard.setIntervalContext(`${guard.id}·before#1`)
    await guard.init()
    guard.install()
    activeGuards.set(testInfo.testId, guard)
    await use(guard)
  },
})

test.afterEach(async ({}, testInfo) => {
  const guard = activeGuards.get(testInfo.testId)
  if (!guard) return
  if (testInfo.status !== 'passed') {
    await guard.finalCheck(testInfo.status)
  }
  const result = guard.finish()
  try {
    const dir = `${OUT_DIR}/members`
    ensureDir(dir)
    writeFileSync(`${dir}/${guard.id}.json`, JSON.stringify(result, null, 2))
  } catch { /* ignore write errors */ }
  if (result.violations.length > 0) {
    const summary = result.violations.slice(0, 12).map((v) => `[${v.rule}]${v.step ? ` @${v.step}` : ''} ${v.detail}`).join(' | ')
    throw new Error(`SWARM GUARD VIOLATIONS (${guard.id}): ${summary}`)
  }
})

export { expect }

// ---------------------------------------------------------------------------
// Shared persona helpers (kept here to respect the §2 file whitelist).
// ---------------------------------------------------------------------------

/** Total number of history entries (the list collapses to 3 by default). */
export async function historyCount(page: Page): Promise<number> {
  const expand = page.getByRole('button', { name: /查看全部 \d+ 条历史/ })
  if (await expand.count()) {
    const match = (await expand.innerText()).match(/(\d+)/)
    if (match) return Number(match[1])
  }
  return page.locator('.history-list li').count()
}

/** Import products + reviews through the DatasetImport flow (creates a workspace). */
export async function importWorkspace(page: Page, productsPath: string, reviewsPath: string) {
  await page.getByLabel('商品 CSV', { exact: true }).setInputFiles(resolve(productsPath))
  await page.getByLabel('评论 CSV', { exact: true }).setInputFiles(resolve(reviewsPath))
  await page.getByRole('button', { name: '读取字段', exact: true }).click()
  await page.getByRole('button', { name: '校验并预览' }).click()
  await expect(page.getByText(/预览：/)).toBeVisible()
  await page.getByRole('checkbox', { name: /我有权使用这些数据/ }).check()
  await page.getByRole('button', { name: '确认导入工作区' }).click()
  await expect(page.getByText('已保存到本机；不会上传或包含 API 密钥')).toBeVisible()
}

export async function startLocalAnalysis(page: Page) {
  await page.getByRole('button', { name: /开始分析/ }).click()
  await expect(page.getByRole('heading', { name: '市场机会，不止一个分数。' })).toBeVisible()
}

export async function gotoReport(page: Page) {
  await page.getByRole('button', { name: /决策报告/ }).first().click()
  await expect(page.getByRole('heading', { name: '决策报告已就绪。' })).toBeVisible()
}
