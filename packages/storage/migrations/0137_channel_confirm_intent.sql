-- 0137_channel_confirm_intent.sql
-- 飞书 / 企微没有卡片审批时的「确认码」闭环：高后果动作被拦下时记一条意图，
-- 用户回复「确认 <码>」后凭原审批单（参数哈希已冻结）重放这一轮。
-- 只用来接住确认，不代表放行：审批单本身仍然只能核销一次。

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
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  decided_at    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_channel_confirm_intents_code
  ON channel_confirm_intents (company_id, provider, user_id, code);

CREATE INDEX IF NOT EXISTS idx_channel_confirm_intents_approval
  ON channel_confirm_intents (company_id, approval_id);
