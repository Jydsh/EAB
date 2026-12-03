-- Generated from packages/storage/migrations/0104_memory_extraction_runs.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0104: 自动记忆抽取运行记录（E 阶段）
-- 用于统计各入口的抽取量、生效率、待确认/冲突/重复比例，不保存用户原话。

CREATE TABLE IF NOT EXISTS memory_extraction_runs (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT,
  source_message_id TEXT,
  channel TEXT NOT NULL DEFAULT 'web',
  mode TEXT NOT NULL,
  auto_confirm BIGINT NOT NULL DEFAULT 1,
  extracted BIGINT NOT NULL DEFAULT 0,
  inserted BIGINT NOT NULL DEFAULT 0,
  activated BIGINT NOT NULL DEFAULT 0,
  duplicates BIGINT NOT NULL DEFAULT 0,
  conflicts BIGINT NOT NULL DEFAULT 0,
  skipped_sensitive BIGINT NOT NULL DEFAULT 0,
  duration_ms BIGINT NOT NULL DEFAULT 0,
  error TEXT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_extraction_runs_user
  ON memory_extraction_runs (company_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_memory_extraction_runs_channel
  ON memory_extraction_runs (company_id, channel, created_at DESC);
