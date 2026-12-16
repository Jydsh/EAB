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
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-draft-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-draft', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u2', 'c1', 'd1', '/c1/d1/', '另一位员工', 'active', now, now)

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

type DraftPayload = { sessionId: string; text: string; updatedAt: string | null }

describe('会话草稿上行', () => {
  it('写一格、读回来、清空即删行', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const created = await app.inject({ method: 'POST', url: '/api/chat/sessions?as=u1', payload: { title: '草稿会话' } })
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id

    const empty = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/draft?as=u1` })
    expect((empty.json() as { data: DraftPayload }).data.text).toBe('')

    const saved = await app.inject({
      method: 'PUT',
      url: `/api/chat/sessions/${sessionId}/draft?as=u1`,
      payload: { text: '明天把季度报表补一列毛利' },
    })
    expect(saved.statusCode).toBe(200)
    expect((saved.json() as { data: DraftPayload }).data.text).toBe('明天把季度报表补一列毛利')

    const read = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/draft?as=u1` })
    const payload = (read.json() as { data: DraftPayload }).data
    expect(payload.sessionId).toBe(sessionId)
    expect(payload.text).toBe('明天把季度报表补一列毛利')
    expect(typeof payload.updatedAt).toBe('string')

    const cleared = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sessionId}/draft?as=u1` })
    expect((cleared.json() as { data: { cleared: boolean } }).data.cleared).toBe(true)
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_drafts WHERE session_id = ?').get(sessionId)).toMatchObject({ n: 0 })
  })

  it('新对话那份用 new 当键，列表里一起带回去', async () => {
    const { app } = makeApp()
    await app.ready()
    await app.inject({ method: 'PUT', url: '/api/chat/sessions/new/draft?as=u1', payload: { text: '还没想好问什么' } })

    const listed = await app.inject({ method: 'GET', url: '/api/chat/drafts?as=u1' })
    const drafts = (listed.json() as { data: { drafts: Array<{ sessionId: string; text: string }> } }).data.drafts
    expect(drafts).toHaveLength(1)
    expect(drafts[0]?.sessionId).toBe('new')
    expect(drafts[0]?.text).toBe('还没想好问什么')
  })

  it('超长截断而不是报错，别人的会话写不进去', async () => {
    const { app } = makeApp()
    await app.ready()
    const created = await app.inject({ method: 'POST', url: '/api/chat/sessions?as=u1', payload: { title: '草稿会话' } })
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id

    const long = '字'.repeat(9000)
    const saved = await app.inject({ method: 'PUT', url: `/api/chat/sessions/${sessionId}/draft?as=u1`, payload: { text: long } })
    expect((saved.json() as { data: DraftPayload }).data.text).toHaveLength(8000)

    // u2 拿 u1 的会话 id 来写草稿：一律 404
    const foreign = await app.inject({
      method: 'PUT',
      url: `/api/chat/sessions/${sessionId}/draft?as=u2`,
      payload: { text: '插一脚' },
    })
    expect(foreign.statusCode).toBe(404)

    // 空白正文等于清空
    await app.inject({ method: 'PUT', url: `/api/chat/sessions/${sessionId}/draft?as=u1`, payload: { text: '   ' } })
    const read = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/draft?as=u1` })
    expect((read.json() as { data: DraftPayload }).data.text).toBe('')
  })
})