import { describe, expect, it } from 'vitest'
import { EC } from '@eab/domain'
import { migrate, openDatabase } from '@eab/storage'
import type {
  ChatMessagePageQuery,
  ChatMessagePatch,
  ChatMessageRecord,
  ChatSessionListQuery,
  ChatSessionListRow,
  ChatSessionPatch,
  ChatSessionRecord,
} from '../src/chat/chat-store.js'
import type { PostgresChatStore } from '../src/backends/postgres-chat-store.js'
import { SqliteChatStore } from '../src/backends/sqlite-chat-store.js'
import { DualChatStore } from '../src/chat/chat-dual-store.js'
import { ChatIntentFlusher } from '../src/chat/chat-intent-flusher.js'

class FakePostgresStore {
  sessions = new Map<string, ChatSessionRecord>()
  messages = new Map<string, ChatMessageRecord>()
  fail = false
  calls: string[] = []

  private maybeFail(call: string): void {
    this.calls.push(call)
    if (this.fail) throw new Error(`PG failed: ${call}`)
  }

  async upsertSession(record: ChatSessionRecord): Promise<void> {
    this.maybeFail('upsertSession')
    this.sessions.set(record.id, record)
  }

  async updateSession(id: string, patch: ChatSessionPatch): Promise<void> {
    this.maybeFail('updateSession')
    const current = this.sessions.get(id)
    if (current) this.sessions.set(id, { ...current, ...patch })
  }

  async softDeleteSession(id: string, deletedAt: number, updatedAt: number): Promise<void> {
    this.maybeFail('softDeleteSession')
    const current = this.sessions.get(id)
    if (current) this.sessions.set(id, { ...current, deletedAt, updatedAt })
  }

  async hardDeleteSession(id: string): Promise<void> {
    this.maybeFail('hardDeleteSession')
    this.sessions.delete(id)
    for (const [messageId, message] of this.messages) {
      if (message.sessionId === id) this.messages.delete(messageId)
    }
  }

  async getSession(id: string): Promise<ChatSessionRecord | null> {
    return this.sessions.get(id) ?? null
  }

  async upsertMessage(record: ChatMessageRecord): Promise<void> {
    this.maybeFail('upsertMessage')
    this.messages.set(record.id, record)
  }

  async updateMessage(id: string, _sessionId: string, patch: ChatMessagePatch): Promise<void> {
    this.maybeFail('updateMessage')
    const current = this.messages.get(id)
    if (current) this.messages.set(id, { ...current, ...patch })
  }

  async deleteMessage(id: string): Promise<void> {
    this.maybeFail('deleteMessage')
    this.messages.delete(id)
  }

  async deleteMessagesBySession(sessionId: string): Promise<void> {
    this.maybeFail('deleteMessagesBySession')
    for (const [id, message] of this.messages) {
      if (message.sessionId === sessionId) this.messages.delete(id)
    }
  }

  async countMessages(sessionId: string): Promise<number> {
    return [...this.messages.values()].filter((message) => message.sessionId === sessionId).length
  }

  async listMessagesPage(_query: ChatMessagePageQuery): Promise<ChatMessageRecord[]> {
    return []
  }

  async listSessions(_query: ChatSessionListQuery): Promise<ChatSessionListRow[]> {
    return []
  }

  async getMessage(id: string): Promise<ChatMessageRecord | null> {
    return this.messages.get(id) ?? null
  }
}

function memoryDb() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  return db
}

function seedSession(db: ReturnType<typeof memoryDb>) {
  db.prepare(
    `INSERT INTO chat_sessions
       (id, company_id, user_id, title, created_at, updated_at, last_message_at, space_kind, space_id, active_task_id)
     VALUES ('s1', 'c1', 'u1', '旧标题', 1000, 1000, 2000, 'local', 'p1', 't1')`,
  ).run()
}

function pending(db: ReturnType<typeof memoryDb>): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM chat_write_intents').get() as { n: number }).n)
}

