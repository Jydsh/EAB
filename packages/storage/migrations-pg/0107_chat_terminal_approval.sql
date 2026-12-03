-- Generated from packages/storage/migrations/0107_chat_terminal_approval.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0107_chat_terminal_approval.sql
-- 终端审批方式按对话持久化：always=始终询问 / smart=按需确认 / allow=全部允许。
-- 历史会话和新会话都默认按需确认；只影响终端工具，不改其它工具的审批门禁。
ALTER TABLE chat_sessions ADD COLUMN terminal_approval_mode TEXT NOT NULL DEFAULT 'smart';
