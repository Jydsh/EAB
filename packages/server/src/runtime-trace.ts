/**
 * 运行时 Trace（R3-2）。
 *
 * 口径：
 * 1. 一个根回合一条 `runtime_traces`，`trace_id` 默认等于根 `run_id`；子 Agent 继承同一个 trace。
 * 2. `runtime_spans` 只存结构、耗时、状态、错误分类和关联 id，不复制正文、参数或工具结果；
 *    正文和明细仍由 `agent_steps` / `tool_operations` 持有。
 * 3. `parent_span_id` 组成树：turn -> model / tool / plugin / agent -> 更深层模型或工具。
 * 4. Trace 写失败不能改变主流程结果；所有入口都吞掉存储异常，只保留正常业务返回。
 */
import { randomUUID } from 'node:crypto'
import type { Db } from '@eab/storage'
import type { RuntimeErrorCategory } from './error-classifier.js'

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
function refreshTraceCounts(db: Db, traceId: string): void {
  try {
    db.prepare(`
      UPDATE runtime_traces
         SET model_calls = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'model'),
             tool_calls = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'tool'),
             plugin_calls = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'plugin'),
             subagents = (SELECT COUNT(*) FROM runtime_spans WHERE trace_id = ? AND kind = 'agent')
       WHERE id = ?
    `).run(traceId, traceId, traceId, traceId, traceId)
  } catch {
    // 旁路观测，不阻断回合收口。
  }
}

function toTrace(row: TraceDbRow): TraceRow {  return {
    id: row.id,
    companyId: row.company_id,
    rootRunId: row.root_run_id,
    sessionId: row.session_id,
    userId: row.user_id,
    source: row.source,
    status: row.status as TraceStatus,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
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
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    ttftMs: row.ttft_ms,
    errorClass: row.error_class,
    modelId: row.model_id,
    toolId: row.tool_id,
    effectScope: row.effect_scope,
    attrs: parseJson(row.attrs_json),
  }
}

/** 根回合开始时调用；同一 trace 重复调用只保留最初一条。 */
export function startTrace(
  db: Db,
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
): void {
  try {
    db.prepare(`
      INSERT OR IGNORE INTO runtime_traces
        (id, company_id, root_run_id, session_id, user_id, source, status, started_at, attrs_json)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)
    `).run(
      input.traceId,
      input.companyId,
      input.rootRunId,
      input.sessionId ?? null,
      input.userId ?? null,
      input.source ?? 'chat',
      input.startedAt ?? Date.now(),
      safeJson(input.attrs),
    )
  } catch {
    // Trace 是旁路观测，不阻断回合。
  }
}

/** 开一个 span；trace 不存在时自动建一条最小 trace，避免子 Agent 丢失结构。 */
export function startSpan(
  db: Db,
  input: TraceSpanInput & { companyId?: string; sessionId?: string | null; userId?: string | null },
): string {
  const id = randomUUID()
  const startedAt = input.startedAt ?? Date.now()
  try {
    if (input.companyId) {
      startTrace(db, {
        traceId: input.traceId,
        companyId: input.companyId,
        rootRunId: input.runId ?? input.traceId,
        sessionId: input.sessionId ?? null,
        userId: input.userId ?? null,
        startedAt,
      })
    }
    db.prepare(`
      INSERT INTO runtime_spans
        (id, trace_id, parent_span_id, run_id, kind, name, status, started_at,
         model_id, tool_id, effect_scope, attrs_json)
      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
    `).run(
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
    )
  } catch {
    // 返回 id 让调用方照常走；后面 endSpan 也会安静失败。
  }
  return id
}

