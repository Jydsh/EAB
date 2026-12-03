-- Generated from packages/storage/migrations/0110_chat_message_feedback.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 单条回答的用户评价与举报。按“消息 + 用户”唯一，换账号或换设备仍能恢复。
CREATE TABLE IF NOT EXISTS chat_message_feedback (
  id          TEXT PRIMARY KEY,
  company_id  TEXT NOT NULL REFERENCES companies(id),
  message_id  TEXT NOT NULL REFERENCES chat_messages(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  rating      TEXT NOT NULL CHECK (rating IN ('up', 'down')),
  reason      TEXT,
  detail      TEXT,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  UNIQUE (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_message_feedback_user
  ON chat_message_feedback (company_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_message_reports (
  id          TEXT PRIMARY KEY,
  company_id  TEXT NOT NULL REFERENCES companies(id),
  message_id  TEXT NOT NULL REFERENCES chat_messages(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  reason      TEXT NOT NULL,
  detail      TEXT,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  UNIQUE (message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_message_reports_message
  ON chat_message_reports (company_id, message_id, created_at DESC);
