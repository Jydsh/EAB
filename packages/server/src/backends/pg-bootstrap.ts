/**
 * P4f-1：PostgreSQL schema 首次启动自举。
 *
 * 目标：新机器第一次连上一个空库时，不需要人工执行 121 张业务表的建表命令。
 * 安全边界：
 * - 空 schema：自动执行全部 pending 迁移；
 * - 已有 `_migrations`：只执行 pending，重复启动不会重跑；
 * - 已有业务表但没有 `_migrations`：视为历史半迁移库，只告警、不自动改表，
 *   避免 `ALTER TABLE ADD COLUMN` 在已有列上失败；
 * - 迁移器自带 advisory lock，多实例同时首次启动只有一个真正建表。
 */
import { migratePostgres, type PgMigrationPool } from '@eab/storage'
import type { PgPool } from './postgres-audit-primary.js'

export type PgSchemaState = 'empty' | 'versioned' | 'legacy'

export interface PgBootstrapResult {
  readonly state: PgSchemaState
  readonly applied: readonly string[]
  readonly skipped: number
  readonly pending: readonly string[]
  readonly normalized: readonly string[]
}

const RUNTIME_TABLE_RENAMES = [
  ['chat_sessions', 'eab_chat_sessions'],
  ['chat_messages', 'eab_chat_messages'],
  ['audit_logs', 'eab_audit_primary'],
] as const

function quoteIdent(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(identifier)) {
    throw new Error(`非法 PostgreSQL 标识符: ${identifier}`)
  }
  return `"${identifier}"`
}

async function tableExists(pool: PgPool, schema: string, table: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM information_schema.tables
      WHERE table_schema = $1 AND table_name = $2 AND table_type = 'BASE TABLE'`,
    [schema, table],
  )
  return result.rows.length > 0
}

/**
 * 迁移文件沿用 SQLite 原表名，而运行时聊天/审计存储使用 eab_ 前缀。
 * 空库回放后必须把这三张表改成运行时物理名，否则会多出三张无人使用的重复表。
 */
export async function normalizeRuntimeTableNames(
  pool: PgPool,
  schema: string,
  log?: (message: string) => void,
): Promise<string[]> {
  const renamed: string[] = []
  for (const [from, to] of RUNTIME_TABLE_RENAMES) {
    const fromExists = await tableExists(pool, schema, from)
    const toExists = await tableExists(pool, schema, to)
    if (fromExists && !toExists) {
      await pool.query(
        `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(from)} RENAME TO ${quoteIdent(to)}`,
      )
      renamed.push(`${from} -> ${to}`)
    } else if (fromExists && toExists) {
      log?.(`PostgreSQL schema ${schema} 同时存在 ${from} 与 ${to}，跳过重命名，请人工确认`)
    }
  }
  // 迁移里的 audit_logs.detail_json 是 text；运行时审计主表按 jsonb 读写。
  const detailType = await pool.query(
    `SELECT data_type FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'eab_audit_primary' AND column_name = 'detail_json'`,
    [schema],
  )
  const dataType = (detailType.rows[0] as { data_type?: string } | undefined)?.data_type
  if (dataType === 'text') {
    await pool.query(
      `ALTER TABLE ${quoteIdent(schema)}.eab_audit_primary
        ALTER COLUMN detail_json TYPE jsonb USING detail_json::jsonb`,
    )
    log?.(`PostgreSQL schema ${schema} audit detail_json 已从 text 转为 jsonb`)
  }
  // 运行时聊天表只保留 session_id 外键；不强制 company_id/user_id 指向组织表。
  // 迁移文件带这两条外键，空组织表时会导致首次写入会话失败。
  const dropped: string[] = []
  for (const statement of [
    'ALTER TABLE eab_chat_sessions DROP CONSTRAINT IF EXISTS chat_sessions_company_id_fkey',
    'ALTER TABLE eab_chat_sessions DROP CONSTRAINT IF EXISTS chat_sessions_user_id_fkey',
    'ALTER TABLE eab_chat_messages DROP CONSTRAINT IF EXISTS chat_messages_company_id_fkey',
    'ALTER TABLE eab_chat_messages DROP CONSTRAINT IF EXISTS chat_messages_user_id_fkey',
    // SQLite 的 audit_logs 对 seq 全局唯一；运行时主表是 (company_id, seq) 唯一。
    'ALTER TABLE eab_audit_primary DROP CONSTRAINT IF EXISTS audit_logs_seq_key',
  ]) {
    await pool.query(statement.replace('ALTER TABLE ', `ALTER TABLE ${quoteIdent(schema)}.`))
    dropped.push(statement)
  }
  if (dropped.length > 0) log?.(`PostgreSQL schema ${schema} 聊天表已对齐运行时外键`)
  return renamed
}

export interface PgBootstrapOptions {
  readonly schema: string
  readonly dir?: string
  readonly log?: (message: string) => void
}

/**
 * 多 API/worker 节点不在每个进程启动时跑 PG 迁移；只允许单机 all 角色自举。
 * 正式多节点先由独立迁移 job 执行 `pnpm db:pg-migrate`，再启动 API。
 */
export function shouldBootstrapPg(input: {
  readonly autoMigrate: boolean
  readonly multiInstance: boolean
  readonly serverRole: 'all' | 'api' | 'worker'
}): boolean {
  return input.autoMigrate && (!input.multiInstance || input.serverRole === 'all')
}

/** 判断目标 schema 是空库、已有版本表，还是已有业务表但没有迁移基线。 */
export async function pgSchemaStateOf(pool: PgPool, schema: string): Promise<{
  state: PgSchemaState
  tables: string[]
}> {
  const result = await pool.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = $1 AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
    [schema],
  )
  const tables = (result.rows as { table_name: string }[]).map((row) => row.table_name)
  if (tables.length === 0) return { state: 'empty', tables }
  if (tables.some((table) => table.toLowerCase() === '_migrations')) {
    return { state: 'versioned', tables }
  }
  return { state: 'legacy', tables }
}

/**
 * SQLite 的 REAL 是双精度，P4d 生成的 PG 迁移保留了 PostgreSQL REAL（单精度）。
 * 向量范数、置信度、命中率等列会因此丢精度，切主库前统一提升为 DOUBLE PRECISION。
 * 只在 versioned/empty schema 执行；legacy 仍保持只告警不改表。
 */
export async function normalizePgRealColumns(
  pool: PgPool,
  schema: string,
  log?: (message: string) => void,
): Promise<string[]> {
  const result = await pool.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = $1 AND data_type = 'real'
      ORDER BY table_name, ordinal_position`,
    [schema],
  )
  const columns = result.rows as { table_name: string; column_name: string }[]
  for (const column of columns) {
    await pool.query(
      `ALTER TABLE ${quoteIdent(schema)}.${quoteIdent(column.table_name)}
        ALTER COLUMN ${quoteIdent(column.column_name)} TYPE double precision
        USING ${quoteIdent(column.column_name)}::double precision`,
    )
    log?.(`PostgreSQL ${schema}.${column.table_name}.${column.column_name} 已提升为 double precision`)
  }
  return columns.map((column) => `${column.table_name}.${column.column_name}`)
}

