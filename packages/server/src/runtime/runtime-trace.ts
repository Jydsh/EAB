/**
 * 运行时 Trace（R3-2）。
 *
 * 口径：
 * 1. 一个根回合一条 `runtime_traces`，`trace_id` 默认等于根 `run_id`；子 Agent 继承同一个 trace。
 * 2. `runtime_spans` 只存结构、耗时、状态、错误分类和关联 id，不复制正文、参数或工具结果；
 *    正文和明细仍由 `agent_steps` / `tool_operations` 持有。
 * 3. `parent_span_id` 组成树：turn -> model / tool / plugin / agent -> 更深层模型或工具。
 * 4. Trace 写失败不能改变主流程结果；所有入口都吞掉存储异常，只保留正常业务返回。
 * 5. 读写统一走 `RelationalStore`，SQLite 与 PostgreSQL 共用同一套 SQL；PG 的 BIGINT 字符串在这里归一化。
 */
import { randomUUID } from 'node:crypto'
import type { RuntimeErrorCategory } from '../error-classifier.js'
import type { RelationalStore } from '../backends/relational-store.js'

export type TraceStatus = 'running' | 'ok' | 'error' | 'cancelled'
export type SpanStatus = 'running' | 'ok' | 'error' | 'cancelled'
export type SpanKind = 'turn' | 'agent' | 'model' | 'tool' | 'plugin' | 'approval'

export interface TraceSpanInput {
  readonly traceId: string
  readonly parentSpanId?: string | null
  readonly runId?: string | null
  readonly kind: SpanKind
  readonly name: string
  readonly modelId?: string | null
  readonly toolId?: string | null
  readonly effectScope?: string | null
  readonly attrs?: Record<string, unknown> | null
  readonly startedAt?: number
}

export interface TraceFinishInput {
  readonly status: TraceStatus
  readonly errorClass?: RuntimeErrorCategory | null
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly costMicros?: number
}

export interface TraceRow {
  readonly id: string
  readonly companyId: string
  readonly rootRunId: string
  readonly sessionId: string | null
  readonly userId: string | null
  readonly source: string
  readonly status: TraceStatus
  readonly startedAt: number
  readonly endedAt: number | null
  readonly durationMs: number | null
  readonly modelCalls: number
  readonly toolCalls: number
  readonly pluginCalls: number
  readonly subagents: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly costMicros: number
  readonly errorClass: string | null
}

export interface SpanRow {
  readonly id: string
  readonly traceId: string
  readonly parentSpanId: string | null
  readonly runId: string | null
  readonly kind: SpanKind
  readonly name: string
  readonly status: SpanStatus
  readonly startedAt: number
  readonly endedAt: number | null
  readonly durationMs: number | null
  readonly ttftMs: number | null
  readonly errorClass: string | null
  readonly modelId: string | null
  readonly toolId: string | null
  readonly effectScope: string | null
  readonly attrs: Record<string, unknown> | null
}

type TraceDbRow = {
  id: string
  company_id: string
  root_run_id: string
  session_id: string | null
  user_id: string | null
  source: string
  status: string
  started_at: number
  ended_at: number | null
  duration_ms: number | null
  model_calls: number
  tool_calls: number
  plugin_calls: number
  subagents: number
  input_tokens: number
  output_tokens: number
  cost_micros: number
  error_class: string | null
}

type SpanDbRow = {
  id: string
  trace_id: string
  parent_span_id: string | null
  run_id: string | null
  kind: string
  name: string
  status: string
  started_at: number
  ended_at: number | null
  duration_ms: number | null
  ttft_ms: number | null
  error_class: string | null
  model_id: string | null
  tool_id: string | null
  effect_scope: string | null
  attrs_json: string | null
}

