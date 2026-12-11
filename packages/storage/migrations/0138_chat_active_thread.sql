-- 0138_chat_active_thread.sql
-- 一人一条「当前对话」指针：网页/桌面切到哪条，IM 下一条消息就续到哪条。
-- 豆包的多端同步就是同一份会话列表 + 同一条当前线程，这里只记指针，不复制消息。

CREATE TABLE IF NOT EXISTS chat_active_threads (
  company_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  provider   TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_active_threads_session
  ON chat_active_threads (session_id);
