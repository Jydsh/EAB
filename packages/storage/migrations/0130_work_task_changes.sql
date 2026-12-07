-- 0130_work_task_changes.sql
-- 任务改动台账：把桌面端「变更集（opId）」登记到任务维度，让一个任务改过的东西
-- 可以被逐条（或按任务）撤回，而不是只挂在一条聊天消息上。
--
-- 设计边界：
-- 1. 只存索引，不存文件内容：真正的备份仍由桌面端 changeDir 保管，
--    这里记「哪次工具调用、在哪个设备、动了哪个路径、opId 是什么」。
-- 2. opId 就是工具结果里的 undoId；撤回走桌面端 `undo` 作业，服务端不解释差异。
-- 3. 桌面端变更集有保留上限（CHANGE_KEEP_MAX），过期后撤回会如实报
--    「记录已被清理」，台账把状态记成 expired，不假装成功。

CREATE TABLE IF NOT EXISTS work_task_changes (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES work_tasks(id) ON DELETE CASCADE,
  run_id        TEXT,
  session_id    TEXT NOT NULL DEFAULT '',
  device_id     TEXT NOT NULL DEFAULT '',
  tool_id       TEXT NOT NULL DEFAULT '',
  op_id         TEXT NOT NULL,
  origin        TEXT NOT NULL DEFAULT 'project'
                CHECK (origin IN ('project', 'machine', 'cloud')),
  kind          TEXT NOT NULL DEFAULT 'write',
  path          TEXT NOT NULL DEFAULT '',
  summary       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'undone', 'expired', 'failed')),
  undone_at     INTEGER,
  note          TEXT NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_task_changes_op
  ON work_task_changes (task_id, op_id);
CREATE INDEX IF NOT EXISTS idx_work_task_changes_task
  ON work_task_changes (task_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_task_changes_run
  ON work_task_changes (run_id);