function safeJson(value: Record<string, unknown> | null | undefined): string | null {
  if (!value) return null
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

function parseJson(value: string | null): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/**
 * 重新统计某条 trace 的 span 数。
 * 根回合结束得比后台子 Agent 早，所以不能只在 finishTrace 时统计一次；
 * 每个 span 收口都刷新，子 Agent 后续产生的模型/工具也能计入。
 */
async function refreshTraceCounts(store: RelationalStore, traceId: string): Promise<void> {
  try {
    await store.execute(`
      UPDATE runtime_traces
         SET model_calls = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'model'),
             tool_calls = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'tool'),
             plugin_calls = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'plugin'),
             subagents = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'agent')
       WHERE id = ?
    `, [traceId, traceId, traceId, traceId, traceId])
  } catch {
    // 旁路观测，不阻断回合收口。
  }
}

function toTrace(row: TraceDbRow): TraceRow {
  return {
    id: row.id,
    companyId: row.company_id,
    rootRunId: row.root_run_id,
    sessionId: row.session_id,
    userId: row.user_id,
    source: row.source,
    status: row.status as TraceStatus,
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    modelCalls: Number(row.model_calls ?? 0),
    toolCalls: Number(row.tool_calls ?? 0),
    pluginCalls: Number(row.plugin_calls ?? 0),
    subagents: Number(row.subagents ?? 0),
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    costMicros: Number(row.cost_micros ?? 0),
    errorClass: row.error_class,
  }
}

function toSpan(row: SpanDbRow): SpanRow {
  return {
    id: row.id,
    traceId: row.trace_id,
    parentSpanId: row.parent_span_id,
    runId: row.run_id,
    kind: row.kind as SpanKind,
    name: row.name,
    status: row.status as SpanStatus,
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    ttftMs: row.ttft_ms === null ? null : Number(row.ttft_ms),
    errorClass: row.error_class,
    modelId: row.model_id,
    toolId: row.tool_id,
    effectScope: row.effect_scope,
    attrs: parseJson(row.attrs_json),
  }
}

/** 根回合开始时调用；同一 trace 重复调用只保留最初一条。 */
export async function startTrace(
  store: RelationalStore,
  input: {
    traceId: string
    companyId: string
    rootRunId: string
    sessionId?: string | null
    userId?: string | null
    source?: string
    startedAt?: number
    attrs?: Record<string, unknown> | null
  },
): Promise<void> {
  try {
    await store.execute(`
      INSERT INTO runtime_traces
        (id, company_id, root_run_id, session_id, user_id, source, status, started_at, attrs_json)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)
      ON CONFLICT DO NOTHING
    `, [
      input.traceId,
      input.companyId,
      input.rootRunId,
      input.sessionId ?? null,
      input.userId ?? null,
      input.source ?? 'chat',
      input.startedAt ?? Date.now(),
      safeJson(input.attrs),
    ])
  } catch {
    // Trace 是旁路观测，不阻断回合。
  }
}

/** 开一个 span；trace 不存在时自动建一条最小 trace，避免子 Agent 丢失结构。 */
export async function startSpan(
  store: RelationalStore,
  input: TraceSpanInput & { companyId?: string; sessionId?: string | null; userId?: string | null },
): Promise<string> {
  const id = randomUUID()
  const startedAt = input.startedAt ?? Date.now()
  try {
    if (input.companyId) {
      await startTrace(store, {
        traceId: input.traceId,
        companyId: input.companyId,
        rootRunId: input.runId ?? input.traceId,
        sessionId: input.sessionId ?? null,
        userId: input.userId ?? null,
        startedAt,
      })
    }
    await store.execute(`
      INSERT INTO runtime_spans
        (id, trace_id, parent_span_id, run_id, kind, name, status, started_at,
         model_id, tool_id, effect_scope, attrs_json)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
    `, [
      id,
      input.traceId,
      input.parentSpanId ?? null,
      input.runId ?? null,
      input.kind,
      input.name,
      startedAt,
      input.modelId ?? null,
      input.toolId ?? null,
      input.effectScope ?? null,
      safeJson(input.attrs),
    ])
  } catch {
    // 返回 id 让调用方照常走；后面 endSpan 也会安静失败。
  }
  return id
}

/** 收口 span；重复收口只更新一次，duration 以首次结束为准。 */
export async function endSpan(
  store: RelationalStore,
  spanId: string | null | undefined,
  input: {
    status: SpanStatus
    errorClass?: RuntimeErrorCategory | string | null
    ttftMs?: number | null
    endedAt?: number
  },
): Promise<void> {
  if (!spanId) return
  const endedAt = input.endedAt ?? Date.now()
  try {
    await store.execute(`
      UPDATE runtime_spans
         SET status = ?,
             error_class = ?,
             ttft_ms = COALESCE(?, ttft_ms),
             ended_at = COALESCE(ended_at, ?),
             duration_ms = COALESCE(duration_ms, ? - started_at)
       WHERE id = ?
    `, [
      input.status,
      input.errorClass ?? null,
      input.ttftMs ?? null,
      endedAt,
      endedAt,
      spanId,
    ])
    const rows = await store.query<{ trace_id: string }>(
      'SELECT trace_id FROM runtime_spans WHERE id = ?',
      [spanId],
    )
    const trace = rows[0]
    if (trace) await refreshTraceCounts(store, trace.trace_id)
  } catch {
    // 同上：trace 失败不影响主流程。
  }
}

/** 回合结束时汇总 span 计数和成本；status 由根回合的真实终态决定。 */
export async function finishTrace(
  store: RelationalStore,
  traceId: string,
  input: TraceFinishInput,
): Promise<void> {
  const endedAt = Date.now()
  try {
    const counts = await store.query<{ kind: string; n: number }>(`
      SELECT kind, COUNT(*) AS n
        FROM runtime_spans
       WHERE trace_id = ? AND kind IN ('model', 'tool', 'plugin', 'agent')
       GROUP BY kind
    `, [traceId])
    const countOf = (kind: string): number => Number(counts.find((item) => item.kind === kind)?.n ?? 0)
    await store.execute(`
      UPDATE runtime_traces
         SET status = ?,
             ended_at = ?,
             duration_ms = ? - started_at,
             model_calls = ?,
             tool_calls = ?,
             plugin_calls = ?,
             subagents = ?,
             input_tokens = COALESCE(?, input_tokens),
             output_tokens = COALESCE(?, output_tokens),
             cost_micros = COALESCE(?, cost_micros),
             error_class = ?
       WHERE id = ?
    `, [
      input.status,
      endedAt,
      endedAt,
      countOf('model'),
      countOf('tool'),
      countOf('plugin'),
      countOf('agent'),
      input.inputTokens ?? null,
      input.outputTokens ?? null,
      input.costMicros ?? null,
      input.errorClass ?? null,
      traceId,
    ])
    await refreshTraceCounts(store, traceId)
  } catch {
    // 旁路观测，不阻断回合收口。
  }
}

export async function listTraces(
  store: RelationalStore,
  companyId: string,
  options: { limit?: number; status?: TraceStatus } = {},
): Promise<TraceRow[]> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
  const status = options.status ?? null
  const rows = status
    ? await store.query<TraceDbRow>(`
        SELECT * FROM runtime_traces
         WHERE company_id = ? AND status = ?
         ORDER BY started_at DESC
         LIMIT ?
      `, [companyId, status, limit])
    : await store.query<TraceDbRow>(`
        SELECT * FROM runtime_traces
         WHERE company_id = ?
         ORDER BY started_at DESC
         LIMIT ?
      `, [companyId, limit])
  return rows.map(toTrace)
}

