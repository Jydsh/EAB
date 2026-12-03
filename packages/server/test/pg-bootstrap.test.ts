import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapPgSchema, pgSchemaStateOf } from '../src/backends/pg-bootstrap.js'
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

maybe('P4f-1 PostgreSQL 首次启动自举', () => {
  let pool: Pool
  const schema = `eab_p4f_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const legacySchema = `eab_p4f_legacy_${randomUUID().replace(/-/g, '').slice(0, 8)}`

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => Pool
    }
    pool = new pg.Pool({ connectionString: url, max: 3 })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await pool.query(`CREATE SCHEMA "${legacySchema}"`)
    await pool.query(`CREATE TABLE "${legacySchema}".legacy_only (id TEXT PRIMARY KEY)`)
  }, 30_000)

  afterAll(async () => {
    try {
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await pool?.query(`DROP SCHEMA IF EXISTS "${legacySchema}" CASCADE`)
    } finally {
      await pool?.end()
    }
  })

  it('空 schema 首次启动自动建齐，第二次只跳过', async () => {
    const logs: string[] = []
    const first = await bootstrapPgSchema(pool as unknown as PgPool, {
      schema,
      dir: migrationsDir,
      log: (message) => logs.push(message),
    })
    expect(first.state).toBe('empty')
    expect(first.applied.length).toBe(125)
    expect(first.pending.length).toBe(0)
    expect(first.skipped).toBe(0)
    expect(first.normalized).toEqual([
      'chat_sessions -> eab_chat_sessions',
      'chat_messages -> eab_chat_messages',
      'audit_logs -> eab_audit_primary',
    ])
    const tables = (await pgSchemaStateOf(pool as unknown as PgPool, schema)).tables
    expect(tables).toContain('eab_chat_sessions')
    expect(tables).toContain('eab_chat_messages')
    expect(tables).toContain('eab_audit_primary')
    expect(tables).not.toContain('chat_sessions')
    expect(tables).not.toContain('chat_messages')
    expect(tables).not.toContain('audit_logs')
    const realColumns = (
      await pool.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND data_type = 'real'`,
        [schema],
      )
    ).rows
    expect(realColumns).toHaveLength(0)
    expect(await pgSchemaStateOf(pool as unknown as PgPool, schema)).toMatchObject({
      state: 'versioned',
    })

    const second = await bootstrapPgSchema(pool as unknown as PgPool, {
      schema,
      dir: migrationsDir,
      log: (message) => logs.push(message),
    })
    expect(second.state).toBe('versioned')
    expect(second.applied.length).toBe(0)
    expect(second.skipped).toBe(125)
    expect(second.pending.length).toBe(0)
    expect(second.normalized.length).toBe(0)
    expect(logs.join('\n')).toContain('自动迁移完成')
  }, 60_000)

  it('已有业务表但没有 _migrations 时只告警，不执行 DDL', async () => {
    const logs: string[] = []
    const result = await bootstrapPgSchema(pool as unknown as PgPool, {
      schema: legacySchema,
      dir: migrationsDir,
      log: (message) => logs.push(message),
    })
    expect(result.state).toBe('legacy')
    expect(result.applied.length).toBe(0)
    expect(result.normalized.length).toBe(0)
    expect(logs.join('\n')).toContain('没有 _migrations')
    const state = await pgSchemaStateOf(pool as unknown as PgPool, legacySchema)
    expect(state.tables).toEqual(['legacy_only'])
  })
})
