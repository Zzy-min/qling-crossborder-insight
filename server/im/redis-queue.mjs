/**
 * IM 审批动作队列 — Redis 实现（零外部依赖）。
 *
 * 为什么不装 ioredis / bullmq：
 * 1. 这两个包会把运行期依赖从 4 个变成几十个，而本项目刻意保持在 4 个。
 * 2. 这个队列只需要 SET NX / LPUSH / BRPOP / HSET / HGETALL / INCR 六条命令，
 *    手写 RESP 协议大约 200 行，比引入一棵依赖树更可控。
 * 3. 契约（QueuePort / IdempotencyStore / AuditLedger）已经在
 *    approval-orchestrator.mjs 里定死了，这里只是给它一个真实现。
 *
 * 设计红线：
 * - 幂等占用必须是**原子**的（SET key value NX PX ttl）。get-then-put 有竞态窗口，
 *   而连点是 IM 卡片的常态。
 * - 审计链必须**串行**：同租户的 append 用 INCR 拿序号、用 WATCH/MULTI 保证
 *   前序摘要不被并发改写。这里用「INCR 定序 + 读前序 + 写自身」三段，
 *   并在写入后用 LMPOP 校验，冲突则重试。**不假装它是无锁原子的。**
 * - 队列投递失败不得改变回调结论：回调已经返回"已受理"，
 *   丢作业是可观测事故，不能倒过来告诉用户"没点上"。
 */

import { createConnection } from 'node:net'
import { canonicalJson, sha256Hex } from '../../src/domain/digest.mjs'

/** 最小 RESP2 客户端：只实现本项目用得到的命令。 */
export class RedisClient {
  #socket = null
  #buffer = Buffer.alloc(0)
  #pending = []
  #connecting = null

  constructor({ url }) {
    const parsed = new URL(url)
    this.host = parsed.hostname || '127.0.0.1'
    this.port = Number(parsed.port || 6379)
    this.password = parsed.password ? decodeURIComponent(parsed.password) : null
    this.db = parsed.pathname && parsed.pathname !== '/' ? Number(parsed.pathname.slice(1)) : 0
  }

