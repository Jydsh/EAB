-- Manual PG override from packages/storage/migrations-pg-overrides/0046_chat_session_mirror.sql
-- Keep this file in sync with the SQLite migration; review before applying.

-- Manual PG override for 0046_chat_session_mirror.sql
-- 只保留 PG 读模型需要的 last_assistant_at 列与回填。
-- eab_pg_outbox 与四个 SQLite 同步触发器不迁 PG：P4d-1c 已确定聊天 outbox 由
-- ChatTxOutbox / DualChatStore 应用层负责，PG 侧不需要反向队列。

ALTER TABLE chat_sessions ADD COLUMN last_assistant_at BIGINT;

UPDATE chat_sessions
   SET last_assistant_at = (
     SELECT MAX(m.created_at)
       FROM chat_messages m
      WHERE m.session_id = chat_sessions.id
        AND m.role = 'assistant'
   )
 WHERE last_assistant_at IS NULL;
