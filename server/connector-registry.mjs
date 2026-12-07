import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EbayConnector } from './platform-connectors/ebay.mjs'
import { ShopifyConnector } from './platform-connectors/shopify.mjs'
import { decryptCredential, parseMasterKey } from './cloud/security/crypto.mjs'

/**
 * 连接器注册表的工厂。
 *
 * ── 凭据为什么是「模块」而不是「环境变量内容」 ──
 *
 * 店铺凭据就是 access token。写成 QLING_EBAY_CREDENTIALS='{"accessToken":"..."}'
 * 会同时出现在三处：进程环境（ps eww 可读）、启动日志、以及任何 dump 环境变量的
 * 错误上报里。所以这里只接受**模块路径**：部署方把自己的凭据模块挂进来，
 * 内容永远不进环境、不进日志。
 *
 * ── 只读一次还是每次读 ──
 *
 * 启动时读一次。凭据轮换靠重启——听起来笨，但正确：令牌是有状态的东西，
 * 热加载半途失败的后果是「一部分店铺用旧令牌、一部分用新的」，
 * 排查成本远高于一次滚动重启。
 */
export const SUPPORTED_PLATFORMS = Object.freeze(['ebay', 'shopify'])

/**
 * 解析平台清单。
 *
 * 空值 = 不启用执行。非法平台名直接抛错，不悄悄跳过：
 * 配了 ebay,shopif 却安静地只启用 ebay，人会以为两个都开着。
 */
export function parsePlatforms(raw) {
  if (raw === undefined || raw === null) return []
  const text = String(raw).trim()
  if (text === '') return []
  const parts = text.split(',').map(item => item.trim()).filter(Boolean)
  const unknown = parts.filter(item => !SUPPORTED_PLATFORMS.includes(item))
  if (unknown.length > 0) {
    throw new Error('不支持的执行平台：' + unknown.join(', ') + '（可选：' + SUPPORTED_PLATFORMS.join(', ') + '）')
  }
  // 去重但保持声明顺序：装配顺序影响日志可读性，不该由 Set 的插入顺序碰运气。
  return [...new Set(parts)]
}

function createConnector(platform, options) {
  return platform === 'ebay' ? new EbayConnector(options) : new ShopifyConnector(options)
}

/**
 * 按平台装配连接器，并挂上凭据。
 *
 * @param {object} config
 * @param {string[]} config.platforms        平台清单
 * @param {(platform: string) => Promise<object[]>} config.loadCredentials
 *   返回该平台的凭据数组（每项一个店铺）。这里注入而不是直接读文件，
 *   是为了让测试不必碰真实密钥。
 * @param {object} [config.connectorOptions] 传给连接器的其余选项（fetcher / now / bucket）
 * @returns {Promise<Record<string, object>>}
 */
export async function createConnectors(config) {
  const { masterKey, masterKeyText, tenantId } = config
  const { platforms, loadCredentials, connectorOptions = {} } = config
  if (!Array.isArray(platforms) || platforms.length === 0) {
    throw new Error('平台清单为空：至少要声明一个平台才能装配连接器')
  }
  if (typeof loadCredentials !== 'function') {
    throw new Error('缺少凭据加载函数（loadCredentials）')
  }

  const connectors = {}
  for (const platform of platforms) {
    const connector = createConnector(platform, connectorOptions)
    const credentials = await loadCredentials(platform)
    if (!Array.isArray(credentials)) {
      throw new Error('平台 ' + platform + ' 的凭据加载结果不是数组')
    }
    /**
     * 一个店铺都挂不上就不装配这个平台。
     *
     * 装配一个「能执行但谁都不认识」的连接器，结果是每次执行都报
     * unknown_shop —— 看起来像平台问题，其实是凭据没加载上。
     */
    if (credentials.length === 0) continue
    /**
     * 解密落在装配这一步，不在加载那一步。
     *
     * 加载函数只负责把配置读出来——它可能是明文模块，也可能是
     * 从数据库查出的密文行。解密需要的上下文（主密钥、租户）属于装配，
     * 不该逼每个加载函数自己实现一遍。
     */
    const plain = unsealCredentials(credentials, { masterKey, masterKeyText, tenantId })
    for (const credential of plain) {
      // setCredential 内部会走 zod 校验，脏数据在这一步就炸，不用等执行。
      connector.setCredential(credential)
    }
    connectors[platform] = connector
  }
  return connectors
}

