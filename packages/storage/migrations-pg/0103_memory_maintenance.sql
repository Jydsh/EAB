-- Generated from packages/storage/migrations/0103_memory_maintenance.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0103: 记忆维护层（D 阶段）
-- 情景聚类/归档、召回次数、维护运行记录。所有列都可空或带默认值，历史数据无需回填。

ALTER TABLE memories ADD COLUMN archived_at BIGINT;
ALTER TABLE memories ADD COLUMN cluster_key TEXT;
ALTER TABLE memories ADD COLUMN merged_from TEXT;
ALTER TABLE memories ADD COLUMN recall_count BIGINT NOT NULL DEFAULT 0;
ALTER TABLE memories ADD COLUMN last_recalled_at BIGINT;

CREATE INDEX IF NOT EXISTS idx_memories_archive
  ON memories (company_id, scope_type, scope_id, memory_type, archived_at);

CREATE INDEX IF NOT EXISTS idx_memories_cluster
  ON memories (company_id, cluster_key, archived_at);

CREATE TABLE IF NOT EXISTS memory_maintenance_runs (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  finished_at BIGINT,
  result_json TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_memory_maintenance_runs
  ON memory_maintenance_runs (company_id, started_at DESC);
