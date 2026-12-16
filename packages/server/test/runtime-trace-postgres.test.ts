import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { endSpan, finishTrace, getTrace, listTraces, startSpan, startTrace, traceMetrics } from '../src/runtime/runtime-trace.js'
import {
  PostgresRelationalStore,
  type PgTransactionalPool,
} from '../src/backends/relational-store.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('P4g-2 运行时 Trace PostgreSQL', () => {
  const schema = `eab_p4g_trace_${randomUUID().replace(/-/g, '').slice(0, 12)}`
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
      `CREATE TABLE "${schema}".runtime_traces (
        id TEXT PRIMARY KEY, company_id TEXT NOT NULL, root_run_id TEXT NOT NULL,
        session_id TEXT, user_id TEXT, source TEXT NOT NULL, status TEXT NOT NULL,
        started_at BIGINT NOT NULL, ended_at BIGINT, duration_ms BIGINT,
        model_calls BIGINT NOT NULL DEFAULT 0, tool_calls BIGINT NOT NULL DEFAULT 0,
        plugin_calls BIGINT NOT NULL DEFAULT 0, subagents BIGINT NOT NULL DEFAULT 0,
        input_tokens BIGINT NOT NULL DEFAULT 0, output_tokens BIGINT NOT NULL DEFAULT 0,
        cost_micros BIGINT NOT NULL DEFAULT 0, error_class TEXT, attrs_json TEXT
      )`,
    )
    await pool.query(
      `CREATE TABLE "${schema}".runtime_spans (
        id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, parent_span_id TEXT, run_id TEXT,
        kind TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
        started_at BIGINT NOT NULL, ended_at BIGINT, duration_ms BIGINT, ttft_ms BIGINT,
        error_class TEXT, model_id TEXT, tool_id TEXT, effect_scope TEXT, attrs_json TEXT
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

  it('trace 与 span 写入、计数刷新、详情读取和统计都走 PG', async () => {
    const base = Date.now() - 5000
    await startTrace(store, {
      traceId: 'pg-run',
      companyId: 'c1',
      rootRunId: 'pg-run',
      sessionId: 's1',
      userId: 'u1',
      startedAt: base,
      attrs: { modelId: 'm1' },
    })
    const turn = await startSpan(store, {
      traceId: 'pg-run',
      runId: 'pg-run',
      kind: 'turn',
      name: 'PG 回合',
      startedAt: base,
    })
    const model = await startSpan(store, {
      traceId: 'pg-run',
      parentSpanId: turn,
      runId: 'pg-run',
      kind: 'model',
      name: 'PG 模型',
      modelId: 'm1',
      startedAt: base + 10,
      attrs: { round: 0 },
    })
    await endSpan(store, model, { status: 'ok', ttftMs: 120, endedAt: base + 1010 })
    await endSpan(store, turn, { status: 'ok', endedAt: base + 1100 })
    await finishTrace(store, 'pg-run', {
      status: 'ok',
      inputTokens: 100,
      outputTokens: 20,
      costMicros: 300,
    })

    const detail = await getTrace(store, 'c1', 'pg-run')
    expect(detail?.trace.startedAt).toBe(base)
    expect(detail?.trace.durationMs).toBeGreaterThanOrEqual(1000)
    expect(detail?.trace.modelCalls).toBe(1)
    expect(detail?.trace.inputTokens).toBe(100)
    expect(detail?.spans).toHaveLength(2)
    expect(detail?.spans.find((span) => span.kind === 'model')).toMatchObject({
      parentSpanId: turn,
      status: 'ok',
      ttftMs: 120,
      attrs: { round: 0 },
    })

    expect(await listTraces(store, 'c1', { limit: 5, status: 'ok' })).toHaveLength(1)
    const stats = await traceMetrics(store, 'c1', 7)
    expect(stats.traces).toBe(1)
    expect(stats.modelCalls).toBe(1)
    expect(stats.ttftP50Ms).toBe(120)
  })

  it('重复 startTrace 不产生第二行', async () => {
    await startTrace(store, { traceId: 'pg-dup', companyId: 'c1', rootRunId: 'r1' })
    await startTrace(store, { traceId: 'pg-dup', companyId: 'c1', rootRunId: 'r2' })
    const rows = await store.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM runtime_traces WHERE id = ?',
      ['pg-dup'],
    )
    expect(Number(rows[0]?.n)).toBe(1)
  })
})
