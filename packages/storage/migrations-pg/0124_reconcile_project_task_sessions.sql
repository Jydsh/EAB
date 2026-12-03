-- Generated from packages/storage/migrations/0124_reconcile_project_task_sessions.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0124_reconcile_project_task_sessions.sql
-- 修复历史数据：任务已经归入本地项目，但所属会话被切到云空间，导致
-- 「最近」里有这条会话、项目任务板里却还有它创建的任务。
--
-- 只处理“未删除任务且恰好只属于一个项目”的任务会话，并确认项目仍存在。
-- 不改标题、消息和最近更新时间，只把会话空间与项目重新对齐。

UPDATE chat_sessions
SET space_kind = 'local',
    space_id = (
      SELECT MIN(t.project_id)
       FROM work_tasks t
       WHERE t.company_id = chat_sessions.company_id
         AND t.user_id = chat_sessions.user_id
         AND t.session_id = chat_sessions.id
         AND t.deleted_at IS NULL
         AND t.project_id IS NOT NULL
         AND t.project_id <> ''
    ),
    environment = 'local',
    device_id = COALESCE((
      SELECT p.device_id
       FROM user_local_spaces p
       WHERE p.company_id = chat_sessions.company_id
         AND p.user_id = chat_sessions.user_id
         AND p.deleted_at IS NULL
         AND p.id = (
           SELECT MIN(t.project_id)
            FROM work_tasks t
            WHERE t.company_id = chat_sessions.company_id
              AND t.user_id = chat_sessions.user_id
              AND t.session_id = chat_sessions.id
              AND t.deleted_at IS NULL
              AND t.project_id IS NOT NULL
              AND t.project_id <> ''
         )
    ), device_id)
WHERE project_mode = 'task'
  AND COALESCE(space_kind, 'cloud') <> 'local'
  AND (
    SELECT COUNT(DISTINCT t.project_id)
     FROM work_tasks t
     WHERE t.company_id = chat_sessions.company_id
       AND t.user_id = chat_sessions.user_id
       AND t.session_id = chat_sessions.id
       AND t.deleted_at IS NULL
       AND t.project_id IS NOT NULL
       AND t.project_id <> ''
  ) = 1
  AND EXISTS (
    SELECT 1
     FROM user_local_spaces p
     WHERE p.company_id = chat_sessions.company_id
       AND p.user_id = chat_sessions.user_id
       AND p.deleted_at IS NULL
       AND p.id = (
         SELECT MIN(t.project_id)
          FROM work_tasks t
          WHERE t.company_id = chat_sessions.company_id
            AND t.user_id = chat_sessions.user_id
            AND t.session_id = chat_sessions.id
            AND t.deleted_at IS NULL
            AND t.project_id IS NOT NULL
            AND t.project_id <> ''
       )
  );
