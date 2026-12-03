-- Generated from packages/storage/migrations/0125_async_job_retry.sql
-- P5 async job retry batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0125_async_job_retry.sql
-- 异步作业重试与死信：max_attempts 是允许的总尝试次数，next_retry_at 控制退避，
-- dead_letter_at 标记次数耗尽后的终态失败。历史作业保持 1 次，新作业默认 3 次。
ALTER TABLE async_jobs ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE async_jobs ADD COLUMN IF NOT EXISTS next_retry_at BIGINT;
ALTER TABLE async_jobs ADD COLUMN IF NOT EXISTS dead_letter_at BIGINT;

CREATE INDEX IF NOT EXISTS idx_async_jobs_retry
  ON async_jobs (status, next_retry_at, created_at);

CREATE INDEX IF NOT EXISTS idx_async_jobs_dead_letter
  ON async_jobs (company_id, dead_letter_at);
