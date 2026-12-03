/**
 * P4e 正式表一次性回填：
 *
 *   pnpm chat:pg-backfill-formal -- --company c1
 *   pnpm chat:pg-backfill-formal -- --prune   # 额外清理 SQLite 已不存在的 PG 行
 *
 * shadow 模式下只维护 eab_chat_*_mirror，eab_chat_sessions/eab_chat_messages
 * 正式表不会随业务写更新。本脚本按 SQLite 全量快照覆盖正式表，供切主写前对齐。
 * 单事务写入；失败整体回滚。只写 PG，不改 SQLite。
 */
import { openDatabase } from '@eab/storage'
import { loadConfig } from '../packages/server/src/config.js'
import { PostgresChatStore } from '../packages/server/src/backends/postgres-chat-store.js'
import {
  chatMessageRecordOf,
  chatSessionRecordOf,
  type SqliteChatMessageRow,
  type SqliteChatSessionRow,
} from '../packages/server/src/backends/sqlite-chat-store.js'
import type { PgQueryable } from '../packages/server/src/backends/postgres.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

const config = loadConfig(process.env)
const dbPath = arg('sqlite') ?? config.dbPath
const pgUrl = arg('pg') ?? process.env.EAB_POSTGRES_URL ?? process.env.EAB_TEST_POSTGRES_URL
const companyId = arg('company') ?? config.companyId
const batchSize = Math.max(1, Number(arg('batch-size') ?? '200') || 200)
const prune = flag('prune')
if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => {
    connect(): Promise<PgClient>
    end(): Promise<void>
  }
}

interface PgClient extends PgQueryable {
  query(text: string | { text: string; values?: readonly unknown[] }, values?: readonly unknown[]): Promise<{ rows: unknown[] }>
  release(): void
}

const pool = new pg.Pool({
  connectionString: pgUrl,
  max: 2,
  ...(config.pgSchema === 'public' ? {} : { options: `-c search_path=${config.pgSchema},public` }),
})
const client = await pool.connect()
const db = openDatabase({ path: dbPath, readOnly: true })
const store = new PostgresChatStore(client)
let inTransaction = false
try {
  db.exec('BEGIN')
  await client.query('BEGIN')
  inTransaction = true
  await store.init()

  const sessionRows = db
    .prepare('SELECT * FROM chat_sessions WHERE company_id = ? ORDER BY created_at, id')
    .all(companyId) as unknown as SqliteChatSessionRow[]
  const messageRows = db
    .prepare('SELECT * FROM chat_messages WHERE company_id = ? ORDER BY created_at, id')
    .all(companyId) as unknown as SqliteChatMessageRow[]
  const sessionRecords = sessionRows.map(chatSessionRecordOf)
  const messageRecords = messageRows.map(chatMessageRecordOf)

  for (let offset = 0; offset < sessionRecords.length; offset += batchSize) {
    await store.upsertSessionsBatch(sessionRecords.slice(offset, offset + batchSize))
  }
  for (let offset = 0; offset < messageRecords.length; offset += batchSize) {
    await store.upsertMessagesBatch(messageRecords.slice(offset, offset + batchSize))
  }

  let prunedSessions = 0
  let prunedMessages = 0
  if (prune) {
    const sqliteSessionIds = new Set(sessionRows.map((row) => row.id))
    const sqliteMessageIds = new Set(messageRows.map((row) => row.id))
    const pgSessions = (
      await client.query('SELECT id FROM eab_chat_sessions WHERE company_id = $1', [companyId])
    ).rows as { id: string }[]
    const pgMessages = (
      await client.query('SELECT id FROM eab_chat_messages WHERE company_id = $1', [companyId])
    ).rows as { id: string }[]
    const missingSessions = pgSessions.map((row) => row.id).filter((id) => !sqliteSessionIds.has(id))
    const missingMessages = pgMessages.map((row) => row.id).filter((id) => !sqliteMessageIds.has(id))
    if (missingSessions.length > 0) {
      await client.query('DELETE FROM eab_chat_messages WHERE session_id = ANY($1::text[])', [
        missingSessions,
      ])
      await client.query('DELETE FROM eab_chat_sessions WHERE id = ANY($1::text[])', [missingSessions])
      prunedSessions = missingSessions.length
    }
    if (missingMessages.length > 0) {
      await client.query('DELETE FROM eab_chat_messages WHERE id = ANY($1::text[])', [missingMessages])
      prunedMessages = missingMessages.length
    }
  }

  await client.query('COMMIT')
  inTransaction = false
  db.exec('COMMIT')

  const counts = {
    sqliteSessions: sessionRecords.length,
    sqliteMessages: messageRecords.length,
    pgSessions: Number(
      (await client.query('SELECT COUNT(*)::bigint AS n FROM eab_chat_sessions WHERE company_id = $1', [companyId])).rows[0]
        ?.n ?? 0,
    ),
    pgMessages: Number(
      (await client.query('SELECT COUNT(*)::bigint AS n FROM eab_chat_messages WHERE company_id = $1', [companyId])).rows[0]
        ?.n ?? 0,
    ),
  }
  console.log(
    JSON.stringify(
      {
        ok:
          counts.pgSessions === counts.sqliteSessions &&
          counts.pgMessages === counts.sqliteMessages,
        companyId,
        batchSize,
        prune,
        counts,
        pruned: { sessions: prunedSessions, messages: prunedMessages },
      },
      null,
      2,
    ),
  )
  process.exit(
    counts.pgSessions === counts.sqliteSessions && counts.pgMessages === counts.sqliteMessages ? 0 : 1,
  )
} catch (error) {
  console.error(`[eab] 回填失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
} finally {
  try {
    if (inTransaction) await client.query('ROLLBACK')
  } catch {
    // 输出已经给出，回滚失败不覆盖原错误。
  }
  try {
    db.exec('ROLLBACK')
  } catch {
    // 同上。
  }
  db.close()
  client.release()
  await pool.end()
}
