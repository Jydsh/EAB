/**
 * P4a 历史审计回填：
 *
 *   pnpm audit:pg-backfill -- --company c1 --pg postgres://eab@127.0.0.1:5432/eab
 *   pnpm audit:pg-backfill -- --company c1 --pg ... --dry-run
 *
 * 把 SQLite `audit_logs` 中尚未进入 PG 的行按 seq 顺序写入
 * `eab_audit_primary`。已有行按 (id, hash) 识别并跳过，因此可重复执行；
 * 遇到同 seq 不同内容直接失败，不覆盖 PG 链。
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

const dryRun = process.argv.includes('--dry-run')
const config = loadConfig(process.env)
const dbPath = arg('sqlite') ?? config.dbPath
const pgUrl = arg('pg') ?? process.env.EAB_POSTGRES_URL ?? process.env.EAB_TEST_POSTGRES_URL
const companyId = arg('company') ?? config.companyId
if (!pgUrl) {
  console.error('[eab] 缺少 --pg 或 EAB_POSTGRES_URL')
  process.exit(2)
}

const db = openDatabase({ path: dbPath })
const rows = db
  .prepare(
    `SELECT id, seq, company_id AS companyId, actor_user_id AS actorUserId, action,
            resource_type AS resourceType, resource_id AS resourceId,
            resource_scope AS resourceScope, result, detail_json AS detailJson,
            trace_id AS traceId, ip, channel, prev_hash AS prevHash, hash,
            created_at AS createdAt
       FROM audit_logs
      WHERE company_id = ?
      ORDER BY seq ASC`,
  )
  .all(companyId) as Array<Record<string, unknown>>

const moduleName = 'pg'
const pg = (await import(/* @vite-ignore */ moduleName)) as {
  Pool: new (options: Record<string, unknown>) => {
    query(text: string, values?: readonly unknown[]): Promise<{ rows: unknown[] }>
    end(): Promise<void>
  }
}
const pool = new pg.Pool({ connectionString: pgUrl, max: 2 })
const primary = new PostgresAuditPrimary(pool)
let inserted = 0
let skipped = 0
try {
  await primary.init()
  for (const row of rows) {
    const seq = Number(row.seq)
    const existing = await pool.query(
      'SELECT id, hash FROM eab_audit_primary WHERE company_id = $1 AND seq = $2',
      [companyId, seq],
    )
    const current = existing.rows[0] as { id?: string; hash?: string } | undefined
    if (current) {
      if (current.id !== row.id || current.hash !== row.hash) {
        throw new Error(`seq ${seq} 在 PG 中已存在但内容不同：pg=${current.id}/${current.hash}`)
      }
      skipped += 1
      continue
    }
    if (!dryRun) {
      await primary.append(row as never)
    }
    inserted += 1
  }
  console.log(JSON.stringify({ companyId, sqliteRows: rows.length, inserted, skipped, dryRun }, null, 2))
  if (!dryRun) {
    const last = rows[rows.length - 1]
    const result = await primary.reconcile({
      companyId,
      count: rows.length,
      maxSeq: last ? Number(last.seq) : 0,
      maxHash: last ? String(last.hash) : 'EAB-GENESIS',
    })
    console.log(JSON.stringify(result, null, 2))
    if (!result.ok) process.exitCode = 1
  }
} finally {
  db.close()
  await pool.end()
}
