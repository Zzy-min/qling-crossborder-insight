# Qling v2.0 + Crossborder Insight P1/P2 Dual-Track Fusion Spec

**Date:** 2026-12-07  
**Branch:** `feat/qling-sdk-fusion-p1-p2` (base: `main` @ `631d12d`)  
**SDK Dependency:** `@qlingzzy/qling-sdk` (`file:../qling/dist-sdk`, zero native ABI)

---

## 1. Goal

Overlay Qling v2.0's 6 pure-TS subpaths onto `qling-crossborder-insight`'s existing 1,262-test closed-loop foundation without re-creating existing connectors, restock math, IM adapters, or PG 16 RLS audit ledgers, and close the P2 production hardening items:

- **P1-1 (`/llm` + `/metrics`)**: Dual-tier LLM routing (`extract` vs `reasoning`) + `TaskCostLedger` USD/CNY token & cache-savings accounting + `GET /api/cost-ledger`.
- **P1-2 (`/guard`)**: Two-stage action guard (`KillSwitchController` + governance tier upstream of `evaluateRestockGuard`) wired into `server/im/execution-service.mjs` with audit logging.
- **P1-3 (`/channels`)**: `FeishuWsChannel` long-connection bridge (`server/feishu-approval.mjs`) feeding `createFeishuAdapter` so local/seed sellers approve cards without public HTTPS webhooks.
- **P1-4 (`/mcp` + `/mission`)**: Read-only SellerSprite / Sorftime MCP bridge (`server/mcp-bridge.mjs`) + `MissionManager` scheduled anomaly scanner (`server/mission-runner.mjs`) emitting AG-UI SSE frames and A2UI approval surfaces.
- **P2-1**: Shopify GraphQL `Bulk Operations` (`fetchInventoryBulk`) + eBay Sandbox OAuth code exchange & `limit=200` full pagination.
- **P2-2**: Expand `compliance-registry.ts` with 2026 EU PPWR ERN, US CPSC eFiling, and JP PSE Domestic Administrator rules + SSRF-safe live compliance URL monitor (`server/compliance-monitor.mjs`).
- **P2-3**: 120-review multi-category UTF-16 anchor regression suite (`tests/fixtures/seller-reviews-120.mjs` + `server/seller-review-regression.node-test.mjs`).

## 2. Invariants

- Zero native ABI packages (`better-sqlite3`, `@ast-grep/napi`, `sqlite3`) in `node_modules/`.
- Zero breaking changes to existing `app.test.mjs`, `execution-service.node-test.mjs`, `platform-connectors.node-test.mjs`, or `compliance-registry.test.ts`.
- Strict preservation of deterministic math, UTF-16 evidence anchoring, and append-only audit trails.
