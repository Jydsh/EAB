-- Generated from packages/storage/migrations/0119_backfill_work_task_project.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0119_backfill_work_task_project.sql
-- 老任务创建时 project_id 还没写入；项目任务板按项目聚合会把它们漏掉。
--
-- 规则：
-- 1. 只回填本地项目会话（space_kind = 'local' 且有 space_id）。
-- 2. 只补 project_id 为空的未删除任务，不覆盖已有值。
-- 3. 云端/无空间会话保持 project_id 为空。

UPDATE work_tasks
   SET project_id = (
     SELECT s.space_id
       FROM chat_sessions s
      WHERE s.id = work_tasks.session_id
        AND s.company_id = work_tasks.company_id
        AND s.user_id = work_tasks.user_id
        AND s.space_kind = 'local'
        AND s.space_id IS NOT NULL
        AND s.deleted_at IS NULL
      LIMIT 1
   )
 WHERE project_id IS NULL
   AND deleted_at IS NULL
   AND EXISTS (
     SELECT 1
       FROM chat_sessions s
      WHERE s.id = work_tasks.session_id
        AND s.company_id = work_tasks.company_id
        AND s.user_id = work_tasks.user_id
        AND s.space_kind = 'local'
        AND s.space_id IS NOT NULL
        AND s.deleted_at IS NULL
   );
