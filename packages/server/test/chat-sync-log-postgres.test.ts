import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { PostgresChatStore } from '../src/backends/postgres-chat-store.js'
import { PostgresChatSyncLog } from '../src/backends/postgres-chat-sync.js'

/**
 * §214 PG 侧增量日志。语义与 SQLite 那份逐条对齐：触发器写入、只回 id、按用户裁到
 * SYNC_KEEP 条、断档就 reset。这里用真实 PG（未配置 EAB_TEST_POSTGRES_URL 时跳过）。
 */
const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('PostgresChatSyncLog（真实 PG）', () => {
  let pool: {
    query: (text: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }>
    end: () => Promise<void>
  }
  let store: PostgresChatStore
  let log: PostgresChatSyncLog
  const companyId = `pg-sync-${randomUUID()}`
  const userId = `u-${randomUUID()}`
  const sessionId = `s-${randomUUID()}`

  const base = () => ({
    id: sessionId,
    companyId,
    userId,
    title: 'PG 增量',
    createdAt: 100,
    updatedAt: 100,
  })
  const message = (id: string, text = 'hi') => ({
    id,
    companyId,
    sessionId,
    userId,
    role: 'user' as const,
    text,
    createdAt: 101,
  })
  const sync = (since: number | null, limit?: number) =>
    log.read({ companyId, userId, since, limit })

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => typeof pool
    }
    pool = new pg.Pool({ connectionString: url, max: 4 })
    store = new PostgresChatStore(pool as never)
    log = new PostgresChatSyncLog(pool as never)
    await store.init()
    await log.init()
  })

  afterAll(async () => {
    if (!pool) return
    await pool.query('DELETE FROM eab_chat_sync_log WHERE company_id = $1', [companyId])
    await pool.query('DELETE FROM eab_chat_messages WHERE company_id = $1', [companyId])
    await pool.query('DELETE FROM eab_chat_sessions WHERE company_id = $1', [companyId])
    await pool.end()
  })

  it('空库只要基线：游标是 0，没有变更', async () => {
    const result = await sync(null)
    expect(result).toEqual({ cursor: 0, reset: false, hasMore: false, sessions: [], messages: [] })
  })

  it('会话和消息各记一条，读出来只有 id', async () => {
    await store.upsertSession(base() as never)
    await store.createMessage(message(`m-${randomUUID()}`) as never)
    const baseline = await sync(null)
    expect(baseline.cursor).toBe(2)

    const all = await sync(0)
    expect(all.sessions).toEqual([sessionId])
    expect(all.messages).toEqual([sessionId])
    expect(all.cursor).toBe(2)
    expect(all.reset).toBe(false)
  })

  it('改名算列表变更；只写 last_read_at 不算', async () => {
    let since = (await sync(null)).cursor
    await store.updateSession(sessionId, { title: '改过的标题', updatedAt: 200 })
    expect((await sync(since)).sessions).toEqual([sessionId])

    since = (await sync(null)).cursor
    await store.updateSession(sessionId, { lastReadAt: 300 })
    const next = await sync(since)
    expect(next.sessions).toEqual([])
    expect(next.messages).toEqual([])
  })

  it('正文改了算消息变更；删掉的消息也算（墓碑）', async () => {
    const id = `m-${randomUUID()}`
    await store.createMessage(message(id) as never)
    let since = (await sync(null)).cursor
    await store.updateMessage(id, sessionId, { text: '改过了' })
    expect((await sync(since)).messages).toEqual([sessionId])

    since = (await sync(null)).cursor
    await store.deleteMessage(id, sessionId)
    expect((await sync(since)).messages).toEqual([sessionId])
  })

  it('硬删会话也算列表变更', async () => {
    const temp = `s-${randomUUID()}`
    await store.upsertSession({ ...base(), id: temp } as never)
    const since = (await sync(null)).cursor
    await store.hardDeleteSession(temp)
    expect((await sync(since)).sessions).toEqual([temp])
  })

  it('一页装不下给 hasMore，带 cursor 再问就接上', async () => {
    const session = `s-${randomUUID()}`
    await store.upsertSession({ ...base(), id: session } as never)
    for (let i = 0; i < 3; i += 1) {
      await store.createMessage({ ...message(`m-${randomUUID()}`), sessionId: session } as never)
    }
    const start = (await sync(null)).cursor
    const first = await sync(start, 2)
    expect(first.hasMore).toBe(true)
    const second = await sync(first.cursor, 2)
    expect(second.hasMore).toBe(false)
    expect(second.cursor).toBeGreaterThan(first.cursor)
  })

  it('游标超前（跨库/跨日志）要求整份重来', async () => {
    const next = await sync(9_999_999)
    expect(next.reset).toBe(true)
    expect(next.sessions).toEqual([])
  })

  it('别人的日志不进我的游标', async () => {
    const otherUser = `u-${randomUUID()}`
    const otherSession = `s-${randomUUID()}`
    await store.upsertSession({
      ...base(),
      id: otherSession,
      userId: otherUser,
    } as never)
    const mine = await sync(0)
    expect(mine.sessions).not.toContain(otherSession)
  })
})