describe('P4c-2c dual chat store', () => {
  it('先写 SQLite 再写 PG，并留下可追平快照', async () => {
    const db = memoryDb()
    seedSession(db)
    const sqlite = new SqliteChatStore(db)
    const pg = new FakePostgresStore()
    const dual = new DualChatStore(db, sqlite, pg as unknown as PostgresChatStore)
    await dual.updateSession('s1', { title: '双写标题', activeTaskId: 't2' })
    expect(await sqlite.getSession('s1')).toMatchObject({ title: '双写标题', activeTaskId: 't2' })
    expect(pg.sessions.get('s1')).toMatchObject({ title: '双写标题', activeTaskId: 't2' })
    expect(pending(db)).toBe(1)

    const flusher = new ChatIntentFlusher(db, pg as unknown as PostgresChatStore)
    await flusher.flushOnce()
    expect(pending(db)).toBe(0)
    expect(pg.sessions.get('s1')).toMatchObject({ title: '双写标题', activeTaskId: 't2' })
    db.close()
  })

  it('PG 当场失败时 SQLite 仍成功，后台 flusher 继续追平', async () => {
    const db = memoryDb()
    seedSession(db)
    const sqlite = new SqliteChatStore(db)
    const pg = new FakePostgresStore()
    pg.fail = true
    const dual = new DualChatStore(db, sqlite, pg as unknown as PostgresChatStore)
    await dual.createMessage({
      id: 'm1',
      companyId: 'c1',
      sessionId: 's1',
      userId: 'u1',
      role: 'assistant',
      text: '先落 SQLite',
      createdAt: 3000,
    })
    expect(await sqlite.getMessage('m1')).toMatchObject({ text: '先落 SQLite' })
    expect(pg.messages.has('m1')).toBe(false)
    expect(pending(db)).toBe(2)

    pg.fail = false
    const flusher = new ChatIntentFlusher(db, pg as unknown as PostgresChatStore)
    await flusher.flushOnce()
    expect(pending(db)).toBe(0)
    expect(pg.sessions.has('s1')).toBe(true)
    expect(pg.messages.get('m1')).toMatchObject({ text: '先落 SQLite' })
    db.close()
  })

  it('删除消息也走 intent，PG 恢复后不会残留', async () => {
    const db = memoryDb()
    seedSession(db)
    const sqlite = new SqliteChatStore(db)
    await sqlite.createMessage({
      id: 'm1',
      companyId: 'c1',
      sessionId: 's1',
      userId: 'u1',
      role: 'assistant',
      text: '待删除',
      createdAt: 3000,
    })
    const pg = new FakePostgresStore()
    pg.messages.set('m1', {
      id: 'm1',
      companyId: 'c1',
      sessionId: 's1',
      userId: 'u1',
      role: 'assistant',
      text: '待删除',
      createdAt: 3000,
    })
    pg.fail = true
    const dual = new DualChatStore(db, sqlite, pg as unknown as PostgresChatStore)
    await dual.deleteMessage('m1', 's1')
    expect(await sqlite.getMessage('m1')).toBeNull()
    expect(pg.messages.has('m1')).toBe(true)
    expect(pending(db)).toBe(1)

    pg.fail = false
    const flusher = new ChatIntentFlusher(db, pg as unknown as PostgresChatStore)
    await flusher.flushOnce()
    expect(pending(db)).toBe(0)
    expect(pg.messages.has('m1')).toBe(false)
    db.close()
  })

  it('严格模式：PG 探测失败时请求失败，且不写 SQLite', async () => {
    const db = memoryDb()
    const sqlite = new SqliteChatStore(db)
    const pg = new FakePostgresStore()
    const dual = new DualChatStore(db, sqlite, pg as unknown as PostgresChatStore, {
      strict: true,
      probe: async () => {
        throw new Error('PG 连接拒绝')
      },
    })
    await expect(
      dual.upsertSession({
        id: 's-new',
        companyId: 'c1',
        userId: 'u1',
        title: '不该落库',
        createdAt: 1000,
        updatedAt: 1000,
        lastMessageAt: null,
        deletedAt: null,
        source: 'web',
        externalId: null,
        spaceKind: 'local',
        spaceId: 'p1',
        openConversationId: null,
        modelId: null,
        reasoningEffort: null,
        lastReadAt: null,
        lastAssistantAt: null,
        referencesJson: '[]',
        projectMode: 'chat',
        terminalApprovalMode: 'smart',
        activeTaskId: null,
        pinnedAt: null,
        environment: 'none',
        deviceId: null,
      }),
    ).rejects.toMatchObject({ code: EC.UPSTREAM })
    expect(await sqlite.getSession('s-new')).toBeNull()
    expect(pending(db)).toBe(0)
    db.close()
  })

  it('严格模式：PG 写入失败时请求失败，但 SQLite 与待追平记录保留', async () => {
    const db = memoryDb()
    seedSession(db)
    const sqlite = new SqliteChatStore(db)
    const pg = new FakePostgresStore()
    pg.fail = true
    const dual = new DualChatStore(db, sqlite, pg as unknown as PostgresChatStore, {
      strict: true,
      probe: async () => undefined,
    })
    await expect(dual.updateSession('s1', { title: '严格失败标题' })).rejects.toMatchObject({
      code: EC.UPSTREAM,
    })
    expect(await sqlite.getSession('s1')).toMatchObject({ title: '严格失败标题' })
    expect(pg.sessions.has('s1')).toBe(false)
    expect(pending(db)).toBe(1)

    pg.fail = false
    const flusher = new ChatIntentFlusher(db, pg as unknown as PostgresChatStore)
    await flusher.flushOnce()
    expect(pending(db)).toBe(0)
    expect(pg.sessions.get('s1')).toMatchObject({ title: '严格失败标题' })
    db.close()
  })
})
