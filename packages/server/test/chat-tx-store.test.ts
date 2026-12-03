import { describe, expect, it } from 'vitest'
import { migrate, openDatabase, withTransaction } from '@eab/storage'
import { SqliteChatStore } from '../src/backends/sqlite-chat-store.js'

function memoryDb() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  db.prepare(
    `INSERT INTO chat_sessions
       (id, company_id, user_id, title, created_at, updated_at, last_message_at, space_kind, space_id, active_task_id)
     VALUES ('s1', 'c1', 'u1', '旧标题', 1000, 1000, 2000, 'local', 'p1', 't1'),
            ('s2', 'c1', 'u2', '别人的会话', 1000, 1000, 2000, 'local', 'p1', NULL),
            ('old', 'c1', 'u1', '很旧的会话', 100, 100, 900, 'cloud', NULL, NULL)`,
  ).run()
  db.prepare(
    `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, meta_json, created_at)
     VALUES ('m1', 'c1', 's1', 'u1', 'user', '问题', NULL, 1000),
            ('m2', 'c1', 's1', 'u1', 'assistant', '回答', '{"k":"v"}', 2000),
            ('m3', 'c1', 'old', 'u1', 'user', '旧消息', NULL, 500)`,
  ).run()
  return db
}

describe('ChatStore SQLite 同步事务适配', () => {
  it('按公司/用户/活跃状态收窄会话更新，并返回真实变更行数', () => {
    const db = memoryDb()
    const store = new SqliteChatStore(db)
    expect(
      store.txUpdateSession('s1', { title: '新标题', updatedAt: 3000 }, { companyId: 'c1', userId: 'u2' }),
    ).toBe(0)
    expect(
      store.txUpdateSession('s1', { title: '新标题', updatedAt: 3000 }, { companyId: 'c1', userId: 'u1', requireActive: true }),
    ).toBe(1)
    const row = db.prepare("SELECT title, updated_at FROM chat_sessions WHERE id = 's1'").get()
    expect(row).toMatchObject({ title: '新标题', updated_at: 3000 })

    store.txUpdateSession('s1', { deletedAt: 4000, updatedAt: 4000 }, { companyId: 'c1', requireActive: true })
    expect(
      store.txUpdateSession('s1', { title: '再次改名' }, { companyId: 'c1', requireActive: true }),
    ).toBe(0)
    db.close()
  })

  it('消息写入、meta 补丁与会话级清空保持在调用方事务内', () => {
    const db = memoryDb()
    const store = new SqliteChatStore(db)
    withTransaction(db, () => {
      store.txCreateMessage({
        id: 'm4',
        companyId: 'c1',
        sessionId: 's1',
        userId: 'u1',
        role: 'assistant',
        text: '进度卡',
        modelId: null,
        modelName: null,
        metaJson: '{"progress":1}',
        createdAt: 3000,
      })
    })
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE id = 'm4'").get()).toMatchObject({ n: 1 })

    expect(store.txUpdateMessage('m2', 's1', { metaJson: '{"k":"p"}' })).toBe(1)
    expect(store.txUpdateMessage('m2', 'other', { metaJson: '{"k":"p"}' })).toBe(0)
    expect(db.prepare("SELECT meta_json FROM chat_messages WHERE id = 'm2'").get()).toMatchObject({
      meta_json: '{"k":"p"}',
    })

    expect(store.txDeleteMessagesBySession('s1')).toBe(3)
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = 's1'").get()).toMatchObject({ n: 0 })
    db.close()
  })

  it('按空间软删会话、设置活动任务、清理过期会话', () => {
    const db = memoryDb()
    const store = new SqliteChatStore(db)
    expect(store.txSoftDeleteSessionsBySpace('c1', 'u1', 'local', 'p1', 4000, 4000)).toBe(1)
    expect(store.txSoftDeleteSessionsBySpace('c1', 'u1', 'local', 'p1', 4000, 4000)).toBe(0)

    expect(store.txSetActiveTask('s1', 'c1', 'u1', 't2', 5000, false)).toBe(1)
    expect(store.txSetActiveTask('s1', 'c1', 'u1', 't3', 5000, true)).toBe(0)
    expect(db.prepare("SELECT active_task_id FROM chat_sessions WHERE id = 's1'").get()).toMatchObject({
      active_task_id: 't2',
    })

    expect(store.txDeleteSessionsAndMessagesBefore(1000)).toEqual({ messages: 1, sessions: 1 })
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_sessions WHERE id = 'old'").get()).toMatchObject({ n: 0 })
    db.close()
  })
})