/**
 * 把可能被加密的凭据解成明文。
 *
 * 为什么必须在这一层做：装配连接器时如果不解密，密文会被当成 token
 * 原样存进连接器缓存，装配照样成功、照样不报错——
 * 然后每次执行都拿着 `v1.QxAn...` 去请求平台，得到 401。
 * 那种故障看起来是平台认证问题，排查方向会从头到尾都是错的。
 *
 * 判定方式：密文信封固定以 `v1.` 开头且用点分四段。明文 token 不会长这样。
 * 认不出来就当明文放过——刻意如此：这个模块既要支持数据库密文，
 * 也要支持单机部署时的明文模块，不能强迫后者改格式。
 */
function unsealCredentials(credentials, { masterKey, masterKeyText, tenantId }) {
  const key = masterKey ?? (masterKeyText ? parseMasterKey(masterKeyText) : null)
  return credentials.map((credential, index) => {
    if (!isSealed(credential?.accessToken)) return credential
    /**
     * 有密文却没有密钥，必须显式失败。
     *
     * 放行的话，密文会以明文身份进到连接器里，故障延后到第一次真实调用才出现，
     * 而且报的是平台侧的认证错误。宁可装配时就炸。
     */
    if (!key) {
      throw new Error(
        '凭据 ' + (credential.shopKey ?? index) + ' 是加密的，但没有配置主密钥（QLING_CREDENTIAL_MASTER_KEY）',
      )
    }
    const envelope = credential.accessToken
    const plaintext = decryptCredential(envelope, key, tenantId ?? credential.tenantId ?? null)
    return { ...credential, accessToken: plaintext }
  })
}

/** 密文信封形如 `v1.<iv>.<tag>.<cipher>`：四段，首段是版本号。 */
function isSealed(value) {
  if (typeof value !== 'string') return false
  const parts = value.split('.')
  return parts.length === 4 && /^v\d+$/.test(parts[0])
}
/**
 * 从模块路径加载凭据。
 *
 * 模块需导出 credentials（数组）或默认导出数组；也接受按平台名导出的对象，
 * 例如 { ebay: [...], shopify: [...] }。三种形态都认，是因为部署方的
 * 密钥管理方案各不相同，不该为了统一而逼人写适配层。
 */
export async function loadCredentialsFromModule(moduleSpecifier, platform) {
  if (!moduleSpecifier) return []
  /**
   * 相对路径按**进程工作目录**解析，不是按本文件所在目录。
   *
   * import 的默认解析基准是当前模块，于是部署方写 './creds.mjs'
   * 会去 server/ 下面找 —— 而它明明放在仓库根目录。
   * 报错是「Cannot find module ... imported from connector-registry.mjs」，
   * 指向的是库代码而不是那行配置，排查方向一开始就是错的。
   */
  const isPath = moduleSpecifier.startsWith('./') || moduleSpecifier.startsWith('../') || isAbsolute(moduleSpecifier)
  /**
   * 绝对路径同样要转成 file:// URL。
   *
   * Windows 上 `import('D:\\creds.mjs')` 会被当成协议 'd:' 直接拒绝：
   * 「Only URLs with a scheme in: file, data, and node are supported」。
   * 部署方写绝对路径是再自然不过的事，这条不修等于 Windows 上用不了。
   */
  const specifier = isPath
    ? pathToFileURL(isAbsolute(moduleSpecifier) ? moduleSpecifier : resolve(process.cwd(), moduleSpecifier)).href
    : moduleSpecifier
  const loaded = await import(specifier)
  const root = loaded.default ?? loaded
  if (Array.isArray(root)) return root
  if (Array.isArray(loaded.credentials)) return loaded.credentials
  if (Array.isArray(root?.[platform])) return root[platform]
  throw new Error('凭据模块 ' + moduleSpecifier + ' 里找不到平台 ' + platform + ' 的凭据数组')
}

/** Attach a read-only MCP intelligence bridge alongside platform connectors. */
export function attachMcpBridge(connectors, mcpBridge) {
  return {
    connectors,
    mcpBridge,
    platforms: () => Object.keys(connectors),
    listMcpTools: () => (mcpBridge ? mcpBridge.listTools() : []),
  }
}