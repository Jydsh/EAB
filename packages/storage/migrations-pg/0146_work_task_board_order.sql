-- 0146_work_task_board_order.sql
-- 桌面端“全部任务”总览需要跨会话手动排序，不能复用会话/项目内的 sort_order。
ALTER TABLE work_tasks ADD COLUMN IF NOT EXISTS board_sort_order integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_work_tasks_board_order
  ON work_tasks (company_id, user_id, board_sort_order ASC)
  WHERE deleted_at IS NULL;
