-- 0122_chat_message_mirror.sql
-- 目的：把会话消息（正文、附件元数据、摘要等 meta）接入 PostgreSQL 镜像。
--
-- 与 0046 的会话 outbox 共用 eab_pg_outbox：消息写入点很多，不在业务层逐个改异步，
-- 而是由触发器把变化入队，后台镜像插件批量 upsert/delete。SQLite 仍是写权威。
CREATE TRIGGER IF NOT EXISTS trg_chat_messages_outbox_insert
AFTER INSERT ON chat_messages
BEGIN
  INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)
  VALUES ('chat_messages', NEW.id, 'upsert', NEW.created_at);
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_messages_outbox_update
AFTER UPDATE ON chat_messages
BEGIN
  INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)
  VALUES ('chat_messages', NEW.id, 'upsert', NEW.created_at);
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_messages_outbox_delete
AFTER DELETE ON chat_messages
BEGIN
  INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)
  VALUES ('chat_messages', OLD.id, 'delete', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

-- 升级前已有消息先全量入队。
INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)
SELECT 'chat_messages', id, 'upsert', created_at
  FROM chat_messages;
