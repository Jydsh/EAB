import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { migrate, openDatabase } from '@eab/storage'
import { PostgresChatMirror } from '../src/backends/postgres-chat.js'
import { PostgresChatStore } from '../src/backends/postgres-chat-store.js'
import type { ChatMessageRecord, ChatSessionRecord } from '../src/chat/chat-store.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('PostgresChatStore（真实 PG）', () => {
  let pool: {
    query: (text: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }>
    end: () => Promise<void>
  }
  let store: PostgresChatStore
  const companyId = `pg-chat-primary-${randomUUID()}`
  const sessionId = `s-${randomUUID()}`

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => typeof pool
    }
    pool = new pg.Pool({ connectionString: url, max: 4 })
    store = new PostgresChatStore(pool as never)
    await store.init()
  })

  afterAll(async () => {
    if (!pool) return
    await pool.query('DELETE FROM eab_chat_messages WHERE company_id = $1', [companyId])
    await pool.query('DELETE FROM eab_chat_sessions WHERE company_id = $1', [companyId])
    await pool.query('DELETE FROM eab_chat_messages_mirror WHERE company_id = $1', [companyId])
    await pool.query('DELETE FROM eab_chat_sessions_mirror WHERE company_id = $1', [companyId])
    await pool.end()
  })

  function session(overrides: Partial<ChatSessionRecord> = {}): ChatSessionRecord {
    return {
      id: sessionId,
      companyId,
      userId: 'u-p4b1',
      title: 'P4b-1 PG 正式表',
      createdAt: 100,
      updatedAt: 100,
      projectMode: 'task',
      environment: 'desktop',
      deviceId: 'device-p4b1',
      terminalApprovalMode: 'manual',
      activeTaskId: 'task-1',
      externalId: `ext-${companyId}`,
      ...overrides,
    }
  }

  function message(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
    return {
      id: `m-${randomUUID()}`,
      companyId,
      sessionId,
      userId: 'u-p4b1',
      role: 'user',
      text: '你好',
      createdAt: 101,
      ...overrides,
    }
  }

  it('正式表补齐 SQLite 全字段、唯一约束与触发器', async () => {
    const columns = await pool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'eab_chat_sessions'`,
    )
    const names = (columns.rows as Array<{ column_name: string }>).map((row) => row.column_name)
    for (const expected of [
      'id',
      'company_id',
      'user_id',
      'title',
      'created_at',
      'updated_at',
      'last_message_at',
      'deleted_at',
      'source',
      'external_id',
      'space_kind',
      'space_id',
      'open_conversation_id',
      'model_id',
      'reasoning_effort',
      'last_read_at',
      'last_assistant_at',
      'references_json',
      'project_mode',
      'terminal_approval_mode',
      'active_task_id',
      'pinned_at',
      'environment',
      'device_id',
    ]) {
      expect(names).toContain(expected)
    }

    const triggers = await pool.query(
      `SELECT tgname FROM pg_trigger
        WHERE tgrelid = 'public.eab_chat_messages'::regclass AND NOT tgisinternal`,
    )
    expect((triggers.rows as Array<{ tgname: string }>).map((row) => row.tgname)).toContain(
      'trg_eab_chat_messages_last_assistant',
    )
  })

  it('仓储读写、last_assistant_at、分页与约束行为与 SQLite 对齐', async () => {
    await store.upsertSession(session())
    expect(await store.getSession(sessionId, companyId)).toMatchObject({
      id: sessionId,
      title: 'P4b-1 PG 正式表',
      projectMode: 'task',
      environment: 'desktop',
      deviceId: 'device-p4b1',
      activeTaskId: 'task-1',
      referencesJson: '[]',
    })

    await store.updateSession(sessionId, { modelId: 'model-pg' })
    expect((await store.getSession(sessionId))?.modelId).toBe('model-pg')

    const user = message({ role: 'user', text: '问题', createdAt: 101 })
    const assistant = message({
      role: 'assistant',
      text: '回答',
      createdAt: 201,
      modelId: 'model-pg',
      metaJson: '{"status":"done"}',
    })
    await store.createMessage(user)
    await store.createMessage(assistant)
    expect((await store.getSession(sessionId))?.lastAssistantAt).toBe(201)
    expect(await store.countMessages(sessionId)).toBe(2)
    const listed = await store.listSessions({ companyId, userId: 'u-p4b1', limit: 50 })
    expect(listed.find((row) => row.id === sessionId)).toMatchObject({
      title: 'P4b-1 PG 正式表',
      unread: true,
    })

    const firstPage = await store.listMessagesPage({ companyId, sessionId, limit: 2 })
    expect(firstPage.map((row) => row.id)).toEqual([assistant.id, user.id])
    const secondPage = await store.listMessagesPage({
      companyId,
      sessionId,
      limit: 2,
      before: { id: assistant.id, createdAt: 201 },
    })
    expect(secondPage.map((row) => row.id)).toEqual([user.id])

    await store.updateMessage(assistant.id, sessionId, {
      text: '最终回答',
      metaJson: '{"status":"final"}',
    })
    expect(await store.getMessage(assistant.id, companyId)).toMatchObject({
      text: '最终回答',
      metaJson: '{"status":"final"}',
    })
    expect(await store.getMessage(assistant.id, `${companyId}-other`)).toBeNull()

    const otherId = `s-${randomUUID()}`
    await expect(
      store.upsertSession(
        session({ id: otherId, externalId: `ext-${companyId}` }),
      ),
    ).rejects.toThrow()

    await store.softDeleteSession(sessionId, 500, 500)
    expect((await store.getSession(sessionId))?.deletedAt).toBe(500)
    await store.upsertSession(session({ id: otherId, externalId: `ext-${companyId}` }))
    const otherMessage = message({ sessionId: otherId, text: '待级联删除' })
    await store.createMessage(otherMessage)
    await store.hardDeleteSession(otherId)
    expect(await store.getSession(otherId)).toBeNull()
    expect(await store.getMessage(otherMessage.id)).toBeNull()
    await store.hardDeleteSession(sessionId)
    expect(await store.countMessages(sessionId)).toBe(0)
  })

  it('批量写入与批量删除支撑影子同步', async () => {
    const first = `s-${randomUUID()}`
    const second = `s-${randomUUID()}`
    await store.upsertSessionsBatch([
      session({ id: first, title: '影子一', externalId: null }),
      session({ id: second, title: '影子二', externalId: null }),
    ])
    const firstMessage = message({ sessionId: first, text: '影子消息一' })
    const secondMessage = message({ sessionId: second, text: '影子消息二' })
    await store.upsertMessagesBatch([firstMessage, secondMessage])
    expect(await store.countMessages(first)).toBe(1)
    expect(await store.countMessages(second)).toBe(1)

    // outbox 重放必须幂等，不能因重复 id 打断影子追平。
    await store.upsertMessagesBatch([{ ...firstMessage, text: '影子消息一（更新）' }])
    expect((await store.getMessage(firstMessage.id))?.text).toBe('影子消息一（更新）')

    await store.deleteMessagesByIds([secondMessage.id])
    expect(await store.getMessage(secondMessage.id)).toBeNull()
    await store.deleteSessionsByIds([first, second])
    expect(await store.getSession(first)).toBeNull()
    expect(await store.getSession(second)).toBeNull()
  })

  it('shadow 链路把 SQLite outbox 追平到 PG 正式表', async () => {
    const db = openDatabase({ path: ':memory:' })
    migrate(db)
    db.exec('PRAGMA foreign_keys = OFF')
    const shadowSession = `s-shadow-${randomUUID()}`
    const shadowMessage = `m-shadow-${randomUUID()}`
    db.prepare(
      `INSERT INTO chat_sessions (
         id, company_id, user_id, title, created_at, updated_at, last_message_at,
         references_json, project_mode, environment, device_id
       ) VALUES (?, ?, 'u-shadow', '影子会话', 1000, 1000, 1000, '[]', 'task', 'cloud', 'dev-shadow')`,
    ).run(shadowSession, companyId)
    db.prepare(
      `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, created_at)
       VALUES (?, ?, ?, 'u-shadow', 'user', '影子原始消息', 1000)`,
    ).run(shadowMessage, companyId, shadowSession)

    const mirror = new PostgresChatMirror(db, pool, {
      batchSize: 50,
      flushIntervalMs: 10_000,
      primary: store,
    })
    await mirror.init()
    expect(mirror.pendingCount()).toBe(0)
    expect(mirror.pendingMessageCount()).toBe(0)
    const sessionRow = await pool.query(
      `SELECT title, references_json, project_mode, environment, device_id
         FROM eab_chat_sessions WHERE id = $1`,
      [shadowSession],
    )
    expect(sessionRow.rows[0]).toMatchObject({
      title: '影子会话',
      references_json: '[]',
      project_mode: 'task',
      environment: 'cloud',
      device_id: 'dev-shadow',
    })
    const messageRow = await pool.query(
      'SELECT text FROM eab_chat_messages WHERE id = $1',
      [shadowMessage],
    )
    expect(messageRow.rows[0]).toMatchObject({ text: '影子原始消息' })

    db.prepare('UPDATE chat_messages SET text = ? WHERE id = ?').run('影子更新消息', shadowMessage)
    await mirror.flush()
    const updated = await pool.query('SELECT text FROM eab_chat_messages WHERE id = $1', [shadowMessage])
    expect(updated.rows[0]).toMatchObject({ text: '影子更新消息' })

    db.prepare('DELETE FROM chat_messages WHERE id = ?').run(shadowMessage)
    db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(shadowSession)
    await mirror.flush()
    expect((await pool.query('SELECT id FROM eab_chat_messages WHERE id = $1', [shadowMessage]).then((r) => r.rows)).length).toBe(0)
    expect((await pool.query('SELECT id FROM eab_chat_sessions WHERE id = $1', [shadowSession]).then((r) => r.rows)).length).toBe(0)

    await mirror.close()
    db.close()
  })

  it('状态卡明确说明写模式由 EAB_CHAT_WRITE 控制', () => {
    const status = store.status()
    expect(status.id).toBe('postgres-chat-primary')
    expect(status.state).toBe('ready')
    expect(status.detail).toContain('影子写入由 EAB_CHAT_WRITE 控制')
  })
})
