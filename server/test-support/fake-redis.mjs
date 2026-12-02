/**
 * 极小的 RESP 服务端。
 *
 * 不假装连到了真 Redis——那需要外部基础设施，测试会变成「有 Redis 才跑」。
 * 这里实现本项目用到的几条命令，验证的是**真实协议往返**：
 * 编码、分帧、流水线、类型解析全都真跑一遍。
 *
 * 边界说清楚：这证明「协议实现正确 + 契约行为正确」，
 * 不证明「和某个特定 Redis 版本兼容」。后者属于部署期的集成测试。
 *
 * 抽成公共模块是因为端到端链路（e2e-chain）也要用它：
 * 两个测试文件各写一份假服务端，迟早会分叉，
 * 而分叉的表现是「其中一个测试绿了，另一个的假服务端根本不支持那条命令」。
 */

import { createServer } from 'node:net'
import { RedisClient } from '../im/redis-queue.mjs'

/** RESP 的分隔符必须用码点构造：写成字面量 \r\n 很容易被上层转义吃掉。 */
const CRLF = String.fromCharCode(13, 10)
const DOLLAR = 36
const STAR = 42

export function createFakeRedis() {
  const store = new Map()
  const lists = new Map()
  const counters = new Map()
  const received = []
  const sockets = new Set()

  function parseRequest(buffer) {
    if (!buffer.length || buffer[0] !== STAR) return null
    const lineEnd = buffer.indexOf(CRLF)
    if (lineEnd === -1) return null
    const count = Number(buffer.subarray(1, lineEnd).toString('utf8'))
    let offset = lineEnd + 2
    const args = []
    for (let index = 0; index < count; index += 1) {
      if (buffer[offset] !== DOLLAR) return null
      const start = buffer.indexOf(CRLF, offset)
      if (start === -1) return null
      const length = Number(buffer.subarray(offset + 1, start).toString('utf8'))
      const begin = start + 2
      // length 是字节数，必须按字节判够没够、按字节切。
      if (buffer.length < begin + length + 2) return null
      args.push(buffer.subarray(begin, begin + length).toString('utf8'))
      offset = begin + length + 2
    }
    return { args, bytes: offset }
  }

  const simple = value => '+' + value + CRLF
  const bulk = value => (value === null ? '$' + -1 + CRLF : '$' + Buffer.byteLength(value) + CRLF + value + CRLF)
  const integer = value => ':' + value + CRLF

  function replyFor(args) {
    const [command, ...rest] = args
    const name = command.toUpperCase()
    if (name === 'SET') {
      const [key, value, ...options] = rest
      const nx = options.some(option => option.toUpperCase() === 'NX')
      if (nx && store.has(key)) return bulk(null)
      store.set(key, value)
      return simple('OK')
    }
    if (name === 'GET') return bulk(store.has(rest[0]) ? store.get(rest[0]) : null)
    if (name === 'DEL') {
      // 真实 Redis 的 DEL 返回删除的键数量，不存在的键不计入。
      // 少实现这一条会导致「释放占位」在生产代码里抛 ERR unknown command——
      // 而那只在失败路径上发生，单测全绿也发现不了。
      let removed = 0
      for (const key of rest) {
        if (store.delete(key)) removed += 1
        lists.delete(key)
      }
      return integer(removed)
    }
    if (name === 'INCR') {
      // 与真实 Redis 对齐：非整数值直接报错，不当成 0。
      // 假服务端一旦"宽容"，靠故障驱动的测试会静默失效——
      // 测试照样绿，只是根本没进故障分支。
      const existing = store.get(rest[0])
      if (existing !== undefined && !/^-?\d+$/.test(existing)) {
        return '-ERR value is not an integer or out of range' + CRLF
      }
      const next = Number(existing ?? counters.get(rest[0]) ?? 0) + 1
      counters.set(rest[0], next)
      store.set(rest[0], String(next))
      return integer(next)
    }
    if (name === 'LPUSH') {
      const [key, ...values] = rest
      const list = lists.get(key) ?? []
      for (const value of values) list.unshift(value)
      lists.set(key, list)
      return integer(list.length)
    }
    if (name === 'BRPOP') {
      const [key] = rest
      const list = lists.get(key) ?? []
      if (!list.length) return '*-1' + CRLF
      const value = list.shift()
      lists.set(key, list)
      return '*' + 2 + CRLF + bulk(key) + bulk(value)
    }
    return '-ERR unknown command ' + command + CRLF
  }

  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const parsed = parseRequest(buffer)
        if (!parsed) return
        buffer = buffer.subarray(parsed.bytes)
        received.push(parsed.args)
        socket.write(replyFor(parsed.args))
      }
    })
  })

  return {
    server,
    received,
    store,
    lists,
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      return 'redis://127.0.0.1:' + server.address().port
    },
    async close() {
      // server.close() 只停止接受新连接，已有连接会让它一直挂着。
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

export async function withRedis(fn) {
  const fake = createFakeRedis()
  const url = await fake.listen()
  const client = await new RedisClient({ url }).connect()
  try {
    await fn({ client, fake })
  } finally {
    client.quit()
    await fake.close()
  }
}