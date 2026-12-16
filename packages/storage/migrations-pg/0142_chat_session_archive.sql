-- 归档：archived_at 非空表示已归档，仍留在会话表里，只是不进「最近」列表。
-- NULL = 未归档。归档不改最后活动时间，也不改 pinned_at。
ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS archived_at bigint;