# Qling v2.0 + Crossborder Insight P1/P2 Implementation Plan

**Spec:** `docs/superpowers/specs/2026-12-07-qling-sdk-fusion-p1-p2-design.md`  
**Branch:** `feat/qling-sdk-fusion-p1-p2`

## Steps
1. Update `package.json` (`engines.node >= 22`, `@qlingzzy/qling-sdk: file:../qling/dist-sdk`), run `npm install`, and verify zero native ABI packages in `node_modules/`.
2. **P1**: Create `server/llm-router.mjs`, `server/action-guard.mjs`, `server/feishu-approval.mjs`, `server/mcp-bridge.mjs`, `server/mission-runner.mjs`; update `server/app.mjs`, `server/im/execution-service.mjs`, `server/connector-registry.mjs`, `.env.example`.
3. **P2**: Enhance `server/platform-connectors/shopify.mjs` (Bulk Operations) and `server/platform-connectors/ebay.mjs` (Sandbox OAuth + `limit=200` pagination); expand `src/domain/compliance-registry.ts`; create `server/compliance-monitor.mjs`, `tests/fixtures/seller-reviews-120.mjs`, and `server/seller-review-regression.node-test.mjs`.
4. Add unit tests for all new P1/P2 modules (`server/llm-router.node-test.mjs`, `server/action-guard.node-test.mjs`, `server/feishu-approval.node-test.mjs`, `server/mcp-bridge.node-test.mjs`, `server/mission-runner.node-test.mjs`, `server/connectors-p2.node-test.mjs`, `server/compliance-monitor.node-test.mjs`).
5. Run full fresh verification (`test`, `test:server`, `lint`, `build`, `eval`, `test:integration`, `playwright test --workers=1`, `build:desktop:verify`, `smoke:desktop`, secret/PII audit) and push `feat/qling-sdk-fusion-p1-p2`.