/**
 * 自举入口。空 schema 会创建 125 张表；已有版本表只补 pending；
 * 历史半迁移库返回 legacy，不执行任何 DDL。
 */
export async function bootstrapPgSchema(
  pool: PgPool,
  options: PgBootstrapOptions,
): Promise<PgBootstrapResult> {
  const schema = options.schema
  quoteIdent(schema)
  const state = await pgSchemaStateOf(pool, schema)
  if (state.state === 'legacy') {
    options.log?.(
      `PostgreSQL schema ${schema} 已有 ${state.tables.length} 张表但没有 _migrations，` +
        '跳过自动迁移；请先做迁移基线或改用空 schema/空库',
    )
    return { state: 'legacy', applied: [], skipped: 0, pending: [], normalized: [] }
  }
  if (!pool.connect) {
    throw new Error('PostgreSQL 连接池不支持 connect()，无法执行自动迁移')
  }
  const result = await migratePostgres(pool as unknown as PgMigrationPool, {
    ...(options.dir ? { dir: options.dir } : {}),
    schema,
  })
  options.log?.(
    `PostgreSQL schema ${schema} 自动迁移完成：${state.state === 'empty' ? '空库初始化' : '补 pending'}，` +
      `执行 ${result.applied.length}，跳过 ${result.skipped.length}，剩余 ${result.pending.length}`,
  )
  const floatColumns = await normalizePgRealColumns(pool, schema, options.log)
  const normalized = await normalizeRuntimeTableNames(pool, schema, options.log)
  if (floatColumns.length > 0) {
    options.log?.(
      `PostgreSQL schema ${schema} 浮点列已提升：${floatColumns.length} 列`,
    )
  }
  if (normalized.length > 0) {
    options.log?.(`PostgreSQL schema ${schema} 运行时就绪：${normalized.join('，')}`)
  }
  return {
    state: state.state,
    applied: result.applied,
    skipped: result.skipped.length,
    pending: result.pending,
    normalized,
  }
}
