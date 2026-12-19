import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { createLocalProject } from '../src/project/local-project.js'
import { createWorkTask } from '../src/work/work-tasks.js'
import { relationalStoreFor } from '../src/backends/relational-store.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-runtime-route-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-runtime-route', 'active', now)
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
  return { app, db, dir }
}

async function createSession(app: ReturnType<typeof buildApp>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat/sessions?as=u1',
    payload: { title: '执行位置测试' },
  })
  expect(response.statusCode).toBe(200)
  return (response.json() as { data: { session: { id: string } } }).data.session.id
}

const desktopHeaders = {
  'x-eab-desktop': '1',
  'x-eab-desktop-device': 'dev_test',
}

async function registerDesktop(app: ReturnType<typeof buildApp>) {
  return registerDesktopDevice(app, 'dev_test', '测试电脑')
}

async function registerDesktopDevice(
  app: ReturnType<typeof buildApp>,
  deviceId: string,
  name: string,
  as = 'u1',
) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/desktop/bridge/register?as=${as}`,
    headers: {
      'x-eab-desktop': '1',
      'x-eab-desktop-device': deviceId,
    },
    payload: { deviceId, name, platform: 'win32' },
  })
  expect(response.statusCode).toBe(200)
}

describe('会话执行位置接口', () => {
  it('对话切换到云电脑后，再切本地电脑可以不选项目', async () => {
    const { app, db } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const sessionId = await createSession(app)

    const cloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud' },
    })
    expect(cloud.statusCode).toBe(200)
    expect((cloud.json() as { data: { session: { projectMode: string; environment: string; spaceKind: string } } })
      .data.session).toMatchObject({ projectMode: 'task', environment: 'cloud', spaceKind: 'cloud' })

    const local = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null },
    })
    expect(local.statusCode).toBe(200)
    const body = local.json() as {
      data: { session: { projectMode: string; environment: string; deviceId: string; spaceKind: string; project: unknown } }
    }
    expect(body.data.session).toMatchObject({
      projectMode: 'task',
      environment: 'local',
      deviceId: 'dev_test',
      spaceKind: 'cloud',
      project: null,
    })
    const row = db.prepare('SELECT project_mode, environment, device_id, space_kind FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { project_mode: string; environment: string; device_id: string; space_kind: string }
    expect(row).toEqual({ project_mode: 'task', environment: 'local', device_id: 'dev_test', space_kind: 'cloud' })
  })

  it('本地项目跟随电脑；切回对话保留项目，切云电脑自动解除本地项目（云上另建云项目）', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const projectRoot = join(dir, 'demo-project')
    mkdirSync(projectRoot)
    const project = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const sessionId = await createSession(app)

    const local = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: project.id },
    })
    expect(local.statusCode).toBe(200)
    // 项目里选电脑＝干这件项目的活，升成工作任务。
    expect((local.json() as { data: { session: { projectMode: string; environment: string; spaceKind: string } } }).data.session)
      .toMatchObject({ projectMode: 'task', environment: 'local', spaceKind: 'local' })

    const chat = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'chat', projectId: project.id },
    })
    expect(chat.statusCode).toBe(200)
    // 「对话」= 不派给电脑：项目留着（文件仍归项目），执行位置清空，芯片只有一个选中项。
    expect((chat.json() as { data: { session: { projectMode: string; environment: string; deviceId: string | null; project: { id: string } } } })
      .data.session).toMatchObject({ projectMode: 'chat', environment: 'none', deviceId: null, project: { id: project.id } })
    const chatRow = db.prepare('SELECT environment, device_id, space_kind, space_id FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { environment: string; device_id: string | null; space_kind: string; space_id: string }
    expect(chatRow).toEqual({ environment: 'none', device_id: null, space_kind: 'local', space_id: project.id })

    // 再点回这台电脑：项目保留，执行位置回到本地电脑。
    const boundAgain = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: project.id },
    })
    expect(boundAgain.statusCode).toBe(200)
    expect((boundAgain.json() as { data: { session: { projectMode: string; environment: string; deviceId: string; spaceKind: string } } })
      .data.session).toMatchObject({ projectMode: 'task', environment: 'local', deviceId: 'dev_test', spaceKind: 'local' })

    const cloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud' },
    })
    expect(cloud.statusCode).toBe(200)
    // 项目自带来源：本地项目只跟本地电脑走，切到云电脑就解除归属（文件各用各的）。
    const body = cloud.json() as {
      data: { session: { projectMode: string; environment: string; deviceId: string | null; spaceKind: string; project: { id: string } | null } }
    }
    expect(body.data.session).toMatchObject({
      projectMode: 'task',
      environment: 'cloud',
      deviceId: null,
      spaceKind: 'cloud',
      project: null,
    })
    const cloudRow = db.prepare('SELECT environment, device_id, space_kind, space_id FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { environment: string; device_id: string | null; space_kind: string; space_id: string | null }
    expect(cloudRow).toEqual({ environment: 'cloud', device_id: null, space_kind: 'cloud', space_id: null })
  })

  it('网页端列出同账号在线电脑，并可把会话远程切到其中一台', async () => {
    const { app, db } = makeApp()
    await app.ready()
    await registerDesktopDevice(app, 'dev_test', 'DESKTOP-LK59VNR')
    await registerDesktopDevice(app, 'dev_remote', 'DESKTOP-REMOTE')

    const list = await app.inject({
      method: 'GET',
      url: '/api/desktop/devices?as=u1',
    })
    expect(list.statusCode).toBe(200)
    const devices = (list.json() as {
      data: { devices: Array<{ deviceId: string; name: string; platform: string }> }
    }).data.devices
    expect(devices.map((device) => device.deviceId).sort()).toEqual(['dev_remote', 'dev_test'])
    expect(devices.find((device) => device.deviceId === 'dev_remote')).toMatchObject({
      name: 'DESKTOP-REMOTE',
      platform: 'win32',
    })

    const sessionId = await createSession(app)
    // 不带任何桌面请求头，模拟网页端选择同账号的另一台在线电脑。
    const local = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'local', deviceId: 'dev_remote', projectId: null },
    })
    expect(local.statusCode).toBe(200)
    expect((local.json() as { data: { session: { environment: string; deviceId: string } } }).data.session)
      .toMatchObject({ environment: 'local', deviceId: 'dev_remote' })
    const row = db.prepare('SELECT project_mode, environment, device_id FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { project_mode: string; environment: string; device_id: string }
    // 对话会话挑一台电脑只换执行位置，不把会话升级成工作任务。
    expect(row).toEqual({ project_mode: 'chat', environment: 'local', device_id: 'dev_remote' })
  })

  it('对话会话绑电脑后仍是对话；显式要任务才算任务', async () => {
    const { app, db } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const sessionId = await createSession(app)

    const bound = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null, projectMode: 'chat' },
    })
    expect(bound.statusCode).toBe(200)
    expect((bound.json() as { data: { session: { projectMode: string; environment: string; deviceId: string } } })
      .data.session).toMatchObject({ projectMode: 'chat', environment: 'local', deviceId: 'dev_test' })

    const asTask = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null, projectMode: 'task' },
    })
    expect(asTask.statusCode).toBe(200)
    expect((asTask.json() as { data: { session: { projectMode: string } } }).data.session)
      .toMatchObject({ projectMode: 'task' })

    // 工作任务再换电脑仍保持任务，不会因为没传 projectMode 退回对话。
    const stillTask = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null },
    })
    expect((stillTask.json() as { data: { session: { projectMode: string } } }).data.session)
      .toMatchObject({ projectMode: 'task' })

    const backToChat = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'chat', projectId: null },
    })
    expect((backToChat.json() as { data: { session: { projectMode: string; environment: string; deviceId: string | null } } })
      .data.session).toMatchObject({ projectMode: 'chat', environment: 'none', deviceId: null })
    const row = db.prepare('SELECT project_mode, environment, device_id FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { project_mode: string; environment: string; device_id: string | null }
    expect(row).toEqual({ project_mode: 'chat', environment: 'none', device_id: null })
  })

  it('非法 projectMode 被拒绝', async () => {
    const { app } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const sessionId = await createSession(app)
    const bad = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null, projectMode: 'weird' },
    })
    expect(bad.statusCode).toBe(400)
  })

  it('本地电脑自动标记虚拟桌面，页面不再传 desktopMode；离开本地电脑回当前桌面', async () => {
    const { app, db } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const sessionId = await createSession(app)

    const local = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null },
    })
    expect(local.statusCode).toBe(200)
    expect((local.json() as { data: { session: { environment: string; desktopMode: string } } }).data.session)
      .toMatchObject({ environment: 'local', desktopMode: 'virtual' })
    expect(db.prepare('SELECT desktop_mode FROM chat_sessions WHERE id = ?').get(sessionId))
      .toEqual({ desktop_mode: 'virtual' })

    // 即使旧客户端还传 current，也按桌面端内置虚拟桌面落库，避免页面又把选择权放回来。
    const legacy = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null, desktopMode: 'current' },
    })
    expect(legacy.statusCode).toBe(200)
    expect(db.prepare('SELECT desktop_mode FROM chat_sessions WHERE id = ?').get(sessionId))
      .toEqual({ desktop_mode: 'virtual' })

    // 虚拟桌面只属于本地电脑：切云电脑必须回当前桌面，避免云端会话残留隔离标记。
    const cloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud' },
    })
    expect(cloud.statusCode).toBe(200)
    expect((cloud.json() as { data: { session: { desktopMode: string; environment: string } } }).data.session)
      .toMatchObject({ desktopMode: 'current', environment: 'cloud' })
    expect(db.prepare('SELECT desktop_mode FROM chat_sessions WHERE id = ?').get(sessionId))
      .toEqual({ desktop_mode: 'current' })
  })

  it('非法 desktopMode 被拒绝', async () => {
    const { app } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const sessionId = await createSession(app)
    const bad = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null, desktopMode: 'sandbox' },
    })
    expect(bad.statusCode).toBe(400)
  })

  it('设备列表不会混入其他员工的电脑', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const now = Date.now()
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('u2', 'c1', 'd1', '/c1/d1/', '另一位员工', 'active', now, now)
    await registerDesktopDevice(app, 'dev_user_one', '员工一电脑', 'u1')
    await registerDesktopDevice(app, 'dev_user_two', '员工二电脑', 'u2')

    const list = await app.inject({
      method: 'GET',
      url: '/api/desktop/devices?as=u1',
    })
    expect(list.statusCode).toBe(200)
    const ids = (list.json() as { data: { devices: Array<{ deviceId: string }> } }).data.devices
      .map((device) => device.deviceId)
    expect(ids).toEqual(['dev_user_one'])
  })

  it('网页端不选设备或选择未知设备时不能切到本地执行', async () => {
    const { app } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)
    const missing = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'local' },
    })
    expect(missing.statusCode).toBe(400)

    const unknown = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'local', deviceId: 'dev_not_online' },
    })
    expect(unknown.statusCode).toBe(409)
  })

  it('任务运行中禁止切换执行位置', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)
    await createWorkTask(relationalStoreFor(db), {
      companyId: 'c1',
      userId: 'u1',
      sessionId,
      title: '运行中的任务',
      goal: '验证切换保护',
      environment: 'cloud',
      permissionMode: 'smart',
    })
    db.prepare('UPDATE work_tasks SET status = ? WHERE session_id = ?').run('running', sessionId)

    const blocked = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud' },
    })
    expect(blocked.statusCode).toBe(409)
    expect((blocked.json() as { code: string }).code).toBe('EAB_CONFLICT')
  })
})
