import { createApiServer, readQuotaOffset } from './app.mjs'
import { RedisClient } from './im/redis-queue.mjs'
import { createDingTalkAdapter, createFeishuAdapter } from './im/adapters.mjs'
import { createRedisExecutionStore, createRedisIdempotency, createRedisLedger, createRedisProposals, createRedisQueue } from './im/redis-queue.mjs'
import { createExecutionService } from './im/execution-service.mjs'
import { createConnectors, loadCredentialsFromModule, parsePlatforms } from './connector-registry.mjs'
import { runWorker, WORKER_NAME } from './im/im-action-exec.mjs'

/**
 * 服务端进程入口。
 *
 * 两种部署形态：
 * 1. **本机/桌面**（默认）：只起 HTTP，鉴权可选，数据全在客户端 Dexie。
 * 2. **多实例/云端**：配置 REDIS_URL 后，同一个进程额外拉起 im-action-exec worker。
 *    审批回调写进 Redis 队列，worker 在任意实例上消费，重启不丢作业。
 *
 * 刻意不把 worker 拆成独立进程：本项目只有一条队列、吞吐极低，
 * 拆进程带来的运维成本（第二个 systemd unit、第二份环境变量、日志对不齐）
 * 远大于收益。等真需要横向扩容时再拆——但那时队列已经是 Redis，
 * 拆进程只是把 runWorker 挪个入口，不需要改数据层。
 */

const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || 8787)
const redisUrl = process.env.REDIS_URL

/**
 * IM 适配器注册表。
 *
 * 先建成空对象传下去，等 Redis 连上之后再往里注册 —— 适配器依赖
 * ledger/queue/idempotency/proposals，那些都要 client。
 * 路由持有的是同一个对象引用，注册完立刻生效。
 */
const imAdapters = {}

/**
 * 执行编排服务。
 *
 * 与 imAdapters 同构：先留空，等 Redis 与连接器都就绪后再赋值。
 * app.mjs 持有的是同一个持有者对象，赋完立刻生效。
 *
 * 不用 const 对象再往里塞属性，是因为 createExecutionService 返回的是
 * 一个整体（platforms() 与 execute() 必须来自同一次装配）——
 * 半装配的服务会让 platforms() 说支持 ebay 而 execute() 找不到连接器。
 */
/** 执行服务的持有者。空 current = 端点 404。 */
const executionHolder = { current: undefined }

const server = createApiServer({
  apiKey: process.env.BAILIAN_API_KEY,
  baseUrl: process.env.BAILIAN_BASE_URL,
  model: process.env.BAILIAN_MODEL,
  tokenSecret: process.env.QLING_TOKEN_SECRET,
  adminSecret: process.env.QLING_ADMIN_SECRET,
  // 额度桶的时区偏移。不传的话 createApp 走默认 0（UTC），
  // 于是配置了这个变量也毫无效果——而这种「配置不生效」不会有任何报错。
  quotaUtcOffsetMinutes: readQuotaOffset(process.env.QLING_QUOTA_UTC_OFFSET_MINUTES),
  imAdapters,
  executionService: executionHolder,
  logger: console.log,
})

/**
 * 启动告警。
 *
 * 这几条不是装饰。一个暴露在 8787 上、没有鉴权、又持有付费 API key 的服务，
 * 是本项目最容易被忽视的风险点——而"没打日志"恰恰是它被忽视的原因。
 */
const warnings = []
if (!process.env.BAILIAN_API_KEY) {
  warnings.push('未配置 BAILIAN_API_KEY：/api/analyze 与 /api/images 将返回 503')
}
if (!process.env.QLING_TOKEN_SECRET) {
  warnings.push('未配置 QLING_TOKEN_SECRET：服务端只校验 Origin，不校验调用方身份')
}
/**
 * 对外监听却没有鉴权 —— 直接拒绝启动。
 *
 * 原来这里只推一条警告，服务照常跑。警告只在启动那一瞬间出现一次，
 * 之后 /health 如实回答 authRequired: false —— 而这个回答和
 * 「本机开发模式」一模一样。真正的区别只活在那行日志里。
 *
 * 一个持有付费 API key、又没有身份校验的端口，暴露出去就是替别人付费。
 */
const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
const allowInsecureBind = process.env.QLING_ALLOW_INSECURE_BIND === '1'
if (!isLoopback && !process.env.QLING_TOKEN_SECRET && !allowInsecureBind) {
  console.error('[qling] 拒绝启动：监听 ' + host + ' 但未配置 QLING_TOKEN_SECRET。')
  console.error('[qling] 任何能访问该端口的人都能消耗你的 API 额度。')
  console.error('[qling] 配置 QLING_TOKEN_SECRET，或只监听 127.0.0.1；')
  console.error('[qling] 确需在无鉴权下对外监听，请显式设置 QLING_ALLOW_INSECURE_BIND=1。')
  process.exit(1)
}
if (!isLoopback && allowInsecureBind && !process.env.QLING_TOKEN_SECRET) {
  warnings.push('已放行无鉴权的对外监听（QLING_ALLOW_INSECURE_BIND=1）：端口对任何人开放')
}
if (!redisUrl) {
  warnings.push('未配置 REDIS_URL：审批队列未启用 —— /api/im/* 回调一律 404，审批请求送不进来')
}
for (const warning of warnings) console.warn('[qling] ' + warning)

