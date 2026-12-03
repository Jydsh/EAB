/**
 * P4d-2：PostgreSQL 迁移执行器。
 *
 * 和 SQLite 执行器的约定保持一致：
 * - 迁移只前进不后退，靠备份点 + 恢复回滚；
 * - 每个文件一个事务，失败即回滚，版本表不落半截；
 * - 已记录的版本跳过，重复执行幂等。
 *
 * 额外补三件事：
 * - `_migrations` 记录文件 checksum，迁移文件被改动时拒绝继续；
 * - 会话级 advisory lock，避免两个实例同时跑迁移；
 * - 可选独立 schema，便于在临时 schema 里整批回放验收。
 *
 * 注意：执行器只负责“按文件事务执行”，不做 SQLite → PG 的 SQL 改写。
 * 传入目录必须是已经处理过方言的 PG 迁移。
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EC, EabError } from '@eab/domain'

export interface PgMigrationQueryResult {
  readonly rows?: readonly unknown[]
}

export interface PgMigrationClient {
  query(text: string, values?: readonly unknown[]): Promise<PgMigrationQueryResult>
  release?(): void
}

export interface PgMigrationPool {
  connect(): Promise<PgMigrationClient>
}

export interface PgMigrateOptions {
  /** 迁移目录；默认 packages/storage/migrations-pg */
  readonly dir?: string
  /** 在独立 schema 中回放；不传时使用连接当前 search_path */
  readonly schema?: string
  /** 统一版本时间戳；测试可注入 */
  readonly now?: number
  /** 只计算待执行列表，不建表、不执行、不写版本 */
  readonly dryRun?: boolean
  /** 本次最多执行多少个 pending 文件；用于分批回放，默认不限 */
  readonly limit?: number
}

export interface PgAppliedMigration {
  readonly name: string
  readonly checksum: string
  readonly appliedAt: number
  readonly durationMs: number
}

export interface PgMigrationResult {
  readonly schema: string | null
  readonly dir: string
  readonly dryRun: boolean
  readonly applied: readonly string[]
  readonly skipped: readonly string[]
  readonly pending: readonly string[]
  /** 版本表里有记录、但当前目录已经找不到的文件；只报告，不自动删。 */
  readonly orphaned: readonly string[]
  readonly durationMs: number
}

const DEFAULT_PG_MIGRATIONS_DIR =
  process.env.EAB_PG_MIGRATIONS_DIR || fileURLToPath(new URL('../migrations-pg', import.meta.url))

const VERSION_TABLE = '_migrations'

function versionTableOf(schema: string | undefined): string {
  return schema ? `${quoteSchema(schema)}.${VERSION_TABLE}` : VERSION_TABLE
}

/**
 * 版本表只记录执行事实，不承担业务 schema。
 * checksum 用规范化换行后的 SHA-256，避免 Windows CRLF 与 Linux LF 产生假漂移。
 */
function versionTableSql(schema: string | undefined): string {
  return `
CREATE TABLE IF NOT EXISTS ${versionTableOf(schema)} (
  name text PRIMARY KEY,
  checksum text,
  applied_at bigint NOT NULL,
  duration_ms integer NOT NULL DEFAULT 0
)
`
}

function addColumnSql(schema: string | undefined, columnSql: string): string {
  return `ALTER TABLE ${versionTableOf(schema)} ADD COLUMN IF NOT EXISTS ${columnSql}`
}

const LOCK_SQL = `SELECT pg_try_advisory_lock(hashtext('eab:pg-migrations'), hashtext($1)) AS locked`
const UNLOCK_SQL = `SELECT pg_advisory_unlock(hashtext('eab:pg-migrations'), hashtext($1)) AS unlocked`

interface MigrationFile {
  readonly name: string
  readonly sql: string
  readonly checksum: string
}

interface AppliedRow {
  readonly name: string
  readonly checksum: string | null
}

function checksumOf(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex')
}

function batchLimitOf(limit: number | undefined): number {
  if (limit === undefined) return Number.POSITIVE_INFINITY
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new EabError(EC.VALIDATION, `非法迁移批次大小: ${limit}`, {
      hint: 'limit 必须是正整数；不传表示一次执行全部 pending',
      details: { limit },
    })
  }
  return limit
}

function quoteSchema(schema: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) {
    throw new EabError(EC.VALIDATION, `非法 PostgreSQL schema 名: ${schema}`, {
      details: { schema },
      hint: 'schema 只允许字母、数字和下划线，且必须以字母或下划线开头',
    })
  }
  return `"${schema}"`
}

function readMigrationFiles(dir: string): MigrationFile[] {
  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
  return files.map((name) => {
    const sql = readFileSync(join(dir, name), 'utf8')
    return { name, sql, checksum: checksumOf(sql) }
  })
}

function rowsOf(result: PgMigrationQueryResult): readonly Record<string, unknown>[] {
  return (result.rows ?? []) as readonly Record<string, unknown>[]
}

async function tableExists(client: PgMigrationClient, schema: string | undefined): Promise<boolean> {
  const result = await client.query('SELECT to_regclass($1) AS name', [versionTableOf(schema)])
  return rowsOf(result)[0]?.name != null
}

async function readAppliedRows(client: PgMigrationClient, schema: string | undefined): Promise<AppliedRow[]> {
  if (!(await tableExists(client, schema))) return []
  const result = await client.query(`SELECT name, checksum FROM ${versionTableOf(schema)}`)
  return rowsOf(result).map((row) => ({
    name: String(row.name),
    checksum: row.checksum == null ? null : String(row.checksum),
  }))
}

