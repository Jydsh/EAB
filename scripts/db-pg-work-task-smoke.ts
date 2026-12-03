/**
 * 工作任务 PostgreSQL 冒烟：在真实 schema 建临时公司/部门/员工/会话，
 * 走完创建任务、启动 run、同步计划、会话改名，并校验任务指针落在
 * eab_chat_sessions 而不是迁移期的 chat_sessions。失败也会尽力清理。
 *
 * pnpm db:pg-work-task-smoke -- --schema eab
 */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import {
  beginWorkTaskRun,
  createWorkTask,
  renameConversationSession,
  syncWorkTaskPlan,
  type WorkTaskPlan,
} from '../packages/server/src/work-tasks.js'
import {
  PostgresRelationalStore,
  type PgTransactionalPool,
} from '../packages/server/src/backends/relational-store.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const url = process.env.EAB_TEST_POSTGRES_URL || process.env.EAB_POSTGRES_URL || process.env.EAB_DATABASE_URL
if (!url) throw new Error('缺少 EAB_TEST_POSTGRES_URL / EAB_POSTGRES_URL / EAB_DATABASE_URL')
const schema = (arg('schema') || 'eab').replace(/[^a-zA-Z0-9_]/g, '')
if (!schema) throw new Error('schema 不合法')

const pool = new pg.Pool({ connectionString: url, max: 2, options: `-c search_path=${schema},public` })
const store = new PostgresRelationalStore(pool as unknown as PgTransactionalPool)
const companyId = `p4g_task_smoke_${randomUUID()}`
const deptId = `${companyId}_d1`
const userId = `${companyId}_u1`
const sessionId = `${companyId}_s1`
const now = Date.now()
let taskId: string | undefined

function planOf(task: string): WorkTaskPlan {
  return {
    id: `plan_${task}`,
    planKey: 'pg-work-task-smoke',
    title: '真实 schema 任务冒烟',
    status: 'running',
    version: 1,
    taskId: task,
    steps: [
      {
        id: `step_${task}`,
        seq: 1,
        title: '写入任务',
        detail: '验证 eab_chat_sessions 任务指针',
        owner: 'main',
        status: 'done',
        phase: 'execute',
        note: '真实 schema OK',
        acceptance: '任务指针可读回',
        artifactIds: [],
        updatedAt: now,
      },
    ],
  }
}

try {
  await store.execute(
    `INSERT INTO companies (id, name, slug, status, created_at)
     VALUES (?, 'P4g 任务冒烟', ?, 'active', ?)`,
    [companyId, companyId, now],
  )
  await store.execute(
    `INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at)
     VALUES (?, ?, '冒烟部门', ?, 1, 0, ?)`,
    [deptId, companyId, `/${companyId}/${deptId}/`, now],
  )
  await store.execute(
    `INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, '冒烟员工', 'active', ?, ?)`,
    [userId, companyId, deptId, `/${companyId}/${deptId}/`, now, now],
  )
  await store.execute(
    `INSERT INTO chat_sessions (id, company_id, user_id, title, space_kind, created_at, updated_at)
     VALUES (?, ?, ?, '任务冒烟会话', 'none', ?, ?)`,
    [sessionId, companyId, userId, now, now],
  )

  const created = await createWorkTask(store, {
    companyId,
    userId,
    sessionId,
    title: '任务冒烟',
    goal: '验证真实 schema 上的工作任务链路',
    environment: 'cloud',
    permissionMode: 'smart',
  })
  taskId = created.id
  console.log(`created task=${created.id} seq=${created.taskSeq}`)

  const run = await beginWorkTaskRun(store, created.id, {
    chatRunId: `run_${created.id}`,
    modelId: 'smoke-model',
    budget: { maxToolCalls: 4 },
  })
  await syncWorkTaskPlan(store, created.id, planOf(created.id), run.run.id)
  console.log(`run attempt=${run.run.attempt} planVersion=synced`)

  const renamed = await renameConversationSession(store, companyId, userId, sessionId, '任务冒烟会话新标题')
  console.log(`renamed=${renamed.renamed}`)

  const pointer = await store.query<{ active_task_id: string | null; title: string }>(
    `SELECT active_task_id, title FROM eab_chat_sessions WHERE id = ?`,
    [sessionId],
  )
  console.log(`pointer same=${pointer[0]?.active_task_id === created.id} title=${pointer[0]?.title}`)

  const legacy = await pool.query(
    `SELECT 1 FROM information_schema.tables
      WHERE table_schema = $1 AND table_name = 'chat_sessions'`,
    [schema],
  )
  console.log(`legacyTableExists=${legacy.rows.length > 0}`)
} finally {
  if (taskId) {
    await store.execute('DELETE FROM work_task_artifacts WHERE task_id = ?', [taskId]).catch(() => undefined)
    await store.execute('DELETE FROM work_task_events WHERE task_id = ?', [taskId]).catch(() => undefined)
    await store.execute('DELETE FROM work_task_runs WHERE task_id = ?', [taskId]).catch(() => undefined)
    await store.execute('DELETE FROM agent_plan_steps WHERE plan_id = ?', [`plan_${taskId}`]).catch(() => undefined)
    await store.execute('DELETE FROM agent_plans WHERE id = ?', [`plan_${taskId}`]).catch(() => undefined)
    await store.execute('DELETE FROM work_tasks WHERE id = ?', [taskId]).catch(() => undefined)
    console.log('cleanup attempted')
  }
  await store.execute('DELETE FROM chat_sessions WHERE id = ?', [sessionId]).catch(() => undefined)
  await store.execute('DELETE FROM users WHERE id = ?', [userId]).catch(() => undefined)
  await store.execute('DELETE FROM departments WHERE id = ?', [deptId]).catch(() => undefined)
  await store.execute('DELETE FROM companies WHERE id = ?', [companyId]).catch(() => undefined)
  await pool.end()
}
