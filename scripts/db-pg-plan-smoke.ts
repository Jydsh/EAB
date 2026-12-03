/**
 * 计划域 PostgreSQL 冒烟：在目标 schema 写入一份临时计划、更新一步、读回并清理。
 * 使用随机 company_id，不触碰真实计划；失败也会尝试删除本次写入的行。
 *
 * pnpm db:pg-plan-smoke -- --schema eab
 */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { getCurrentAgentPlan, updateAgentPlanStep, writeAgentPlan } from '../packages/server/src/agent-plan.js'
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
const companyId = `p4g_smoke_${randomUUID()}`
let planId: string | undefined

try {
  const created = await writeAgentPlan(store, {
    companyId,
    userId: 'smoke',
    sessionId: 's1',
    title: '真实 schema 冒烟',
    steps: [{ title: '第一步' }, { title: '第二步' }],
  })
  planId = created.id
  console.log(`created version=${created.version} steps=${created.steps.length}`)

  const updated = await updateAgentPlanStep(store, {
    companyId,
    userId: 'smoke',
    sessionId: 's1',
    planKey: created.planKey,
    seq: 1,
    status: 'done',
    note: '真实 schema OK',
  })
  console.log(`updated status=${updated.status} note=${updated.steps[0]?.note}`)

  const current = await getCurrentAgentPlan(store, { companyId, userId: 'smoke', sessionId: 's1' })
  console.log(`current same=${current?.id === created.id} status=${current?.status}`)

  const rows = await store.query<{ plan_id: string }>('SELECT plan_id FROM agent_plan_steps WHERE plan_id = ?', [created.id])
  console.log(`steps=${rows.length}`)
} finally {
  if (planId) {
    await store.execute('DELETE FROM agent_plan_steps WHERE plan_id = ?', [planId]).catch(() => undefined)
    await store.execute('DELETE FROM agent_plans WHERE id = ?', [planId]).catch(() => undefined)
    console.log('cleanup attempted')
  }
  await pool.end()
}
