-- 0123_chat_write_intents.sql
-- 目的：P4c-2 同步事务写点的 PostgreSQL 追平队列。
--
-- 任务/项目/保留清理等路径运行在 SQLite 同步事务里，不能 await PG。
-- 在同一个事务中写业务表与 intent；提交后由 flusher 幂等应用到 PG 正式表。
CREATE TABLE IF NOT EXISTS chat_write_intents (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_chat_write_intents_due
  ON chat_write_intents (next_attempt_at, seq);
