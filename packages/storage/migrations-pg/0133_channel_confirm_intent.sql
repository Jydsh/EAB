-- 0137_channel_confirm_intent.sql (PG)
-- 与 SQLite 0137 对齐：飞书 / 企微的确认码闭环。

CREATE TABLE IF NOT EXISTS channel_confirm_intents (
  id            TEXT PRIMARY KEY,
  company_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  provider      TEXT NOT NULL,
  session_id    TEXT,
  approval_id   TEXT NOT NULL,
  code          TEXT NOT NULL,
  tool_id       TEXT NOT NULL,
  tool_name     TEXT NOT NULL,
  args_summary  TEXT,
  question      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL,
  decided_at    BIGINT
);

CREATE INDEX IF NOT EXISTS idx_channel_confirm_intents_code
  ON channel_confirm_intents (company_id, provider, user_id, code);

CREATE INDEX IF NOT EXISTS idx_channel_confirm_intents_approval
  ON channel_confirm_intents (company_id, approval_id);
