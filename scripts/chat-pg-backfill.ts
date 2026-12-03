/**
 * P4b 会话/消息镜像首次接入或补写：
 *
 *   pnpm chat:pg-backfill -- --pg postgres://eab@127.0.0.1:5432/eab
 *
 * 读取当前 SQLite 的 chat_sessions/chat_messages，通过 outbox 批量写入 PG 镜像。
 * 会写 SQLite 的 eab_pg_outbox（业务表本身不改），失败保留 outbox 供下次重试。
 */
import { openDatabase } from '@eab/storage'
import { loadConfig } from '../packages/server/src/config.js'
import { PostgresChatMirror } from '../packages/server/src/backends/postgres-chat.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

const config = loadConfig(process.env)
const dbPath = arg('sqlite') ?? config.dbPath
const pgUrl = arg('pg') ?? process.env.EAB_POSTGRES_URL ?? process.env.EAB_TEST_POSTGRES_URL
if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => {
    query(text: string, values?: readonly unknown[]): Promise<{ rows: unknown[] }>
    end(): Promise<void>
  }
}
const pool = new pg.Pool({ connectionString: pgUrl, max: 2 })
const db = openDatabase({ path: dbPath })
const mirror = new PostgresChatMirror(db, pool, { batchSize: 200, flushIntervalMs: 10_000 })
try {
  await mirror.init()
  const pruned = arg('prune') === '1' || process.argv.includes('--prune')
    ? await mirror.pruneMissing()
    : undefined
  console.log(
    JSON.stringify(
      {
        ok: mirror.pendingCount() === 0 && mirror.pendingMessageCount() === 0,
        sessionsPending: mirror.pendingCount(),
        messagesPending: mirror.pendingMessageCount(),
        pruned,
        status: mirror.status().detail,
      },
      null,
      2,
    ),
  )
  process.exit(mirror.pendingCount() === 0 && mirror.pendingMessageCount() === 0 ? 0 : 1)
} finally {
  await mirror.close()
  db.close()
  await pool.end()
}
