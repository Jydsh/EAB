/**
 * P4e-1 全表对账（SQLite 写权威 ↔ PG 已迁表）：
 *
 *   pnpm db:pg-reconcile -- --company c1
 *   pnpm db:pg-reconcile -- --table chat_sessions,chat_messages,audit_logs
 *   pnpm db:pg-reconcile -- --require-all   # 125 张表必须全部已在 PG
 *
 * 只读。对 SQLite 中存在的每张业务表：
 * 1. 找 PG 对应物理表（P4b/P4c 已切的三张用 eab_ 前缀，其余同名）；
 * 2. 比较列集合、行数；
 * 3. 按列类型归一化后做顺序无关的行级 SHA-256。
 *
 * PG 尚未建的表标为 not-migrated，不计入漂移；加 --require-all 才视为失败。
 * 退出码：0=已迁表全部一致，1=存在漂移或严格模式下有未迁表，2=参数/连接错误。
 */
import { openDatabase } from '@eab/storage'
import {
  canonicalCell,
  checksumRows,
  columnKindOf,
  diffColumns,
  type ColumnKind,
} from '../packages/storage/src/pg-reconcile.js'
import { loadConfig } from '../packages/server/src/config.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

function argValues(name: string): string[] {
  const values: string[] = []
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] !== `--${name}`) continue
    const value = process.argv[index + 1]
    if (value && !value.startsWith('--')) {
      values.push(...value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean))
    }
  }
  return values
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

function quoteSqlite(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}

function quotePg(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}

interface RowDiff {
  key: string
  missingIn?: 'sqlite' | 'postgres'
  columns?: string[]
}

function displayKey(value: unknown, kind: ColumnKind): string {
  const normalized = canonicalCell(value, kind)
  return normalized.replace(/^(?:num|str|bool|time):/, '').slice(0, 80)
}

/**
 * 定位差异行：优先按 id/seq 对齐，只输出主键与“哪些列不同”，
 * 不把聊天正文写进日志。
 */
function diffRowSets(
  sqliteRows: readonly unknown[][],
  pgRows: readonly unknown[][],
  columns: readonly string[],
  kinds: readonly ColumnKind[],
  limit: number,
): RowDiff[] {
  if (limit <= 0) return []
  const keyIndex = columns.findIndex((column) => ['id', 'seq'].includes(column.toLowerCase()))
  if (keyIndex < 0) {
    const sqliteCounts = new Map<string, number>()
    for (const row of sqliteRows) {
      const key = checksumRows([row], columns, kinds)
      sqliteCounts.set(key, (sqliteCounts.get(key) ?? 0) + 1)
    }
    const pgCounts = new Map<string, number>()
    for (const row of pgRows) {
      const key = checksumRows([row], columns, kinds)
      pgCounts.set(key, (pgCounts.get(key) ?? 0) + 1)
    }
    const diffs: RowDiff[] = []
    for (const [hash, count] of sqliteCounts) {
      if ((pgCounts.get(hash) ?? 0) < count && diffs.length < limit) {
        diffs.push({ key: `rowhash:${hash.slice(0, 12)}`, missingIn: 'postgres' })
      }
    }
    for (const [hash, count] of pgCounts) {
      if ((sqliteCounts.get(hash) ?? 0) < count && diffs.length < limit) {
        diffs.push({ key: `rowhash:${hash.slice(0, 12)}`, missingIn: 'sqlite' })
      }
    }
    return diffs
  }

  const sqliteByKey = new Map<string, unknown[]>()
  for (const row of sqliteRows) sqliteByKey.set(displayKey(row[keyIndex], kinds[keyIndex]), row)
  const pgByKey = new Map<string, unknown[]>()
  for (const row of pgRows) pgByKey.set(displayKey(row[keyIndex], kinds[keyIndex]), row)

  const diffs: RowDiff[] = []
  // 先列出单边缺失行，再列字段差异；否则大量字段差异会把缺失行挤掉。
  for (const key of sqliteByKey.keys()) {
    if (diffs.length >= limit) break
    if (!pgByKey.has(key)) diffs.push({ key, missingIn: 'postgres' })
  }
  for (const key of pgByKey.keys()) {
    if (diffs.length >= limit) break
    if (!sqliteByKey.has(key)) diffs.push({ key, missingIn: 'sqlite' })
  }
  for (const [key, sqliteRow] of sqliteByKey) {
    if (diffs.length >= limit) break
    const pgRow = pgByKey.get(key)
    if (!pgRow) continue
    const changed = columns.filter(
      (_column, index) => canonicalCell(sqliteRow[index], kinds[index]) !== canonicalCell(pgRow[index], kinds[index]),
    )
    if (changed.length) diffs.push({ key, columns: changed })
  }
  return diffs
}

/** 已切 PG 的正式表名映射；未列出的表默认与 SQLite 同名。 */
const PG_TABLE_ALIASES: Record<string, string> = {
  chat_sessions: 'eab_chat_sessions',
  chat_messages: 'eab_chat_messages',
  audit_logs: 'eab_audit_primary',
}

interface PgColumn {
  name: string
  type: string
}

