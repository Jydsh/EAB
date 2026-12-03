/**
 * P4b 会话/消息镜像双读对账：
 *
 *   pnpm chat:pg-reconcile -- --company c1 --pg postgres://eab@127.0.0.1:5432/eab
 *
 * 只读比较 SQLite（写权威）与 PG 镜像、PG 正式表的条数、最大创建时间、文本+meta 长度校验和。
 * 退出码 1 表示存在漂移；用于灰度切读/切主写前确认镜像与正式表完整。
 */
import { openDatabase } from '@eab/storage'
import { loadConfig } from '../packages/server/src/config.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

interface Summary {
  count: number
  maxCreatedAt: number
  textBytes: number
}

const config = loadConfig(process.env)
const dbPath = arg('sqlite') ?? config.dbPath
const pgUrl = arg('pg') ?? process.env.EAB_POSTGRES_URL ?? process.env.EAB_TEST_POSTGRES_URL
const companyId = arg('company') ?? config.companyId
if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

function diff(label: string, sqlite: Summary, pg: Summary): string[] {
  const issues: string[] = []
  if (sqlite.count !== pg.count) issues.push(`${label} 条数不一致：SQLite ${sqlite.count} / PG ${pg.count}`)
  if (sqlite.maxCreatedAt !== pg.maxCreatedAt) {
    issues.push(`${label} 最大 created_at 不一致：SQLite ${sqlite.maxCreatedAt} / PG ${pg.maxCreatedAt}`)
  }
  if (sqlite.textBytes !== pg.textBytes) {
    issues.push(`${label} 文本长度校验和不一致：SQLite ${sqlite.textBytes} / PG ${pg.textBytes}`)
  }
  return issues
}

const db = openDatabase({ path: dbPath })
const sqliteSessions = db
  .prepare(
    `SELECT COUNT(*) AS n, COALESCE(MAX(created_at), 0) AS max_at
       FROM chat_sessions WHERE company_id = ?`,
  )
  .get(companyId) as { n: number; max_at: number }
const sqliteMessages = db
  .prepare(
    `SELECT COUNT(*) AS n, COALESCE(MAX(created_at), 0) AS max_at,
            COALESCE(SUM(LENGTH(text) + LENGTH(COALESCE(meta_json, ''))), 0) AS bytes
       FROM chat_messages WHERE company_id = ?`,
  )
  .get(companyId) as { n: number; max_at: number; bytes: number }

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => {
    query(text: string, values?: readonly unknown[]): Promise<{ rows: unknown[] }>
    end(): Promise<void>
  }
}
const pool = new pg.Pool({ connectionString: pgUrl, max: 2 })
try {
  const sessionsResult = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(MAX(created_at), 0)::bigint AS max_at
       FROM eab_chat_sessions_mirror WHERE company_id = $1`,
    [companyId],
  )
  const sessionsRow = sessionsResult.rows[0] as { n: number; max_at: string | number }
  const messagesResult = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(MAX(created_at), 0)::bigint AS max_at,
            COALESCE(SUM(LENGTH(text) + LENGTH(COALESCE(meta_json, ''))), 0)::bigint AS bytes
       FROM eab_chat_messages_mirror WHERE company_id = $1`,
    [companyId],
  )
  const messagesRow = messagesResult.rows[0] as { n: number; max_at: string | number; bytes: string | number }

  const primarySessionsResult = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(MAX(created_at), 0)::bigint AS max_at
       FROM eab_chat_sessions WHERE company_id = $1`,
    [companyId],
  )
  const primarySessionsRow = primarySessionsResult.rows[0] as { n: number; max_at: string | number }
  const primaryMessagesResult = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(MAX(created_at), 0)::bigint AS max_at,
            COALESCE(SUM(LENGTH(text) + LENGTH(COALESCE(meta_json, ''))), 0)::bigint AS bytes
       FROM eab_chat_messages WHERE company_id = $1`,
    [companyId],
  )
  const primaryMessagesRow = primaryMessagesResult.rows[0] as {
    n: number
    max_at: string | number
    bytes: string | number
  }

  const sqlite: { sessions: Summary; messages: Summary } = {
    sessions: { count: Number(sqliteSessions.n), maxCreatedAt: Number(sqliteSessions.max_at), textBytes: 0 },
    messages: {
      count: Number(sqliteMessages.n),
      maxCreatedAt: Number(sqliteMessages.max_at),
      textBytes: Number(sqliteMessages.bytes),
    },
  }
  const mirrored: { sessions: Summary; messages: Summary } = {
    sessions: { count: Number(sessionsRow.n), maxCreatedAt: Number(sessionsRow.max_at), textBytes: 0 },
    messages: {
      count: Number(messagesRow.n),
      maxCreatedAt: Number(messagesRow.max_at),
      textBytes: Number(messagesRow.bytes),
    },
  }
  const primary: { sessions: Summary; messages: Summary } = {
    sessions: {
      count: Number(primarySessionsRow.n),
      maxCreatedAt: Number(primarySessionsRow.max_at),
      textBytes: 0,
    },
    messages: {
      count: Number(primaryMessagesRow.n),
      maxCreatedAt: Number(primaryMessagesRow.max_at),
      textBytes: Number(primaryMessagesRow.bytes),
    },
  }
  const issues = [
    ...diff('会话镜像', sqlite.sessions, mirrored.sessions),
    ...diff('消息镜像', sqlite.messages, mirrored.messages),
    ...diff('会话正式表', sqlite.sessions, primary.sessions),
    ...diff('消息正式表', sqlite.messages, primary.messages),
  ]
  console.log(
    JSON.stringify(
      {
        ok: issues.length === 0,
        companyId,
        sqlite,
        postgres: mirrored,
        primary,
        issues,
      },
      null,
      2,
    ),
  )
  process.exit(issues.length === 0 ? 0 : 1)
} finally {
  db.close()
  await pool.end()
}
