import { describe, expect, it } from 'vitest'
import { migrate, openDatabase, withTransaction } from '@eab/storage'
import type { ChatStore } from '../src/chat/chat-store.js'
import { ChatIntentFlusher } from '../src/chat/chat-intent-flusher.js'
import { ChatTxOutbox, enqueueChatWriteIntent } from '../src/chat/chat-tx-outbox.js'
import { SqliteChatStore } from '../src/backends/sqlite-chat-store.js'

function memoryDb() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  return db
}

function disableMirrorTriggers(db: ReturnType<typeof memoryDb>) {
  for (const name of [
    'trg_chat_sessions_outbox_insert',
    'trg_chat_sessions_outbox_update',
    'trg_chat_sessions_outbox_delete',
    'trg_chat_messages_outbox_insert',
    'trg_chat_messages_outbox_update',
    'trg_chat_messages_outbox_delete',
    'trg_chat_messages_last_assistant',
  ]) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`)
  }
}

function seedSession(db: ReturnType<typeof memoryDb>, id = 's1') {
  db.prepare(
    `INSERT INTO chat_sessions
       (id, company_id, user_id, title, created_at, updated_at, last_message_at, space_kind, space_id, active_task_id)
     VALUES (?, 'c1', 'u1', '旧标题', 1000, 1000, 2000, 'local', 'p1', 't1')`,
  ).run(id)
}

function pending(db: ReturnType<typeof memoryDb>): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM chat_write_intents').get() as { n: number }).n)
}

describe('P4c-2 chat write outbox', () => {
  it('事务回滚时业务写与 intent 一起消失', () => {
    const db = memoryDb()
    seedSession(db)
    const outbox = new ChatTxOutbox(db)
    expect(() =>
      withTransaction(db, () => {
        outbox.txUpdateSession('s1', { title: '回滚标题', updatedAt: 3000 })
        expect(pending(db)).toBe(1)
        throw new Error('force rollback')
      }),
    ).toThrow('force rollback')
    expect(pending(db)).toBe(0)
    expect(db.prepare("SELECT title FROM chat_sessions WHERE id = 's1'").get()).toMatchObject({
      title: '旧标题',
    })
    db.close()
  })

  it('提交后按顺序追平会话与消息，成功后清空 intent', async () => {
    const source = memoryDb()
    const target = memoryDb()
    disableMirrorTriggers(target)
    seedSession(source)
    const outbox = new ChatTxOutbox(source)
    withTransaction(source, () => {
      outbox.txUpdateSession('s1', { title: '任务联动标题', activeTaskId: 't2', updatedAt: 3000 })
      outbox.txCreateMessage({
        id: 'm1',
        companyId: 'c1',
        sessionId: 's1',
        userId: 'u1',
        role: 'assistant',
        text: '追平消息',
        metaJson: '{"k":"v"}',
        createdAt: 3000,
      })
    })
    expect(pending(source)).toBe(3)

    const targetStore = new SqliteChatStore(target)
    const flusher = new ChatIntentFlusher(source, targetStore)
    await flusher.flushOnce()
    expect(pending(source)).toBe(0)
    expect(await targetStore.getSession('s1')).toMatchObject({
      title: '任务联动标题',
      activeTaskId: 't2',
    })
    expect(await targetStore.getMessage('m1')).toMatchObject({ text: '追平消息', metaJson: '{"k":"v"}' })
    source.close()
    target.close()
  })

  it('失败 intent 退避重试，不重复消费成功项', async () => {
    const db = memoryDb()
    seedSession(db)
    enqueueChatWriteIntent(db, {
      kind: 'upsertSession',
      record: {
        id: 's1',
        companyId: 'c1',
        userId: 'u1',
        title: '失败一次',
        createdAt: 1000,
        updatedAt: 3000,
      },
    }, 'c1', 1000)
    let fail = true
    const applied: string[] = []
    const store = {
      upsertSession: async (record: { id: string }) => {
        if (fail) throw new Error('PG 暂时不可用')
        applied.push(record.id)
      },
    } as unknown as ChatStore
    const flusher = new ChatIntentFlusher(db, store)
    await flusher.flushOnce(1000)
    expect(pending(db)).toBe(1)
    expect(applied).toEqual([])
    const row = db.prepare('SELECT attempts, next_attempt_at, last_error FROM chat_write_intents').get() as {
      attempts: number
      next_attempt_at: number
      last_error: string
    }
    expect(row.attempts).toBe(1)
    expect(row.next_attempt_at).toBeGreaterThan(1000)
    expect(row.last_error).toContain('PG 暂时不可用')

    fail = false
    await flusher.flushOnce(row.next_attempt_at)
    expect(pending(db)).toBe(0)
    expect(applied).toEqual(['s1'])
    db.close()
  })
})
