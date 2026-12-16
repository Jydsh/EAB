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
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-share-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-share', 'active', now)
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
    payload: { title: '分享测试' },
  })
  expect(response.statusCode).toBe(200)
  const sessionId = (response.json() as { data: { session: { id: string } } }).data.session.id
  const now = Date.now()
  db.prepare(
    `INSERT INTO chat_messages
       (id, company_id, session_id, user_id, role, text, model_id, model_name, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('m_share_user', 'c1', sessionId, 'u1', 'user', '把季度报表整理一下', null, null, null, now)
  db.prepare(
    `INSERT INTO chat_messages
       (id, company_id, session_id, user_id, role, text, model_id, model_name, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('m_share_ai', 'c1', sessionId, 'u1', 'assistant', '已经按季度拆好了 <3 张表>', null, null, null, now + 1)
  return sessionId
}

describe('会话分享接口', () => {
  it('签发同一枚链接，公开页不用登录就能读到正文（含转义）', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, db)

    const first = await app.inject({
      method: 'POST',
      url: `/api/chat/sessions/${sessionId}/share?as=u1`,
      payload: { days: 3 },
    })
    expect(first.statusCode).toBe(200)
    const share = (first.json() as { data: { token: string; path: string; expiresAt: string } }).data
    expect(share.token).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
    expect(share.path).toBe(`/s/${share.token}`)

    // 再点一次分享：还是同一枚 token，链接不能变
    const again = await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/share?as=u1`, payload: {} })
    expect((again.json() as { data: { token: string } }).data.token).toBe(share.token)

    // 不带任何身份头打开公开页
    const page = await app.inject({ method: 'GET', url: share.path })
    expect(page.statusCode).toBe(200)
    expect(page.headers['content-type']).toContain('text/html')
    expect(page.body).toContain('分享测试')
    expect(page.body).toContain('把季度报表整理一下')
    expect(page.body).toContain('&lt;3 张表&gt;')
    expect(page.body).not.toContain('<3 张表>')

    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/share?as=u1` })
    expect((listed.json() as { data: { shared: boolean } }).data.shared).toBe(true)
  })

  it('分享记录只列自己名下还有效的链接', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, db)

    const empty = await app.inject({ method: 'GET', url: '/api/chat/shares?as=u1' })
    expect(empty.statusCode).toBe(200)
    expect((empty.json() as { data: { shares: unknown[] } }).data.shares).toHaveLength(0)

    const share = (
      await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/share?as=u1`, payload: {} })
    ).json() as { data: { token: string; path: string } }

    const listed = await app.inject({ method: 'GET', url: '/api/chat/shares?as=u1' })
    const shares = (listed.json() as { data: { shares: Array<{ sessionId: string; token: string; path: string; title: string }> } })
      .data.shares
    expect(shares).toHaveLength(1)
    expect(shares[0]?.sessionId).toBe(sessionId)
    expect(shares[0]?.path).toBe(share.data.path)
    expect(shares[0]?.title).toBe('分享测试')

    // 过期的不再出现在记录里
    db.prepare('UPDATE chat_shares SET expires_at = ? WHERE token = ?').run(Date.now() - 1000, share.data.token)
    const afterExpire = await app.inject({ method: 'GET', url: '/api/chat/shares?as=u1' })
    expect((afterExpire.json() as { data: { shares: unknown[] } }).data.shares).toHaveLength(0)
  })

  it('分享记录带上打开次数与最后打开时间，失效页不计', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, db)
    const share = (
      await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/share?as=u1`, payload: {} })
    ).json() as { data: { token: string; path: string } }

    type Row = { views: number; lastViewedAt: string | null }
    const rowOf = async (): Promise<Row> => {
      const res = await app.inject({ method: 'GET', url: '/api/chat/shares?as=u1' })
      return ((res.json() as { data: { shares: Row[] } }).data.shares[0]) as Row
    }

    const before = await rowOf()
    expect(before.views).toBe(0)
    expect(before.lastViewedAt).toBeNull()

    expect((await app.inject({ method: 'GET', url: share.data.path })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: share.data.path })).statusCode).toBe(200)
    const after = await rowOf()
    expect(after.views).toBe(2)
    expect(typeof after.lastViewedAt).toBe('string')

    // 撤销后的页面是 404，翻多少次都不该再加数
    await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sessionId}/share?as=u1` })
    expect((await app.inject({ method: 'GET', url: share.data.path })).statusCode).toBe(404)
    expect(db.prepare('SELECT views FROM chat_shares WHERE token = ?').get(share.data.token)).toMatchObject({ views: 2 })
  })

  it('停止分享后链接失效；过期链接回 410；乱写的 token 回 404', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, db)
    const share = (
      await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/share?as=u1`, payload: {} })
    ).json() as { data: { token: string; path: string } }

    const revoked = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sessionId}/share?as=u1` })
    expect(revoked.statusCode).toBe(200)
    expect((revoked.json() as { data: { revoked: number } }).data.revoked).toBe(1)
    expect((await app.inject({ method: 'GET', url: share.data.path })).statusCode).toBe(404)

    const listed = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/share?as=u1` })
    expect((listed.json() as { data: { shared: boolean } }).data.shared).toBe(false)

    // 过期：把 expires_at 推到过去，页面自己说失效
    const fresh = (
      await app.inject({ method: 'POST', url: `/api/chat/sessions/${sessionId}/share?as=u1`, payload: {} })
    ).json() as { data: { token: string; path: string } }
    db.prepare('UPDATE chat_shares SET expires_at = ? WHERE token = ?').run(Date.now() - 1000, fresh.data.token)
    const expired = await app.inject({ method: 'GET', url: fresh.data.path })
    expect(expired.statusCode).toBe(410)
    expect(expired.body).toContain('到期')

    expect((await app.inject({ method: 'GET', url: '/s/not-a-real-token' })).statusCode).toBe(404)
  })
})