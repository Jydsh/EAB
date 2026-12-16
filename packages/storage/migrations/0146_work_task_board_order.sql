-- 0146_work_task_board_order.sql
-- 桌面端“全部任务”总览需要跨会话手动排序，不能复用会话/项目内的 sort_order。
-- 1. board_sort_order = 0 表示尚未手动定位，默认按最近活动排在手动排序之前。
-- 2. 手动排序只改 board_sort_order，不改 updated_at，避免把任务时间刷成“刚刚”。
-- 3. 原 sort_order 仍只服务项目/会话内任务板，两者互不影响。

ALTER TABLE work_tasks ADD COLUMN board_sort_order INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_work_tasks_board_order
  ON work_tasks (company_id, user_id, board_sort_order ASC)
  WHERE deleted_at IS NULL;
