-- 001_init.sql — 多租户基础表结构与行级安全（V2.0-A）
--
-- 设计原则：
-- 1. 每个业务表都有 tenant_id，且**全部**启用 RLS。漏一张表 = 一个跨租户漏洞。
-- 2. 用 FORCE ROW LEVEL SECURITY：表所有者同样受限。
--    没有这一条，应用若用超级用户连接，RLS 形同虚设。
-- 3. tenant_id 类型用 UUID 而非自增整型：UUID 不泄露租户数量，
--    也不能被枚举（/api/tenants/1、/2、/3 这种）。
-- 4. audit_events 只允许 INSERT，禁止 UPDATE/DELETE —— 审计表可改就等于没有审计。

BEGIN;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─────────────────────────────────────────────
-- 租户
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tenants (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  display_name  TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  -- 计划档位。用于限流与配额，不参与鉴权判断。
  plan_tier     TEXT NOT NULL DEFAULT 'pilot' CHECK (plan_tier IN ('pilot', 'growth', 'enterprise')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─────────────────────────────────────────────
-- 平台连接（凭证密文存储）
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS platform_connections (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform          TEXT NOT NULL CHECK (platform IN ('ebay', 'shopify')),
  shop_key          TEXT NOT NULL CHECK (length(shop_key) BETWEEN 1 AND 200),
  -- AES-256-GCM 封装串：v1.<iv>.<tag>.<cipher>。绝不存明文。
  credential_blob   TEXT NOT NULL CHECK (credential_blob ~ '^v[0-9]+\.'),
  -- 凭证指纹，用于去重与审计，不可反推明文。
  credential_digest TEXT NOT NULL CHECK (credential_digest ~ '^[a-f0-9]{64}$'),
  -- token 失效时间；null 表示长期 token（如 Shopify Admin API）。
  expires_at        TIMESTAMPTZ,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'error')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 同一租户同一店铺只能有一条有效连接，避免连接器在两条之间随机选。
  CONSTRAINT platform_connections_unique UNIQUE (tenant_id, platform, shop_key)
);

-- ─────────────────────────────────────────────
-- SKU 库存快照
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sku_inventory_snapshots (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id     UUID NOT NULL REFERENCES platform_connections(id) ON DELETE CASCADE,
  sku_id            TEXT NOT NULL CHECK (length(sku_id) BETWEEN 1 AND 200),
  product_id        TEXT NOT NULL CHECK (length(product_id) BETWEEN 1 AND 200),
  market            TEXT NOT NULL CHECK (market IN ('US', 'EU', 'JP', 'UK')),
  currency          TEXT NOT NULL CHECK (currency IN ('USD', 'EUR', 'JPY', 'GBP')),
  on_hand_qty       INTEGER NOT NULL CHECK (on_hand_qty >= 0),
  inbound_qty       INTEGER NOT NULL CHECK (inbound_qty >= 0),
  sold_7d           INTEGER NOT NULL CHECK (sold_7d >= 0),
  sold_30d          INTEGER NOT NULL CHECK (sold_30d >= 0),
  unit_retail_price NUMERIC(14, 4) NOT NULL CHECK (unit_retail_price >= 0),
  captured_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sku_snapshots_tenant_sku_time
  ON sku_inventory_snapshots (tenant_id, sku_id, captured_at DESC);

-- ─────────────────────────────────────────────
-- 补货提议
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS restock_proposals (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sku_id                        TEXT NOT NULL CHECK (length(sku_id) BETWEEN 1 AND 200),
  snapshot_id                   UUID REFERENCES sku_inventory_snapshots(id) ON DELETE SET NULL,
  -- 引擎版本必须落库：同一个提议在不同引擎版本下算出的数字不同，
  -- 事后复现问题时这是唯一线索。
  engine_version                TEXT NOT NULL,
  suggested_order_qty           INTEGER CHECK (suggested_order_qty >= 0),
  approved_qty                  INTEGER CHECK (approved_qty >= 0),
  estimated_capital_need        NUMERIC(16, 4),
  unit_contribution_margin_rate NUMERIC(9, 6),
  circuit_breaker_triggered     BOOLEAN NOT NULL DEFAULT FALSE,
  circuit_breaker_reasons       TEXT[] NOT NULL DEFAULT '{}',
  status                        TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed')),
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS restock_proposals_tenant_status
  ON restock_proposals (tenant_id, status, created_at DESC);

-- ─────────────────────────────────────────────
-- 审计事件（连续哈希链）
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- 每租户独立递增序号。链是按租户各成一条，不是全局一条。
  sequence        BIGINT NOT NULL CHECK (sequence >= 1),
  type            TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 100),
  proposal_id     UUID,
  idempotency_key TEXT,
  operator_id     TEXT,
  action          TEXT,
  payload_digest  TEXT,
  previous_digest TEXT NOT NULL CHECK (length(previous_digest) BETWEEN 1 AND 64),
  digest          TEXT NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 同一租户内序号唯一：阻止两条记录抢同一个链位（分叉链）。
  CONSTRAINT audit_events_tenant_sequence_unique UNIQUE (tenant_id, sequence),
  CONSTRAINT audit_events_tenant_digest_unique UNIQUE (tenant_id, digest)
);

CREATE INDEX IF NOT EXISTS audit_events_tenant_sequence
  ON audit_events (tenant_id, sequence);

-- ─────────────────────────────────────────────
-- 行级安全
-- ─────────────────────────────────────────────
-- 应用连接必须 SET LOCAL app.tenant_id = '<uuid>'，
-- 否则 current_setting 返回 NULL，策略不匹配，查不到任何行（默认拒绝）。
CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::UUID
$$;

ALTER TABLE platform_connections     ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_connections     FORCE ROW LEVEL SECURITY;
ALTER TABLE sku_inventory_snapshots  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sku_inventory_snapshots  FORCE ROW LEVEL SECURITY;
ALTER TABLE restock_proposals        ENABLE ROW LEVEL SECURITY;
ALTER TABLE restock_proposals        FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_events             ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events             FORCE ROW LEVEL SECURITY;

-- tenants 表本身也隔离：租户只能看到自己那一行。
ALTER TABLE tenants                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants                  FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenants_isolation ON tenants;
CREATE POLICY tenants_isolation ON tenants
  USING (id = current_tenant_id())
  WITH CHECK (id = current_tenant_id());

DROP POLICY IF EXISTS platform_connections_isolation ON platform_connections;
CREATE POLICY platform_connections_isolation ON platform_connections
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

DROP POLICY IF EXISTS sku_snapshots_isolation ON sku_inventory_snapshots;
CREATE POLICY sku_snapshots_isolation ON sku_inventory_snapshots
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

DROP POLICY IF EXISTS restock_proposals_isolation ON restock_proposals;
CREATE POLICY restock_proposals_isolation ON restock_proposals
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

DROP POLICY IF EXISTS audit_events_isolation ON audit_events;
CREATE POLICY audit_events_isolation ON audit_events
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

-- ─────────────────────────────────────────────
-- 审计表只可追加
-- ─────────────────────────────────────────────
-- 即使租户管理员拿到自己租户的连接，也不能改审计。
-- 审计表可改 = 审计不存在。
REVOKE UPDATE, DELETE ON audit_events FROM PUBLIC;

CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'audit_events is append-only: UPDATE is forbidden';
  ELSIF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit_events is append-only: DELETE is forbidden';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS audit_events_no_mutation ON audit_events;
CREATE TRIGGER audit_events_no_mutation
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

-- ─────────────────────────────────────────────
-- TRUNCATE 也堵上
-- ─────────────────────────────────────────────
-- 上面那个触发器是 FOR EACH ROW，而 TRUNCATE **不触发行级触发器**。
-- 实测：`TRUNCATE audit_events;` 在超级用户下直接成功，审计表清空。
-- 一行 SQL 就能抹掉全部审计记录，不需要 DROP 任何东西。
--
-- 这比 UPDATE/DELETE 更危险：后者至少还要带上 WHERE，TRUNCATE 是全表瞬清。
-- 语句级触发器（FOR EACH STATEMENT）才能接住它。
CREATE OR REPLACE FUNCTION audit_events_no_truncate() RETURNS TRIGGER
LANGUAGE plpgsql AS $
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: TRUNCATE is forbidden';
END;
$;

DROP TRIGGER IF EXISTS audit_events_no_truncate ON audit_events;
CREATE TRIGGER audit_events_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_no_truncate();

-- ─────────────────────────────────────────────
-- 应用角色
-- ─────────────────────────────────────────────
-- 为什么必须有这一节：
--
-- ENABLE + FORCE ROW LEVEL SECURITY 对**超级用户无效**，对带 BYPASSRLS 的角色也无效。
-- 而 docker-entrypoint 创建的 POSTGRES_USER 恰好是超级用户。
-- 于是本地起库、用那个账号连、跑起隔离测试来一切正常——
-- 因为 RLS 根本没生效，每一条查询都看得见所有租户的行。
--
-- 这不是推断。本项目实测过：用超级用户连接时，租户 B 能看到租户 A 的行，
-- 没有 SET LOCAL 上下文的会话也能看到全部行。见 §75。
--
-- 应用必须连 qling_app，它没有超级用户也没有 BYPASSRLS。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qling_app') THEN
    CREATE ROLE qling_app LOGIN PASSWORD 'qling_app_dev_only' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO qling_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  tenants, platform_connections, sku_inventory_snapshots, restock_proposals TO qling_app;
-- 审计表只给 INSERT：即便应用被攻破，也改不了历史。
GRANT SELECT, INSERT ON audit_events TO qling_app;
REVOKE UPDATE, DELETE ON audit_events FROM qling_app;
-- 显式再撤一次 BYPASSRLS：任何继承来的属性都不该漏过去。
ALTER ROLE qling_app NOBYPASSRLS NOSUPERUSER;

-- ─────────────────────────────────────────────
-- 平台管理员角色
-- ─────────────────────────────────────────────
-- tenants 的策略是 `id = current_tenant_id()`：租户只能看到自己那一行。
-- 这导致**开通过程必然失败**——创建租户时它自己的 id 还不存在，
-- 策略不匹配，INSERT 被拒。实测报错：
--
--   new row violates row-level security policy for table "tenants"
--
-- 这不是 bug，是职责错位：开通租户是平台方操作，不是租户自己操作。
-- 用一个独立的、只能写 tenants 的角色来做，比在 tenants 上加一条
-- 「id 随便填」的例外策略安全得多——后者等于对所有人开放注册。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qling_admin') THEN
    CREATE ROLE qling_admin LOGIN PASSWORD 'qling_admin_dev_only' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO qling_admin;
GRANT SELECT, INSERT, UPDATE ON tenants TO qling_admin;
-- 管理员不该能碰业务数据：开通租户和管理库存是两件事。
REVOKE ALL ON platform_connections, sku_inventory_snapshots, restock_proposals, audit_events FROM qling_admin;
ALTER ROLE qling_admin NOBYPASSRLS NOSUPERUSER;

-- tenants 对管理员放开写，但仍只读自己（管理员不用 app.tenant_id 访问业务表）。
DROP POLICY IF EXISTS tenants_admin_insert ON tenants;
CREATE POLICY tenants_admin_insert ON tenants
  FOR INSERT WITH CHECK (current_user = 'qling_admin');
DROP POLICY IF EXISTS tenants_admin_select ON tenants;
CREATE POLICY tenants_admin_select ON tenants
  FOR SELECT USING (id = current_tenant_id() OR current_user = 'qling_admin');

COMMIT;
