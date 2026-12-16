import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  ensureAgentPlanSnapshot,
  getAgentPlanById,
  getCurrentAgentPlan,
  setAgentPlanStatus,
  updateAgentPlanStep,
  writeAgentPlan,
} from '../src/agent/agent-plan.js'
import {
  PostgresRelationalStore,
  toPgPlaceholders,
  type PgTransactionalPool,
} from '../src/backends/relational-store.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('P4g-2 计划仓储 PostgreSQL', () => {
  const schema = `eab_p4g_plan_${randomUUID().replace(/-/g, '').slice(0, 12)}`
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
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await pool.query(
      `CREATE TABLE "${schema}".agent_plans (
        id TEXT PRIMARY KEY, plan_key TEXT NOT NULL, company_id TEXT NOT NULL,
        user_id TEXT NOT NULL, session_id TEXT, trace_id TEXT, title TEXT NOT NULL,
        status TEXT NOT NULL, version BIGINT NOT NULL, supersedes_id TEXT, task_id TEXT,
        created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
      )`,
    )
    await pool.query(
      `CREATE TABLE "${schema}".agent_plan_steps (
        id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, seq BIGINT NOT NULL,
        title TEXT NOT NULL, detail TEXT NOT NULL, owner TEXT NOT NULL,
        status TEXT NOT NULL, phase TEXT NOT NULL, note TEXT NOT NULL,
        acceptance TEXT NOT NULL, artifact_ids_json TEXT NOT NULL, run_id TEXT,
        updated_at BIGINT NOT NULL
      )`,
    )
    store = new PostgresRelationalStore(pool)
  }, 30_000)

  afterAll(async () => {
    try {
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await pool?.end()
    }
  })

  it('占位符转换跳过字符串里的问号', () => {
    expect(toPgPlaceholders("SELECT '?' AS q, ? FROM t WHERE id = ?")).toBe(
      "SELECT '?' AS q, $1 FROM t WHERE id = $2",
    )
  })

  it('事务写入、版本递增与步骤状态更新都走 PG', async () => {
    const first = await writeAgentPlan(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: 'PG 计划',
      steps: [{ title: '第一步' }, { title: '第二步' }],
    })
    expect(first.version).toBe(1)
    expect(first.steps.map((step) => step.seq)).toEqual([1, 2])

    const second = await writeAgentPlan(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      planKey: first.planKey,
      title: 'PG 计划 v2',
      steps: [{ title: '第一步', status: 'done' }, { title: '第二步' }],
    })
    expect(second.version).toBe(2)
    expect(second.versions.map((version) => version.version)).toEqual([2, 1])

    const updated = await updateAgentPlanStep(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      planKey: second.planKey,
      seq: 2,
      status: 'done',
      note: 'PG 里完成',
    })
    expect(updated.status).toBe('succeeded')
    expect(updated.steps[1]?.note).toBe('PG 里完成')

    const current = await getCurrentAgentPlan(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
    })
    expect(current?.id).toBe(second.id)
    const rows = await store.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM agent_plan_steps WHERE plan_id = ?',
      [second.id],
    )
    expect(Number(rows[0]?.n)).toBe(2)

    const snapshot = await ensureAgentPlanSnapshot(store, {
      id: second.id,
      planKey: second.planKey,
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '快照不覆盖',
      status: 'running',
      version: second.version,
      taskId: 'task-pg',
      steps: [{ id: 'pg-snap-step', seq: 3, title: '快照新增步骤', status: 'pending' }],
    })
    expect(snapshot.title).toBe('PG 计划 v2')
    expect(snapshot.taskId).toBe('task-pg')
    expect(snapshot.steps.map((step) => step.seq)).toEqual([1, 2, 3])
    await setAgentPlanStatus(store, second.id, 'failed')
    expect((await getAgentPlanById(store, second.id))?.status).toBe('failed')
  })
})
