#!/usr/bin/env node
/**
 * 主 chunk 体积门禁。
 *
 * 为什么需要这个脚本：
 * vite.config.ts 里的 `chunkSizeWarningLimit` 只是**警告阈值**，
 * 超了照样 exit 0。注释里写着"超过则构建失败"是错的——
 * 而错误的门禁比没有门禁更糟：它让人以为有人守着，实际上没有。
 *
 * 这个脚本真的会失败。挂到 `npm run build` 之后。
 *
 * 门限怎么定：不看"理想体积"，看"当前值 + 合理增量"。
 * 门限定得太松拦不住回退，定得太紧每次业务改动都要调，
 * 结果就是有人习惯性地抬门限——那门禁就废了。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** 主 chunk 门限（kB）。当前实测 314.39，留约 20 kB 业务增量余量。 */
export const MAIN_CHUNK_LIMIT_KB = 335

/** 单个 vendor 分块门限（kB）。React 运行时目前 192.58。 */
export const VENDOR_LIMIT_KB = 220

const DIST = join(import.meta.dirname, '..', 'dist', 'assets')

/**
 * 从产物文件名里取体积。
 *
 * Rollup 的文件名里没有体积信息，必须看实际文件大小。
 * 用 kB（1000 字节）而不是 KiB：vite 自己也是按 kB 报的，
 * 两边口径不一致会出现"报告 290 实际 283"这种对不上的情况。
 */
export function measureChunks(dir = DIST) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    throw new Error('找不到 dist/assets：请先运行 vite build')
  }
  return entries
    .filter(name => name.endsWith('.js'))
    .map(name => ({ name, kb: readFileSync(join(dir, name)).length / 1000 }))
}

/**
 * 判定是否超限。
 *
 * 主 chunk 靠文件名识别：vite 给它的是 `index-<hash>.js`。
 * 剩下带 `-vendor` 后缀的是手动分包，各自单独限。
 */
export function checkChunks(chunks = measureChunks()) {
  const failures = []
  for (const chunk of chunks) {
    const isVendor = /-vendor-/.test(chunk.name)
    const isMain = /^index-/.test(chunk.name)
    if (isVendor && chunk.kb > VENDOR_LIMIT_KB) {
      failures.push({ name: chunk.name, kb: chunk.kb, limit: VENDOR_LIMIT_KB, kind: 'vendor' })
    }
    if (isMain && chunk.kb > MAIN_CHUNK_LIMIT_KB) {
      failures.push({ name: chunk.name, kb: chunk.kb, limit: MAIN_CHUNK_LIMIT_KB, kind: 'main' })
    }
  }
  return failures
}

if (process.argv[1] && process.argv[1].endsWith('check-bundle.mjs')) {
  const failures = checkChunks()
  if (failures.length === 0) {
    const main = measureChunks().find(chunk => /^index-/.test(chunk.name))
    console.log(`主 chunk ${main ? main.kb.toFixed(2) : '?'} kB / 门限 ${MAIN_CHUNK_LIMIT_KB} kB —— 通过`)
    process.exit(0)
  }
  for (const failure of failures) {
    const label = failure.kind === 'main' ? '主 chunk' : 'vendor 分块'
    console.error(`${label} ${failure.name} = ${failure.kb.toFixed(2)} kB，超过门限 ${failure.limit} kB`)
  }
  console.error('请先做代码分割（React.lazy / manualChunks），不要直接抬门限。')
  process.exit(1)
}
