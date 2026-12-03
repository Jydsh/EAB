/**
 * P4g-1 全量业务表快照装载。
 *
 * 只用于迁移/发布维护：把 SQLite 中 124 张业务表的当前快照 upsert 到
 * 已由 `migrations-pg` 建好表的 PostgreSQL schema。它不是运行时双写，
 * 运行中的应用仍按原配置读写 SQLite；后续能力切换再逐域进行。
 *
 * 迁表时有外键环（work_tasks.plan_id ↔ agent_plans.task_id 等），
 * 因此默认在事务内 `SET LOCAL session_replication_role = replica`，
 * 只关闭本次事务的约束触发器；提交后恢复。需要连接用户具备该权限。
 */
import { Buffer } from 'node:buffer'
import { checksumRows, columnKindOf, type ColumnKind } from './pg-reconcile.js'
import type { Db } from './db.js'

const PG_TABLE_ALIASES: Record<string, string> = {
  chat_sessions: 'eab_chat_sessions',
  chat_messages: 'eab_chat_messages',
  audit_logs: 'eab_audit_primary',
}

interface PgColumn {
  readonly name: string
  readonly dataType: string
}

interface SqliteColumn {
  readonly name: string
  readonly type: string
  readonly pk: number
}

export interface PgSnapshotTableResult {
  readonly table: string
  readonly pgTable: string
  readonly sqliteRows: number
  readonly targetRowsBefore: number
  readonly targetRowsAfter: number
  readonly copied: boolean
  readonly reason?: string
  readonly checksum?: 'match' | 'drift' | 'skipped'
}

export interface PgSnapshotResult {
  readonly schema: string
  readonly dryRun: boolean
  readonly replace: boolean
  readonly tableCount: number
  readonly copiedTables: number
  readonly copiedRows: number
  readonly skippedTables: string[]
  readonly driftTables: string[]
  readonly durationMs: number
  readonly tables: PgSnapshotTableResult[]
}

export interface PgSnapshotClient {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly unknown[] }>
}

export interface PgSnapshotOptions {
  readonly db: Db
  readonly client: PgSnapshotClient
  readonly schema: string
  readonly onlyTables?: readonly string[]
  readonly dryRun?: boolean
  readonly replace?: boolean
  readonly disableForeignKeys?: boolean
  readonly batchSize?: number
  readonly log?: (message: string) => void
}

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}

function qualified(schema: string, table: string): string {
  return `${quote(schema)}.${quote(table)}`
}

