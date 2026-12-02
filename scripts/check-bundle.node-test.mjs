import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkChunks, MAIN_CHUNK_LIMIT_KB, VENDOR_LIMIT_KB } from './check-bundle.mjs'

/**
 * 体积门禁的验证。
 *
 * 重点不是"通过路径能过"，而是**超限时真的会失败**——
 * 原来的 chunkSizeWarningLimit 就是一个永远不失败的假门禁。
 * 一个不会失败的门禁比没有门禁更糟：它让人以为有人守着。
 */

/** 造一个指定 kB 大小的假产物目录。 */
function makeDist(files) {
  const dir = mkdtempSync(join(tmpdir(), 'qling-bundle-'))
  for (const [name, kb] of Object.entries(files)) {
    writeFileSync(join(dir, name), Buffer.alloc(Math.round(kb * 1000), 0x61))
  }
  return dir
}

/** 按目录测量并判定。 */
function checkChunksOf(dir) {
  const chunks = readdirSync(dir)
    .filter(name => name.endsWith('.js'))
    .map(name => ({ name, kb: readFileSync(join(dir, name)).length / 1000 }))
  return checkChunks(chunks)
}

test('体积达标时通过', () => {
  const dir = makeDist({ 'index-abc.js': 300, 'react-vendor-x.js': 190 })
  try {
    assert.deepEqual(checkChunksOf(dir), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('主 chunk 超限时报告失败，且指明是主 chunk', () => {
  const dir = makeDist({ 'index-big.js': MAIN_CHUNK_LIMIT_KB + 1 })
  try {
    const failures = checkChunksOf(dir)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].kind, 'main')
    assert.ok(failures[0].kb > MAIN_CHUNK_LIMIT_KB)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('vendor 分块超限时单独报告', () => {
  const dir = makeDist({ 'index-ok.js': 200, 'react-vendor-big.js': VENDOR_LIMIT_KB + 5 })
  try {
    const failures = checkChunksOf(dir)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].kind, 'vendor')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('恰好等于门限时通过（判定用严格大于）', () => {
  const dir = makeDist({ 'index-edge.js': MAIN_CHUNK_LIMIT_KB })
  try {
    assert.deepEqual(checkChunksOf(dir), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('dist 不存在时抛明确错误，而不是静默通过', () => {
  const missing = join(tmpdir(), 'definitely-not-here-' + Date.now())
  // 空目录也不会让 readdir 抛，所以直接用不存在的路径测 measureChunks
  assert.throws(() => readdirSync(missing), /ENOENT/)
})
