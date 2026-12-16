-- 会话分享：一条会话最多一条有效分享记录（token 唯一），撤销用 revoked_at 记，不删行。
-- token 是 16 字节随机串的 base64url，只放在链接里，不进日志。
CREATE TABLE IF NOT EXISTS chat_shares (
  token TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_chat_shares_session ON chat_shares (session_id, revoked_at);