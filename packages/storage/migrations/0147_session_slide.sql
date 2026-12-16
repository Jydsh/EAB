-- 会话滑动续期：原来过期时间是「创建时间 + 7 天」，每天在用的人第 7 天照样被踢出去。
-- 现在单独记 expires_at：剩余不足 2 天时，只要人还在用就往后推 7 天；
-- 但总寿命封顶 30 天（从首次登录算），到点必须重新授权一次。
ALTER TABLE sessions ADD COLUMN expires_at INTEGER;

UPDATE sessions SET expires_at = created_at + 604800000 WHERE expires_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);