import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { BackendRuntime } from '../src/backends/runtime.js'
import { buildApp } from '../src/app.js'

type SyncRow = { companyId: string; userId: string; sessionId: string; messageId?: string | null; kind?: 'session' | 'message' }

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

function makeApp(backends?: Partial<BackendRuntime>) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-message-feedback-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-message-feedback', 'active', now)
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
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '', backends } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db }
}

async function createSession(app: ReturnType<typeof buildApp>, title: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat/sessions?as=u1',
    payload: { title },
  })
  expect(response.statusCode).toBe(200)
  return (response.json() as { data: { session: { id: string } } }).data.session.id
}

describe('chat message feedback and report', () => {
  it('评价可切换、可取消，并在打开会话时按当前用户恢复', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, '评价测试')
    const now = Date.now()
    db.prepare('INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m-user', sessionId, 'c1', 'u1', 'user', '测试提问', now)
    db.prepare('INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m-ai', sessionId, 'c1', 'u1', 'assistant', '测试回答', now + 1)

    const up = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: 'up' },
    })
    expect(up.statusCode).toBe(200)

    let open = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/messages?as=u1` })
    let body = open.json() as { data: { messages: Array<{ id: string; feedback: unknown }> } }
    expect(body.data.messages.find((message) => message.id === 'm-ai')?.feedback).toMatchObject({ rating: 'up' })

    const down = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: 'down', reason: '不准确', detail: '结论缺少依据' },
    })
    expect(down.statusCode).toBe(200)

    open = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/messages?as=u1` })
    body = open.json() as { data: { messages: Array<{ id: string; feedback: unknown }> } }
    expect(body.data.messages.find((message) => message.id === 'm-ai')?.feedback).toMatchObject({
      rating: 'down',
      reason: '不准确',
    })

    const clear = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: null },
    })
    expect(clear.statusCode).toBe(200)
    const row = db.prepare('SELECT COUNT(*) AS count FROM chat_message_feedback WHERE message_id = ?').get('m-ai') as { count: number }
    expect(row.count).toBe(0)

    const user = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-user/feedback?as=u1',
      payload: { rating: 'up' },
    })
    expect(user.statusCode).toBe(400)
  })

  it('评价变化要进增量日志：手机端不用整份刷新也能把角标对上', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, '评价增量')
    const now = Date.now()
    db.prepare('INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m-ai', sessionId, 'c1', 'u1', 'assistant', '测试回答', now)

    // 先把游标停在"现在"：之后的变更才是这条要看的
    const base = await app.inject({ method: 'GET', url: '/api/chat/sync?as=u1' })
    expect(base.statusCode).toBe(200)
    const since = (base.json() as { data: { cursor: number } }).data.cursor

    const up = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: 'up' },
    })
    expect(up.statusCode).toBe(200)

    const after = await app.inject({ method: 'GET', url: `/api/chat/sync?since=${since}&as=u1` })
    expect(after.statusCode).toBe(200)
    const sync = (after.json() as { data: { cursor: number; messages: string[]; sessions: string[] } }).data
    expect(sync.messages).toContain(sessionId)
    expect(sync.cursor).toBeGreaterThan(since)

    // 取消评价同样是一条变更：角标要能自己消失
    const base2 = await app.inject({ method: 'GET', url: '/api/chat/sync?as=u1' })
    const since2 = (base2.json() as { data: { cursor: number } }).data.cursor
    const clear = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: null },
    })
    expect(clear.statusCode).toBe(200)
    const after2 = await app.inject({ method: 'GET', url: `/api/chat/sync?since=${since2}&as=u1` })
    expect((after2.json() as { data: { messages: string[] } }).data.messages).toContain(sessionId)
  })

  it('PG 主读时评价变化经手动补记进 PG 日志（触发器不覆盖评价表）', async () => {
    const appended: SyncRow[] = []
    const { app, db } = makeApp({
      chatRead: { id: 'postgres' } as never,
      chatSync: { append: async (row: SyncRow) => { appended.push(row) } } as never,
    })
    await app.ready()
    const sessionId = await createSession(app, 'PG评价补记')
    const now = Date.now()
    db.prepare('INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m-ai', sessionId, 'c1', 'u1', 'assistant', '测试回答', now)

    const up = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: 'up' },
    })
    expect(up.statusCode).toBe(200)
    expect(appended).toEqual([{ companyId: 'c1', userId: 'u1', sessionId, messageId: 'm-ai' }])

    appended.length = 0
    const clear = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: null },
    })
    expect(clear.statusCode).toBe(200)
    expect(appended).toEqual([{ companyId: 'c1', userId: 'u1', sessionId, messageId: 'm-ai' }])
  })

  it('SQLite 主读时不走 PG 补记，评价变更由本地触发器覆盖', async () => {
    const appended: SyncRow[] = []
    const { app, db } = makeApp({
      chatRead: { id: 'sqlite' } as never,
      chatSync: { append: async (row: SyncRow) => { appended.push(row) } } as never,
    })
    await app.ready()
    const sessionId = await createSession(app, 'SQLite评价')
    const now = Date.now()
    db.prepare('INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m-ai', sessionId, 'c1', 'u1', 'assistant', '测试回答', now)

    const up = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: 'up' },
    })
    expect(up.statusCode).toBe(200)
    expect(appended).toEqual([])
  })

  it('举报与评价分开保存，删除消息时一起清理', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, '举报测试')
    const now = Date.now()
    db.prepare('INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('m-ai', sessionId, 'c1', 'u1', 'assistant', '测试回答', now)

    const report = await app.inject({
      method: 'POST',
      url: '/api/chat/messages/m-ai/report?as=u1',
      payload: { reason: '有害内容', detail: '包含不当引导' },
    })
    expect(report.statusCode).toBe(200)

    const feedback = await app.inject({
      method: 'PUT',
      url: '/api/chat/messages/m-ai/feedback?as=u1',
      payload: { rating: 'down', reason: '有害内容' },
    })
    expect(feedback.statusCode).toBe(200)

    const open = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/messages?as=u1` })
    const body = open.json() as { data: { messages: Array<{ id: string; reported: boolean }> } }
    expect(body.data.messages.find((message) => message.id === 'm-ai')?.reported).toBe(true)

    const del = await app.inject({
      method: 'DELETE',
      url: '/api/chat/messages/m-ai?mode=message&as=u1',
    })
    expect(del.statusCode).toBe(200)
    const feedbackCount = db.prepare('SELECT COUNT(*) AS count FROM chat_message_feedback WHERE message_id = ?').get('m-ai') as { count: number }
    const reportCount = db.prepare('SELECT COUNT(*) AS count FROM chat_message_reports WHERE message_id = ?').get('m-ai') as { count: number }
    expect(feedbackCount.count).toBe(0)
    expect(reportCount.count).toBe(0)
  })
})
