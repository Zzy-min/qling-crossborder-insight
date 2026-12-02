# Qling Crossborder Insight — Engineering Rules

> 本文件是仓库的工程约束。任何 AI 编码助手（Cursor / Claude Code / Codex / Copilot）
> 在改动此仓库前必须先读它。
>
> **本文件的数字以仓库实测为准，不以任何计划文档为准。**
> 计划文档里的测试计数会漂移；照抄旧数字会让人以为"测试变少了"。

## Tech Stack & Repo Reality

- **Frontend**: React 19.1 + TypeScript 5.8 + Vite 7 + Dexie 4.4（IndexedDB schema **v9**）+ Zod 3.25 + Electron 37
- **Backend**: Node.js >= 20.6，ESM（`.mjs` 实现 + 手写 `.d.mts` 声明）
- **运行期依赖只有 4 个**: `dexie` / `react` / `react-dom` / `zod`。
  新增运行期依赖需要明确理由——设备端应用不该为一个小功能背一棵依赖树。

### Test Gate（每次改动后必须全绿）

```bash
npm run test          # Vitest：55 文件 / 612 用例
npm run test:server   # node --test：246 用例（含 scripts/ 下的门禁自测）
npm run lint          # eslint：0 error / 0 warning
npm run build         # tsc -b && vite build && 体积门禁（会真的失败）
npm run test:e2e      # Playwright：64 用例
```

体积门禁在 `scripts/check-bundle.mjs`。
`vite.config.ts` 里的 `chunkSizeWarningLimit` **只是警告阈值，不会让构建失败**——
这两者曾经被混淆，导致主 chunk 从 273 涨到 314 都没人发现。

**测试只能收紧，不能放宽或跳过。** 断言失败时先问"是我的改动破坏了契约，
还是契约本身已经过时"。两种情况处理方式完全不同——
前者改代码，后者改断言**并写清为什么契约变了**。

## Hard Architectural Invariants（NEVER VIOLATE）

### 1. Deterministic Math Only
**绝不**让 LLM 计算评分、关税、毛利、盈亏平衡点、可售天数或补货量。
所有数学都在 `src/domain/` 下的纯函数里。

LLM 只做两件事：把评论归纳成主题（带原文引用），把确定性数字翻译成人话。
两处都有服务端校验：`bindModelQuotes` 校验引用是原文精确子串，
`validateExplainerOutput` 校验文案里的每个数字都能在载荷里找到。

### 2. Evidence Contract v2
所有评论洞察必须通过 `src/domain/evidence-contract.mjs` 的
`bindModelQuotes` + `validateAnchoredOutput`：
精确未修改子串、确定性 UTF-16 偏移、`splitSurrogate` 安全。
模型输出不得包含 `start`/`end` 索引——偏移由服务端计算。

### 3. Immutable Audit Trail
**绝不**改写历史 `AnalysisRun`、`humanReviews`、`complianceReviews`、`audit_events`。
只能追加新版本，用 `canonicalJson` + `sha256Hex`（`src/domain/digest.mjs`）串成链。

审计链的 `previousDigest` 必须指向前一条的 `digest`，不能是 `genesis`——
断链意味着有人删过记录。

### 4. Strict Cost Honesty
保留 `cost-scenario.ts` 里的 `unknown` / `included` / `not-included` 三态语义。

**`null` 不等于 `0`。**
- `null` 表示"不知道" → 渲染为「未知」/「无法计算」/「无法判断」
- `0` 表示"算过，结果是零"

把 `null` 渲染成 `0` 是本项目最严重的可用性缺陷：用户会据此做出错误决策。

### 5. Security & Platform Policy

- **绝不**为 Amazon 实现浏览器 RPA 或爬虫（违反 2026 年 3 月的 BSA Agent Policy）。
  官方 API 优先；没有官方 API 就不做。
- **绝不**给 LLM 直接写凭证。每个写动作必须产出一个 `ActionProposal`，
  经确定性熔断器 + 人工审批后才执行。
- **系统提示词是服务端资产**，不得由请求体提供。
  `/api/explain-restock` 已修过一次这个问题——别再引入第二次。
- **审批不等于下单**。卡片文案必须显式声明这一点。

### 6. Backward Compatibility
所有 Dexie schema 升级与工作区备份（`/3` 到 `/7`）必须保持**可读且无损**。
新增字段用可选或带默认值；不得删除既有字段。

## Code Conventions

### 跨运行时共享
单个 `.mjs` 实现 + 手写 `.d.mts` 声明。`src/**/*.ts` 用 `import './x.mjs'` 引用。
不要为了类型引入构建步骤。

### 字符串里的换行
**不要在模板字符串里手写 `'\n'`。**
本项目已经三次因此损坏文件（数组 `.join('\n')` 被写成真实换行，
`node --check` 报 `Invalid or unexpected token`）。

用 `String.fromCharCode(10)` 代替。

### RESP 协议
如果将来改 `server/im/redis-queue.mjs`：`$<len>` 是**字节数**，不是字符数。
按字符切会在中文上永久挂起，而审计摘要是十六进制 ASCII，
平时不会触发——只会在"某条中文备注"上偶发卡死。

### 测试里的服务器
`afterEach(() => server?.close())` 只关最后一个。一条用例起两个服务器时，
第一个必须自己关，否则表现为"所有子测试 ok 但文件级用例超时"。

## 文件布局

```
src/domain/          纯函数领域逻辑 + Zod 契约（前后端共享）
server/              后端：HTTP、IM、连接器、队列
  im/                飞书/钉钉适配器、卡片渲染、动作执行 worker
  platform-connectors/  eBay / Shopify 官方 API
  cloud/security/    凭证加解密、租户令牌
  dataset-schema.mjs 数据导入校验
tests/e2e/           Playwright
```

**不要创建 `packages/` 或 `apps/`。** 之前的 monorepo 改造失败并已回滚。
云端/连接器/IM 代码都放 `server/` 下。

## 改动前必读

改跨模块代码之前**先读契约**，不要按印象写。
本项目曾因按记忆猜 `schemaVersion` 字面量、猜返回值结构、
猜函数签名而连错三次，每次都要重跑一遍才发现。

契约就在 `src/domain/*.ts` 的 Zod schema 里——它是唯一权威。
