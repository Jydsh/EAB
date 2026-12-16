import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { migratePostgres } from '@eab/storage'
import {
  beginWorkTaskRun,
  createWorkTask,
  ensureWorkTask,
  finishWorkTaskRun,
  getWorkTaskBySession,
  getWorkTaskDetail,
  getWorkTaskSessionSummaries,
  listWorkTasksBySession,
  renameConversationSession,
  renameWorkTask,
  softDeleteWorkTaskForSession,
  syncWorkTaskPlan,
  type WorkTaskPlan,
} from '../src/work/work-tasks.js'
import {
  PostgresRelationalStore,
  type PgTransactionalPool,
} from '../src/backends/relational-store.js'
import { normalizeRuntimeTableNames } from '../src/backends/pg-bootstrap.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('P4g-2 工作任务仓储 PostgreSQL', () => {
  const schema = `eab_p4g_task_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let pool: PgTransactionalPool
  let store: PostgresRelationalStore

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => PgTransactionalPool
    }
    pool = new pg.Pool({
      connectionString: url,
      max: 2,
      options: `-c search_path=${schema},public`,
    })
    await migratePostgres(pool as never, { schema })
    await normalizeRuntimeTableNames(pool as never, schema)
    const now = Date.now()
    await pool.query(
      `INSERT INTO "${schema}".companies (id, name, slug, status, created_at)
       VALUES ('c1', '测试公司', 'pg-task', 'active', $1)`,
      [now],
    )
    await pool.query(
      `INSERT INTO "${schema}".departments
        (id, company_id, name, path, depth, order_no, created_at)
       VALUES ('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, $1)`,
      [now],
    )
    await pool.query(
      `INSERT INTO "${schema}".users
        (id, company_id, dept_id, dept_path, name, status, created_at, updated_at)
       VALUES ('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', $1, $1)`,
      [now],
    )
    await pool.query(
      `INSERT INTO "${schema}".eab_chat_sessions
        (id, company_id, user_id, title, space_kind, created_at, updated_at)
       VALUES ('s1', 'c1', 'u1', 'PG 任务会话', 'none', $1, $1),
              ('s2', 'c1', 'u1', 'PG 改名会话', 'none', $1, $1)`,
      [now],
    )
    store = new PostgresRelationalStore(pool)
  }, 90_000)

  afterAll(async () => {
    try {
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await pool?.end()
    }
  })

  function planOf(taskId: string, status: 'pending' | 'done' = 'done'): WorkTaskPlan {
    const now = Date.now()
    return {
      id: `plan_${taskId}`,
      planKey: 'pg-work-task',
      title: 'PG 任务计划',
      status: 'running',
      version: 1,
      taskId,
      steps: [
        {
          id: `step_${taskId}`,
          seq: 1,
          title: '写入 PG 产物',
          detail: '验证 PG 上的任务、计划、产物与事件',
          owner: 'main',
          status,
          phase: 'execute',
          note: status === 'done' ? '已写入 out/pg.md' : '',
          acceptance: 'out/pg.md 可打开',
          artifactIds: [],
          updatedAt: now,
        },
      ],
    }
  }

  it('创建、补齐、运行、计划、产物、收尾与列表都走 PG', async () => {
    const created = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: 'PG 新任务',
      goal: '',
      environment: 'cloud',
      permissionMode: 'smart',
    })
    expect(created.createdAt).toBeTypeOf('number')
    expect(created.taskSeq).toBeTypeOf('number')

    const filled = await ensureWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: 'PG 首条消息标题',
      goal: '在 PG 上完整跑一遍工作任务',
      environment: 'cloud',
      permissionMode: 'smart',
    })
    expect(filled.id).toBe(created.id)
    expect(filled.goal).toContain('PG')

    const run = await beginWorkTaskRun(store, created.id, {
      chatRunId: 'r1',
      modelId: 'm1',
      budget: { maxToolCalls: 12 },
    })
    expect(run.run.attempt).toBe(1)
    await syncWorkTaskPlan(store, created.id, planOf(created.id), run.run.id)

    const finished = await finishWorkTaskRun(store, created.id, {
      outcome: 'agent_done',
      answerText: '已生成 out/pg.md',
      summary: 'PG 任务完成',
      runId: run.run.id,
      toolCalls: [
        {
          id: 't1',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/pg.md', name: 'PG 产物.md' },
          status: 'done',
          summary: '已写入 1KB',
        },
      ],
    })
    expect(finished.task.status).toBe('completed')
    expect(finished.task.acceptanceStatus).toBe('passed')
    expect(finished.task.createdAt).toBeTypeOf('number')

    const detail = await getWorkTaskDetail(store, 'c1', 'u1', created.id)
    expect(detail.plan?.version).toBeTypeOf('number')
    expect(detail.plan?.steps[0]?.seq).toBeTypeOf('number')
    expect(detail.artifacts).toHaveLength(1)
    expect(detail.artifacts[0]?.sizeBytes).toBeTypeOf('number')
    expect(detail.events.some((event) => event.type === 'task.plan.updated')).toBe(true)

    const listed = await listWorkTasksBySession(store, 'c1', 'u1', 's1')
    expect(listed.map((task) => task.id)).toEqual([created.id])
    const summaries = await getWorkTaskSessionSummaries(store, 'c1', 'u1', ['s1'])
    expect(summaries.get('s1')?.artifactCount).toBe(1)
  })

  it('会话改名、任务改名和级联删除在同一 PG 事务内生效', async () => {
    const task = await ensureWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's2',
      title: 'PG 改名任务',
      goal: '验证 PG 事务',
      environment: 'cloud',
      permissionMode: 'smart',
    })
    const renamed = await renameConversationSession(store, 'c1', 'u1', 's2', 'PG 会话新标题')
    expect(renamed.renamed).toBe(true)
    expect(renamed.taskId).toBe(task.id)
    expect((await getWorkTaskBySession(store, 'c1', 'u1', 's2'))?.title).toBe('PG 会话新标题')

    await renameWorkTask(store, task.id, 'PG 任务新标题')
    expect((await getWorkTaskDetail(store, 'c1', 'u1', task.id)).task.title).toBe('PG 任务新标题')

    const beforeDelete = await listWorkTasksBySession(store, 'c1', 'u1', 's2')
    expect(beforeDelete.map((row) => row.id), `task=${task.id} rows=${beforeDelete.map((row) => row.id).join(',')}`).toEqual([task.id])

    const deleted = await store.transaction((tx) => softDeleteWorkTaskForSession(
      tx,
      'c1',
      'u1',
      's2',
      '用户删除了任务',
      Date.now(),
    ))
    expect(deleted.taskIds).toContain(task.id)
    expect(await getWorkTaskBySession(store, 'c1', 'u1', 's2')).toBeNull()
    await expect(getWorkTaskDetail(store, 'c1', 'u1', task.id)).rejects.toThrow()
  })
})
