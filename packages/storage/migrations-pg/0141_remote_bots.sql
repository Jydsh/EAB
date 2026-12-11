-- Generated from packages/storage/migrations/0141_remote_bots.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0141_remote_bots.sql
-- 目的：登记公司级「远程 Bot / 专家」连接器，把外部 HTTP 对话 API 封装成 EAB 纯问答工具。
--
-- 设计边界：
-- 1. 远端 Bot 必须由公司显式登记；模型不能传任意 endpoint，只能选已登记 Bot；
-- 2. 第一版只做同步一问一答：入参 message，出参远端文本；不做异步任务、状态回写与产物登记；
-- 3. 通用 HTTP 适配器：请求体模板与响应文本路径可配置，适配方舟 Managed Agent / Coze Bot / 自建问答服务；
-- 4. 凭证只存 `secret_ref`，明文保存在 secrets.json，不落这张表；
-- 5. 连续 3 次网络/协议失败熔断 60 秒；远端业务错误属于结果，不改变熔断计数。
CREATE TABLE IF NOT EXISTS remote_bots (
  id                  TEXT PRIMARY KEY,
  company_id          TEXT NOT NULL,
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  endpoint            TEXT NOT NULL,
  auth_type           TEXT NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none', 'bearer', 'header')),
  secret_ref          TEXT NOT NULL DEFAULT '',
  request_template    TEXT NOT NULL DEFAULT '',
  response_path       TEXT NOT NULL DEFAULT '',
  enabled             BIGINT NOT NULL DEFAULT 1,
  health              TEXT NOT NULL DEFAULT 'unknown' CHECK (health IN ('healthy', 'degraded', 'offline', 'unknown')),
  last_sync_at        BIGINT,
  last_error          TEXT NOT NULL DEFAULT '',
  failure_count       BIGINT NOT NULL DEFAULT 0,
  cooldown_until      BIGINT,
  created_by          TEXT NOT NULL,
  created_at          BIGINT NOT NULL,
  updated_at          BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_remote_bots_name
  ON remote_bots (company_id, name);

CREATE INDEX IF NOT EXISTS idx_remote_bots_company
  ON remote_bots (company_id, enabled, updated_at DESC);
