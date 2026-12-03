-- Generated from packages/storage/migrations/0118_project_work_tasks.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0118_project_work_tasks.sql
-- 把「一个任务会话只允许一个主任务」改成「一个会话可以承载多个工作任务」。
--
-- 边界：
-- 1. 会话是项目驾驶舱；任务才是独立工作项，允许一个会话下顺序/并行出现多个任务。
-- 2. chat_sessions.active_task_id 只表示“当前对话默认操作哪个任务”，不是唯一任务。
-- 3. parent_task_id / depends_on_json 先落数据骨架，调度器后续按依赖图取就绪任务。
-- 4. 旧数据保持兼容：已有任务会话仍只有一个任务，active_task_id 回填为原任务。

DROP INDEX IF EXISTS uq_work_tasks_session;

ALTER TABLE work_tasks ADD COLUMN parent_task_id TEXT;
ALTER TABLE work_tasks ADD COLUMN task_seq BIGINT NOT NULL DEFAULT 0;
ALTER TABLE work_tasks ADD COLUMN sort_order BIGINT NOT NULL DEFAULT 0;
ALTER TABLE work_tasks ADD COLUMN priority BIGINT NOT NULL DEFAULT 0;
ALTER TABLE work_tasks ADD COLUMN task_role TEXT NOT NULL DEFAULT 'work';
ALTER TABLE work_tasks ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]';

CREATE INDEX IF NOT EXISTS idx_work_tasks_session_order
  ON work_tasks (company_id, user_id, session_id, sort_order ASC, created_at ASC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_work_tasks_parent
  ON work_tasks (parent_task_id, sort_order ASC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_work_tasks_project_status
  ON work_tasks (company_id, user_id, project_id, status, updated_at DESC)
  WHERE deleted_at IS NULL;

ALTER TABLE chat_sessions ADD COLUMN active_task_id TEXT;

-- 已有任务会话：把原任务设为当前任务。一个会话只保留 updated_at 最新的一条。
UPDATE chat_sessions
   SET active_task_id = (
     SELECT t.id
       FROM work_tasks t
      WHERE t.company_id = chat_sessions.company_id
        AND t.user_id = chat_sessions.user_id
        AND t.session_id = chat_sessions.id
        AND t.deleted_at IS NULL
      ORDER BY t.updated_at DESC, t.created_at DESC
      LIMIT 1
   )
 WHERE active_task_id IS NULL
   AND EXISTS (
     SELECT 1
       FROM work_tasks t
      WHERE t.company_id = chat_sessions.company_id
        AND t.user_id = chat_sessions.user_id
        AND t.session_id = chat_sessions.id
        AND t.deleted_at IS NULL
   );