export async function getTrace(
  store: RelationalStore,
  companyId: string,
  traceId: string,
): Promise<{ trace: TraceRow; spans: SpanRow[] } | null> {
  const rows = await store.query<TraceDbRow>(`
    SELECT * FROM runtime_traces WHERE company_id = ? AND id = ?
  `, [companyId, traceId])
  const row = rows[0]
  if (!row) return null
  const spans = await store.query<SpanDbRow>(`
    SELECT * FROM runtime_spans
     WHERE trace_id = ?
     ORDER BY started_at ASC, id ASC
  `, [traceId])
  return { trace: toTrace(row), spans: spans.map(toSpan) }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[index] ?? 0)
}

export interface TraceMetrics {
  readonly windowDays: number
  readonly traces: number
  readonly running: number
  readonly failed: number
  readonly modelCalls: number
  readonly toolCalls: number
  readonly pluginCalls: number
  readonly subagents: number
  readonly ttftP50Ms: number
  readonly ttftP95Ms: number
  readonly modelP50Ms: number
  readonly modelP95Ms: number
  readonly toolP50Ms: number
  readonly toolP95Ms: number
  readonly failuresByClass: Record<string, number>
}

/**
 * 控制台和 Prometheus 共用的近 N 天统计。
 * SQLite 没有 percentile 函数，这里把 span 耗时取回内存排序；限制条数防止一次扫太多。
 */
export async function traceMetrics(store: RelationalStore, companyId: string, days = 7): Promise<TraceMetrics> {
  const since = Date.now() - Math.max(1, Math.min(30, days)) * 24 * 60 * 60 * 1000
  const traces = await store.query<{ status: string; n: number }>(`
    SELECT status, COUNT(*) AS n
      FROM runtime_traces
     WHERE company_id = ? AND started_at >= ?
     GROUP BY status
  `, [companyId, since])
  const countStatus = (status: string): number => Number(traces.find((item) => item.status === status)?.n ?? 0)
  const spans = await store.query<{
    kind: string
    duration_ms: number | null
    ttft_ms: number | null
    error_class: string | null
  }>(`
    SELECT kind, duration_ms, ttft_ms, error_class
      FROM runtime_spans
     WHERE trace_id IN (
       SELECT id FROM runtime_traces WHERE company_id = ? AND started_at >= ?
     )
     ORDER BY started_at DESC
     LIMIT 20000
  `, [companyId, since])
  const durationsOf = (kind: string): number[] => spans
    .filter((span) => span.kind === kind)
    .map((span) => Number(span.duration_ms))
    .filter((value) => Number.isFinite(value) && value >= 0)
  const ttftValues = spans
    .filter((span) => span.kind === 'model')
    .map((span) => Number(span.ttft_ms))
    .filter((value) => Number.isFinite(value) && value >= 0)
  const failuresByClass: Record<string, number> = {}
  for (const span of spans) {
    if (span.error_class) failuresByClass[span.error_class] = (failuresByClass[span.error_class] ?? 0) + 1
  }
  const modelDurations = durationsOf('model')
  const toolDurations = durationsOf('tool')
  return {
    windowDays: Math.max(1, Math.min(30, days)),
    traces: traces.reduce((sum, item) => sum + Number(item.n), 0),
    running: countStatus('running'),
    failed: countStatus('error'),
    modelCalls: modelDurations.length,
    toolCalls: toolDurations.length,
    pluginCalls: spans.filter((span) => span.kind === 'plugin').length,
    subagents: spans.filter((span) => span.kind === 'agent').length,
    ttftP50Ms: percentile(ttftValues, 50),
    ttftP95Ms: percentile(ttftValues, 95),
    modelP50Ms: percentile(modelDurations, 50),
    modelP95Ms: percentile(modelDurations, 95),
    toolP50Ms: percentile(toolDurations, 50),
    toolP95Ms: percentile(toolDurations, 95),
    failuresByClass,
  }
}