interface TableResult {
  table: string
  pgTable: string | null
  status: 'ok' | 'drift' | 'not-migrated' | 'error' | 'pg-superset'
  sqliteRows: number | null
  pgRows: number | null
  sqliteChecksum: string | null
  pgChecksum: string | null
  columns: number | null
  issues: string[]
  rowDiff?: RowDiff[]
}

const config = loadConfig(process.env)
const sqlitePath = arg('sqlite') ?? config.dbPath
const pgUrl = arg('pg') ?? process.env.EAB_POSTGRES_URL ?? process.env.EAB_TEST_POSTGRES_URL
const schema = arg('schema') ?? process.env.EAB_PG_SCHEMA ?? 'public'
const allCompanies = flag('all-companies')
const companyId = allCompanies ? undefined : arg('company') ?? config.companyId
const requireAll = flag('require-all')
const includeUnmigrated = flag('include-unmigrated')
const diffLimit = Number(arg('diff-limit') ?? '0') || 0
const allowPgExtraTables = new Set(argValues('allow-pg-extra').map((table) => table.toLowerCase()))
const onlyTables = argValues('table')

if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

const db = openDatabase({ path: sqlitePath })
db.exec('PRAGMA query_only = ON')

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => {
    connect(): Promise<PgClient>
    end(): Promise<void>
  }
}

interface PgClient {
  query(
    config: string | { text: string; values?: readonly unknown[]; rowMode?: 'array' },
    values?: readonly unknown[],
  ): Promise<{ rows: unknown[] }>
  release(): void
}

