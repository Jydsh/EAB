-- Generated from packages/storage/migrations/0117_work_tasks.sql
-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.

-- 0117_work_tasks.sql
-- 工作任务（WorkTask）P0：把「工作任务」从会话标签升级成可计划、可执行、
-- 可暂停/继续、可恢复、可验收、可交付的长期对象。
--
-- 设计边界：
-- 1. 一个工作任务会话（chat_sessions.project_mode='task'）只对应一个主任务；
--    任务内允许多次 run，每次用户消息 / 恢复都新增一条 work_task_runs。
-- 2. 步骤仍然复用 agent_plans / agent_plan_steps，只有计划绑定到 task_id；
--    不新增 work_task_steps，避免两套步骤状态互相漂移。
-- 3. 消息仍然存在 chat_messages；任务事件只记录状态机、计划和产物的关键变化，
--    不作为聊天正文的副本。
-- 4. 产物只登记引用（file_id / rel_path / 名称 / 预览），文件本体仍归云空间或本地项目。
-- 5. 任务完成由服务端规则验收判定，模型正文不能直接把任务标成 completed。

CREATE TABLE IF NOT EXISTS work_tasks (
  id                     TEXT PRIMARY KEY,
  company_id             TEXT NOT NULL REFERENCES companies(id),
  user_id                TEXT NOT NULL REFERENCES users(id),
  session_id             TEXT NOT NULL,
  project_id             TEXT,
  device_id              TEXT,
  title                  TEXT NOT NULL,
  goal                   TEXT NOT NULL DEFAULT '',
  status                 TEXT NOT NULL DEFAULT 'draft'
                         CHECK (status IN (
                           'draft', 'planning', 'waiting_plan_confirm', 'running',
                           'waiting_user', 'waiting_approval', 'paused',
                           'partial', 'completed', 'failed', 'cancelled'
                         )),
  environment            TEXT NOT NULL DEFAULT 'cloud'
                         CHECK (environment IN ('cloud', 'local', 'none')),
  permission_mode        TEXT NOT NULL DEFAULT 'smart'
                         CHECK (permission_mode IN ('smart', 'always', 'allow')),
  plan_id                TEXT,
  active_run_id          TEXT,
  active_chat_run_id     TEXT,
  acceptance_status      TEXT NOT NULL DEFAULT 'pending'
                         CHECK (acceptance_status IN ('pending', 'passed', 'unmet')),
  acceptance_json        TEXT NOT NULL DEFAULT '[]',
  result_summary         TEXT NOT NULL DEFAULT '',
  result_json            TEXT NOT NULL DEFAULT '{}',
  event_seq              BIGINT NOT NULL DEFAULT 0,
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL,
  completed_at           BIGINT,
  deleted_at             BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_tasks_session
  ON work_tasks (company_id, user_id, session_id)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_tasks_user_status
  ON work_tasks (company_id, user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_tasks_session
  ON work_tasks (company_id, session_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_tasks_plan
  ON work_tasks (plan_id);

CREATE TABLE IF NOT EXISTS work_task_runs (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL REFERENCES work_tasks(id) ON DELETE CASCADE,
  attempt         BIGINT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'cancelled', 'paused', 'waiting_user')),
  chat_run_id     TEXT,
  chat_message_id TEXT,
  model_id        TEXT,
  started_at      BIGINT NOT NULL,
  finished_at     BIGINT,
  stop_reason     TEXT NOT NULL DEFAULT '',
  budget_json     TEXT NOT NULL DEFAULT '{}',
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_task_runs_attempt
  ON work_task_runs (task_id, attempt);
CREATE INDEX IF NOT EXISTS idx_work_task_runs_task
  ON work_task_runs (task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_task_runs_chat
  ON work_task_runs (chat_run_id);

CREATE TABLE IF NOT EXISTS work_task_events (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES work_tasks(id) ON DELETE CASCADE,
  run_id        TEXT,
  seq           BIGINT NOT NULL,
  type          TEXT NOT NULL,
  payload_json  TEXT NOT NULL DEFAULT '{}',
  created_at    BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_task_events_seq
  ON work_task_events (task_id, seq);
CREATE INDEX IF NOT EXISTS idx_work_task_events_task
  ON work_task_events (task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_work_task_events_type
  ON work_task_events (task_id, type, created_at);

CREATE TABLE IF NOT EXISTS work_task_artifacts (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES work_tasks(id) ON DELETE CASCADE,
  step_seq      BIGINT,
  kind          TEXT NOT NULL DEFAULT 'file',
  file_id       TEXT,
  rel_path      TEXT NOT NULL DEFAULT '',
  name          TEXT NOT NULL,
  mime          TEXT NOT NULL DEFAULT '',
  size_bytes    BIGINT NOT NULL DEFAULT 0,
  sha256        TEXT NOT NULL DEFAULT '',
  preview_json  TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'superseded', 'missing')),
  source_tool   TEXT NOT NULL DEFAULT '',
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_task_artifact_ref
  ON work_task_artifacts (task_id, kind, COALESCE(file_id, ''), rel_path);
CREATE INDEX IF NOT EXISTS idx_work_task_artifacts_task
  ON work_task_artifacts (task_id, created_at);

CREATE TABLE IF NOT EXISTS work_task_permissions (
  id             TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES work_tasks(id) ON DELETE CASCADE,
  device_id      TEXT,
  scope          TEXT NOT NULL,
  target         TEXT NOT NULL DEFAULT '',
  mode           TEXT NOT NULL DEFAULT 'ask'
                 CHECK (mode IN ('ask', 'allow_once', 'allow_task', 'deny')),
  granted_by     TEXT,
  expires_at     BIGINT,
  revoked_at     BIGINT,
  created_at     BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_task_permissions_task
  ON work_task_permissions (task_id, scope, target);

-- 计划对象绑定到任务：一份任务计划就是当前 WorkTask 的步骤轨。
ALTER TABLE agent_plans ADD COLUMN task_id TEXT;

CREATE INDEX IF NOT EXISTS idx_agent_plans_task
  ON agent_plans (task_id, version DESC);

-- 步骤增加验收标准和产物引用：完成门禁要能逐条核对证据，而不是只看 status。
ALTER TABLE agent_plan_steps ADD COLUMN acceptance TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_plan_steps ADD COLUMN artifact_ids_json TEXT NOT NULL DEFAULT '[]';

-- 子 Agent 任务挂到父 WorkTask，任务详情可以显示并行分支。
ALTER TABLE agent_tasks ADD COLUMN work_task_id TEXT;
ALTER TABLE agent_tasks ADD COLUMN work_task_run_id TEXT;

CREATE INDEX IF NOT EXISTS idx_agent_tasks_work_task
  ON agent_tasks (work_task_id, created_at DESC);

-- 审批待办挂到任务，任务完成门禁据此判断“没有阻塞审批”。
ALTER TABLE approvals ADD COLUMN work_task_id TEXT;
ALTER TABLE approvals ADD COLUMN work_task_run_id TEXT;

CREATE INDEX IF NOT EXISTS idx_approvals_work_task
  ON approvals (work_task_id, status);
