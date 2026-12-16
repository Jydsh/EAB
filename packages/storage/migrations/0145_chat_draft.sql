-- 会话草稿上行：没发出去的字跟人走，换设备继续写。
-- session_id 用 '' 表示「新对话」那一份（新对话还没有会话 id，但草稿照样要能跨端）。
-- 每人每格一份，写就是覆盖；清空等于删行，不留在库里当历史。
CREATE TABLE IF NOT EXISTS chat_drafts (
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_drafts_user ON chat_drafts (company_id, user_id, updated_at);