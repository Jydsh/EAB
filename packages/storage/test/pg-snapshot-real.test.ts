import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../src/db.js'
import { snapshotSqliteToPg } from '../src/pg-snapshot.js'
import type { Db } from '../src/db.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

interface Pool {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>
  end(): Promise<void>
}

maybe('P4g-1 SQLite→PG 快照装载', () => {
  const schema = `eab_p4g_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let pool: Pool
  let db: Db
  let dir: string

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => Pool
    }
    pool = new pg.Pool({ connectionString: url, max: 2 })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await pool.query(
      `CREATE TABLE "${schema}".snapshot_probe (
         id TEXT PRIMARY KEY,
         n DOUBLE PRECISION,
         flag BOOLEAN,
         payload BYTEA
       )`,
    )
    dir = mkdtempSync(join(tmpdir(), 'eab-p4g-'))
    db = openDatabase({ path: join(dir, 'snapshot.db') })
    db.exec(
      `CREATE TABLE snapshot_probe (id TEXT PRIMARY KEY, n REAL, flag INTEGER, payload BLOB);
       INSERT INTO snapshot_probe (id, n, flag, payload) VALUES
         ('a', 0.9999999972647015, 1, X'0102'),
         ('b', 2.5, 0, NULL);`,
    )
  }, 30_000)

  afterAll(async () => {
    try {
      db?.close()
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await pool?.end()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('按主键 upsert 并逐表校验 checksum', async () => {
    const result = await snapshotSqliteToPg({
      db,
      client: pool,
      schema,
      onlyTables: ['snapshot_probe'],
      disableForeignKeys: false,
    })
    expect(result.tableCount).toBe(1)
    expect(result.copiedTables).toBe(1)
    expect(result.copiedRows).toBe(2)
    expect(result.driftTables).toEqual([])
    expect(result.tables[0]?.checksum).toBe('match')

    const rows = (await pool.query(
      `SELECT id, n, flag, octet_length(payload) AS bytes FROM "${schema}".snapshot_probe ORDER BY id`,
    )).rows
    expect(rows).toHaveLength(2)
    expect(Number(rows[0]?.n)).toBeCloseTo(0.9999999972647015, 15)
    expect(rows[0]?.flag).toBe(true)
    expect(rows[0]?.bytes).toBe(2)
    expect(rows[1]?.flag).toBe(false)
  })
})
