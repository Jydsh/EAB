-- 0129_chat_session_mode.sql — PostgreSQL manual override.
--
-- 会话模式（Craft / Plan / Ask），跟着会话存；NULL 视为 Craft，旧会话不用回填。
-- PG 运行时会话物理表为 eab_chat_sessions（老表名 chat_sessions 已在引导阶段重命名），
-- 直接指向运行时物理表；SQLite 源迁移仍使用 chat_sessions 原名。

ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS mode TEXT;
