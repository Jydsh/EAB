-- 0148_chat_sync_log.sql
-- 目的：给手机端一条"自某点以来变了什么"的增量通道（M3）。
-- 不引入软删：消息仍照旧硬删，删除这件事由日志里的行本身记录（快照查不到 = 已删）。
-- 写入靠触发器，覆盖所有写路径（含事务版 tx* 与原始 SQL），上层代码一行不用改。
CREATE TABLE IF NOT EXISTS chat_sync_log (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_sync_log_user ON chat_sync_log (company_id, user_id, seq);

-- 会话：凡是"列表和胶囊里看得见"的字段变了就算一次变更（改名、最后活动、删除、置顶、
-- 归档、换模型、换空间/设备、换模式、换审批档……都算）。
-- last_read_at 故意不在里面：每打开一次会话都会写它，记进来等于每次开屏都要重拉列表。
-- 注意：以后给 chat_sessions 加新的可展示列，这里要一起补上。
CREATE TRIGGER IF NOT EXISTS trg_chat_sync_sessions_ai AFTER INSERT ON chat_sessions
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (NEW.company_id, NEW.user_id, 'session', NEW.id, NULL);
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_sync_sessions_au AFTER UPDATE ON chat_sessions
WHEN NEW.title IS NOT OLD.title
  OR NEW.updated_at IS NOT OLD.updated_at
  OR NEW.last_message_at IS NOT OLD.last_message_at
  OR NEW.last_assistant_at IS NOT OLD.last_assistant_at
  OR NEW.deleted_at IS NOT OLD.deleted_at
  OR NEW.pinned_at IS NOT OLD.pinned_at
  OR NEW.archived_at IS NOT OLD.archived_at
  OR NEW.source IS NOT OLD.source
  OR NEW.external_id IS NOT OLD.external_id
  OR NEW.space_kind IS NOT OLD.space_kind
  OR NEW.space_id IS NOT OLD.space_id
  OR NEW.open_conversation_id IS NOT OLD.open_conversation_id
  OR NEW.model_id IS NOT OLD.model_id
  OR NEW.reasoning_effort IS NOT OLD.reasoning_effort
  OR NEW.references_json IS NOT OLD.references_json
  OR NEW.project_mode IS NOT OLD.project_mode
  OR NEW.terminal_approval_mode IS NOT OLD.terminal_approval_mode
  OR NEW.active_task_id IS NOT OLD.active_task_id
  OR NEW.environment IS NOT OLD.environment
  OR NEW.device_id IS NOT OLD.device_id
  OR NEW.mode IS NOT OLD.mode
  OR NEW.desktop_mode IS NOT OLD.desktop_mode
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (NEW.company_id, NEW.user_id, 'session', NEW.id, NULL);
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_sync_sessions_ad AFTER DELETE ON chat_sessions
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (OLD.company_id, OLD.user_id, 'session', OLD.id, NULL);
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_sync_messages_ai AFTER INSERT ON chat_messages
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (NEW.company_id, NEW.user_id, 'message', NEW.session_id, NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_sync_messages_au AFTER UPDATE ON chat_messages
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (NEW.company_id, NEW.user_id, 'message', NEW.session_id, NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_sync_messages_ad AFTER DELETE ON chat_messages
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (OLD.company_id, OLD.user_id, 'message', OLD.session_id, OLD.id);
END;

-- 评价 / 举报也存在别的表里，手机上那条消息的角标要跟着变：归到它所属的那条消息上。
CREATE TRIGGER IF NOT EXISTS trg_chat_sync_feedback_ai AFTER INSERT ON chat_message_feedback
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  SELECT NEW.company_id, NEW.user_id, 'message', m.session_id, NEW.message_id
    FROM chat_messages m WHERE m.id = NEW.message_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_sync_feedback_au AFTER UPDATE ON chat_message_feedback
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  SELECT NEW.company_id, NEW.user_id, 'message', m.session_id, NEW.message_id
    FROM chat_messages m WHERE m.id = NEW.message_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_sync_feedback_ad AFTER DELETE ON chat_message_feedback
BEGIN
  INSERT INTO chat_sync_log (company_id, user_id, kind, session_id, message_id)
  SELECT OLD.company_id, OLD.user_id, 'message', m.session_id, OLD.message_id
    FROM chat_messages m WHERE m.id = OLD.message_id;
END;