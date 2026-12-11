-- 0128_cloud_project_session_spacekind.sql — PostgreSQL manual override.
--
-- 0127 早期版本把云项目会话的 space_kind 改成了 cloud，这里改回来（space_id 仍指向云项目）。
-- PG 运行时会话物理表为 eab_chat_sessions（老表名 chat_sessions 已在引导阶段重命名），
-- 直接指向运行时物理表；SQLite 源迁移仍使用 chat_sessions 原名。

UPDATE eab_chat_sessions
   SET space_kind = 'local'
 WHERE space_kind = 'cloud'
   AND space_id IS NOT NULL
   AND space_id IN (SELECT id FROM user_local_spaces WHERE origin = 'cloud');
