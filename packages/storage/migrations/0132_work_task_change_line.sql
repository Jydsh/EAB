-- 0132：改动行定位。第一处改动在原文里的起始行（1 基），0 表示没算出来。
-- 界面「在第 N 行查看原文」靠它跳转；老行留 0，不猜行号。
ALTER TABLE work_task_changes ADD COLUMN line INTEGER NOT NULL DEFAULT 0;
