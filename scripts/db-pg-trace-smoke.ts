/**
 * 运行时 Trace PostgreSQL 冒烟：在目标 schema 写一条临时 trace、两个 span，读回统计并清理。
 * 使用随机 company_id，不触碰真实链路数据。
 *
 * pnpm db:pg-trace-smoke -- --schema eab
 */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { endSpan, finishTrace, getTrace, startSpan, startTrace, traceMetrics } from '../packages/server/src/runtime-trace.js'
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
const companyId = `p4g_trace_smoke_${randomUUID()}`
const traceId = `trace_${randomUUID()}`

try {
  const base = Date.now() - 2000
  await startTrace(store, {
    traceId,
    companyId,
    rootRunId: traceId,
    source: 'smoke',
    startedAt: base,
    attrs: { schema },
  })
  const turn = await startSpan(store, {
    traceId,
    runId: traceId,
    kind: 'turn',
    name: '真实 schema 冒烟',
    startedAt: base,
  })
  const model = await startSpan(store, {
    traceId,
    parentSpanId: turn,
    runId: traceId,
    kind: 'model',
    name: '冒烟模型',
    modelId: 'smoke-model',
    startedAt: base + 10,
    attrs: { round: 0 },
  })
  await endSpan(store, model, { status: 'ok', ttftMs: 120, endedAt: base + 1010 })
  await endSpan(store, turn, { status: 'ok', endedAt: base + 1100 })
  await finishTrace(store, traceId, {
    status: 'ok',
    inputTokens: 100,
    outputTokens: 20,
    costMicros: 300,
  })
  console.log('written spans=2 status=ok')

  const detail = await getTrace(store, companyId, traceId)
  console.log(`read same=${detail?.trace.id === traceId} spans=${detail?.spans.length} modelCalls=${detail?.trace.modelCalls}`)
  console.log(`durationMs=${detail?.trace.durationMs} attrs=${JSON.stringify(detail?.spans.find((span) => span.kind === 'model')?.attrs)}`)

  const stats = await traceMetrics(store, companyId, 7)
  console.log(`metrics traces=${stats.traces} modelCalls=${stats.modelCalls} ttftP50Ms=${stats.ttftP50Ms}`)
} finally {
  await store.execute('DELETE FROM runtime_spans WHERE trace_id = ?', [traceId]).catch(() => undefined)
  await store.execute('DELETE FROM runtime_traces WHERE id = ?', [traceId]).catch(() => undefined)
  console.log('cleanup attempted')
  await pool.end()
}
