/**
 * 店铺凭据模块模板。
 *
 * 路径填进 QLING_CREDENTIALS_MODULE 即可启用库存执行：
 *
 *   QLING_EXECUTION_PLATFORMS=ebay,shopify
 *   QLING_CREDENTIALS_MODULE=./examples/credentials.example.mjs
 *
 * ── 这个文件不该被提交 ──
 *
 * 里面写的是 access token。下面的值全是明显的占位符，不是真凭据。
 * 真正部署时把这份复制到仓库外（或挂载密钥卷），把路径指过去：
 *
 *   QLING_CREDENTIALS_MODULE=/run/secrets/qling-credentials.mjs
 *
 * 为什么是模块而不是环境变量：环境变量会进 `ps eww`、进启动日志、
 * 进任何 dump 环境变量的错误上报。模块只暴露一个路径。
 *
 * ── 三种导出形态，任选一种 ──
 *
 * 1. export default [...]                   平铺数组
 * 2. export const credentials = [...]       命名导出
 * 3. export default { ebay: [...], shopify: [...] }   按平台分组
 *
 * 加载器三种都认，因为各家的密钥管理方案不一样，
 * 不该为了统一而逼部署方写适配层。
 *
 * ── 字段说明 ──
 *
 * platform    ebay | shopify
 * shopKey     店铺标识。执行时用它定位凭据，也用于审计隔离。
 *             Shopify 填 xxx.myshopify.com；eBay 填你自己的店铺键。
 * accessToken 访问令牌。eBay 是 user access token，Shopify 是 Admin API token。
 * refreshToken eBay 需要（长期运行会过期）；Shopify 长期 token 填 null。
 * expiresAtMs 令牌绝对过期时间（毫秒时间戳）。不适用填 null。
 *             填了才能自动刷新；填 null 且 eBay 令牌过期时，
 *             执行会返回 reauth_required，需要人重新授权。
 */

/** 示例：按平台分组（推荐，多平台时最清楚）。 */
export default {
  ebay: [
    {
      platform: 'ebay',
      shopKey: 'my-ebay-store',
      accessToken: 'REPLACE_ME_ebay_access_token',
      refreshToken: 'REPLACE_ME_ebay_refresh_token',
      // 2026-01-01T00:00:00Z。填 null 也可以，但过期后无法自动刷新。
      expiresAtMs: 1767225600000,
    },
  ],
  shopify: [
    {
      platform: 'shopify',
      shopKey: 'my-shop.myshopify.com',
      accessToken: 'REPLACE_ME_shpat_token',
      // Shopify 长期 token 没有 refresh 流程。
      refreshToken: null,
      expiresAtMs: null,
    },
  ],
}
