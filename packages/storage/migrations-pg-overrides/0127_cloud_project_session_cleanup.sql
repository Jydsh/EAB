-- 0127_cloud_project_session_cleanup.sql — PostgreSQL manual override.
--
-- PG 运行时会话物理表为 eab_chat_sessions：迁移沿用的老表名 chat_sessions 已在
-- 启动引导阶段（normalizeRuntimeTableNames）重命名为 eab_chat_sessions，事后修正类
-- UPDATE 必须指向运行时物理表，否则补迁移时会报 relation "chat_sessions" does not exist。
-- SQLite 源迁移仍使用 chat_sessions 原名，不在本文件改动。

UPDATE eab_chat_sessions
   SET space_kind = 'cloud',
       space_id = NULL,
       device_id = NULL
 WHERE space_kind = 'local'
   AND environment = 'cloud'
   AND space_id IN (SELECT id FROM user_local_spaces WHERE origin = 'local');
