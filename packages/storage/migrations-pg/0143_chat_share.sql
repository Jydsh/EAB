-- 会话分享：一条会话最多一条有效分享记录（token 唯一），撤销用 revoked_at 记，不删行。
-- token 是 16 字节随机串的 base64url，只放在链接里，不进日志。
CREATE TABLE IF NOT EXISTS eab_chat_shares (
  token text PRIMARY KEY,
  session_id text NOT NULL,
  company_id text NOT NULL,
  user_id text NOT NULL,
  title text,
  created_at bigint NOT NULL,
  expires_at bigint,
  revoked_at bigint
);

CREATE INDEX IF NOT EXISTS idx_eab_chat_shares_session ON eab_chat_shares (session_id, revoked_at);