function assertChecksums(files: readonly MigrationFile[], appliedRows: readonly AppliedRow[]): void {
  const byName = new Map(files.map((file) => [file.name, file]))
  for (const row of appliedRows) {
    const file = byName.get(row.name)
    if (!file) continue
    if (!row.checksum) {
      throw new EabError(EC.CONFLICT, `迁移版本缺少 checksum，无法校验: ${row.name}`, {
        details: { file: row.name },
        hint: '先人工确认该版本对应的文件内容，再补齐 _migrations.checksum',
      })
    }
    if (row.checksum !== file.checksum) {
      throw new EabError(EC.CONFLICT, `迁移文件已变更但版本已记录: ${row.name}`, {
        details: { file: row.name, recorded: row.checksum, current: file.checksum },
        hint: '迁移只前进不后退；新增修正迁移，不要改已执行文件',
      })
    }
  }
}

function planOf(
  files: readonly MigrationFile[],
  appliedRows: readonly AppliedRow[],
): { skipped: string[]; pending: MigrationFile[]; orphaned: string[] } {
  const applied = new Set(appliedRows.map((row) => row.name))
  const present = new Set(files.map((file) => file.name))
  return {
    skipped: files.filter((file) => applied.has(file.name)).map((file) => file.name),
    pending: files.filter((file) => !applied.has(file.name)),
    orphaned: appliedRows.map((row) => row.name).filter((name) => !present.has(name)),
  }
}

async function acquireLock(client: PgMigrationClient, key: string): Promise<void> {
  const result = await client.query(LOCK_SQL, [key])
  if (rowsOf(result)[0]?.locked !== true) {
    throw new EabError(EC.CONFLICT, '另一个 PG 迁移执行器正在运行', {
      details: { lock: key },
      hint: '等待已有迁移结束后重试',
    })
  }
}

async function releaseLock(client: PgMigrationClient, key: string): Promise<void> {
  try {
    await client.query(UNLOCK_SQL, [key])
  } catch {
    // 解锁失败不覆盖迁移结果；连接关闭时会话锁自然释放。
  }
}

/**
 * 在独立 schema 中按文件顺序回放 PG 迁移。
 * 调用方负责传入已处理方言的目录；这里只做事务、版本、锁与校验和。
 */
export async function migratePostgres(
  pool: PgMigrationPool,
  options: PgMigrateOptions = {},
): Promise<PgMigrationResult> {
  const dir = resolve(options.dir ?? DEFAULT_PG_MIGRATIONS_DIR)
  const schema = options.schema
  const dryRun = options.dryRun === true
  const limit = batchLimitOf(options.limit)
  const startedAt = Date.now()
  const files = readMigrationFiles(dir)
  const client = await pool.connect()
  const lockKey = schema ?? 'default'
  let searchPathChanged = false

  try {
    // dry-run 只读版本表，不建 schema、不设 search_path。
    if (schema && !dryRun) {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteSchema(schema)}`)
      await client.query(`SET search_path TO ${quoteSchema(schema)}, public`)
      searchPathChanged = true
    }

    if (dryRun) {
      const appliedRows = await readAppliedRows(client, schema)
      assertChecksums(files, appliedRows)
      const plan = planOf(files, appliedRows)
      return {
        schema: schema ?? null,
        dir,
        dryRun: true,
        applied: [],
        skipped: plan.skipped,
        pending: plan.pending.map((file) => file.name),
        orphaned: plan.orphaned,
        durationMs: Date.now() - startedAt,
      }
    }

    await acquireLock(client, lockKey)
    let locked = true
    try {
      await client.query(versionTableSql(schema))
      await client.query(addColumnSql(schema, 'checksum text'))
      await client.query(addColumnSql(schema, 'duration_ms integer NOT NULL DEFAULT 0'))

      const appliedRows = await readAppliedRows(client, schema)
      assertChecksums(files, appliedRows)
      const plan = planOf(files, appliedRows)
      const batch = plan.pending.slice(0, limit)
      const applied: string[] = []

      for (const file of batch) {
        const fileStartedAt = Date.now()
        await client.query('BEGIN')
        try {
          await client.query(file.sql)
          await client.query(
            `INSERT INTO ${versionTableOf(schema)} (name, checksum, applied_at, duration_ms)
             VALUES ($1, $2, $3, $4)`,
            [file.name, file.checksum, options.now ?? Date.now(), Date.now() - fileStartedAt],
          )
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined)
          throw new EabError(EC.INTERNAL, `PG 迁移执行失败: ${file.name}`, {
            details: { file: file.name, schema: schema ?? null },
            cause: error,
          })
        }
        applied.push(file.name)
      }

      return {
        schema: schema ?? null,
        dir,
        dryRun: false,
        applied,
        skipped: plan.skipped,
        pending: plan.pending.slice(batch.length).map((file) => file.name),
        orphaned: plan.orphaned,
        durationMs: Date.now() - startedAt,
      }
    } finally {
      if (locked) {
        locked = false
        await releaseLock(client, lockKey)
      }
    }
  } finally {
    // 连接会回到池里；不重置会把业务连接永久指到临时 schema。
    if (searchPathChanged) await client.query('RESET search_path').catch(() => undefined)
    client.release?.()
  }
}

/** 读取版本表，供对账/控制台展示；不存在时返回空。 */
export async function listPostgresMigrations(
  client: PgMigrationClient,
  schema?: string,
): Promise<readonly PgAppliedMigration[]> {
  if (!(await tableExists(client, schema))) return []
  const result = await client.query(
    `SELECT name, checksum, applied_at, duration_ms FROM ${versionTableOf(schema)} ORDER BY name`,
  )
  return rowsOf(result).map((row) => ({
    name: String(row.name),
    checksum: row.checksum == null ? '' : String(row.checksum),
    appliedAt: Number(row.applied_at ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
  }))
}
