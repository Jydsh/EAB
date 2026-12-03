-- 0125_async_job_retry.sql
-- 异步作业重试与死信：max_attempts 是允许的总尝试次数，next_retry_at 控制退避，
-- dead_letter_at 标记次数耗尽后的终态失败。历史作业保持 1 次，新作业默认 3 次。
ALTER TABLE async_jobs ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE async_jobs ADD COLUMN next_retry_at INTEGER;
ALTER TABLE async_jobs ADD COLUMN dead_letter_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_async_jobs_retry
  ON async_jobs (status, next_retry_at, created_at);

CREATE INDEX IF NOT EXISTS idx_async_jobs_dead_letter
  ON async_jobs (company_id, dead_letter_at);
