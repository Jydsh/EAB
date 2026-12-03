import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export interface LogQuery {
  dir: string
  instance?: string
  trace?: string
  level?: string
  since?: number
  limit?: number
}

export interface LogQueryResult {
  source: 'local' | 'loki'
  total: number
  lines: string[]
}

const LEVEL_NAMES = new Map<number, string>([
  [10, 'trace'],
  [20, 'debug'],
  [30, 'info'],
  [40, 'warn'],
  [50, 'error'],
  [60, 'fatal'],
])

function filesUnder(dir: string): string[] {
  const out: string[] = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...filesUnder(path))
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path)
  }
  return out
}

function levelMatches(entry: Record<string, unknown>, level: string): boolean {
  const named = String(entry.levelName ?? '').toLowerCase()
  if (named === level) return true
  const numeric = Number(entry.level)
  return Number.isFinite(numeric) && LEVEL_NAMES.get(numeric) === level
}

export function queryLocalLogs(query: LogQuery): LogQueryResult {
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500)
  const files = filesUnder(query.dir)
    .map((path) => ({ path, mtime: statSync(path).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime)
    .map((item) => item.path)

  const matches: string[] = []
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let entry: Record<string, unknown>
      try {
        entry = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (query.instance && String(entry.instance ?? '') !== query.instance) continue
      if (query.trace && String(entry.traceId ?? '') !== query.trace) continue
      if (query.level && !levelMatches(entry, query.level.toLowerCase())) continue
      if (query.since !== undefined && Number.isFinite(query.since)) {
        const time = Date.parse(String(entry.time ?? ''))
        if (!Number.isFinite(time) || time < query.since) continue
      }
      matches.push(line)
    }
  }
  return { source: 'local', total: matches.length, lines: matches.slice(-limit) }
}

function escapeLogQl(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** 查询 Loki；EAB JSON 字段用 `| json` 再过滤，标签只放 instance/role/level。 */
export async function queryLokiLogs(
  baseUrl: string,
  query: Omit<LogQuery, 'dir'>,
  fetchImpl: typeof fetch = fetch,
): Promise<LogQueryResult> {
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 500)
  const end = Date.now()
  const start = query.since !== undefined && Number.isFinite(query.since) ? query.since : end - 24 * 60 * 60 * 1000
  const filters: string[] = ['service="eab"']
  if (query.instance) filters.push(`instance="${escapeLogQl(query.instance)}"`)
  if (query.level) filters.push(`level="${escapeLogQl(query.level.toLowerCase())}"`)
  const logql = `{${filters.join(',')}}${query.trace ? ` | json | traceId="${escapeLogQl(query.trace)}"` : ''}`
  const url = new URL('/loki/api/v1/query_range', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  url.searchParams.set('query', logql)
  url.searchParams.set('limit', String(limit))
  url.searchParams.set('start', `${start}000000`)
  url.searchParams.set('end', `${end}000000`)
  url.searchParams.set('direction', 'backward')

  const response = await fetchImpl(url, { headers: { accept: 'application/json' } })
  if (!response.ok) {
    throw new Error(`Loki 查询失败：HTTP ${response.status}`)
  }
  const body = (await response.json()) as {
    data?: { result?: Array<{ values?: Array<[string, string]> }> }
  }
  const lines: string[] = []
  for (const stream of body.data?.result ?? []) {
    for (const [, line] of stream.values ?? []) lines.push(line)
  }
  lines.reverse()
  return { source: 'loki', total: lines.length, lines: lines.slice(-limit) }
}