const pool = new pg.Pool({ connectionString: pgUrl, max: 2 })
const client = await pool.connect()
let inTransaction = false
try {
  const pgTables = await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
    [schema],
  )
  const pgTableNames = new Set(
    (pgTables.rows as { table_name: string }[]).map((row) => row.table_name.toLowerCase()),
  )

  const pgColumnsResult = await client.query(
    `SELECT table_name, column_name, data_type, udt_name
       FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY table_name, ordinal_position`,
    [schema],
  )
  const pgColumnsByTable = new Map<string, PgColumn[]>()
  for (const raw of pgColumnsResult.rows as {
    table_name: string
    column_name: string
    data_type: string
    udt_name: string
  }[]) {
    const key = raw.table_name.toLowerCase()
    const list = pgColumnsByTable.get(key) ?? []
    list.push({
      name: raw.column_name,
      type: raw.data_type === 'USER-DEFINED' ? raw.udt_name : raw.data_type,
    })
    pgColumnsByTable.set(key, list)
  }

  // 一致快照：SQLite 读事务 + PG 只读可重复读事务。
  db.exec('BEGIN')
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  inTransaction = true

  const sqliteTablesResult = db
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
  const allSqliteTables = sqliteTablesResult.map((row) => row.name)
  const sqliteTables = onlyTables.length
    ? allSqliteTables.filter((table) => onlyTables.includes(table))
    : allSqliteTables

  const results: TableResult[] = []
  const missingTables: string[] = []
  let matched = 0
  let drifted = 0
  let notMigrated = 0
  let acceptedSupersets = 0

  for (const table of sqliteTables) {
    const alias = PG_TABLE_ALIASES[table]
    const pgTable =
      (alias && pgTableNames.has(alias.toLowerCase()) ? alias : undefined) ??
      (pgTableNames.has(table.toLowerCase()) ? table : undefined)

    if (!pgTable) {
      notMigrated += 1
      missingTables.push(table)
      if (includeUnmigrated) {
        results.push({
          table,
          pgTable: null,
          status: 'not-migrated',
          sqliteRows: null,
          pgRows: null,
          sqliteChecksum: null,
          pgChecksum: null,
          columns: null,
          issues: ['PG 尚未创建该表'],
        })
      }
      continue
    }

    const issues: string[] = []
    try {
      const sqliteColumns = (
        db.prepare(`PRAGMA table_info(${quoteSqlite(table)})`).all() as {
          name: string
          type: string
        }[]
      ).map((column) => ({ name: column.name, type: column.type }))
      const pgColumns = pgColumnsByTable.get(pgTable.toLowerCase()) ?? []
      const diff = diffColumns(
        sqliteColumns.map((column) => column.name),
        pgColumns.map((column) => column.name),
      )
      if (diff.missingInPg.length) issues.push(`PG 缺列：${diff.missingInPg.join(', ')}`)
      if (diff.missingInSqlite.length) issues.push(`SQLite 缺列：${diff.missingInSqlite.join(', ')}`)

      const pgByName = new Map(pgColumns.map((column) => [column.name.toLowerCase(), column]))
      const commonColumns = sqliteColumns.filter((column) => pgByName.has(column.name.toLowerCase()))
      const kinds: ColumnKind[] = commonColumns.map((column) => {
        if (/_json$/i.test(column.name)) return 'json'
        const kind = columnKindOf(column.type)
        if (kind !== 'unknown') return kind
        return columnKindOf(pgByName.get(column.name.toLowerCase())?.type ?? '')
      })

      if (commonColumns.length === 0) {
        issues.push('没有共同列，无法计算校验和')
      }

      const sqliteCompany = commonColumns.some((column) => column.name.toLowerCase() === 'company_id')
      const pgCompany = pgColumns.some((column) => column.name.toLowerCase() === 'company_id')
      const filterCompany = companyId !== undefined && sqliteCompany && pgCompany
      const sqliteWhere = filterCompany ? ' WHERE "company_id" = ?' : ''
      const pgWhere = filterCompany ? ' WHERE "company_id" = $1' : ''
      const filterValues = filterCompany ? [companyId] : []

      const sqliteCountRow = db
        .prepare(`SELECT COUNT(*) AS n FROM ${quoteSqlite(table)}${sqliteWhere}`)
        .get(...filterValues) as { n: number }
      const sqliteRows = Number(sqliteCountRow.n)

      const pgCountResult = await client.query(
        `SELECT COUNT(*)::bigint AS n FROM ${quotePg(schema)}.${quotePg(pgTable)}${pgWhere}`,
        filterValues,
      )
      const pgRows = Number((pgCountResult.rows[0] as { n: string | number }).n)

      let sqliteChecksum: string | null = null
      let pgChecksum: string | null = null
      let rowDiff: RowDiff[] | undefined
      if (commonColumns.length > 0) {
        const columnList = commonColumns.map((column) => quoteSqlite(column.name)).join(', ')
        const pgColumnList = commonColumns.map((column) => quotePg(column.name)).join(', ')
        const sqliteRowsData = db
          .prepare(`SELECT ${columnList} FROM ${quoteSqlite(table)}${sqliteWhere}`)
          .all(...filterValues) as Record<string, unknown>[]
        const sqliteRowsArray = sqliteRowsData.map((row) =>
          commonColumns.map((column) => row[column.name]),
        )
        const columnNames = commonColumns.map((column) => column.name)
        sqliteChecksum = checksumRows(sqliteRowsArray, columnNames, kinds)

        const pgRowsData = await client.query({
          text: `SELECT ${pgColumnList} FROM ${quotePg(schema)}.${quotePg(pgTable)}${pgWhere}`,
          values: filterValues,
          rowMode: 'array',
        })
        const pgRowsArray = pgRowsData.rows as unknown[][]
        pgChecksum = checksumRows(pgRowsArray, columnNames, kinds)
        const effectiveDiffLimit = allowPgExtraTables.has(table.toLowerCase())
          ? Math.max(diffLimit, sqliteRows + pgRows)
          : diffLimit
        if (sqliteChecksum !== pgChecksum && effectiveDiffLimit > 0) {
          rowDiff = diffRowSets(sqliteRowsArray, pgRowsArray, columnNames, kinds, effectiveDiffLimit)
        }
      }

      if (sqliteRows !== pgRows) issues.push(`行数不一致：SQLite ${sqliteRows} / PG ${pgRows}`)
      if (sqliteChecksum && pgChecksum && sqliteChecksum !== pgChecksum) {
        issues.push('行级校验和不一致')
      }

      const allowedSuperset =
        allowPgExtraTables.has(table.toLowerCase()) &&
        pgRows > sqliteRows &&
        Boolean(rowDiff) &&
        rowDiff!.length === pgRows - sqliteRows &&
        rowDiff!.every((diff) => diff.missingIn === 'sqlite')
      if (allowedSuperset) {
        acceptedSupersets += 1
      } else if (issues.length === 0) {
        matched += 1
      } else {
        drifted += 1
      }
      results.push({
        table,
        pgTable,
        status: allowedSuperset ? 'pg-superset' : issues.length === 0 ? 'ok' : 'drift',
        sqliteRows,
        pgRows,
        sqliteChecksum,
        pgChecksum,
        columns: commonColumns.length,
        issues: allowedSuperset
          ? [`PG 多出 ${pgRows - sqliteRows} 行；该表允许只读追加，不判漂移`]
          : issues,
        ...(rowDiff ? { rowDiff } : {}),
      })
    } catch (error) {
      drifted += 1
      results.push({
        table,
        pgTable,
        status: 'error',
        sqliteRows: null,
        pgRows: null,
        sqliteChecksum: null,
        pgChecksum: null,
        columns: null,
        issues: [`对账失败：${error instanceof Error ? error.message : String(error)}`],
      })
    }
  }

  const ok = drifted === 0 && (!requireAll || notMigrated === 0)
  console.log(
    JSON.stringify(
      {
        ok,
        sqlite: sqlitePath,
        postgres: { schema, companyId: companyId ?? 'all' },
        summary: {
          sqliteTables: sqliteTables.length,
          compared: sqliteTables.length - notMigrated,
          matched,
          drifted,
          notMigrated,
          pgSupersets: acceptedSupersets,
          requireAll,
        },
        missingTables,
        tables: results,
      },
      null,
      2,
    ),
  )
  process.exit(ok ? 0 : 1)
} catch (error) {
  console.error(`[eab] 对账失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
} finally {
  try {
    if (inTransaction) await client.query('ROLLBACK')
  } catch {
    // 只读快照回滚失败不影响已在上面输出的结果。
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
