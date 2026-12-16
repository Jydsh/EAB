import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { readChatSync } from '../src/chat-sync-log.js'

/**
 * §206 M3 增量通道：日志表由触发器写入，这里验的是"写什么都会记一行、读的时候给的是 id"。
 * 日志是硬删除世界里的墓碑：删掉的消息查不到内容，但"这个会话的正文变了"这件事还在。
 */

const open: Db[] = []

afterEach(() => {
  for (const db of open.splice(0)) db.close()
})

function fixture() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  open.push(db)
  const now = 1700000000000
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'sync-log', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, parent_id, name, path, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', null, '研发部', '/d1', now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, email, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/d1', '李鹏', 'u1@example.com', 'active', now, now)
  const insertSession = (id: string, title = '会话') => db
    .prepare(
      `INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at, last_message_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, 'c1', 'u1', title, now, now, now)
  const insertMessage = (id: string, sid: string, text = 'hi') => db
    .prepare(
      `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, 'c1', sid, 'u1', 'user', text, now)
  const sync = (since: number | null, limit?: number) =>
    readChatSync(db, { companyId: 'c1', userId: 'u1', since, limit })
  return { db, insertSession, insertMessage, sync }
}

describe('§206 增量通道', () => {
  it('空库：只要基线就是一个 0', () => {
    const { sync } = fixture()
    expect(sync(null)).toEqual({ cursor: 0, reset: false, hasMore: false, sessions: [], messages: [] })
  })

  it('会话和消息写进来各记一条，读出来只有 id', () => {
    const { insertSession, insertMessage, sync } = fixture()
    insertSession('s1')
    insertMessage('m1', 's1')
    const base = sync(null)
    expect(base.cursor).toBe(2)

    const all = sync(0)
    expect(all.sessions).toEqual(['s1'])
    expect(all.messages).toEqual(['s1'])
    expect(all.cursor).toBe(2)
    expect(all.reset).toBe(false)
  })

  it('消息改一次也算正文变了；同一会话只回一次', () => {
    const { db, insertSession, insertMessage, sync } = fixture()
    insertSession('s1')
    insertMessage('m1', 's1')
    const since = sync(null).cursor
    db.prepare('UPDATE chat_messages SET text = ? WHERE id = ?').run('改过的', 'm1')
    db.prepare('UPDATE chat_messages SET text = ? WHERE id = ?').run('又改一次', 'm1')
    const next = sync(since)
    expect(next.messages).toEqual(['s1'])
    expect(next.sessions).toEqual([])
  })

  it('删掉的消息：内容查不到了，但"这个会话的正文变了"还在', () => {
    const { db, insertSession, insertMessage, sync } = fixture()
    insertSession('s1')
    insertMessage('m1', 's1')
    const since = sync(null).cursor
    db.prepare('DELETE FROM chat_messages WHERE id = ?').run('m1')
    expect(sync(since).messages).toEqual(['s1'])
  })

  it('只标记已读不算变更（否则每次开屏都要重拉列表）', () => {
    const { db, insertSession, sync } = fixture()
    insertSession('s1')
    const since = sync(null).cursor
    db.prepare('UPDATE chat_sessions SET last_read_at = ? WHERE id = ?').run(Date.now(), 's1')
    const next = sync(since)
    expect(next.sessions).toEqual([])
    expect(next.messages).toEqual([])
  })

  it('改名 / 置顶 / 归档 / 软删都算列表变更', () => {
    const { db, insertSession, sync } = fixture()
    insertSession('s1')
    let since = sync(null).cursor
    db.prepare('UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?').run('新标题', Date.now(), 's1')
    expect(sync(since).sessions).toEqual(['s1'])
    since = sync(null).cursor
    db.prepare('UPDATE chat_sessions SET pinned_at = ? WHERE id = ?').run(Date.now(), 's1')
    expect(sync(since).sessions).toEqual(['s1'])
    since = sync(null).cursor
    db.prepare('UPDATE chat_sessions SET archived_at = ? WHERE id = ?').run(Date.now(), 's1')
    expect(sync(since).sessions).toEqual(['s1'])
    since = sync(null).cursor
    db.prepare('UPDATE chat_sessions SET deleted_at = ? WHERE id = ?').run(Date.now(), 's1')
    expect(sync(since).sessions).toEqual(['s1'])
  })

  it('评价变化归到那条消息所属的会话上', () => {
    const { db, insertSession, insertMessage, sync } = fixture()
    insertSession('s1')
    insertMessage('m1', 's1')
    const since = sync(null).cursor
    db.prepare(
      `INSERT INTO chat_message_feedback (id, company_id, message_id, user_id, rating, created_at, updated_at)
       VALUES ('f1', 'c1', 'm1', 'u1', 'up', ?, ?)`,
    ).run(Date.now(), Date.now())
    expect(sync(since).messages).toEqual(['s1'])
  })

  it('游标太旧（那一段被裁掉了）就要求整份重来', () => {
    const { db, insertSession, insertMessage, sync } = fixture()
    insertSession('s1')
    for (let i = 0; i < 4; i += 1) insertMessage('m' + i, 's1')
    // 模拟日志被裁：前 3 条没了，从 0 起问就已经断档
    db.prepare('DELETE FROM chat_sync_log WHERE seq <= 3').run()
    const next = sync(0)
    expect(next.reset).toBe(true)
    expect(next.sessions).toEqual([])
    expect(next.messages).toEqual([])
    // 只差一条（从 3 起问，库里最小是 4）不算断档：seq > 3 的都在
    expect(sync(3).reset).toBe(false)
  })

  it('一页装不下的 hasMore：带上返回的 cursor 再问就接上了', () => {
    const { db, insertSession, insertMessage, sync } = fixture()
    insertSession('s1')
    for (let i = 0; i < 5; i += 1) insertMessage('m' + i, 's1')
    const first = sync(0, 2)
    expect(first.hasMore).toBe(true)
    expect(first.cursor).toBe(2)
    const second = sync(first.cursor, 2)
    expect(second.hasMore).toBe(true)
    const third = sync(second.cursor, 2)
    expect(third.hasMore).toBe(false)
    expect(third.messages).toEqual(['s1'])
    expect(third.cursor).toBe(6)
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_sync_log').get()).toMatchObject({ n: 6 })
  })

  it('别人的日志不进我的游标', () => {
    const { db, insertSession, sync } = fixture()
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, email, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('u2', 'c1', 'd1', '/d1', '别人', 'u2@example.com', 'active', Date.now(), Date.now())
    insertSession('s1')
    db.prepare(
      `INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at)
       VALUES ('s2', 'c1', 'u2', '他的', ?, ?)`,
    ).run(Date.now(), Date.now())
    const mine = sync(0)
    expect(mine.sessions).toEqual(['s1'])
    expect(mine.cursor).toBe(1)
  })
})