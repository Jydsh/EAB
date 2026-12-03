-- Generated from packages/storage/migrations/0112_runtime_resume.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- R2：根网页回合的可恢复状态。
-- resume_attempts 防止启动扫描对同一个中断回合反复自动续跑；
-- resumed_from 记录新 run 是从哪条中断 run 接上的，便于控制台核对。
ALTER TABLE agent_runs ADD COLUMN resume_attempts BIGINT NOT NULL DEFAULT 0;
ALTER TABLE agent_runs ADD COLUMN resumed_at BIGINT;
ALTER TABLE agent_runs ADD COLUMN resumed_from TEXT;

CREATE INDEX IF NOT EXISTS idx_agent_runs_resumable
  ON agent_runs(status, stop_reason, checkpoint_seq);
