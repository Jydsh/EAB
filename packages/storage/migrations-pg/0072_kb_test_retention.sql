-- Generated from packages/storage/migrations/0072_kb_test_retention.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 知识库召回测试记录保留期：默认 30 天，允许 1–365 天。
ALTER TABLE kb_collections ADD COLUMN test_retention_days BIGINT NOT NULL DEFAULT 30;
