-- Generated from packages/storage/migrations/0121_chat_session_runtime.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0121_chat_session_runtime.sql
-- 目的：把“执行位置”从 space_kind 里拆出来，让同一条会话可以单独表达
-- 对话 / 本地电脑 / 云电脑，而文件空间仍由 space_kind 负责。
--
-- 边界：
-- 1. environment 只表示这条会话由谁执行：none / local / cloud。
-- 2. space_kind 仍表示文件空间：cloud / none / local；本地电脑不选项目时
--    space_kind 可以是 cloud，此时只关闭本地项目文件工具，不关闭整台电脑。
-- 3. 历史本地对话（project_mode='chat' AND space_kind='local'）保留 environment='local'，
--    避免打开旧对话时项目文件上下文消失。
-- 4. 历史云任务（project_mode='task' 且没有本地项目）回填 environment='cloud'。

ALTER TABLE chat_sessions ADD COLUMN environment TEXT NOT NULL DEFAULT 'none';
ALTER TABLE chat_sessions ADD COLUMN device_id TEXT;

UPDATE chat_sessions
SET environment = CASE
      WHEN project_mode = 'task' AND space_kind = 'local' THEN 'local'
      WHEN project_mode = 'task' THEN 'cloud'
      WHEN project_mode = 'chat' AND space_kind = 'local' THEN 'local'
      ELSE 'none'
    END,
    device_id = CASE
      WHEN space_kind = 'local' THEN (
        SELECT p.device_id
          FROM user_local_spaces p
         WHERE p.id = chat_sessions.space_id
           AND p.company_id = chat_sessions.company_id
           AND p.user_id = chat_sessions.user_id
         LIMIT 1
      )
      ELSE NULL
    END;

CREATE INDEX IF NOT EXISTS idx_chat_sessions_runtime
  ON chat_sessions (company_id, user_id, environment, device_id);
