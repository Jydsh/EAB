import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { getActiveChatThread, setActiveChatThread } from '../src/channel/channel-thread.js'

const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function testDb(): Db {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  dbs.push(db)
  return db
}

function addSession(db: Db, id: string, userId: string, deletedAt: number | null = null): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at, deleted_at)
     VALUES (?, 'c1', ?, ?, ?, ?, ?)`,
  ).run(id, userId, `会话 ${id}`, now, now, deletedAt)
}

describe('多端同步：当前对话指针', () => {
  it('网页发消息后写入指针，IM 能读到同一条会话', () => {
    const db = testDb()
    addSession(db, 'chat_a', 'u1')
    expect(setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_a', provider: 'web' })).toBe(true)
    expect(getActiveChatThread(db, { companyId: 'c1', userId: 'u1' })?.sessionId).toBe('chat_a')
    expect(getActiveChatThread(db, { companyId: 'c1', userId: 'u2' })).toBeNull()
  })

  it('指针只记最新一条：切会话后再从 IM 续，续到新的那条', () => {
    const db = testDb()
    addSession(db, 'chat_a', 'u1')
    addSession(db, 'chat_b', 'u1')
    setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_a', provider: 'web' })
    setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_b', provider: 'web', now: Date.now() + 1000 })
    const active = getActiveChatThread(db, { companyId: 'c1', userId: 'u1' })
    expect(active?.sessionId).toBe('chat_b')
    expect(Number((db.prepare('SELECT COUNT(*) AS c FROM chat_active_threads').get() as { c: number }).c)).toBe(1)
  })

  it('会话被删或不属于本人时，指针失效，不把 IM 拉进别人的会话', () => {
    const db = testDb()
    addSession(db, 'chat_a', 'u1', Date.now())
    expect(setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_a', provider: 'web' })).toBe(false)

    addSession(db, 'chat_b', 'u2')
    expect(setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_b', provider: 'web' })).toBe(false)

    addSession(db, 'chat_c', 'u1')
    setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_c', provider: 'dingtalk' })
    db.prepare('UPDATE chat_sessions SET deleted_at = ? WHERE id = ?').run(Date.now(), 'chat_c')
    expect(getActiveChatThread(db, { companyId: 'c1', userId: 'u1' })).toBeNull()
  })

  it('渠道先把指针写成自己，之后网页切走会覆盖它', () => {
    const db = testDb()
    addSession(db, 'chat_im', 'u1')
    addSession(db, 'chat_web', 'u1')
    setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_im', provider: 'dingtalk' })
    expect(getActiveChatThread(db, { companyId: 'c1', userId: 'u1' })?.provider).toBe('dingtalk')
    setActiveChatThread(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_web', provider: 'web' })
    const active = getActiveChatThread(db, { companyId: 'c1', userId: 'u1' })
    expect(active?.sessionId).toBe('chat_web')
    expect(active?.provider).toBe('web')
  })
})
