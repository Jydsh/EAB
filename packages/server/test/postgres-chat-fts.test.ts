import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { CHAT_PRIMARY_DDL, CHAT_PRIMARY_MESSAGE_DDL } from '../src/backends/postgres-chat-store.js'
import {
  buildPgChatMemoryQuery,
  ensurePostgresChatFts,
  searchPostgresChatMemory,
} from '../src/backends/postgres-chat-fts.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

interface Client {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: unknown[] }>
  release(): void
}

maybe('PostgresChatFts（真实 PG）', () => {
  let pool: { connect: () => Promise<Client>; end: () => Promise<void> }
  let client: Client
  const schema = `eab_p4d1d_${randomUUID().replace(/-/g, '').slice(0, 12)}`

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => typeof pool
    }
    pool = new pg.Pool({ connectionString: url, max: 2 })
    client = await pool.connect()
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm')
    await client.query(`CREATE SCHEMA "${schema}"`)
    await client.query(`SET search_path TO "${schema}", public`)
    const sessionsDdl = CHAT_PRIMARY_DDL.replaceAll('eab_chat_sessions', `"${schema}".eab_chat_sessions`)
    const messagesDdl = CHAT_PRIMARY_MESSAGE_DDL
      .replaceAll('eab_chat_sessions', `"${schema}".eab_chat_sessions`)
      .replaceAll('eab_chat_messages', `"${schema}".eab_chat_messages`)
    await client.query(sessionsDdl)
    await client.query(messagesDdl)
    await ensurePostgresChatFts(client as never)
  })

  afterAll(async () => {
    try {
      await client?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      client?.release()
      await pool?.end()
    }
  })

  async function insertSession(id: string, companyId: string, userId: string, deletedAt: number | null) {
    await client.query(
      `INSERT INTO eab_chat_sessions (id, company_id, user_id, title, created_at, updated_at, deleted_at)
       VALUES ($1,$2,$3,$4,$5,$5,$6)`,
      [id, companyId, userId, `会话 ${id}`, 1000, deletedAt],
    )
  }

  async function insertMessage(id: string, companyId: string, userId: string, sessionId: string, role: string, text: string, createdAt: number, metaJson: string | null = null) {
    await client.query(
      `INSERT INTO eab_chat_messages (id, company_id, session_id, user_id, role, text, meta_json, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, companyId, sessionId, userId, role, text, metaJson, createdAt],
    )
  }

  it('GIN 索引存在，且中文子串、会话范围、软删与进度过滤都生效', async () => {
    const companyId = 'c1'
    const userId = 'u1'
    await insertSession('s1', companyId, userId, null)
    await insertSession('s2', companyId, userId, null)
    await insertSession('s3', companyId, userId, 500)
    await insertSession('s5', 'c2', userId, null)
    await insertMessage('m1', companyId, userId, 's1', 'user', '上次讨论的橙子-7319 交付日期是十二月十号', 1100)
    await insertMessage('m2', companyId, userId, 's2', 'assistant', '橙子项目的负责人是小何', 1200)
    await insertMessage('m3', companyId, userId, 's3', 'user', '橙子-7319 的旧会话已经删除', 1300)
    await insertMessage('m4', companyId, userId, 's1', 'user', '橙子-7319 进度消息不应被召回', 1400, '{"progress":1}')
    await insertMessage('m5', 'c2', userId, 's5', 'user', '橙子-7319 属于其他公司', 1500)

    const index = await client.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_eab_chat_messages_text_trgm'`,
      [schema],
    ) as { rows: Array<{ indexname: string }> }
    expect(index.rows[0]?.indexname).toBe('idx_eab_chat_messages_text_trgm')

    const scoped = await searchPostgresChatMemory(client as never, {
      companyId,
      userId,
      sessionId: 's1',
      terms: ['橙子-7319', '交付日期'],
      limit: 10,
    })
    expect(scoped.map((row) => row.messageId)).toEqual(['m1'])

    const crossSession = await searchPostgresChatMemory(client as never, {
      companyId,
      userId,
      crossSession: true,
      terms: ['橙子-7319', '负责人'],
      limit: 10,
    })
    expect(crossSession.map((row) => row.messageId).sort()).toEqual(['m1', 'm2'])
  })

  it('两字词也能命中，SQL 参数不会把 LIKE 通配符当成用户输入', async () => {
    await insertSession('s4', 'c1', 'u1', null)
    await insertMessage('m6', 'c1', 'u1', 's4', 'user', '负责人是小何，进度 50%', 1600)
    const hits = await searchPostgresChatMemory(client as never, {
      companyId: 'c1',
      userId: 'u1',
      crossSession: true,
      terms: ['50%'],
      limit: 10,
    })
    expect(hits.map((row) => row.messageId)).toEqual(['m6'])
  })

  it('构造器在无当前会话且未允许跨会话时返回 null', () => {
    expect(buildPgChatMemoryQuery({ companyId: 'c1', userId: 'u1', terms: ['橙子'] })).toBeNull()
  })
})
