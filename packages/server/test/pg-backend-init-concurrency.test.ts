/**
 * P6 多实例启动回归：两个连接池同时初始化审计主表与聊天正式表。
 *
 * 历史上这里会在 `CREATE OR REPLACE FUNCTION` / `DROP TRIGGER + CREATE TRIGGER`
 * 上撞 `duplicate_object` 或 `tuple concurrently updated`，导致后启动的 API 节点失败。
 * 现在所有 backend init 在同一事务里拿 advisory lock 串行化，本用例锁住该行为。
 */
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapPgSchema } from '../src/backends/pg-bootstrap.js'
import { PostgresAuditPrimary } from '../src/backends/postgres-audit-primary.js'
import { PostgresChatStore } from '../src/backends/postgres-chat-store.js'
import type { PgPool } from '../src/backends/postgres-audit-primary.js'

const url = process.env.EAB_TEST_POSTGRES_URL ?? process.env.EAB_POSTGRES_URL
const maybe = url ? describe : describe.skip
const migrationsDir = fileURLToPath(new URL('../../storage/migrations-pg/', import.meta.url))

interface Client {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>
  release(): void
}

interface Pool {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>
  connect(): Promise<Client>
  end(): Promise<void>
}

maybe('P6 PostgreSQL 后端并发初始化', () => {
  let poolA: Pool
  let poolB: Pool
  const schema = `eab_p6init_${randomUUID().replace(/-/g, '').slice(0, 12)}`

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => Pool
    }
    poolA = new pg.Pool({
      connectionString: url,
      max: 2,
      options: `-c search_path=${schema},public`,
    })
    poolB = new pg.Pool({
      connectionString: url,
      max: 2,
      options: `-c search_path=${schema},public`,
    })
    await poolA.query(`CREATE SCHEMA "${schema}"`)
    await bootstrapPgSchema(poolA as unknown as PgPool, {
      schema,
      dir: migrationsDir,
      log: () => undefined,
    })
  }, 60_000)

  afterAll(async () => {
    try {
      await poolA?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await poolA?.end()
      await poolB?.end()
    }
  })

  it('两个连接池同时 init 不会因系统目录竞争失败', async () => {
    await Promise.all([
      new PostgresAuditPrimary(poolA as unknown as PgPool).init(),
      new PostgresChatStore(poolA as unknown as PgPool).init(),
      new PostgresAuditPrimary(poolB as unknown as PgPool).init(),
      new PostgresChatStore(poolB as unknown as PgPool).init(),
    ])

    const triggers = (
      await poolA.query(
        `SELECT tgname FROM pg_trigger
          WHERE tgrelid IN ('"${schema}".eab_audit_primary'::regclass, '"${schema}".eab_chat_messages'::regclass)
            AND NOT tgisinternal
          ORDER BY tgname`,
      )
    ).rows.map((row) => String(row.tgname))
    expect(triggers).toEqual(
      expect.arrayContaining([
        'trg_eab_audit_primary_no_delete',
        'trg_eab_audit_primary_no_update',
        'trg_eab_chat_messages_last_assistant',
      ]),
    )
  }, 30_000)
})
