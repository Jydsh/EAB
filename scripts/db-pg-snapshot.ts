/**
 * P4g-1：把当前 SQLite 业务表快照装载到 PostgreSQL。
 *
 *   pnpm db:pg-snapshot -- --schema eab --dry-run
 *   pnpm db:pg-snapshot -- --schema eab
 *   pnpm db:pg-snapshot -- --schema eab --replace        # 先清空目标表，再全量重灌
 *   pnpm db:pg-snapshot -- --schema eab --table users,roles
 *
 * 只做一次性/发布维护装载，不改变服务运行时读写。
 */
import { openDatabase } from '@eab/storage'
import { snapshotSqliteToPg } from '@eab/storage'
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

const pgUrl =
  arg('pg') ??
  process.env.EAB_POSTGRES_URL ??
  process.env.EAB_DATABASE_URL ??
  process.env.EAB_TEST_POSTGRES_URL
if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

const config = loadConfig()
const schema = arg('schema') ?? config.pgSchema
const sqlitePath = arg('sqlite') ?? config.dbPath
const dryRun = flag('dry-run')
const replace = flag('replace')
const jsonOnly = flag('json')
const onlyTables = argValues('table')
const disableForeignKeys = !flag('no-fk-replica')

const pg = (await import(/* @vite-ignore */ 'pg')) as {
  Pool: new (options: Record<string, unknown>) => {
    connect(): Promise<{
      query(
        text: string,
        values?: readonly unknown[],
      ): Promise<{ rows: unknown[] }>
      release(): void
    }>
    end(): Promise<void>
  }
}

const pool = new pg.Pool({
  connectionString: pgUrl,
  max: 1,
  application_name: 'eab-pg-snapshot',
  ...(schema === 'public' ? {} : { options: `-c search_path=${schema},public` }),
})
const client = await pool.connect()
const db = openDatabase({ path: sqlitePath, readOnly: true })

try {
  const result = await snapshotSqliteToPg({
    db,
    client,
    schema,
    onlyTables,
    dryRun,
    replace,
    disableForeignKeys,
    log: jsonOnly ? undefined : (message) => console.log(`[eab] ${message}`),
  })

  if (jsonOnly) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`schema：${result.schema}`)
    console.log(`SQLite：${sqlitePath}`)
    console.log(`模式：${result.dryRun ? 'dry-run' : result.replace ? 'replace' : 'upsert'}`)
    console.log(`表：${result.tableCount}，已复制 ${result.copiedTables}，行 ${result.copiedRows}`)
    console.log(`跳过：${result.skippedTables.length}${result.skippedTables.length ? `（${result.skippedTables.join(', ')}）` : ''}`)
    console.log(`checksum 不一致：${result.driftTables.length}${result.driftTables.length ? `（${result.driftTables.join(', ')}）` : ''}`)
    console.log(`耗时：${result.durationMs}ms`)
  }
  if (result.driftTables.length > 0) process.exitCode = 1
} finally {
  db.close()
  client.release()
  await pool.end()
}
