import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { subscribeChatEvents, type ChatSessionEvent } from '../src/chat/chat-events.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const previousHomes: Array<string | undefined> = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const home of previousHomes.splice(0)) {
    if (home === undefined) delete process.env.EAB_HOME
    else process.env.EAB_HOME = home
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-session-events-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-session-events', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    devAuth: true,
    consoleToken: '',
    adminUser: 'admin',
    adminPassword: 'test-admin-password',
    logLevel: 'silent',
    onlyOfficeUrl: '',
    onlyOfficeJwtSecret: '',
    onlyOfficeInternalUrl: '',
    dataDir: dir,
    tmpDir: join(dir, 'tmp'),
    agentWorkerIdleMs: 60_000,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db }
}

function sessionEvents(events: Array<{ type: string }>): ChatSessionEvent[] {
  return events.filter((event): event is ChatSessionEvent => event.type === 'session')
}

describe('会话列表跨端事件', () => {
  it('创建、重命名、移动空间、已读、删除都发布 session 事件', async () => {
    const { app } = makeApp()
    await app.ready()
    const events: Array<{ type: string }> = []
    const unsubscribe = subscribeChatEvents((event) => events.push(event))
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/chat/sessions?as=u1',
        payload: { title: '同步测试' },
      })
      expect(created.statusCode).toBe(200)
      const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id
      expect(sessionEvents(events)).toEqual([
        expect.objectContaining({
          type: 'session',
          companyId: 'c1',
          userId: 'u1',
          sessionId,
          action: 'created',
        }),
      ])

      const renamed = await app.inject({
        method: 'PATCH',
        url: `/api/chat/sessions/${sessionId}?as=u1`,
        payload: { title: '同步测试改名' },
      })
      expect(renamed.statusCode).toBe(200)

      const moved = await app.inject({
        method: 'PATCH',
        url: `/api/chat/sessions/${sessionId}/space?as=u1`,
        payload: { spaceKind: 'none' },
      })
      expect(moved.statusCode).toBe(200)

      const read = await app.inject({
        method: 'POST',
        url: `/api/chat/sessions/${sessionId}/read?as=u1`,
      })
      expect(read.statusCode).toBe(200)

      const deleted = await app.inject({
        method: 'DELETE',
        url: `/api/chat/sessions/${sessionId}?as=u1`,
      })
      expect(deleted.statusCode).toBe(200)

      expect(sessionEvents(events).map((event) => event.action)).toEqual([
        'created',
        'updated',
        'updated',
        'read',
        'deleted',
      ])
    } finally {
      unsubscribe()
    }
  })

  it('操作失败不广播，避免其它端误删或误改', async () => {
    const { app } = makeApp()
    await app.ready()
    const events: Array<{ type: string }> = []
    const unsubscribe = subscribeChatEvents((event) => events.push(event))
    try {
      const missingRename = await app.inject({
        method: 'PATCH',
        url: '/api/chat/sessions/chat_missing?as=u1',
        payload: { title: '不存在' },
      })
      expect(missingRename.statusCode).toBe(404)

      const missingDelete = await app.inject({
        method: 'DELETE',
        url: '/api/chat/sessions/chat_missing?as=u1',
      })
      expect(missingDelete.statusCode).toBe(404)

      expect(sessionEvents(events)).toHaveLength(0)
    } finally {
      unsubscribe()
    }
  })

  it('删除带消息评价和举报的会话时能一并清理，不触发外键错误', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '带反馈的会话' },
    })
    expect(created.statusCode).toBe(200)
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id
    const now = Date.now()
    db.prepare(
      'INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('msg_feedback', 'c1', sessionId, 'u1', 'assistant', '测试回复', now)
    db.prepare(
      'INSERT INTO chat_message_feedback (id, company_id, message_id, user_id, rating, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('fb_feedback', 'c1', 'msg_feedback', 'u1', 'up', now, now)
    db.prepare(
      'INSERT INTO chat_message_reports (id, company_id, message_id, user_id, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('rp_feedback', 'c1', 'msg_feedback', 'u1', '内容有误', now, now)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/chat/sessions/${sessionId}?as=u1`,
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toMatchObject({ ok: true, data: { deleted: true, messagesPurged: 1 } })
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?').get(sessionId) as { n: number }).n,
    ).toBe(0)
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM chat_message_feedback WHERE message_id = 'msg_feedback'").get() as { n: number }).n,
    ).toBe(0)
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM chat_message_reports WHERE message_id = 'msg_feedback'").get() as { n: number }).n,
    ).toBe(0)
  })
})
