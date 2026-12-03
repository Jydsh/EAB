import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migratePostgres, listPostgresMigrations, type PgMigrationClient } from '../src/pg-migrate.js'

interface FakeAppliedRow {
  name: string
  checksum: string | null
  applied_at?: number | string
  duration_ms?: number | string
}

interface FakeState {
  tableExists: boolean
  rows: FakeAppliedRow[]
  staging: FakeAppliedRow[]
  queries: string[]
}

function fakePool(initial: { tableExists?: boolean; rows?: FakeAppliedRow[]; failMarker?: string } = {}): {
  state: FakeState
  client: PgMigrationClient
  pool: { connect(): Promise<PgMigrationClient> }
} {
  const state: FakeState = {
    tableExists: initial.tableExists ?? false,
    rows: [...(initial.rows ?? [])],
    staging: [],
    queries: [],
  }
  const client: PgMigrationClient = {
    query: async (text, values) => {
      state.queries.push(text.trim())
      if (initial.failMarker && text.includes(initial.failMarker)) {
        throw new Error(`fake migration failure: ${initial.failMarker}`)
      }
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
      if (text.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] }
      if (text.includes('to_regclass')) {
        return { rows: [{ name: state.tableExists ? '_migrations' : null }] }
      }
      if (text.includes('SELECT name, checksum') || text.includes('SELECT name, checksum, applied_at')) {
        return { rows: state.rows.map((row) => ({ ...row })) }
      }
      if (/CREATE TABLE IF NOT EXISTS .*_migrations/.test(text)) {
        state.tableExists = true
        return { rows: [] }
      }
      if (text.startsWith('ALTER TABLE') && text.includes('_migrations')) return { rows: [] }
      if (text.trim() === 'BEGIN') {
        state.staging = []
        return { rows: [] }
      }
      if (text.trim() === 'COMMIT') {
        state.rows.push(...state.staging)
        state.staging = []
        return { rows: [] }
      }
      if (text.trim() === 'ROLLBACK') {
        state.staging = []
        return { rows: [] }
      }
      if (/INSERT INTO .*_migrations/.test(text)) {
        state.staging.push({
          name: String(values?.[0]),
          checksum: String(values?.[1]),
          applied_at: Number(values?.[2]),
          duration_ms: Number(values?.[3]),
        })
        return { rows: [] }
      }
      return { rows: [] }
    },
    release: () => undefined,
  }
  return {
    state,
    client,
    pool: { connect: async () => client },
  }
}

const tempDirs: string[] = []

