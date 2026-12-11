-- 0138_chat_active_thread.sql (PG)
-- 与 SQLite 0138 对齐：一人一条「当前对话」指针，供 IM 续聊。

CREATE TABLE IF NOT EXISTS chat_active_threads (
  company_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  provider   TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (company_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_active_threads_session
  ON chat_active_threads (session_id);
