-- Generated from packages/storage/migrations/0149_connectors.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0149_connectors.sql
-- 目的：统一连接器目录主表，登记 im / rest / oauth / context 类型连接器；
--       mcp / bot 类型继续留在 mcp_servers / remote_bots，目录聚合时并表。
--
-- 设计边界：
-- 1. 公司级隔离，跨公司不共享；同名在公司内唯一；
-- 2. 凭证只存 `secret_ref`，明文保存在 secrets.json，不落这张表；
-- 3. config_json 存类型相关配置（action 模板、响应路径、作用域等）；
-- 4. 健康/熔断是调用投影，不改变连接器登记配置；
-- 5. 第一批只建表与目录聚合读取，管理侧 CRUD 与类型适配器按后续批次落地。
CREATE TABLE IF NOT EXISTS connectors (
  id                  TEXT PRIMARY KEY,
  company_id          TEXT NOT NULL,
  type                TEXT NOT NULL CHECK (type IN ('mcp','bot','im','rest','oauth','context')),
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  category            TEXT NOT NULL DEFAULT '',
  icon                TEXT NOT NULL DEFAULT '',
  endpoint            TEXT NOT NULL DEFAULT '',
  auth_type           TEXT NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none','bearer','header')),
  secret_ref          TEXT NOT NULL DEFAULT '',
  config_json         TEXT NOT NULL DEFAULT '{}',
  source_ref          TEXT NOT NULL DEFAULT '',
  enabled             BIGINT NOT NULL DEFAULT 1,
  health              TEXT NOT NULL DEFAULT 'unknown' CHECK (health IN ('healthy','degraded','offline','unknown')),
  last_sync_at        BIGINT,
  last_error          TEXT NOT NULL DEFAULT '',
  failure_count       BIGINT NOT NULL DEFAULT 0,
  cooldown_until      BIGINT,
  created_by          TEXT NOT NULL,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_connectors_name
  ON connectors (company_id, name);

CREATE INDEX IF NOT EXISTS idx_connectors_company
  ON connectors (company_id, enabled, updated_at DESC);
