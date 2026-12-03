/**
 * P4g-1：把已回放的 PostgreSQL schema 对齐运行时结构。
 *
 * 适用场景：用 `pnpm db:pg-migrate` 或 `pnpm db:pg-snapshot` 手工准备 schema 后，
 * 不想启动完整服务，先执行聊天/审计表名归一化与 SQLite REAL→double precision。
 *
 *   pnpm db:pg-normalize -- --schema eab
 */
import { normalizePgRealColumns, normalizeRuntimeTableNames } from '../packages/server/src/backends/pg-bootstrap.js'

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
const schema = arg('schema')
if (!schema) {
  console.error('[eab] 缺少 --schema')
  process.exit(2)
}

const pg = (await import(/* @vite-ignore */ 'pg')) as {
  Pool: new (options: Record<string, unknown>) => {
    end(): Promise<void>
  }
}
const pool = new pg.Pool({
  connectionString: pgUrl,
  max: 1,
  application_name: 'eab-pg-normalize',
})

try {
  const floats = await normalizePgRealColumns(
    pool as never,
    schema,
    (message) => console.log(`[eab] ${message}`),
  )
  const names = await normalizeRuntimeTableNames(
    pool as never,
    schema,
    (message) => console.log(`[eab] ${message}`),
  )
  console.log(`浮点列：${floats.length}${floats.length ? `（${floats.join(', ')}）` : ''}`)
  console.log(`表名：${names.length}${names.length ? `（${names.join(', ')}）` : ''}`)
} finally {
  await pool.end()
}
