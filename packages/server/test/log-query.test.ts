import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { queryLocalLogs, queryLokiLogs } from '../src/log/log-query.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eab-log-query-'))
  dirs.push(dir)
  return dir
}

describe('queryLocalLogs', () => {
  it('按 instance/trace/level 过滤并只取最后 N 条', () => {
    const root = tempDir()
    const logs = join(root, 'logs')
    const archive = join(logs, 'archive', '2026-12-01')
    mkdirSync(archive, { recursive: true })
    const lines = [
      { level: 30, levelName: 'info', time: '2026-12-02T01:00:00.000Z', instance: 'a:1', traceId: 't1', msg: 'info-a' },
      { level: 40, levelName: 'warn', time: '2026-12-02T01:01:00.000Z', instance: 'a:1', traceId: 't1', msg: 'warn-a' },
      { level: 50, levelName: 'error', time: '2026-12-02T01:02:00.000Z', instance: 'a:1', traceId: 't1', msg: 'error-c' },
      { level: 40, levelName: 'warn', time: '2026-12-02T01:03:00.000Z', instance: 'b:2', traceId: 't2', msg: 'warn-b' },
    ]
    writeFileSync(join(archive, 'eab-2026-12-01.jsonl'), `${JSON.stringify(lines[0])}\n${JSON.stringify(lines[1])}\n`)
    writeFileSync(join(logs, 'eab-2026-12-02.jsonl'), `${JSON.stringify(lines[2])}\n${JSON.stringify(lines[3])}\n`)

    const result = queryLocalLogs({ dir: logs, instance: 'a:1', trace: 't1', level: 'warn' })
    expect(result.total).toBe(1)
    expect(result.lines[0]).toContain('warn-a')

    const latest = queryLocalLogs({ dir: logs, limit: 1 })
    expect(latest.total).toBe(4)
    expect(latest.lines[0]).toContain('warn-b')
  })
})

describe('queryLokiLogs', () => {
  it('生成 LogQL 并解析 Loki 返回', async () => {
    let requested = ''
    const result = await queryLokiLogs(
      'http://loki:3100',
      { trace: 't1', level: 'warn', limit: 2 },
      (async (input: string | URL | Request) => {
        requested = String(input)
        return new Response(
          JSON.stringify({
            data: { result: [{ values: [['1', '{"msg":"warn-a"}'], ['2', '{"msg":"warn-b"}']] }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof fetch,
    )
    expect(requested).toContain('query_range')
    expect(requested).toContain('traceId')
    expect(requested).toContain('level')
    expect(result.total).toBe(2)
    expect(result.lines.join('\n')).toContain('warn-a')
  })
})
