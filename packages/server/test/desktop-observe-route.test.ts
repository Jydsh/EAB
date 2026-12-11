import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const previousHome: Array<string | undefined> = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const home of previousHome.splice(0)) {
    if (home === undefined) delete process.env.EAB_HOME
    else process.env.EAB_HOME = home
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-desktop-observe-route-'))
  dirs.push(dir)
  previousHome.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '共享测试公司', 'observe-route', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '共享测试部门', '/c1/d1/', 1, 0, now)
  for (const id of ['u1', 'u2']) {
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'c1', 'd1', '/c1/d1/', id === 'u1' ? '共享者' : '旁观者', 'active', now, now)
  }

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

const desktopHeaders = { 'x-eab-desktop': '1', 'x-eab-desktop-device': 'dev_observe' }

describe('桌面只读共享路由', () => {
  it('桌面创建、推帧、同账号读取、关闭后拒绝继续；查看页公开可打开', async () => {
    const { app, db } = makeApp()
    const page = await app.inject({ method: 'GET', url: '/observe.html' })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('EAB 共享桌面')
    expect(page.body).toContain('接管操作')
    expect(page.body).toContain('同账号可操作')
    expect(page.body).toContain('data-key="Escape"')
    expect(page.body).toContain('keepalive')

    const denied = await app.inject({
      method: 'POST',
      url: '/api/desktop/observe/sessions?as=u1',
      payload: { desktopName: 'EAB-Agent-VD' },
    })
    expect(denied.statusCode).toBe(403)

    const created = await app.inject({
      method: 'POST',
      url: '/api/desktop/observe/sessions?as=u1',
      headers: {
        ...desktopHeaders,
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'eabchat.dynv6.net:8443',
      },
      payload: { desktopName: 'EAB-Agent-VD', ttlSec: 600 },
    })
    expect(created.statusCode).toBe(200)
    const session = (created.json() as {
      data: { session: { id: string; viewerPath: string; viewUrl: string; qrDataUrl: string } }
    }).data.session
    expect(session.viewerPath).toBe(`/observe.html?session=${session.id}`)
    expect(session.viewUrl).toBe(`https://eabchat.dynv6.net:8443/observe.html?session=${session.id}`)
    expect(session.qrDataUrl.startsWith('data:image/png;base64,')).toBe(true)

    const frame = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/frame?as=u1`,
      headers: desktopHeaders,
      payload: { data: PNG, mime: 'image/png', width: 1, height: 1 },
    })
    expect(frame.statusCode).toBe(200)
    expect((frame.json() as { data: { session: { frameCount: number } } }).data.session.frameCount).toBe(1)

    const meta = await app.inject({ method: 'GET', url: `/api/desktop/observe/sessions/${session.id}?as=u1` })
    expect(meta.statusCode).toBe(200)
    expect((meta.json() as { data: { session: { frameCount: number; viewerCount: number } } }).data.session.frameCount).toBe(1)

    const list = await app.inject({ method: 'GET', url: '/api/desktop/observe/sessions?as=u1' })
    expect(list.statusCode).toBe(200)
    const mine = (list.json() as { data: { sessions: Array<{ id: string; hasFrame: boolean }> } }).data.sessions
    expect(mine.find((item) => item.id === session.id)?.hasFrame).toBe(true)

    const foreignList = await app.inject({ method: 'GET', url: '/api/desktop/observe/sessions?as=u2' })
    expect(foreignList.statusCode).toBe(200)
    expect((foreignList.json() as { data: { sessions: Array<{ id: string }> } }).data.sessions.some((item) => item.id === session.id)).toBe(false)

    const foreign = await app.inject({ method: 'GET', url: `/api/desktop/observe/sessions/${session.id}?as=u2` })
    expect(foreign.statusCode).toBe(403)

    // B2 受控操作：单租约、同一账号、桌面端按设备领取输入。
    const acquired = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/control?as=u1`,
      payload: { action: 'acquire', leaseMs: 60_000 },
    })
    expect(acquired.statusCode).toBe(200)
    const acquiredData = (acquired.json() as { data: { token: string; control: { active: boolean; operator: string } } }).data
    expect(acquiredData.control.active).toBe(true)
    expect(acquiredData.token.length).toBeGreaterThan(20)

    const busy = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/control?as=u1`,
      payload: { action: 'acquire' },
    })
    expect(busy.statusCode).toBe(409)

    const noToken = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/input?as=u1`,
      payload: { kind: 'pointer', action: 'move', xRatio: 0.5, yRatio: 0.5 },
    })
    expect(noToken.statusCode).toBe(403)

    const input = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/input?as=u1`,
      headers: { 'x-eab-observe-control': acquiredData.token },
      payload: { kind: 'pointer', action: 'move', xRatio: 0.5, yRatio: 0.25 },
    })
    expect(input.statusCode).toBe(200)

    const pulled = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/input/pull?as=u1`,
      headers: desktopHeaders,
    })
    expect(pulled.statusCode).toBe(200)
    const pulledInputs = (pulled.json() as { data: { inputs: Array<{ kind: string; action: string; xRatio: number }> } }).data.inputs
    expect(pulledInputs).toMatchObject([{ kind: 'pointer', action: 'move', xRatio: 0.5 }])

    const released = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/control?as=u1`,
      headers: { 'x-eab-observe-control': acquiredData.token },
      payload: { action: 'release' },
    })
    expect(released.statusCode).toBe(200)

    const afterRelease = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/input?as=u1`,
      headers: { 'x-eab-observe-control': acquiredData.token },
      payload: { kind: 'pointer', action: 'move', xRatio: 0.5, yRatio: 0.5 },
    })
    expect(afterRelease.statusCode).toBe(409)

    // 真实 SSE 连接：建立后要落一条观看审计，断开后观看人数回落，峰值保留。
    await app.listen({ host: '127.0.0.1', port: 0 })
    const port = (app.server.address() as { port: number }).port
    let firstText = ''
    await new Promise<void>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(
          `GET /api/desktop/observe/sessions/${session.id}/stream?as=u1 HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\nAccept: text/event-stream\r\n\r\n`,
        )
      })
      socket.once('data', (chunk: Buffer) => {
        firstText = chunk.toString('utf8')
        socket.destroy()
        resolve()
      })
      socket.once('error', reject)
    })
    expect(firstText).toContain('event: ready')
    await new Promise((resolve) => setTimeout(resolve, 300))
    const afterView = await app.inject({ method: 'GET', url: `/api/desktop/observe/sessions/${session.id}?as=u1` })
    expect((afterView.json() as { data: { session: { viewerCount: number; viewerPeak: number } } }).data.session)
      .toMatchObject({ viewerCount: 0, viewerPeak: 1 })

    const closed = await app.inject({
      method: 'POST',
      url: `/api/desktop/observe/sessions/${session.id}/close?as=u1`,
      headers: desktopHeaders,
      payload: { reason: 'test' },
    })
    expect(closed.statusCode).toBe(200)

    const after = await app.inject({ method: 'GET', url: `/api/desktop/observe/sessions/${session.id}?as=u1` })
    expect(after.statusCode).toBe(200)
    expect((after.json() as { data: { session: { status: string } } }).data.session.status).toBe('closed')

    const audits = db.prepare(
      'SELECT action, result, actor_user_id, detail_json FROM audit_logs WHERE resource_id = ? ORDER BY seq',
    ).all(session.id) as unknown as Array<{
      action: string
      result: string
      actor_user_id: string
      detail_json: string
    }>
    const startAudit = audits.filter((row) => row.action === 'desktop.observe.start')
    expect(startAudit).toHaveLength(1)
    expect(startAudit[0]).toMatchObject({ result: 'success', actor_user_id: 'u1' })
    expect(JSON.parse(startAudit[0].detail_json)).toMatchObject({
      deviceId: 'dev_observe',
      desktopName: 'EAB-Agent-VD',
    })

    const deniedAudit = audits.find((row) => row.action === 'desktop.observe.view_denied')
    expect(deniedAudit).toMatchObject({ result: 'deny', actor_user_id: 'u2' })
    expect(JSON.parse(deniedAudit?.detail_json || '{}')).toMatchObject({
      reason: 'not-owner',
      sameCompany: true,
    })

    const controlAudits = audits.filter((row) => row.action === 'desktop.observe.control')
    expect(controlAudits.some((row) => {
      const detail = JSON.parse(row.detail_json || '{}')
      return detail.mode === 'acquire' && row.result === 'success'
    })).toBe(true)
    expect(controlAudits.some((row) => {
      const detail = JSON.parse(row.detail_json || '{}')
      return detail.mode === 'acquire' && row.result === 'failure' && detail.reason
    })).toBe(true)
    expect(controlAudits.some((row) => {
      const detail = JSON.parse(row.detail_json || '{}')
      return detail.mode === 'release' && row.result === 'success'
    })).toBe(true)

    const viewAudit = audits.find((row) => row.action === 'desktop.observe.view')
    expect(viewAudit).toMatchObject({ result: 'success', actor_user_id: 'u1' })
    expect(JSON.parse(viewAudit?.detail_json || '{}')).toMatchObject({
      viewerCount: 1,
      viewerPeak: 1,
      via: 'sse',
    })

    const closeAudit = audits.find((row) => row.action === 'desktop.observe.close')
    expect(closeAudit).toMatchObject({ result: 'success', actor_user_id: 'u1' })
    const closeDetail = JSON.parse(closeAudit?.detail_json || '{}')
    expect(closeDetail).toMatchObject({
      deviceId: 'dev_observe',
      reason: 'test',
      frameCount: 1,
      viewerPeak: 1,
      inputCount: 1,
      controlActive: false,
      hasFrame: true,
    })
    expect(closeDetail.frameBytes).toBeGreaterThan(0)
    expect(JSON.stringify(closeAudit)).not.toContain(PNG)

    const stream = await app.inject({
      method: 'GET',
      url: `/api/desktop/observe/sessions/${session.id}/stream?as=u1`,
    })
    expect(stream.statusCode).toBe(409)
  })
})
