import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-archive-route-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-archive-route', 'active', now)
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

async function createSession(app: ReturnType<typeof buildApp>, db: Db) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat/sessions?as=u1',
    payload: { title: '归档测试' },
  })
  expect(response.statusCode).toBe(200)
  const sessionId = (response.json() as { data: { session: { id: string } } }).data.session.id
  // 空会话默认不进列表；补一条用户消息，才能从列表接口验证 archivedAt。
  db.prepare(
    `INSERT INTO chat_messages
       (id, company_id, session_id, user_id, role, text, model_id, model_name, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('m_archive_user', 'c1', sessionId, 'u1', 'user', '第一条用户消息', null, null, null, Date.now())
  return sessionId
}

describe('会话归档接口', () => {
  it('归档写 archivedAt，消息与最后活动时间都不动；取消后回到 null', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, db)
    const before = db
      .prepare('SELECT updated_at, last_message_at FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { updated_at: number; last_message_at: number | null }

    const archived = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/archive?as=u1`,
      payload: { archived: true },
    })
    expect(archived.statusCode).toBe(200)
    const archivedData = archived.json() as { data: { archived: boolean; archivedAt: string } }
    expect(archivedData.data.archived).toBe(true)
    expect(typeof archivedData.data.archivedAt).toBe('string')

    const row = db
      .prepare('SELECT archived_at, updated_at, last_message_at FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { archived_at: number | null; updated_at: number; last_message_at: number | null }
    expect(row.archived_at).toBeGreaterThan(0)
    expect(row.updated_at).toBe(before.updated_at)
    expect(row.last_message_at).toBe(before.last_message_at)

    const listed = await app.inject({ method: 'GET', url: '/api/chat/sessions?as=u1' })
    const sessions = (listed.json() as { data: { sessions: Array<{ id: string; archivedAt: string | null }> } })
      .data.sessions
    expect(sessions[0]?.id).toBe(sessionId)
    expect(typeof sessions[0]?.archivedAt).toBe('string')

    const restored = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/archive?as=u1`,
      payload: { archived: false },
    })
    expect(restored.statusCode).toBe(200)
    expect((restored.json() as { data: unknown }).data).toEqual({ archived: false, archivedAt: null })
  })

  it('拒绝非法 archived 和不存在的会话', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, db)

    const badBody = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/archive?as=u1`,
      payload: { archived: 'yes' },
    })
    expect(badBody.statusCode).toBe(400)

    const missing = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions/chat_missing/archive?as=u1',
      payload: { archived: true },
    })
    expect(missing.statusCode).toBe(404)
  })
})