/**
 * 配了 IM 密钥却没启用回调 —— 必须说出来。
 *
 * 装配在 if (redisUrl) 里面（适配器依赖 Redis 里的 ledger/queue），
 * 所以少配 REDIS_URL 时整块都不执行。而不执行的结果是
 * /api/im/feishu/callback 回 404 unknown_platform ——
 * 运维会把这理解成「路由写错了」，去查代码和网关，
 * 永远想不到是少了一个环境变量。
 */
if (process.env.FEISHU_ENCRYPT_KEY || process.env.DINGTALK_APP_SECRET) {
  if (!redisUrl) {
    console.warn('[qling] 已配置 IM 密钥但未配置 REDIS_URL：IM 回调不会启用（适配器依赖 Redis 队列）')
  }
  if (!process.env.IM_TRANSPORT_MODULE) {
    console.warn('[qling] 已配置 IM 密钥但未配置 IM_TRANSPORT_MODULE：无法推送/回写卡片，IM 回调不会启用')
  }
}

/**
 * 时区偏移配了就要打出来。
 *
 * 「配了但没生效」是这类变量最典型的故障形态：运营在 .env 里写了 480，
 * 启动参数里却没往下传，于是永远跑 UTC，而且没有任何报错。
 * 把实际生效的值打出来，是让它变成可核对事实的最省事办法。
 */
/**
 * 执行链路的前置条件检查。
 *
 * 装配代码在 if (redisUrl) 里面（执行服务要 Redis 里的 ledger/proposals），
 * 所以没配 Redis 时那一整块根本不会执行 —— 如果只靠块内日志,
 * 配了平台却没看到「未启用」的提示, 人会以为它开着。
 *
 * 这里只补一句真实原因, 不重复块内已经会说的那些。
 */
if (parsePlatforms(process.env.QLING_EXECUTION_PLATFORMS).length > 0 && !redisUrl) {
  console.warn('[qling] 已配置执行平台但未配置 REDIS_URL：库存执行不会启用（需要 Redis 存提议与回执）')
}

const quotaOffset = readQuotaOffset(process.env.QLING_QUOTA_UTC_OFFSET_MINUTES)
if (quotaOffset !== 0) {
  console.log(`[qling] 额度按 UTC${quotaOffset > 0 ? '+' : ''}${quotaOffset / 60} 时区重置（offset=${quotaOffset} 分钟）`)
}

server.listen(port, host, () => console.log(`Qling API listening on http://${host}:${port}`))

/**
 * Redis worker。
 *
 * 连接失败**不让 HTTP 一起死**：读接口（/health、/api/images/:id）与
 * 审批执行是两条独立的失败域，一个挂不该拖垮另一个。
 * 但必须打出明确错误，不能静默降级。
 */
