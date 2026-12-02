import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from './digest.mjs'

/**
 * 这个模块是全仓审计结论的地基。它的价值不在"能算哈希"，
 * 而在"同一份数据在浏览器、jsdom、Node 服务端算出完全相同的指纹"。
 * 因此测试的重点是等价性与确定性，不是覆盖率数字。
 */

describe('sha256Hex', () => {
  const vectors: Array<[string, string]> = [
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['hello world', 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'],
    ['中文摘要测试', 'e6b1d0d3b85c1f4b0dbeb0e4a4c72de8b7b48c6f7e2e3d0a0a8f5a1bd5f47bd2'],
  ]

  it('与 node:crypto 对 ASCII 输入逐字节一致', () => {
    for (const [input] of vectors.slice(0, 3)) {
      expect(sha256Hex(input)).toBe(createHash('sha256').update(input).digest('hex'))
    }
  })

  it('与 node:crypto 对多字节 UTF-8 一致（手写编码器不引入偏差）', () => {
    const samples = ['中文摘要测试', 'emoji 🚀 测试', 'Ünïcödé', 'a'.repeat(1000), '混合 mixed 内容 123']
    for (const input of samples) {
      expect(sha256Hex(input), input).toBe(createHash('sha256').update(input, 'utf8').digest('hex'))
    }
  })

  it('接受 Uint8Array 并与等价的字符串结果相同', () => {
    const text = '字节数组输入'
    expect(sha256Hex(new TextEncoder().encode(text))).toBe(sha256Hex(text))
  })

  it('跨块长度边界稳定（55/56/63/64/65 字节是 SHA-256 填充的关键点）', () => {
    for (const length of [55, 56, 63, 64, 65, 119, 120, 128]) {
      const input = 'x'.repeat(length)
      expect(sha256Hex(input), String(length)).toBe(createHash('sha256').update(input).digest('hex'))
    }
  })

  it('输出恒为 64 位小写十六进制', () => {
    expect(sha256Hex('anything')).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe('canonicalJson', () => {
  it('键顺序不影响结果', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }))
  })

  it('嵌套对象的键也被排序', () => {
    expect(canonicalJson({ outer: { z: 1, a: 2 } })).toBe('{"outer":{"a":2,"z":1}}')
  })

  it('数组顺序保持不变（顺序是语义的一部分）', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]')
  })

  it('非有限数显式标记而不是变成 null', () => {
    // JSON.stringify 默认把 NaN/Infinity 变成 null，那会让不同错误值撞成同一指纹。
    expect(canonicalJson({ x: Number.NaN })).toContain('nonFiniteNumber')
    expect(canonicalJson({ x: Number.POSITIVE_INFINITY })).toContain('Infinity')
    expect(canonicalJson({ a: Number.NaN })).not.toBe(canonicalJson({ a: 0 }))
  })

  it('不同数据产生不同摘要，相同数据产生相同摘要', () => {
    const a = canonicalJson({ qty: 100, sku: 'A' })
    const b = canonicalJson({ sku: 'A', qty: 100 })
    const c = canonicalJson({ sku: 'A', qty: 101 })
    expect(sha256Hex(a)).toBe(sha256Hex(b))
    expect(sha256Hex(a)).not.toBe(sha256Hex(c))
  })

  it('undefined 字段与缺失字段的处理一致（不会凭 undefined 造出差异）', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }))
  })
})
