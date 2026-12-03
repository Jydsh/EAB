/**
 * P4a 审计投影对账：
 *
 *   pnpm audit:pg-reconcile -- --company c1 --pg postgres://eab@127.0.0.1:5432/eab
 *
 * 比较 SQLite `audit_logs`（当前权威写路径）与 PG `eab_audit_primary`（P4a 链）。
 * 只读，不改任何一头；退出码 1 表示存在条数/seq/hash/head 漂移。
 */
import { openDatabase } from '@eab/storage'
import { loadConfig } from '../packages/server/src/config.js'
import { PostgresAuditPrimary } from '../packages/server/src/backends/postgres-audit-primary.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

const config = loadConfig(process.env)
const dbPath = arg('sqlite') ?? config.dbPath
const pgUrl = arg('pg') ?? process.env.EAB_POSTGRES_URL ?? process.env.EAB_TEST_POSTGRES_URL
const companyId = arg('company') ?? config.companyId
if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

const db = openDatabase({ path: dbPath })
const aggregate = db
  .prepare(
    `SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS max_seq
       FROM audit_logs WHERE company_id = ?`,
  )
  .get(companyId) as { n: number; max_seq: number }
const maxRow = db
  .prepare('SELECT hash FROM audit_logs WHERE company_id = ? AND seq = ?')
  .get(companyId, Number(aggregate.max_seq)) as { hash: string } | undefined

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => {
    query(text: string, values?: readonly unknown[]): Promise<{ rows: unknown[] }>
    end(): Promise<void>
  }
}
const pool = new pg.Pool({ connectionString: pgUrl, max: 2 })
const primary = new PostgresAuditPrimary(pool)
try {
  await primary.init()
  const result = await primary.reconcile({
    companyId,
    count: Number(aggregate.n),
    maxSeq: Number(aggregate.max_seq),
    maxHash: maxRow?.hash ?? 'EAB-GENESIS',
  })
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
} finally {
  db.close()
  await pool.end()
}
