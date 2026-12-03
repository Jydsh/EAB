-- Generated from packages/storage/migrations/0111_runtime_ledger.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- R2：逐步账本与副作用对账。
-- 只加字段，不动历史行；旧数据按 NULL 解释为“未记录”，恢复时宁可保守也不自动重放写操作。

ALTER TABLE agent_steps ADD COLUMN input_hash TEXT;
ALTER TABLE agent_steps ADD COLUMN output_ref TEXT;
ALTER TABLE agent_steps ADD COLUMN effect_scope TEXT; -- read | write | external
ALTER TABLE agent_steps ADD COLUMN committed_at BIGINT;
ALTER TABLE agent_steps ADD COLUMN updated_at BIGINT;

ALTER TABLE tool_operations ADD COLUMN effect_scope TEXT; -- read | write | external
ALTER TABLE tool_operations ADD COLUMN needs_reconcile BIGINT NOT NULL DEFAULT 0;
ALTER TABLE tool_operations ADD COLUMN committed_at BIGINT;

ALTER TABLE agent_runs ADD COLUMN checkpoint_seq BIGINT NOT NULL DEFAULT 0;
ALTER TABLE agent_runs ADD COLUMN last_progress_at BIGINT;
ALTER TABLE agent_runs ADD COLUMN stop_reason TEXT;
ALTER TABLE agent_runs ADD COLUMN partial BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_agent_steps_effect
  ON agent_steps (run_id, effect_scope, status);
CREATE INDEX IF NOT EXISTS idx_tool_operations_reconcile
  ON tool_operations (company_id, needs_reconcile, updated_at);