let client = null
let controller = null
if (redisUrl) {
  controller = new AbortController()
  try {
    client = await new RedisClient({ url: redisUrl }).connect()
    // 连通性自检：PING 能回就说明 TCP、AUTH、SELECT 全都对了。
    // 不放在 try 外面，是因为连不上时应该走下面的降级分支并明确报错。
    await client.command('PING')

    /**
     * 装配 IM 适配器。
     *
     * 到这一步之前 imAdapters 一直是空对象，回调路由对任何平台都回 404——
     * 这不是占位，是正确行为：适配器依赖 ledger/queue/idempotency/proposals，
     * 那些都要 client。
     */
    /**
     * IM 传输实现。
     *
     * 推卡片和回写卡片都要调平台 HTTP API，SDK 还没装（见 README「已知待办」）。
     * 所以这里从 IM_TRANSPORT_MODULE 指定的模块加载，由部署方提供；
     * 没有它就不装配适配器 —— 而不是装配一个「能收回调但发不出卡片」的半成品。
     * 那种半成品比不启用更难查：用户点完审批，界面一直转圈。
     */
    const transport = await loadTransport(process.env.IM_TRANSPORT_MODULE)

    const deps = {
      ledger: createRedisLedger(client),
      queue: createRedisQueue(client),
      idempotency: createRedisIdempotency(client),
      proposals: createRedisProposals(client),

    }

    /**
     * 装配库存执行链路。
     *
     * 三件事都得对：平台清单、凭据、Redis。任何一条不满足都不装配，
     * 端点保持 404 —— 并且明确说出缺什么。
     *
     * 装配失败**不让进程退出**：读接口（/health、/api/images）与写库存是
     * 两条独立的失败域。凭据模块写错不该让整个服务起不来，
     * 那会连「为什么起不来」的日志都看不到。
     */
    try {
      const platforms = parsePlatforms(process.env.QLING_EXECUTION_PLATFORMS)
      const credentialsModule = process.env.QLING_CREDENTIALS_MODULE
      if (platforms.length === 0) {
        console.warn('[qling] 未配置 QLING_EXECUTION_PLATFORMS：库存执行未启用（POST /api/proposals/:id/execute 一律 404）')
      } else if (!credentialsModule) {
        console.warn('[qling] 已配置执行平台但未配置 QLING_CREDENTIALS_MODULE：拿不到店铺凭据，库存执行未启用')
      } else {
        const connectors = await createConnectors({
          platforms,
          loadCredentials: platform => loadCredentialsFromModule(credentialsModule, platform),
          /**
           * 主密钥可选：数据库存密文时需要，单机明文模块时不需要。
           * 不配主密钥却读到密文，装配会**显式失败**而不是带着密文跑——
           * 放行的话故障延后到第一次真实调用，报的却是平台认证错误。
           */
          masterKeyText: process.env.QLING_CREDENTIAL_MASTER_KEY,
        })
        const assembled = Object.keys(connectors)
        if (assembled.length === 0) {
          // 平台声明了、凭据模块也给了，但一个店铺都没挂上 —— 这是配置错误，不是没配。
          console.warn('[qling] 凭据模块里没有任何店铺凭据：库存执行未启用（' + platforms.join(', ') + '）')
        } else {
          executionHolder.current = createExecutionService({
            connectors,
            ledger: deps.ledger,
            store: createRedisExecutionStore(client),
            proposals: deps.proposals,
          })
          console.log('[qling] 库存执行已启用：' + assembled.join(', '))
        }
      }
    } catch (error) {
      // 不 rethrow：一条坏配置不该把 HTTP 一起带走。但要说清楚为什么没启用。
      console.error('[qling] 库存执行装配失败，端点将保持 404：' + (error?.message ?? error))
    }
    const feishuKey = process.env.FEISHU_ENCRYPT_KEY
    const dingTalkSecret = process.env.DINGTALK_APP_SECRET
    const wantsIm = Boolean(feishuKey || dingTalkSecret)
    /**
     * 三个条件都齐了才装配：平台密钥、传输实现、Redis 队列。
     *
     * 缺密钥 —— 不知道该验哪个平台的签；
     * 缺传输 —— 能收回调却发不出卡片，用户点完审批界面一直转圈；
     * 缺 Redis —— 回调写进队列没人消费。
     * 任何一条不满足都明确说出缺什么，而不是留一个死路由。
     */
    if (wantsIm && !transport) {
      console.warn('[qling] 已配置 IM 密钥但缺少传输实现：设置 IM_TRANSPORT_MODULE 才能启用 IM 回调')
    } else if (wantsIm) {
      if (feishuKey) imAdapters.feishu = createFeishuAdapter({ deps, encryptKey: feishuKey, transport })
      if (dingTalkSecret) imAdapters.dingtalk = createDingTalkAdapter({ deps, appSecret: dingTalkSecret, transport })
      console.log('[qling] IM 回调已启用：' + Object.keys(imAdapters).join(', '))
    } else {
      console.warn('[qling] 未配置 FEISHU_ENCRYPT_KEY / DINGTALK_APP_SECRET：IM 回调未启用')
    }
    console.log(`[qling] ${WORKER_NAME} 已接管队列 qling:im-action-exec（Redis: ${new URL(redisUrl).host}）`)
    // 后台跑，不 await：worker 是常驻循环，await 会让进程永远停在启动阶段。
    runWorker({ client, im: { adapters: imAdapters }, logger: msg => console.log('[worker] ' + msg), signal: controller.signal })
      .catch(error => console.error('[worker] 循环异常退出：' + error.message))
  } catch (error) {
    console.error('[qling] Redis 连接失败，队列未启用：' + error.message)
    client?.quit?.()
    client = null
  }
}

/** 优雅停机：先停 HTTP（不再接新请求），再让 worker 跑完当前作业。 */
let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[qling] 收到 ${signal}，开始停机`)
  controller?.abort()
  await new Promise(resolve => server.close(resolve))
  client?.quit?.()
  console.log('[qling] 已停机')
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))


/**
 * 按路径加载 IM 传输实现。未配置或加载失败都返回 undefined，由调用方决定不装配。
 */
async function loadTransport(moduleSpecifier) {
  if (!moduleSpecifier) return undefined
  try {
    const loaded = await import(moduleSpecifier)
    return loaded.default ?? loaded.transport
  } catch (error) {
    console.error('[qling] IM 传输实现加载失败（' + moduleSpecifier + '）：' + error.message)
    return undefined
  }
}