import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  createVoicePreset,
  deleteVoicePreset,
  listVoicePresets,
  resolveVoiceProfile,
  saveVoiceProfile,
} from '../src/voice/voice-profile.js'
import {
  PostgresRelationalStore,
  type PgTransactionalPool,
} from '../src/backends/relational-store.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('P4g-2 语音配置 PostgreSQL', () => {
  const schema = `eab_p4g_voice_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let pool: PgTransactionalPool
  let store: PostgresRelationalStore

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => PgTransactionalPool
    }
    pool = new pg.Pool({
      connectionString: url,
      max: 2,
      options: `-c search_path=${schema},public`,
    })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await pool.query(
      `CREATE TABLE "${schema}".user_voice_profiles (
        company_id TEXT NOT NULL, user_id TEXT NOT NULL, voice TEXT NOT NULL DEFAULT 'S0',
        instructions TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL, active_voice_id TEXT, speech_mode TEXT,
        anchor_audio TEXT, anchor_text TEXT, anchor_model_id TEXT, anchor_updated_at BIGINT,
        PRIMARY KEY (company_id, user_id)
      )`,
    )
    await pool.query(
      `CREATE TABLE "${schema}".user_voice_presets (
        id TEXT PRIMARY KEY, company_id TEXT NOT NULL, user_id TEXT NOT NULL,
        name TEXT NOT NULL, instructions TEXT NOT NULL,
        created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
        anchor_audio TEXT, anchor_text TEXT, anchor_model_id TEXT, anchor_updated_at BIGINT
      )`,
    )
    store = new PostgresRelationalStore(pool)
  }, 30_000)

  afterAll(async () => {
    try {
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await pool?.end()
    }
  })

  it('默认配置、创建、切换、更新与删除都走 PG', async () => {
    expect(await resolveVoiceProfile(store, 'c1', 'u1')).toMatchObject({
      activeVoiceId: 'default',
      enabled: true,
      speechMode: 'stream',
    })

    const created = await createVoicePreset(store, 'c1', 'u1', {
      name: 'PG 声音',
      instructions: '清晰、平稳的中文男声',
    })
    expect(created.activeVoiceId).not.toBe('default')
    expect(created.instructions).toBe('清晰、平稳的中文男声')
    expect(await listVoicePresets(store, 'c1', 'u1')).toHaveLength(1)

    const switched = await saveVoiceProfile(store, 'c1', 'u1', {
      activeVoiceId: 'default',
      speechMode: 'whole',
      enabled: false,
    })
    expect(switched).toMatchObject({ activeVoiceId: 'default', speechMode: 'whole', enabled: false })

    const removed = await deleteVoicePreset(store, 'c1', 'u1', created.activeVoiceId)
    expect(removed.activeVoiceId).toBe('default')
    expect(await listVoicePresets(store, 'c1', 'u1')).toEqual([])
  })

  it('主键冲突走 ON CONFLICT 更新，不新增 profile 行', async () => {
    await saveVoiceProfile(store, 'c2', 'u2', { enabled: true })
    await saveVoiceProfile(store, 'c2', 'u2', { enabled: false })
    const rows = await store.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM user_voice_profiles WHERE company_id = ? AND user_id = ?',
      ['c2', 'u2'],
    )
    expect(Number(rows[0]?.n)).toBe(1)
    expect((await resolveVoiceProfile(store, 'c2', 'u2')).enabled).toBe(false)
  })
})
