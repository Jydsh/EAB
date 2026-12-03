/**
 * P4d-2：PostgreSQL 迁移 CLI。
 *
 * 用法：
 *   pnpm db:pg-migrate -- --pg postgres://... --schema eab_p4d_verify
 *   pnpm db:pg-migrate -- --pg ... --dir packages/storage/migrations-pg --dry-run
 *   pnpm db:pg-migrate -- --pg ... --json
 *
 * 默认目录是 packages/storage/migrations-pg。执行器只回放已经处理过
 * PostgreSQL 方言的 SQL；不要直接指向 SQLite 的 migrations。
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migratePostgres } from '../packages/storage/src/pg-migrate.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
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

const dir = resolve(repoRoot, arg('dir') ?? 'packages/storage/migrations-pg')
if (!existsSync(dir)) {
  console.error(`[eab] 迁移目录不存在：${dir}`)
  process.exit(2)
}

const schema = arg('schema')
const dryRun = process.argv.includes('--dry-run')
const jsonOnly = process.argv.includes('--json')
const limitValue = arg('limit')
const limit = limitValue === undefined ? undefined : Number(limitValue)

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => {
    connect(): Promise<{
      query(text: string, values?: readonly unknown[]): Promise<{ rows?: readonly unknown[] }>
      release(): void
    }>
    end(): Promise<void>
  }
}
const pool = new pg.Pool({
  connectionString: pgUrl,
  max: 1,
  application_name: 'eab-pg-migrate',
})

try {
  const result = await migratePostgres(pool, { dir, schema, dryRun, limit })
  if (jsonOnly) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`迁移目录：${result.dir}`)
    console.log(`schema：${result.schema ?? '(当前 search_path)'}`)
    console.log(`模式：${result.dryRun ? 'dry-run' : 'apply'}`)
    console.log(`已执行：${result.applied.length}${result.applied.length ? `（${result.applied.join(', ')}）` : ''}`)
    console.log(`已跳过：${result.skipped.length}`)
    console.log(`待执行：${result.pending.length}${result.pending.length ? `（${result.pending.join(', ')}）` : ''}`)
    if (result.orphaned.length > 0) {
      console.log(`版本表有记录但目录已缺失：${result.orphaned.join(', ')}`)
    }
    console.log(`耗时：${result.durationMs}ms`)
  }
} finally {
  await pool.end()
}
