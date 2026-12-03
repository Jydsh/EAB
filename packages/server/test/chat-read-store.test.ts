import { describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import { createChatReader } from '../src/backends/chat-read.js'
import { SqliteChatStore } from '../src/backends/sqlite-chat-store.js'
import type { PostgresChatMirror } from '../src/backends/postgres-chat.js'
import type { PostgresChatStore } from '../src/backends/postgres-chat-store.js'

function memoryDb() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  db.prepare(
    `INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at, last_message_at)
     VALUES ('s1', 'c1', 'u1', '有消息会话', 1000, 1000, 2000),
            ('s2', 'c1', 'u1', '空会话', 1000, 1000, NULL),
            ('s3', 'c1', 'u1', '只有助手消息', 1000, 1000, 3000),
            ('s4', 'c1', 'u1', '已删除会话', 1000, 1000, 3000)`,
  ).run()
  db.prepare("UPDATE chat_sessions SET deleted_at = 2000 WHERE id = 's4'").run()
  db.prepare(
    `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, meta_json, created_at)
     VALUES ('m1', 'c1', 's1', 'u1', 'user', '问题', '{"channel":"web"}', 1000),
            ('m2', 'c1', 's1', 'u1', 'assistant', '回答', '{"status":"done"}', 2000),
            ('m3', 'c1', 's3', 'u1', 'assistant', '没有提问的回答', NULL, 3000),
            ('m4', 'c1', 's4', 'u1', 'user', '已删除会话的问题', NULL, 1000)`,
  ).run()
  return db
}

describe('ChatStore 会话列表读取', () => {
  it('隐藏空会话与只有助手消息的会话，未读由最后一条助手消息计算', async () => {
    const db = memoryDb()
    const store = new SqliteChatStore(db)
    const rows = await store.listSessions({ companyId: 'c1', userId: 'u1', limit: 50 })
    expect(rows.map((row) => row.id)).toEqual(['s1'])
    expect(rows[0]).toMatchObject({ title: '有消息会话', unread: 1 })

    db.prepare("UPDATE chat_sessions SET last_read_at = 2500 WHERE id = 's1'").run()
    const readRows = await store.listSessions({ companyId: 'c1', userId: 'u1', limit: 50 })
    expect(readRows[0]?.unread).toBe(0)
    db.close()
  })

  it('PG 读源优先返回正式表，消息历史也来自正式表', async () => {
    const db = memoryDb()
    const mirror = {
      pendingCount: () => 0,
      pendingMessageCount: () => 0,
      listSessions: async () => [],
    } as unknown as PostgresChatMirror
    const primary = {
      listSessions: async () => [
        {
          id: 's1',
          title: 'PG 正式表会话',
          source: 'web',
          space_kind: 'cloud',
          space_id: null,
          project_mode: 'chat',
          environment: 'none',
          device_id: null,
          created_at: '1000',
          updated_at: '1000',
          last_message_at: '2000',
          last_read_at: null,
          pinned_at: null,
          unread: true,
        },
      ],
      getSession: async () => ({
        id: 's1',
        companyId: 'c1',
        userId: 'u1',
        title: 'PG 正式表会话',
        createdAt: 1000,
        updatedAt: 1000,
        referencesJson: '[]',
      }),
      getMessage: async () => ({
        id: 'm1',
        companyId: 'c1',
        sessionId: 's1',
        userId: 'u1',
        role: 'user',
        text: 'PG 问题',
        createdAt: 1000,
      }),
      listMessagesPage: async () => [
        {
          id: 'm1',
          companyId: 'c1',
          sessionId: 's1',
          userId: 'u1',
          role: 'user',
          text: 'PG 问题',
          metaJson: '{"channel":"web"}',
          createdAt: 1000,
        },
      ],
    } as unknown as PostgresChatStore

    const reader = createChatReader(db, 'postgres', mirror, primary)
    const page = await reader.list({ companyId: 'c1', userId: 'u1', limit: 50 })
    expect(page.source).toBe('postgres')
    expect(page.sessions[0]?.title).toBe('PG 正式表会话')

    const session = await reader.getSession('s1', 'c1')
    expect(session.source).toBe('postgres')
    expect(session.value?.title).toBe('PG 正式表会话')

    const message = await reader.getMessage('m1', 'c1')
    expect(message.source).toBe('postgres')
    expect(message.value?.text).toBe('PG 问题')

    const pageMessages = await reader.listMessagesPage({
      companyId: 'c1',
      sessionId: 's1',
      limit: 50,
    })
    expect(pageMessages.source).toBe('postgres')
    expect(pageMessages.value[0]?.text).toBe('PG 问题')
    db.close()
  })

  it('正式表读取失败或消息未追平时回退 SQLite', async () => {
    const db = memoryDb()
    const failingPrimary = {
      listSessions: async () => {
        throw new Error('pg down')
      },
      getSession: async () => {
        throw new Error('pg down')
      },
      getMessage: async () => {
        throw new Error('pg down')
      },
      listMessagesPage: async () => {
        throw new Error('pg down')
      },
    } as unknown as PostgresChatStore
    const mirror = {
      pendingCount: () => 0,
      pendingMessageCount: () => 0,
      listSessions: async () => [],
    } as unknown as PostgresChatMirror

    const reader = createChatReader(db, 'postgres', mirror, failingPrimary)
    const page = await reader.list({ companyId: 'c1', userId: 'u1', limit: 50 })
    expect(page.source).toBe('sqlite')
    expect(page.sessions[0]?.title).toBe('有消息会话')
    expect(page.fallbackReason).toContain('PG 会话读取失败')

    const messages = await reader.listMessagesPage({
      companyId: 'c1',
      sessionId: 's1',
      limit: 50,
    })
    expect(messages.source).toBe('sqlite')
    expect(messages.value.map((row) => row.id)).toEqual(['m2', 'm1'])
    expect(messages.fallbackReason).toContain('PG 消息历史读取失败')

    const pendingMirror = {
      ...mirror,
      pendingMessageCount: () => 2,
    } as unknown as PostgresChatMirror
    const pendingReader = createChatReader(db, 'postgres', pendingMirror, failingPrimary)
    const pendingMessages = await pendingReader.listMessagesPage({
      companyId: 'c1',
      sessionId: 's1',
      limit: 50,
    })
    expect(pendingMessages.source).toBe('sqlite')
    expect(pendingMessages.fallbackReason).toContain('还有 2 条待同步')

    const mirrorOnlyReader = createChatReader(db, 'postgres', mirror)
    const mirrorOnlySession = await mirrorOnlyReader.getSession('s1', 'c1')
    expect(mirrorOnlySession.source).toBe('sqlite')
    expect(mirrorOnlySession.value?.title).toBe('有消息会话')
    expect(mirrorOnlySession.fallbackReason).toContain('正式表未接入')
    db.close()
  })
})
