-- Generated from packages/storage/migrations/0120_chat_session_pin.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0120_chat_session_pin.sql
-- 目的：会话列表支持“置顶”，让常用对话固定在所属分组顶部。
--
-- 边界：
-- 1. pinned_at 为空表示未置顶；值越小不代表优先级，排序按时间倒序，最近置顶的在上。
-- 2. 置顶只影响列表顺序，不改会话内容、最后活动时间或已读状态。
-- 3. 权限仍按 company_id + user_id 隔离，不能跨员工置顶别人会话。

ALTER TABLE chat_sessions ADD COLUMN pinned_at BIGINT;

CREATE INDEX IF NOT EXISTS idx_chat_sessions_pinned
  ON chat_sessions (company_id, user_id, pinned_at DESC);
