import { describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import { endSpan, finishTrace, getTrace, listTraces, startSpan, startTrace, traceMetrics } from '../src/runtime-trace.js'

function db() {
  const database = openDatabase({ path: ':memory:' })
  migrate(database)
  database.prepare("INSERT INTO companies (id, name, slug, created_at) VALUES ('c1', '甲公司', 'acme', 1)").run()
  return database
}

describe('运行时 Trace 与 span 树', () => {
  it('根 trace 只建一次，span 能按 parent 组成树', () => {
    const database = db()
    startTrace(database, {
      traceId: 'run-root',
      companyId: 'c1',
      rootRunId: 'run-root',
      sessionId: 's1',
      userId: 'u1',
    })
    startTrace(database, {
      traceId: 'run-root',
      companyId: 'c1',
      rootRunId: 'run-other',
    })
    const turn = startSpan(database, {
      traceId: 'run-root',
      runId: 'run-root',
      kind: 'turn',
      name: '主回合',
    })
    const model = startSpan(database, {
      traceId: 'run-root',
      parentSpanId: turn,
      runId: 'run-root',
      kind: 'model',
      name: '测试模型',
      modelId: 'm1',
      attrs: { round: 0 },
    })
    endSpan(database, model, { status: 'ok', ttftMs: 120 })
    endSpan(database, turn, { status: 'ok' })
    finishTrace(database, 'run-root', {
      status: 'ok',
      inputTokens: 100,
      outputTokens: 20,
      costMicros: 300,
    })

    const detail = getTrace(database, 'c1', 'run-root')
    expect(detail?.trace.rootRunId).toBe('run-root')
    expect(detail?.trace.status).toBe('ok')
    expect(detail?.trace.modelCalls).toBe(1)
    expect(detail?.spans).toHaveLength(2)
    expect(detail?.spans.find((span) => span.kind === 'model')).toMatchObject({
      parentSpanId: turn,
      status: 'ok',
      ttftMs: 120,
    })
    expect(listTraces(database, 'c1', { limit: 5 })).toHaveLength(1)
  })

  it('工具、插件、子 Agent span 计数与错误分类写入 trace', () => {
    const database = db()
    startTrace(database, { traceId: 't1', companyId: 'c1', rootRunId: 'r1' })
    const turn = startSpan(database, { traceId: 't1', runId: 'r1', kind: 'turn', name: 'turn' })
    for (const kind of ['tool', 'plugin', 'agent'] as const) {
      const span = startSpan(database, {
        traceId: 't1',
        parentSpanId: turn,
        runId: 'r1',
        kind,
        name: kind,
      })
      endSpan(database, span, {
        status: kind === 'tool' ? 'error' : 'ok',
        errorClass: kind === 'tool' ? 'transient' : null,
      })
    }
    endSpan(database, turn, { status: 'ok' })
    finishTrace(database, 't1', { status: 'ok' })

    const detail = getTrace(database, 'c1', 't1')
    expect(detail?.trace.toolCalls).toBe(1)
    expect(detail?.trace.pluginCalls).toBe(1)
    expect(detail?.trace.subagents).toBe(1)
    expect(detail?.spans.find((span) => span.kind === 'tool')?.errorClass).toBe('transient')
  })

  it('近 7 天统计计算 TTFT 与模型/工具耗时的 P50/P95 和失败分类', () => {
    const database = db()
    const base = Date.now() - 10_000
    for (let index = 0; index < 4; index += 1) {
      startTrace(database, { traceId: `t${index}`, companyId: 'c1', rootRunId: `r${index}`, startedAt: base + index })
      const model = startSpan(database, {
        traceId: `t${index}`,
        runId: `r${index}`,
        kind: 'model',
        name: 'm',
        startedAt: base + index,
      })
      endSpan(database, model, {
        status: index === 0 ? 'error' : 'ok',
        ttftMs: 100 + index * 50,
        errorClass: index === 0 ? 'transient' : null,
        endedAt: base + index + 1000 + index * 200,
      })
      finishTrace(database, `t${index}`, { status: index === 0 ? 'error' : 'ok' })
    }
    const stats = traceMetrics(database, 'c1', 7)
    expect(stats.traces).toBe(4)
    expect(stats.failed).toBe(1)
    expect(stats.modelCalls).toBe(4)
    expect(stats.ttftP50Ms).toBe(150)
    expect(stats.ttftP95Ms).toBe(250)
    expect(stats.modelP50Ms).toBe(1200)
    expect(stats.modelP95Ms).toBe(1600)
    expect(stats.failuresByClass.transient).toBe(1)
  })

  it('trace 不存在时返回 null，跨公司不可读', () => {
    const database = db()
    startTrace(database, { traceId: 't1', companyId: 'c1', rootRunId: 'r1' })
    expect(getTrace(database, 'c1', 'missing')).toBeNull()
    expect(getTrace(database, 'c2', 't1')).toBeNull()
  })
})
