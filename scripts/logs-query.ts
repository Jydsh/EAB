/**
 * 日志查询 CLI：
 *
 *   pnpm logs:query -- --trace <traceId> --limit 50
 *   pnpm logs:query -- --instance host:pid --level warn --since 2026-12-02T00:00:00Z
 *   pnpm logs:query -- --loki http://127.0.0.1:3100 --trace <traceId>
 */
import { loadConfig } from '../packages/server/src/config.js'
import { resolveLogDir } from '../packages/server/src/log-sink.js'
import { queryLocalLogs, queryLokiLogs } from '../packages/server/src/log-query.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

const config = loadConfig(process.env)
const limitRaw = Number(arg('limit') ?? 100)
if (!Number.isFinite(limitRaw) || limitRaw < 1) {
  console.error('[eab] --limit 必须是正整数')
  process.exit(2)
}
const since = arg('since') ? Date.parse(arg('since')!) : undefined
if (arg('since') && !Number.isFinite(since)) {
  console.error('[eab] --since 必须是 ISO 时间')
  process.exit(2)
}
const filters = {
  instance: arg('instance'),
  trace: arg('trace'),
  level: arg('level')?.toLowerCase(),
  since,
  limit: Math.min(Math.floor(limitRaw), 500),
}
const lokiUrl = arg('loki') ?? config.logLokiUrl
const useLoki = process.argv.includes('--loki') || (Boolean(lokiUrl) && !process.argv.includes('--dir'))

const result = useLoki && lokiUrl
  ? await queryLokiLogs(lokiUrl, filters)
  : queryLocalLogs({ dir: arg('dir') ?? resolveLogDir(config), ...filters })

if (result.lines.length === 0) {
  console.error(`[eab] 没有匹配日志（source=${result.source}）`)
  process.exit(1)
}
console.log(result.lines.join('\n'))
