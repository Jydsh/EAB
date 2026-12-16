import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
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

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-api-contract-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'api-contract', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)

  const secret = 'contract-secret'
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
  ).run('sess_contract', 'u1', sha256(secret), 'vitest', now, now)

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    // 关掉开发身份，确保下面只靠 Bearer 取到主体。
    devAuth: false,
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
  return { app, token: `sess_contract.${secret}`, db }
}

describe('多端 API 契约', () => {
  it('Bearer 不带 Cookie 也能通过员工接口', async () => {
    const { app, token } = makeApp()
    await app.ready()
    const response = await app.inject({
      method: 'GET',
      url: '/api/chat/sessions',
      headers: { authorization: `Bearer ${token}`, 'x-eab-client': 'mobile' },
    })
    expect(response.statusCode).toBe(200)
    expect((response.json() as { ok: boolean }).ok).toBe(true)
  })

  it('Bearer 写错时不回退到同一请求里的 Cookie', async () => {
    const { app, token } = makeApp()
    await app.ready()
    const response = await app.inject({
      method: 'GET',
      url: '/api/chat/sessions',
      headers: {
        authorization: 'Bearer sess_contract.wrong-secret',
        cookie: `eab_session=${encodeURIComponent(token)}`,
      },
    })
    expect(response.statusCode).toBe(401)
  })

  it('退出登录同时吊销 Bearer 会话', async () => {
    const { app, token } = makeApp()
    await app.ready()
    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(logout.statusCode).toBe(200)
    const after = await app.inject({
      method: 'GET',
      url: '/api/chat/sessions',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(after.statusCode).toBe(401)
  })

  it('桌面 Bearer 创建的会话，网页 Cookie 端读到同一份列表', async () => {
    const { app, token, db } = makeApp()
    await app.ready()
    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions',
      headers: { authorization: `Bearer ${token}`, 'x-eab-client': 'desktop' },
      payload: { title: '跨端共享会话' },
    })
    expect(created.statusCode).toBe(200)
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id
    // 列表只收已经有用户消息的会话；这里补一条消息，模拟从任一端真正发起过对话。
    db.prepare(
      `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, model_id, model_name, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
    ).run('msg_shared_1', 'c1', sessionId, 'u1', 'user', '共享会话测试', Date.now())

    const web = await app.inject({
      method: 'GET',
      url: '/api/chat/sessions',
      headers: { cookie: `eab_session=${encodeURIComponent(token)}`, 'x-eab-client': 'web' },
    })
    expect(web.statusCode).toBe(200)
    const ids = (web.json() as { data: { sessions: Array<{ id: string; title: string }> } })
      .data.sessions.map((session) => session.id)
    expect(ids).toContain(sessionId)
  })

  it('桌面 Bearer 能连全局事件流，且 app://eab 的跨源头跟着 SSE 一起下发', async () => {
    const { app, token } = makeApp()
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    const controller = new AbortController()
    try {
      const response = await fetch(`${address}/api/chat/events`, {
        headers: {
          authorization: `Bearer ${token}`,
          origin: 'app://eab',
          accept: 'text/event-stream',
        },
        signal: controller.signal,
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('access-control-allow-origin')).toBe('app://eab')
      const reader = response.body?.getReader()
      expect(reader).toBeTruthy()
      const { value } = await reader!.read()
      expect(new TextDecoder().decode(value)).toContain('event: ready')
    } finally {
      controller.abort()
    }
  })

  it('app://eab 预检放行 Bearer 与客户端标识头', async () => {
    const { app } = makeApp()
    await app.ready()
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/api/chat/sessions',
      headers: {
        origin: 'app://eab',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization, x-eab-client, x-eab-client-version',
      },
    })
    expect(response.statusCode).toBe(204)
    expect(response.headers['access-control-allow-origin']).toBe('app://eab')
    expect(String(response.headers['access-control-allow-headers'])).toContain('authorization')
    expect(String(response.headers['access-control-allow-headers'])).toContain('x-eab-client')
  })

  it('/api/meta 暴露契约版本与响应头', async () => {
    const { app } = makeApp()
    await app.ready()
    const response = await app.inject({ method: 'GET', url: '/api/meta' })
    expect(response.statusCode).toBe(200)
    const body = response.json() as {
      ok: boolean
      data: { apiContract: string; minClients: { desktop: string; mobile: string }; features: string[] }
    }
    expect(body.ok).toBe(true)
    expect(body.data.apiContract).toBe('2026.12')
    expect(body.data.minClients.desktop).toMatch(/^2026\./)
    expect(body.data.features).toContain('auth.bearer')
    expect(body.data.features).toContain('chat.shared-sessions')
    expect(body.data.features).toContain('chat.active-runs')
    expect(response.headers['x-eab-api-version']).toBe('2026.12')
  })
})