/** 收口 span；重复收口只更新一次，duration 以首次结束为准。 */
export function endSpan(
  db: Db,
  spanId: string | null | undefined,
  input: {
    status: SpanStatus
    errorClass?: RuntimeErrorCategory | string | null
    ttftMs?: number | null
    endedAt?: number
  },
): void {
  if (!spanId) return
  const endedAt = input.endedAt ?? Date.now()
  try {
    db.prepare(`
      UPDATE runtime_spans
         SET status = ?,
             error_class = ?,
             ttft_ms = COALESCE(?, ttft_ms),
             ended_at = COALESCE(ended_at, ?),
             duration_ms = COALESCE(duration_ms, ? - started_at)
       WHERE id = ?
    `).run(
      input.status,
      input.errorClass ?? null,
      input.ttftMs ?? null,
      endedAt,
      endedAt,
      spanId,
    )
    const traceId = db.prepare('SELECT trace_id FROM runtime_spans WHERE id = ?').get(spanId) as
      | { trace_id: string }
      | undefined
    if (traceId) refreshTraceCounts(db, traceId.trace_id)
  } catch {
    // 同上：trace 失败不影响主流程。
  }
}

/** 回合结束时汇总 span 计数和成本；status 由根回合的真实终态决定。 */
export function finishTrace(
  db: Db,
  traceId: string,
  input: TraceFinishInput,
): void {
  const endedAt = Date.now()
  try {
    const counts = db.prepare(`
      SELECT kind, COUNT(*) AS n
        FROM runtime_spans
       WHERE trace_id = ? AND kind IN ('model', 'tool', 'plugin', 'agent')
       GROUP BY kind
    `).all(traceId) as Array<{ kind: string; n: number }>
    const countOf = (kind: string): number => Number(counts.find((item) => item.kind === kind)?.n ?? 0)
    db.prepare(`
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
    `).run(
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
    )
    refreshTraceCounts(db, traceId)
  } catch {
    // 旁路观测，不阻断回合收口。
  }
}

export function listTraces(
  db: Db,
  companyId: string,
  options: { limit?: number; status?: TraceStatus } = {},
): TraceRow[] {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)))
  const status = options.status ?? null
  const rows = status
    ? db.prepare(`
        SELECT * FROM runtime_traces
         WHERE company_id = ? AND status = ?
         ORDER BY started_at DESC
         LIMIT ?
      `).all(companyId, status, limit)
    : db.prepare(`
        SELECT * FROM runtime_traces
         WHERE company_id = ?
         ORDER BY started_at DESC
         LIMIT ?
      `).all(companyId, limit)
  return (rows as TraceDbRow[]).map(toTrace)
}

export function getTrace(
  db: Db,
  companyId: string,
  traceId: string,
): { trace: TraceRow; spans: SpanRow[] } | null {
  const row = db.prepare(`
    SELECT * FROM runtime_traces WHERE company_id = ? AND id = ?
  `).get(companyId, traceId) as TraceDbRow | undefined
  if (!row) return null
  const spans = db.prepare(`
    SELECT * FROM runtime_spans
     WHERE trace_id = ?
     ORDER BY started_at ASC, id ASC
  `).all(traceId) as SpanDbRow[]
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
export function traceMetrics(db: Db, companyId: string, days = 7): TraceMetrics {
  const since = Date.now() - Math.max(1, Math.min(30, days)) * 24 * 60 * 60 * 1000
  const traces = db.prepare(`
    SELECT status, COUNT(*) AS n
      FROM runtime_traces
     WHERE company_id = ? AND started_at >= ?
     GROUP BY status
  `).all(companyId, since) as Array<{ status: string; n: number }>
  const countStatus = (status: string): number => Number(traces.find((item) => item.status === status)?.n ?? 0)
  const spans = db.prepare(`
    SELECT kind, duration_ms, ttft_ms, error_class
      FROM runtime_spans
     WHERE trace_id IN (
       SELECT id FROM runtime_traces WHERE company_id = ? AND started_at >= ?
     )
     ORDER BY started_at DESC
     LIMIT 20000
  `).all(companyId, since) as Array<{
    kind: string
    duration_ms: number | null
    ttft_ms: number | null
    error_class: string | null
  }>
  const durationsOf = (kind: string): number[] => spans
    .filter((span) => span.kind === kind && typeof span.duration_ms === 'number' && span.duration_ms >= 0)
    .map((span) => Number(span.duration_ms))
  const ttftValues = spans
    .filter((span) => span.kind === 'model' && typeof span.ttft_ms === 'number' && span.ttft_ms >= 0)
    .map((span) => Number(span.ttft_ms))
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