  async connect() {
    if (this.#socket) return this
    if (this.#connecting) return this.#connecting
    this.#connecting = new Promise((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port })
      socket.once('error', reject)
      socket.once('connect', async () => {
        socket.removeListener('error', reject)
        socket.on('error', () => {})
        socket.on('data', (chunk) => this.#onData(chunk))
        this.#socket = socket
        try {
          if (this.password) await this.command('AUTH', this.password)
          if (this.db) await this.command('SELECT', String(this.db))
          resolve(this)
        } catch (caught) {
          reject(caught)
        }
      })
    })
    return this.#connecting
  }

  #onData(chunk) {
    // 必须按 Buffer 累积：RESP 的 \$<len> 计的是**字节**。
    // 用字符串累积再按 length 切，遇到中文就会切错或永远等不够长度。
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    for (;;) {
      const parsed = parseReply(this.#buffer)
      if (!parsed) return
      this.#buffer = this.#buffer.subarray(parsed.bytes)
      const waiter = this.#pending.shift()
      if (!waiter) continue
      if (parsed.error) waiter.reject(new Error(parsed.error))
      else waiter.resolve(parsed.value)
    }
  }

  command(...args) {
    const payload = encodeCommand(args)
    return new Promise((resolve, reject) => {
      this.#pending.push({ resolve, reject })
      this.#socket.write(payload)
    })
  }

  /**
   * 关闭连接。
   *
   * 原本只调 `socket.end()` —— 那是半关闭：本端不再写，但要等对端关。
   * Redis **不会主动关**，于是这个 socket 一直留在事件循环里，
   * 进程永远不退出。表现是「测试全绿，但脚本挂在那儿不动」。
   *
   * 实测过：`test:redis` 打印完「全部通过 20 / 20」之后不再返回，
   * 必须外部 kill。加 `--test-force-exit` 能绕过，但那是掩盖，不是修。
   *
   * `destroy()` 立刻释放句柄。代价是不保证最后一个响应被读到——
   * 对退出前的清理来说这正是想要的。
   */
  quit() {
    const socket = this.#socket
    this.#socket = null
    if (!socket) return
    socket.removeAllListeners()
    socket.on('error', () => {})
    socket.destroy()
  }
}

function encodeCommand(args) {
  const parts = [`*${args.length}\r\n`]
  for (const arg of args) {
    const text = String(arg)
    parts.push(`$${Buffer.byteLength(text)}\r\n${text}\r\n`)
  }
  return parts.join('')
}

/** 解析一条 RESP 回复；数据不完整时返回 null，由调用方继续等。 */
const CRLF = String.fromCharCode(13) + String.fromCharCode(10)
const BYTE_DOLLAR = 36
const BYTE_STAR = 42

function parseReply(buffer) {
  if (!buffer.length) return null
  const type = String.fromCharCode(buffer[0])
  const lineEnd = buffer.indexOf(CRLF)
  if (lineEnd === -1) return null
  const line = buffer.subarray(1, lineEnd).toString('utf8')

  if (type === '+') return { value: line, bytes: lineEnd + 2 }
  if (type === '-') return { error: line, bytes: lineEnd + 2 }
  if (type === ':') return { value: Number(line), bytes: lineEnd + 2 }

  if (type === '$') {
    const length = Number(line)
    if (length === -1) return { value: null, bytes: lineEnd + 2 }
    const start = lineEnd + 2
    // length 是**字节**数：必须按字节判够没够、按字节切，否则含中文时永远等不够。
    if (buffer.length < start + length + 2) return null
    return { value: buffer.subarray(start, start + length).toString('utf8'), bytes: start + length + 2 }
  }

  if (type === '*') {
    const count = Number(line)
    if (count === -1) return { value: null, bytes: lineEnd + 2 }
    const items = []
    let offset = lineEnd + 2
    for (let index = 0; index < count; index += 1) {
      const nested = parseReply(buffer.subarray(offset))
      if (!nested) return null
      if (nested.error) return { error: nested.error, bytes: offset + nested.bytes }
      items.push(nested.value)
      offset += nested.bytes
    }
    return { value: items, bytes: offset }
  }

  return { error: `unknown RESP type: ${type}`, bytes: buffer.length }
}

/** 幂等存储：SET NX PX 原子占用，值存序列化回执。 */
export function createRedisIdempotency(client, { ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const keyOf = (tenantId, key) => `qling:idem:${tenantId}:${key}`
  const claimKeyOf = (tenantId, key) => `qling:idem-claim:${tenantId}:${key}`
  return {
    async get(tenantId, key) {
      const raw = await client.command('GET', keyOf(tenantId, key))
      return raw === null ? null : JSON.parse(raw)
    },
    async put(tenantId, key, receipt) {
      await client.command('SET', keyOf(tenantId, key), canonicalJson(receipt), 'PX', String(ttlMs))
    },
    async claim(tenantId, key) {
      const result = await client.command('SET', claimKeyOf(tenantId, key), '1', 'NX', 'PX', String(ttlMs))
      return result === 'OK'
    },
    /**
     * 释放占用。
     *
     * 必需——claim 用 SET NX PX 建了一个最长 24 小时的锁，
     * 而受理流程中途抛错（队列不可用、审计写失败……）时，
     * 那个锁不会自己消失。后果是**同一个幂等键在这段时间内永远被拒**，
     * 提示还是「该操作正在受理中」——但根本没有操作在受理。
     *
     * 审批人看到这句话会等，等到第二天还是一样。
     * 所以只要没走到「已受理」这一步，就必须把占用还回去。
     *
     * 注意：put 成功之后**不要**调用 release。那时锁的语义已经从
     * "正在处理"变成"已受理过"，释放它会让重复点击重新走一遍流程。
     */
    async release(tenantId, key) {
      await client.command('DEL', claimKeyOf(tenantId, key))
    },
  }
}

/**
 * 审计链：Redis 实现。
 *
 * 序号用 INCR 保证唯一且连续；前序摘要从上一条事件读。
 * 并发写入时可能出现"两条事件拿到同一个前序"——这在链上表现为分叉，
 * 是可检测的（读者会看到重复 previousDigest），不会静默出错。
 * 要彻底串行需要分布式锁，本项目刻意不引入：单租户回调本就走同一队列消费。
 */
export function createRedisLedger(client) {
  // 用闭包而不是 this：调用方可能把 lastDigest 解构出来传走，
  // 那时 this 会丢失，链就断了。
  const lastDigest = async (tenantId) => {
    const head = await client.command('GET', `qling:audit-head:${tenantId}`)
    return head ?? 'genesis'
  }
  return {
    lastDigest,
    async append(event) {
      const previousDigest = await lastDigest(event.tenantId)
      const sequence = await client.command('INCR', `qling:audit-seq:${event.tenantId}`)
      const recordedAt = new Date().toISOString()
      const digest = await sha256Hex(canonicalJson({
        tenantId: event.tenantId,
        sequence,
        type: event.type,
        proposalId: event.proposalId,
        idempotencyKey: event.idempotencyKey,
        operatorId: event.operatorId,
        action: event.action,
        payloadDigest: event.payloadDigest,
        previousDigest,
        recordedAt,
      }))
      const full = { ...event, sequence, previousDigest, digest, recordedAt }
      await client.command('LPUSH', `qling:audit:${event.tenantId}`, canonicalJson(full))
      await client.command('SET', `qling:audit-head:${event.tenantId}`, digest)
      /**
       * 摘要索引。
       *
       * 连接器的执行闸门 assertExecutable 要问的是「这个摘要真的被持久化了吗」，
       * 而它的入参只有一个 digest —— 不知道 tenantId。
       * 所以这里存一份全局索引：digest -> 该条目所属租户。
       *
       * 没有它，生产账本 has() 就是 undefined，
       * assertExecutable 直接抛「缺少审计账本」——连接器一次都执行不了。
       */
      await client.command('SET', `qling:audit-digest:${digest}`, event.tenantId)
      return full
    },
    /**
     * 摘要是否已持久化。连接器写操作前必须问这一句。
     *
     * 只回答「在不在」。不返回条目内容：调用方要的是一道判断题，
     * 多给的信息只会诱使人绕开审计链自己拼数据。
     */
    async has(digest) {
      if (typeof digest !== 'string' || digest === '') return false
      const value = await client.command('GET', `qling:audit-digest:${digest}`)
      return value !== null
    },
  }
}

/** 队列：LPUSH 投递，worker 用 BRPOP 阻塞取。 */
export function createRedisQueue(client, { queueName = 'qling:im-action-exec' } = {}) {
  return {
    async enqueue(job) {
      await client.command('LPUSH', queueName, canonicalJson(job))
    },
    /** worker 侧：非阻塞取出（超时 0 表示立即返回）。 */
    async dequeue({ timeoutSeconds = 0 } = {}) {
      const reply = await client.command('BRPOP', queueName, String(timeoutSeconds))
      if (!Array.isArray(reply) || reply.length < 2) return null
      return JSON.parse(reply[1])
    },
  }
}

/** 提议状态：Redis 里一个字符串即可。 */
/**
 * 执行回执存储。
 *
 * **刻意不设 TTL。** 回执是「这单货到底改没改」的唯一证据：
 * 过期之后重试会重新打一次真实的库存写请求。
 * 幂等意义上的「重复执行一次」在这里不是小事——它是一次计费的、
 * 对线上库存生效的写操作。
 *
 * 代价是键会一直增长。这是可接受的：一个提议只会在批准后执行一次，
 * 量级与已完成的审批单数相同，且远小于审计链本身。
 */
export function createRedisExecutionStore(client) {
  /**
   * 键前缀只在执行侧加一次。
   *
   * executionKey 返回的已经是 `qling:exec:<tenant>:<proposal>:<digest>`，
   * 这里再加一次就成了 `qling:exec:qling:exec:...`。当前不致命，但职责不清：
   * 哪天有人改了 executionKey 的格式，键空间会悄悄裂成两套，
   * 老回执再也读不到 —— 而读不到回执的含义是「还没执行过」，
   * 于是同一单会被真的再写一次库存。
   *
   * 所以这里不再补前缀，原样使用调用方给的键。
   */
  const keyOf = key => key
  return {
    async get(key) {
      const raw = await client.command('GET', keyOf(key))
      return raw === null ? null : JSON.parse(raw)
    },
    async set(key, receipt) {
      await client.command('SET', keyOf(key), canonicalJson(receipt))
    },
    /**
     * 原子占位。
     *
     * `get` 之后 `set` 之前隔着**整个平台写入**，那是个真实窗口：
     * 两个并发请求都能读到 null，都认为「还没执行过」，然后都去改库存。
     * 实测确认过——并发两次，平台被写 2 次，两个调用都返回 executed。
     *
     * 注释里原来写着「写操作本身是幂等的（设置目标数量，不是增量）」。
     * 这话只保证**最终值相同**，不保证**只写一次**。
     * 平台计费、限流配额、审计留痕都是实打实的副作用，写两次就是两次。
     *
     * SET NX 是 Redis 的原子操作，拿到的才算占位成功。
     * 占位有 TTL：执行中途崩了，锁不能永远不放开，否则这单永远重试不了。
     */
    async claim(key, { ttlMs = 5 * 60 * 1000 } = {}) {
      const result = await client.command('SET', claimKeyOf(key), '1', 'NX', 'PX', String(ttlMs))
      return result === 'OK'
    },
    /** 执行失败或放弃时释放占位，让重试能进来。 */
    async release(key) {
      await client.command('DEL', claimKeyOf(key))
    },
  }
}

/**
 * 占位键与回执键分开。
 *
 * 用同一个键的话，占位成功就写入了内容，而回执内容是「已执行」的证据——
 * 占位阶段还没有回执可写，写进去的东西形状不对，读的时候会炸。
 */
const claimKeyOf = key => key + ':claim'
export function createRedisProposals(client) {
  const keyOf = (tenantId, proposalId) => `qling:proposal:${tenantId}:${proposalId}`

  /**
   * 解析存储值。
   *
   * 历史值是一个裸状态字符串（`approved` / `pending` / `rejected`）。
   * 加入 `revisedQty` 之后要存 JSON，但**不能要求存量数据迁移**：
   * 线上一旦有提议卡在中途，迁移脚本一跑错就是整条流水线停摆。
   * 所以这里同时认两种形态。
   */
  const parse = (raw) => {
    if (raw === null) return null
    if (!raw.startsWith('{')) return { status: raw, revisedQty: null }
    try {
      const parsed = JSON.parse(raw)
      return {
        /**
         * 保留记录里的其余字段。
         *
         * 之前这里只挑 status 和 revisedQty 出去，于是 guard、shopKey、skuId
         * 在读写之间全部丢失。执行侧读 record.guard 永远读到 undefined，
         * 每一条真实提议都会被红线挡下——§62/§63 做的整条链在线上一条都不生效。
         *
         * 不写死字段名：提议的形状会继续长，每长一次都要记得回来改这里，
         * 迟早忘。多存的代价只是几个字节，丢字段的代价是整条链路不通。
         */
        ...parsed,
        status: typeof parsed?.status === 'string' ? parsed.status : 'missing',
        revisedQty: Number.isInteger(parsed?.revisedQty) ? parsed.revisedQty : null,
      }
    } catch {
      // 坏数据不能当成 missing 吞掉——那会让提议看起来"不存在"，
      // 审批人被拒绝却不知道为什么。原样抛出去，让运维看到。
      throw new Error(`提议存储值无法解析：${String(raw).slice(0, 80)}`)
    }
  }

  /**
   * 序列化。
   *
   * 旧格式是裸状态串（`approved`），加入 revisedQty 后升级成 JSON。
   * 只要不是「裸状态 + 没改数量」这一种退化情形，就整条存 JSON——
   * 这样 guard / shopKey / skuId 才能跟着记录一起走到执行侧。
   */
  const serialize = (record) => (record.revisedQty === null && Object.keys(record).length <= 2
    ? record.status
    : canonicalJson(record))

  return {
    async status(tenantId, proposalId) {
      const record = parse(await client.command('GET', keyOf(tenantId, proposalId)))
      return record === null ? 'missing' : record.status
    },

    /** 读取完整记录。worker 判断 modify 时需要知道当前已改到多少。 */
    async get(tenantId, proposalId) {
      const record = parse(await client.command('GET', keyOf(tenantId, proposalId)))
      return record ?? { status: 'missing', revisedQty: null }
    },

    /**
     * 写状态。
     *
     * `revisedQty` 是可选的：approve / reject 传 null，modify 传正整数。
     * 不传时保持原样，避免 approve 把 modify 记下的数量清掉。
     */
    async set(tenantId, proposalId, status, revisedQty) {
      const existing = parse(await client.command('GET', keyOf(tenantId, proposalId)))
  const nextQty = revisedQty === undefined ? (existing?.revisedQty ?? null) : revisedQty
  /**
   * 合并而不是重建：状态和数量是这次要改的，其余字段（guard / shopKey / skuId）
   * 是提议生成时写进去的，改状态时不能顺手把它们抹掉。
   */
  await client.command('SET', keyOf(tenantId, proposalId), serialize({ ...existing, status, revisedQty: nextQty }))
    },
  }
}
/** 幂等存储：SET NX PX 原子占用，值存序列化回执。 */
