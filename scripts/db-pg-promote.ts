/**
 * P4f-2：把现有 public 里的聊天/审计主表提升到独立 schema。
 *
 *   pnpm db:pg-promote -- --from public --to eab --dry-run
 *   pnpm db:pg-promote -- --from public --to eab --execute
 *
 * 做的事：
 * 1. 目标 schema 为空时自动回放 124 个迁移，并把 chat_sessions/chat_messages/audit_logs
 *    重命名为运行时物理表 eab_chat_sessions/eab_chat_messages/eab_audit_primary；
 * 2. 创建审计链头 eab_audit_chain_head；
 * 3. 从源 schema 复制聊天会话、消息、审计主表、审计链头；
 * 4. 校验目标行数不少于源行数。
 *
 * 只读源 schema，不删源表；失败整体回滚，源库不受影响。
 */
import { loadConfig } from '../packages/server/src/config.js'
import { PostgresAuditPrimary, type PgPool } from '../packages/server/src/backends/postgres-audit-primary.js'
import { bootstrapPgSchema } from '../packages/server/src/backends/pg-bootstrap.js'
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

function quoteIdent(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(identifier)) {
    throw new Error(`非法 PostgreSQL 标识符: ${identifier}`)
  }
  return `"${identifier}"`
}

interface Client extends PgQueryable {
  release(): void
}

interface Pool extends PgPool {
  connect(): Promise<Client>
  end(): Promise<void>
}

const config = loadConfig(process.env)
const pgUrl = arg('pg') ?? process.env.EAB_POSTGRES_URL ?? process.env.EAB_TEST_POSTGRES_URL
const fromSchema = arg('from') ?? 'public'
const toSchema = arg('to') ?? 'eab'
const execute = flag('execute')
if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

const TABLES = [
  { name: 'eab_chat_sessions', conflict: 'id', orderBy: 'id' },
  { name: 'eab_chat_messages', conflict: 'id', orderBy: 'created_at, id' },
  { name: 'eab_audit_primary', conflict: 'id', orderBy: 'seq' },
  { name: 'eab_audit_chain_head', conflict: 'company_id', orderBy: 'company_id' },
] as const

async function columnsOf(db: PgQueryable, schema: string, table: string): Promise<string[]> {
  const result = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position`,
    [schema, table],
  )
  return (result.rows as { column_name: string }[]).map((row) => row.column_name)
}

async function countOf(db: PgQueryable, schema: string, table: string): Promise<number> {
  const result = await db.query(`SELECT COUNT(*)::bigint AS n FROM ${quoteIdent(schema)}.${quoteIdent(table)}`)
  return Number((result.rows[0] as { n: string | number }).n)
}

async function copyTable(client: PgQueryable, from: string, to: string, spec: (typeof TABLES)[number]): Promise<number> {
  const targetColumns = await columnsOf(client, to, spec.name)
  const sourceColumns = await columnsOf(client, from, spec.name)
  if (targetColumns.length === 0 || sourceColumns.length === 0) {
    throw new Error(`表不存在：${from}.${spec.name} 或 ${to}.${spec.name}`)
  }
  const missing = targetColumns.filter((column) => !sourceColumns.includes(column))
  if (missing.length > 0) {
    throw new Error(`${from}.${spec.name} 缺列：${missing.join(', ')}`)
  }
  const columnList = targetColumns.map(quoteIdent).join(', ')
  const sql = `INSERT INTO ${quoteIdent(to)}.${quoteIdent(spec.name)} (${columnList})
    SELECT ${columnList} FROM ${quoteIdent(from)}.${quoteIdent(spec.name)}
    ORDER BY ${spec.orderBy}
    ON CONFLICT (${quoteIdent(spec.conflict)}) DO NOTHING`
  const result = await client.query(sql)
  return Number((result as { rowCount?: number }).rowCount ?? 0)
}

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => Pool
}

const pool = new pg.Pool({
  connectionString: pgUrl,
  max: 3,
  ...(toSchema === 'public' ? {} : { options: `-c search_path=${toSchema},public` }),
})

try {
  await pool.query('SELECT 1')
  const sourceTables = (await pool.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
    [fromSchema],
  )).rows as { table_name: string }[]
  for (const spec of TABLES) {
    if (!sourceTables.some((row) => row.table_name === spec.name)) {
      throw new Error(`源 schema ${fromSchema} 缺少 ${spec.name}`)
    }
  }

  const sourceCounts = {
    eab_chat_sessions: await countOf(pool, fromSchema, 'eab_chat_sessions'),
    eab_chat_messages: await countOf(pool, fromSchema, 'eab_chat_messages'),
    eab_audit_primary: await countOf(pool, fromSchema, 'eab_audit_primary'),
    eab_audit_chain_head: await countOf(pool, fromSchema, 'eab_audit_chain_head'),
  }

  if (!execute) {
    console.log(JSON.stringify({ execute: false, from: fromSchema, to: toSchema, sourceCounts }, null, 2))
    console.log('dry-run：没有写入。确认后加 --execute。')
    process.exitCode = 0
  } else {
    const bootstrap = await bootstrapPgSchema(pool, {
      schema: toSchema,
      log: (message) => console.log(`[promote] ${message}`),
    })
    if (bootstrap.state === 'legacy') {
      throw new Error(`目标 schema ${toSchema} 是 legacy，不能自动迁移`)
    }

    // 运行时审计主表会额外创建 chain head；先建好再复制链头。
    await new PostgresAuditPrimary(pool).init()

    const targetCounts: Record<string, number> = {}
    const client = await pool.connect()
    let inserted = 0
    try {
      await client.query('BEGIN')
      for (const spec of TABLES) {
        const n = await copyTable(client, fromSchema, toSchema, spec)
        inserted += n
        targetCounts[spec.name] = await countOf(client, toSchema, spec.name)
        console.log(`[promote] ${spec.name}: 复制 ${n}，目标现有 ${targetCounts[spec.name]}`)
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }

    for (const spec of TABLES.slice(0, 3)) {
      if (targetCounts[spec.name] < sourceCounts[spec.name]) {
        throw new Error(`${spec.name} 目标 ${targetCounts[spec.name]} 少于源 ${sourceCounts[spec.name]}`)
      }
    }

    const head = await pool.query(
      `SELECT seq, last_hash FROM ${quoteIdent(toSchema)}.eab_audit_chain_head WHERE company_id = $1`,
      [config.companyId],
    )
    const sourceHead = await pool.query(
      `SELECT seq, last_hash FROM ${quoteIdent(fromSchema)}.eab_audit_chain_head WHERE company_id = $1`,
      [config.companyId],
    )
    const headRow = head.rows[0] as { seq?: string; last_hash?: string } | undefined
    const sourceHeadRow = sourceHead.rows[0] as { seq?: string; last_hash?: string } | undefined
    if (
      !headRow ||
      !sourceHeadRow ||
      Number(headRow.seq) !== Number(sourceHeadRow.seq) ||
      headRow.last_hash !== sourceHeadRow.last_hash
    ) {
      throw new Error('审计链头不一致')
    }

    console.log(JSON.stringify({
      execute: true,
      from: fromSchema,
      to: toSchema,
      bootstrap,
      sourceCounts,
      targetCounts,
      inserted,
      auditHead: { seq: Number(headRow.seq), last_hash: headRow.last_hash },
    }, null, 2))
  }
} finally {
  await pool.end().catch(() => undefined)
}