function sqliteTables(db: Db, onlyTables?: readonly string[]): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
          AND name NOT LIKE '%_fts'
          AND name NOT LIKE '%_fts_%'
          AND name NOT IN ('eab_pg_outbox', '_migrations')
        ORDER BY name`,
    )
    .all() as { name: string }[]
  const names = rows.map((row) => row.name)
  return onlyTables?.length ? names.filter((name) => onlyTables.includes(name)) : names
}

function sqliteColumns(db: Db, table: string): SqliteColumn[] {
  const rows = db.prepare(`PRAGMA table_info(${quote(table)})`).all() as {
    name: string
    type: string
    pk: number
  }[]
  return rows.map((row) => ({ name: row.name, type: row.type, pk: Number(row.pk) }))
}

async function pgColumnMap(
  client: PgSnapshotClient,
  schema: string,
): Promise<Map<string, PgColumn[]>> {
  const result = await client.query(
    `SELECT table_name, column_name, data_type, udt_name
       FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY table_name, ordinal_position`,
    [schema],
  )
  const map = new Map<string, PgColumn[]>()
  for (const raw of result.rows as {
    table_name: string
    column_name: string
    data_type: string
    udt_name: string
  }[]) {
    const key = raw.table_name.toLowerCase()
    const list = map.get(key) ?? []
    list.push({
      name: raw.column_name,
      dataType: raw.data_type === 'USER-DEFINED' ? raw.udt_name : raw.data_type,
    })
    map.set(key, list)
  }
  return map
}

async function pgPrimaryKeys(
  client: PgSnapshotClient,
  schema: string,
  table: string,
): Promise<string[]> {
  const result = await client.query(
    `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
        AND tc.table_name = kcu.table_name
      WHERE tc.table_schema = $1
        AND tc.table_name = $2
        AND tc.constraint_type = 'PRIMARY KEY'
      ORDER BY kcu.ordinal_position`,
    [schema, table],
  )
  return (result.rows as { column_name: string }[]).map((row) => row.column_name)
}

function normalizeValue(value: unknown, dataType: string): unknown {
  if (value === null || value === undefined) return null
  const type = dataType.toLowerCase()
  if (type.includes('json')) {
    if (typeof value === 'string') {
      if (!value.trim()) return null
      try {
        JSON.parse(value)
        return value
      } catch {
        return null
      }
    }
    return JSON.stringify(value)
  }
  if (type.includes('bool')) {
    if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true'
    return Boolean(value)
  }
  if (type.includes('timestamp') || type === 'date' || type.includes('time')) {
    if (typeof value === 'number' || (typeof value === 'string' && /^-?\d+$/.test(value))) {
      const millis = Number(value)
      return new Date(millis).toISOString()
    }
    return value
  }
  if (type.includes('bytea') || type.includes('binary')) {
    if (Buffer.isBuffer(value)) return value
    if (value instanceof Uint8Array) return Buffer.from(value)
    if (typeof value === 'string' && value.startsWith('\\x')) return Buffer.from(value.slice(2), 'hex')
    return value
  }
  if (type.includes('int') || type.includes('numeric') || type.includes('decimal')) {
    // SQLite 允许把临时锁令牌写进声明为 INTEGER 的列；PG 的 BIGINT 会直接拒绝。
    // 这类历史脏值不属于业务主数据，装载时落 NULL，由对应模块下次写入重新生成。
    if (typeof value === 'string' && !/^-?\d+$/.test(value.trim())) return null
    return value
  }
  return value
}

function kindOf(column: SqliteColumn, pg: PgColumn | undefined): ColumnKind {
  if (/_json$/i.test(column.name)) return 'json'
  const kind = columnKindOf(column.type)
  if (kind !== 'unknown') return kind
  return columnKindOf(pg?.dataType ?? '')
}

function buildInsert(
  schema: string,
  table: string,
  columns: readonly string[],
  primaryKeys: readonly string[],
  rowCount: number,
): string {
  const values = Array.from({ length: rowCount }, (_, rowIndex) =>
    `(${columns.map((_, columnIndex) => `$${rowIndex * columns.length + columnIndex + 1}`).join(', ')})`,
  ).join(', ')
  let sql = `INSERT INTO ${qualified(schema, table)} (${columns.map(quote).join(', ')}) VALUES ${values}`
  const usablePk = primaryKeys.filter((key) => columns.includes(key))
  if (usablePk.length === 0) {
    sql += ' ON CONFLICT DO NOTHING'
    return sql
  }
  sql += ` ON CONFLICT (${usablePk.map(quote).join(', ')})`
  const updateColumns = columns.filter((column) => !usablePk.includes(column))
  if (updateColumns.length === 0) {
    sql += ' DO NOTHING'
  } else {
    sql += ` DO UPDATE SET ${updateColumns
      .map((column) => `${quote(column)} = EXCLUDED.${quote(column)}`)
      .join(', ')}`
  }
  return sql
}

async function copyTable(options: {
  db: Db
  client: PgSnapshotClient
  schema: string
  table: string
  pgTable: string
  columns: readonly SqliteColumn[]
  pgColumns: readonly PgColumn[]
  primaryKeys: readonly string[]
  replace: boolean
  batchSize: number
}): Promise<number> {
  const { db, client, schema, table, pgTable, columns, pgColumns, primaryKeys, replace, batchSize } =
    options
  const rows = db
    .prepare(`SELECT ${columns.map((column) => quote(column.name)).join(', ')} FROM ${quote(table)}`)
    .all() as Record<string, unknown>[]
  if (!rows.length) {
    if (replace) await client.query(`DELETE FROM ${qualified(schema, pgTable)}`)
    return 0
  }
  if (replace) await client.query(`DELETE FROM ${qualified(schema, pgTable)}`)
  const pgByName = new Map(pgColumns.map((column) => [column.name.toLowerCase(), column]))
  const limit = Math.max(1, Math.min(batchSize, Math.floor(60000 / columns.length)))
  for (let start = 0; start < rows.length; start += limit) {
    const chunk = rows.slice(start, start + limit)
    const values: unknown[] = []
    for (const row of chunk) {
      for (const column of columns) {
        const pg = pgByName.get(column.name.toLowerCase())
        values.push(normalizeValue(row[column.name], pg?.dataType ?? ''))
      }
    }
    await client.query(
      buildInsert(schema, pgTable, columns.map((column) => column.name), primaryKeys, chunk.length),
      values,
    )
  }
  return rows.length
}

async function verifyTable(options: {
  db: Db
  client: PgSnapshotClient
  schema: string
  table: string
  pgTable: string
  columns: readonly SqliteColumn[]
  pgColumns: readonly PgColumn[]
}): Promise<'match' | 'drift'> {
  const { db, client, schema, table, pgTable, columns, pgColumns } = options
  const pgByName = new Map(pgColumns.map((column) => [column.name.toLowerCase(), column]))
  const kinds = columns.map((column) => kindOf(column, pgByName.get(column.name.toLowerCase())))
  const names = columns.map((column) => column.name)
  const select = columns.map((column) => quote(column.name)).join(', ')
  const sqliteRows = db.prepare(`SELECT ${select} FROM ${quote(table)}`).all() as Record<
    string,
    unknown
  >[]
  const sqliteArrays = sqliteRows.map((row) =>
    names.map((name) => normalizeValue(row[name], pgByName.get(name.toLowerCase())?.dataType ?? '')),
  )
  const pgResult = await (
    client.query as unknown as (config: {
      text: string
      rowMode: string
    }) => Promise<{ rows: unknown[][] }>
  )({
    text: `SELECT ${select} FROM ${qualified(schema, pgTable)}`,
    rowMode: 'array',
  })
  const pgRows = pgResult.rows
  return checksumRows(sqliteArrays, names, kinds) === checksumRows(pgRows, names, kinds)
    ? 'match'
    : 'drift'
}

async function countTable(
  client: PgSnapshotClient,
  schema: string,
  table: string,
): Promise<number> {
  const result = await client.query(
    `SELECT COUNT(*)::bigint AS n FROM ${qualified(schema, table)}`,
  )
  return Number((result.rows[0] as { n: string | number }).n)
}

export async function snapshotSqliteToPg(options: PgSnapshotOptions): Promise<PgSnapshotResult> {
  const startedAt = Date.now()
  const schema = options.schema.trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) throw new Error(`非法 PostgreSQL schema：${schema}`)
  const dryRun = Boolean(options.dryRun)
  const replace = Boolean(options.replace)
  const disableForeignKeys = options.disableForeignKeys ?? true
  const batchSize = options.batchSize ?? 100
  const log = options.log ?? (() => undefined)
  const pgColumns = await pgColumnMap(options.client, schema)
  const tableNames = sqliteTables(options.db, options.onlyTables)
  const tables: PgSnapshotTableResult[] = []
  const skippedTables: string[] = []
  const driftTables: string[] = []
  let copiedTables = 0
  let copiedRows = 0

  await options.client.query('BEGIN')
  try {
    if (disableForeignKeys) {
      await options.client.query('SET LOCAL session_replication_role = replica').catch((error) => {
        throw new Error(
          `无法关闭本次事务的外键触发器（需要 PostgreSQL 超级用户或等价权限）：${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      })
    }
    for (const table of tableNames) {
      const pgTable =
        PG_TABLE_ALIASES[table] ??
        (pgColumns.has(table.toLowerCase()) ? table : undefined)
      if (!pgTable) {
        skippedTables.push(table)
        tables.push({
          table,
          pgTable: '',
          sqliteRows: 0,
          targetRowsBefore: 0,
          targetRowsAfter: 0,
          copied: false,
          reason: '目标 schema 没有对应表',
        })
        continue
      }
      const targetColumns = pgColumns.get(pgTable.toLowerCase()) ?? []
      const sourceColumns = sqliteColumns(options.db, table)
      const common = sourceColumns.filter((column) =>
        targetColumns.some((target) => target.name.toLowerCase() === column.name.toLowerCase()),
      )
      if (!common.length) {
        skippedTables.push(table)
        tables.push({
          table,
          pgTable,
          sqliteRows: 0,
          targetRowsBefore: 0,
          targetRowsAfter: 0,
          copied: false,
          reason: '没有共同列',
        })
        continue
      }
      const sourceCount = Number(
        (
          options.db.prepare(`SELECT COUNT(*) AS n FROM ${quote(table)}`).get() as {
            n: number
          }
        ).n,
      )
      const before = await countTable(options.client, schema, pgTable)
      if (dryRun) {
        tables.push({
          table,
          pgTable,
          sqliteRows: sourceCount,
          targetRowsBefore: before,
          targetRowsAfter: before,
          copied: false,
          reason: 'dry-run',
        })
        continue
      }
      const primaryKeys = await pgPrimaryKeys(options.client, schema, pgTable)
      const copied = await copyTable({
        db: options.db,
        client: options.client,
        schema,
        table,
        pgTable,
        columns: common,
        pgColumns: targetColumns,
        primaryKeys,
        replace,
        batchSize,
      })
      const after = await countTable(options.client, schema, pgTable)
      const checksum = await verifyTable({
        db: options.db,
        client: options.client,
        schema,
        table,
        pgTable,
        columns: common,
        pgColumns: targetColumns,
      }).catch(() => 'drift' as const)
      if (checksum === 'drift') driftTables.push(table)
      copiedTables += 1
      copiedRows += copied
      tables.push({
        table,
        pgTable,
        sqliteRows: sourceCount,
        targetRowsBefore: before,
        targetRowsAfter: after,
        copied: true,
        checksum,
      })
      log(
        `${table} -> ${pgTable}：${sourceCount} 行，目标 ${before} -> ${after}，checksum=${checksum}`,
      )
    }
    await options.client.query('COMMIT')
  } catch (error) {
    await options.client.query('ROLLBACK').catch(() => undefined)
    throw error
  }

  return {
    schema,
    dryRun,
    replace,
    tableCount: tableNames.length,
    copiedTables,
    copiedRows,
    skippedTables,
    driftTables,
    durationMs: Date.now() - startedAt,
    tables,
  }
}