function migrationDir(files: readonly { name: string; sql: string }[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'eab-pg-migrate-'))
  tempDirs.push(dir)
  for (const file of files) writeFileSync(join(dir, file.name), file.sql, 'utf8')
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('P4d-2 PG 迁移执行器', () => {
  it('按文件名顺序执行，每个文件独立事务并写入版本表', async () => {
    const dir = migrationDir([
      { name: '0002_second.sql', sql: 'CREATE TABLE app_second (id int);' },
      { name: '0001_first.sql', sql: 'CREATE TABLE app_first (id int);' },
    ])
    const { pool, state } = fakePool()
    const result = await migratePostgres(pool, { dir, now: 123 })
    expect(result.applied).toEqual(['0001_first.sql', '0002_second.sql'])
    expect(result.skipped).toEqual([])
    expect(result.pending).toEqual([])
    expect(result.dryRun).toBe(false)
    expect(state.rows.map((row) => row.name)).toEqual(['0001_first.sql', '0002_second.sql'])
    expect(state.rows[0]?.checksum).toMatch(/^[a-f0-9]{64}$/)
    expect(state.rows[0]?.applied_at).toBe(123)
    expect(state.queries.filter((query) => query.startsWith('CREATE TABLE app_'))).toEqual([
      'CREATE TABLE app_first (id int);',
      'CREATE TABLE app_second (id int);',
    ])
  })

  it('limit 控制单批执行数量，剩余继续留在 pending', async () => {
    const dir = migrationDir([
      { name: '0001_a.sql', sql: 'CREATE TABLE app_a (id int);' },
      { name: '0002_b.sql', sql: 'CREATE TABLE app_b (id int);' },
      { name: '0003_c.sql', sql: 'CREATE TABLE app_c (id int);' },
    ])
    const { pool, state } = fakePool()
    const first = await migratePostgres(pool, { dir, limit: 1 })
    expect(first.applied).toEqual(['0001_a.sql'])
    expect(first.pending).toEqual(['0002_b.sql', '0003_c.sql'])
    const second = await migratePostgres(pool, { dir, limit: 2 })
    expect(second.applied).toEqual(['0002_b.sql', '0003_c.sql'])
    expect(second.pending).toEqual([])
    expect(state.rows.map((row) => row.name)).toEqual(['0001_a.sql', '0002_b.sql', '0003_c.sql'])
  })

  it('重复执行跳过已记录版本，不重复执行 SQL', async () => {
    const dir = migrationDir([{ name: '0001_first.sql', sql: 'CREATE TABLE app_first (id int);' }])
    const { pool, state } = fakePool()
    await migratePostgres(pool, { dir, now: 1 })
    state.queries.length = 0
    const second = await migratePostgres(pool, { dir, now: 2 })
    expect(second.applied).toEqual([])
    expect(second.skipped).toEqual(['0001_first.sql'])
    expect(state.queries.some((query) => query.startsWith('CREATE TABLE app_'))).toBe(false)
    expect(state.queries.some((query) => query.startsWith('INSERT INTO _migrations'))).toBe(false)
  })

  it('版本表 checksum 与文件不一致时拒绝继续', async () => {
    const dir = migrationDir([{ name: '0001_first.sql', sql: 'CREATE TABLE app_first (id int);' }])
    const { pool } = fakePool({
      tableExists: true,
      rows: [{ name: '0001_first.sql', checksum: 'not-the-current-file' }],
    })
    await expect(migratePostgres(pool, { dir })).rejects.toMatchObject({
      code: 'EAB_CONFLICT',
    })
  })

  it('迁移失败回滚该文件事务，已成功文件保留', async () => {
    const dir = migrationDir([
      { name: '0001_ok.sql', sql: 'CREATE TABLE app_ok (id int);' },
      { name: '0002_boom.sql', sql: 'CREATE TABLE app_boom (id int); -- BOOM' },
    ])
    const { pool, state } = fakePool({ failMarker: 'BOOM' })
    await expect(migratePostgres(pool, { dir })).rejects.toMatchObject({
      code: 'EAB_INTERNAL',
    })
    expect(state.rows.map((row) => row.name)).toEqual(['0001_ok.sql'])
    expect(state.queries).toContain('ROLLBACK')
  })

  it('dry-run 只报告待执行，不建 schema、不执行迁移、不写版本', async () => {
    const dir = migrationDir([
      { name: '0001_first.sql', sql: 'CREATE TABLE app_first (id int);' },
      { name: '0002_second.sql', sql: 'CREATE TABLE app_second (id int);' },
    ])
    const { pool, state } = fakePool({
      tableExists: true,
      rows: [{ name: '0001_first.sql', checksum: await checksumOfFile(join(dir, '0001_first.sql')) }],
    })
    const result = await migratePostgres(pool, { dir, schema: 'eab_p4d2_unit', dryRun: true })
    expect(result.pending).toEqual(['0002_second.sql'])
    expect(result.skipped).toEqual(['0001_first.sql'])
    expect(state.queries.some((query) => query === 'CREATE SCHEMA IF NOT EXISTS "eab_p4d2_unit"')).toBe(false)
    expect(state.queries).not.toContain('BEGIN')
  })

  it('非法 schema 名在读取版本表前被拒绝', async () => {
    const dir = migrationDir([{ name: '0001_first.sql', sql: 'SELECT 1;' }])
    const { pool } = fakePool()
    await expect(migratePostgres(pool, { dir, schema: 'bad-name' })).rejects.toMatchObject({
      code: 'EAB_VALIDATION',
    })
  })

  it('版本表列表把 bigint 文本转成数字', async () => {
    const { client } = fakePool({
      tableExists: true,
      rows: [{ name: '0001_first.sql', checksum: 'abc', applied_at: '1760000000000', duration_ms: '12' }],
    })
    const rows = await listPostgresMigrations(client)
    expect(rows[0]?.appliedAt).toBe(1_760_000_000_000)
    expect(rows[0]?.durationMs).toBe(12)
  })
})

async function checksumOfFile(path: string): Promise<string> {
  const { readFileSync } = await import('node:fs')
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(readFileSync(path, 'utf8').replace(/\r\n/g, '\n')).digest('hex')
}
