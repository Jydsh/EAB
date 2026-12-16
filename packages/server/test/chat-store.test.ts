import { beforeEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SqliteChatStore } from '../src/backends/sqlite-chat-store.js'
import type { ChatMessageRecord, ChatSessionRecord } from '../src/chat/chat-store.js'

describe('SqliteChatStore', () => {
  let db: Db
  let store: SqliteChatStore

  beforeEach(() => {
    db = openDatabase({ path: ':memory:' })
    migrate(db)
    db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('c1', '测试公司', 'chat-store', 'active', 100)
    db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, 100)
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', 100, 100)
    store = new SqliteChatStore(db)
  })

  function session(overrides: Partial<ChatSessionRecord> = {}): ChatSessionRecord {
    return {
      id: 's-p4b1',
      companyId: 'c1',
      userId: 'u1',
      title: 'P4b-1 会话',
      createdAt: 100,
      updatedAt: 100,
      ...overrides,
    }
  }

  function message(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
    return {
      id: 'm-1',
      companyId: 'c1',
      sessionId: 's-p4b1',
      userId: 'u1',
      role: 'user',
      text: '你好',
      createdAt: 101,
      ...overrides,
    }
  }

  it('会话 upsert 保留完整字段，更新只改指定列', async () => {
    await store.upsertSession(
      session({
        projectMode: 'task',
        environment: 'desktop',
        deviceId: 'device-1',
        terminalApprovalMode: 'manual',
        referencesJson: '[]',
        externalId: 'ext-1',
      }),
    )

    let loaded = await store.getSession('s-p4b1', 'c1')
    expect(loaded).toMatchObject({
      id: 's-p4b1',
      title: 'P4b-1 会话',
      projectMode: 'task',
      environment: 'desktop',
      deviceId: 'device-1',
      terminalApprovalMode: 'manual',
      source: 'web',
      spaceKind: 'cloud',
    })

    await store.updateSession('s-p4b1', { modelId: 'model-a' })
    loaded = await store.getSession('s-p4b1')
    expect(loaded?.modelId).toBe('model-a')
    expect(loaded?.title).toBe('P4b-1 会话')
  })

  it('消息插入触发 last_assistant_at，分页和更新语义与现有 SQLite 一致', async () => {
    await store.upsertSession(session())
    await store.createMessage(message({ id: 'm-user', createdAt: 101, text: '问题' }))
    await store.createMessage(
      message({
        id: 'm-assistant',
        role: 'assistant',
        text: '回答',
        modelId: 'model-a',
        modelName: 'A',
        metaJson: '{"status":"done"}',
        createdAt: 201,
      }),
    )

    expect(await store.countMessages('s-p4b1')).toBe(2)
    expect((await store.getSession('s-p4b1'))?.lastAssistantAt).toBe(201)

    const firstPage = await store.listMessagesPage({
      companyId: 'c1',
      sessionId: 's-p4b1',
      limit: 2,
    })
    expect(firstPage.map((row) => row.id)).toEqual(['m-assistant', 'm-user'])

    const secondPage = await store.listMessagesPage({
      companyId: 'c1',
      sessionId: 's-p4b1',
      limit: 2,
      before: { id: 'm-assistant', createdAt: 201 },
    })
    expect(secondPage.map((row) => row.id)).toEqual(['m-user'])

    await store.updateMessage('m-assistant', 's-p4b1', {
      text: '最终回答',
      metaJson: '{"status":"final"}',
    })
    expect(await store.getMessage('m-assistant', 'c1')).toMatchObject({
      text: '最终回答',
      metaJson: '{"status":"final"}',
    })
    expect(await store.getMessage('m-assistant', 'c2')).toBeNull()

    await store.deleteMessage('m-user', 's-p4b1')
    expect(await store.countMessages('s-p4b1')).toBe(1)
  })

  it('软删后 active external_id 唯一约束释放，硬删级联清理消息', async () => {
    await store.upsertSession(session({ id: 's-a', externalId: 'same-ext' }))
    await expect(
      store.upsertSession(session({ id: 's-b', externalId: 'same-ext' })),
    ).rejects.toThrow()

    await store.softDeleteSession('s-a', 500, 500)
    expect((await store.getSession('s-a'))?.deletedAt).toBe(500)
    await store.upsertSession(session({ id: 's-b', externalId: 'same-ext' }))

    await store.createMessage(message({ id: 'm-a', sessionId: 's-a' }))
    await store.hardDeleteSession('s-a')
    expect(await store.getSession('s-a')).toBeNull()
    expect(await store.getMessage('m-a')).toBeNull()
    expect(await store.countMessages('s-a')).toBe(0)
  })
})
