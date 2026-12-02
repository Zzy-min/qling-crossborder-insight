#!/usr/bin/env node
// verify:swarm runner — runs the seeded persona/monkey swarm once, aggregates
// the JSON reporter output + per-member guard JSON, writes report.md /
// report.html / summary.json, and exits 0/1 with a single final status line.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const PLAYWRIGHT_CLI = join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js')

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
  } catch (error) {
    return (error.stdout || '').toString().trim()
  }
}

function git(args) {
  return run('git', args)
}

function seedFromRevision(revision) {
  const hex = revision.replace(/[^0-9a-fA-F]/g, '')
  if (/^[0-9a-fA-F]{1,8}$/.test(hex) && hex.length > 0) {
    const value = Number.parseInt(hex, 16)
    if (Number.isFinite(value)) return value >>> 0
  }
  let hash = 2166136261
  for (let i = 0; i < revision.length; i += 1) {
    hash ^= revision.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function parseArgs(argv) {
  const args = { seed: undefined, only: undefined, real: false, headed: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--seed') args.seed = argv[++i]
    else if (a === '--only') args.only = argv[++i]
    else if (a === '--real') args.real = true
    else if (a === '--headed') args.headed = true
  }
  return args
}

// Playwright's JSON reporter (1.62) puts the test *title* on the spec node and
// the run status under spec.tests[].results[]. Collect specs (title + tests).
function collectSpecs(node) {
  const out = []
  if (Array.isArray(node)) {
    for (const item of node) out.push(...collectSpecs(item))
  } else if (node && typeof node === 'object') {
    if (Array.isArray(node.tests) && typeof node.title === 'string') out.push(node)
    for (const value of Object.values(node)) out.push(...collectSpecs(value))
  }
  return out
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function fmtMs(ms) {
  return `${(ms / 1000).toFixed(1)}s`
}

function readMember(outDir, id) {
  const path = join(outDir, 'members', `${id}.json`)
  if (!existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function screenshotDataUrl(outDir, rel) {
  if (!rel) return null
  const path = join(outDir, rel)
  if (!existsSync(path)) return null
  const bytes = readFileSync(path)
  if (bytes.length > 2_500_000) return null // keep the HTML a sane size
  return `data:image/png;base64,${bytes.toString('base64')}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const head = git(['rev-parse', 'HEAD']) || 'unknown'
  const shortHead = git(['rev-parse', '--short', 'HEAD']) || 'unknown'
  const dirty = git(['status', '--porcelain']).length > 0
  const seed = args.seed !== undefined ? (Number(args.seed) >>> 0) : seedFromRevision(shortHead)

  const ts = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`
  const outDir = join(ROOT, 'artifacts', 'swarm', stamp)
  mkdirSync(join(outDir, 'members'), { recursive: true })
  mkdirSync(join(outDir, 'screens'), { recursive: true })

  // Optional `--real`: only probe the real API health endpoint (no key is read
  // or printed). When not configured the real enhancement is SKIPPED, never FAIL.
  let realNote = ''
  if (args.real) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5000)
      const health = await fetch('http://127.0.0.1:8787/health', { signal: controller.signal, headers: { Accept: 'application/json' } })
      clearTimeout(timer)
      const json = await health.json().catch(() => null)
      realNote = json?.providerConfigured === true ? 'real-available' : 'real-skipped-not-configured'
    } catch {
      realNote = 'real-skipped-not-configured'
    }
  }

  const env = {
    ...process.env,
    SWARM_OUT_DIR: outDir,
    SWARM_SEED: String(seed),
    SWARM_REAL: realNote === 'real-available' ? '1' : '0',
    SWARM_REAL_NOTE: realNote,
  }

  const playwrightArgs = ['test', '--config=playwright.swarm.config.ts', '--reporter=json']
  // Playwright's --grep matches the full "file › title" id, so anchor to a
  // word-boundary on the member id instead of the start of the string.
  if (args.only) playwrightArgs.push('--grep', `\\b(${args.only.split(',').map((s) => s.trim()).join('|')})\\b`)
  if (args.headed) playwrightArgs.push('--headed')

  const startedAt = Date.now()
  let spawned
  try {
    spawned = spawnSync(process.execPath, [PLAYWRIGHT_CLI, ...playwrightArgs], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (error) {
    console.error(`SWARM FAIL (runner error) ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
  const wallMs = Date.now() - startedAt
  const stdout = (spawned.stdout || '').trim()
  const stderr = (spawned.stderr || '').trim()

  let report = null
  let parseError = ''
  try {
    report = JSON.parse(stdout)
  } catch {
    // Try to locate the JSON object in a noisy stream.
    const open = stdout.lastIndexOf('{"config"')
    const close = stdout.lastIndexOf('}')
    if (open >= 0 && close > open) {
      try { report = JSON.parse(stdout.slice(open, close + 1)) } catch (error) { parseError = String(error) }
    } else {
      parseError = stdout.slice(-4000) || '(empty stdout)'
    }
  }

  const specs = report ? collectSpecs(report) : []
  const members = []
  const seenIds = new Set()

  for (const spec of specs) {
    const id = spec.title.split(/\s+/)[0]
    seenIds.add(id)
    const testNode = spec.tests?.[0]
    const status = testNode?.results?.[0]?.status ?? testNode?.status ?? 'failed'
    const error = testNode?.results?.[0]?.error?.message ?? testNode?.results?.[0]?.error ?? ''
    const member = readMember(outDir, id)
    const guardViolations = member?.violations ?? []
    const cleanError = String(error).replace(/\u001b\[[0-9;]*m/g, '').slice(0, 2000)
    let violations
    if (status === 'passed') {
      violations = guardViolations
    } else if (String(error).includes('SWARM GUARD VIOLATIONS')) {
      // 测试体通过、由守卫 afterEach 抛错 → 守卫违规即真因。
      violations = guardViolations.length ? guardViolations : [{ rule: 'test-failure', detail: cleanError }]
    } else {
      // 测试体失败（如 expect 超时）且守卫捕获了额外违规（如白屏）→ 白屏等首位，test-failure 并列。
      violations = [...guardViolations, { rule: 'test-failure', detail: cleanError }]
    }
    const pass = status === 'passed' && (violations.length === 0)
    members.push({
      id,
      status,
      pass,
      violations: violations ?? [],
      warnings: member?.warnings ?? [],
      steps: member?.steps?.length ?? 0,
      durationMs: member?.durationMs ?? testNode?.results?.[0]?.duration ?? 0,
      seed: member?.seed,
      note: member?.note,
      actionLog: member?.actionLog ?? [],
    })
  }

  // Include members whose JSON exists but were filtered out of the reporter.
  for (const file of (existsSync(join(outDir, 'members')) ? readdirSync(join(outDir, 'members')) : [])) {
    const id = file.replace(/\.json$/, '')
    if (seenIds.has(id)) continue
    const member = readMember(outDir, id)
    members.push({
      id,
      status: 'unknown',
      pass: false,
      violations: [{ rule: 'test-missing', detail: 'reporter 未见该成员结果' }],
      warnings: member?.warnings ?? [],
      steps: member?.steps?.length ?? 0,
      durationMs: member?.durationMs ?? 0,
      seed: member?.seed,
      note: member?.note,
      actionLog: member?.actionLog ?? [],
    })
  }

  const failedIds = members.filter((m) => !m.pass).map((m) => m.id)
  const pass = members.length > 0 && failedIds.length === 0

  const summary = {
    pass,
    head,
    dirty,
    seed,
    durationMs: wallMs,
    outDir,
    ...(realNote ? { real: realNote } : {}),
    members,
  }
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))

  // ---- report.md ----
  const md = []
  md.push(`# SWARM ${pass ? 'PASS' : 'FAIL'} — verify:swarm`)
  md.push('')
  md.push(`- HEAD: \`${head}\``)
  md.push(`- dirty: ${dirty}`)
  md.push(`- seed: ${seed}`)
  md.push(`- 总耗时: ${fmtMs(wallMs)}`)
  md.push(`- 报告目录: ${outDir}`)
  md.push('')
  for (const m of members) {
    md.push(`## ${m.id} ${m.pass ? 'PASS' : 'FAIL'}`)
    md.push(`- 状态: ${m.status} · 步骤 ${m.steps} · ${fmtMs(m.durationMs)}`)
    if (m.seed !== undefined) md.push(`- seed: ${m.seed}`)
    if (m.note) md.push(`- 备注: ${m.note}`)
    if (m.violations.length) {
      md.push('- 违规:')
      for (const v of m.violations) md.push(`  - [${v.rule}]${v.step ? ` @${v.step}` : ''} ${v.detail}`)
    }
    if (m.warnings.length) {
      md.push(`- 告警: ${m.warnings.slice(0, 10).join(' | ')}`)
    }
    if (m.actionLog.length) {
      md.push(`- 动作日志: ${m.actionLog.length} 条（复现: npm run verify:swarm -- --only ${m.id} --seed ${m.seed ?? seed}）`)
    }
    const shots = (readMember(outDir, m.id)?.steps ?? []).filter((s) => s.screenshot).map((s) => s.screenshot)
    if (shots.length) md.push(`- 截图: ${shots.join(' , ')}`)
    md.push('')
  }
  writeFileSync(join(outDir, 'report.md'), md.join('\n'))

  // ---- report.html (single file, offline) ----
  const cards = members.map((m, mi) => {
    const steps = (readMember(outDir, m.id)?.steps ?? []).map((s, si) => {
      const dataUrl = screenshotDataUrl(outDir, s.screenshot)
      return `<div class="shot">${dataUrl ? `<a href="#lb-${mi}-${si}"><img src="${dataUrl}" alt="${escapeHtml(s.name)}"></a>` : `<div class="no-shot">无图</div>`}<span>${escapeHtml(s.name)}</span></div>`
    }).join('')
    const violations = m.violations.map((v) => `<li><b>${escapeHtml(v.rule)}</b>${v.step ? ` <span class="muted">@${escapeHtml(v.step)}</span>` : ''}<br><span class="muted">${escapeHtml(v.detail)}</span></li>`).join('')
    const warnings = m.warnings.length ? `<p class="warn">告警: ${escapeHtml(m.warnings.slice(0, 8).join(' | '))}</p>` : ''
    const log = m.actionLog.length ? `<details><summary>动作日志（${m.actionLog.length} 条）</summary><pre>${escapeHtml(m.actionLog.join('\n'))}</pre></details>` : ''
    return `<section class="card ${m.pass ? 'pass' : 'fail'}">
      <header><h2>${escapeHtml(m.id)}</h2><span class="badge">${m.pass ? 'PASS' : 'FAIL'}</span></header>
      <p class="meta">状态 ${escapeHtml(m.status)} · 步骤 ${m.steps} · ${fmtMs(m.durationMs)}${m.seed !== undefined ? ` · seed ${m.seed}` : ''}${m.note ? ` · ${escapeHtml(m.note)}` : ''}</p>
      ${violations ? `<ul class="violations">${violations}</ul>` : '<p class="ok">无违规</p>'}
      ${warnings}
      ${log}
      <div class="shots">${steps}</div>
    </section>`
  }).join('')

  const lightboxes = members.flatMap((m, mi) => {
    const member = readMember(outDir, m.id)
    return (member?.steps ?? []).map((s, si) => {
      const dataUrl = screenshotDataUrl(outDir, s.screenshot)
      return dataUrl ? `<div class="lb" id="lb-${mi}-${si}"><a class="close" href="#_">×</a><img src="${dataUrl}" alt="${escapeHtml(s.name)}"></div>` : ''
    }).join('')
  }).join('')

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>SWARM ${pass ? 'PASS' : 'FAIL'} — verify:swarm</title>
<style>
:root { color-scheme: light; }
body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 0; background: #f4f6f9; color: #1a202c; }
.wrap { max-width: 1100px; margin: 0 auto; padding: 24px; }
h1 { font-size: 40px; margin: 8px 0; }
h1.pass { color: #0a7a3d; } h1.fail { color: #c53030; }
.meta { color: #4a5568; font-size: 13px; }
.card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px; margin: 18px 0; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
.card header { display: flex; justify-content: space-between; align-items: center; }
.card h2 { margin: 0; }
.badge { font-weight: 700; padding: 3px 12px; border-radius: 999px; color: #fff; }
.card.pass .badge { background: #0a7a3d; } .card.fail .badge { background: #c53030; }
.meta { font-size: 13px; color: #4a5568; }
.muted { color: #718096; font-size: 12px; }
.violations { color: #9b2c2c; background: #fff5f5; border-radius: 6px; padding: 8px 8px 8px 28px; }
.ok { color: #0a7a3d; }
.warn { color: #975a16; font-size: 12px; }
pre { background: #f7fafc; border-radius: 6px; padding: 10px; overflow: auto; font-size: 12px; }
.shots { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; }
.shot { width: 200px; font-size: 11px; color: #4a5568; }
.shot img { width: 200px; height: auto; border: 1px solid #e2e8f0; border-radius: 4px; cursor: zoom-in; }
.no-shot { width: 200px; height: 40px; display: flex; align-items: center; justify-content: center; background: #edf2f7; border-radius: 4px; }
.lb { display: none; position: fixed; inset: 0; background: rgba(0,0,0,.85); z-index: 99; align-items: center; justify-content: center; }
.lb:target { display: flex; }
.lb img { max-width: 95vw; max-height: 95vh; border-radius: 4px; }
.lb .close { position: absolute; top: 12px; right: 24px; color: #fff; font-size: 34px; text-decoration: none; }
</style></head><body><div class="wrap">
<h1 class="${pass ? 'pass' : 'fail'}">SWARM ${pass ? 'PASS' : 'FAIL'}</h1>
<p class="meta">HEAD ${escapeHtml(head)} · dirty ${dirty} · seed ${seed} · 总耗时 ${fmtMs(wallMs)}</p>
<p class="meta">报告目录: ${escapeHtml(outDir)}</p>
${cards}
</div>${lightboxes}</body></html>`
  writeFileSync(join(outDir, 'report.html'), html)

  const reportPath = join(outDir, 'report.html')
  const line = pass
    ? `SWARM PASS ${reportPath}`
    : `SWARM FAIL (${failedIds.join(', ')}) ${reportPath}`
  console.log(line)
  if (stderr) console.error(stderr.slice(-2000))
  process.exit(pass ? 0 : 1)
}

void main()
