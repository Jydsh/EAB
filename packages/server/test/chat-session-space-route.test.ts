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
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-space-route-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-space-route', 'active', now)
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
    payload: { title: '项目归属测试' },
  })
  expect(response.statusCode).toBe(200)
  return (response.json() as { data: { session: { id: string } } }).data.session.id
}

const desktopHeaders = {
  'x-eab-desktop': '1',
  'x-eab-desktop-device': 'dev_test',
}

async function registerDesktop(app: ReturnType<typeof buildApp>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/desktop/bridge/register?as=u1',
    headers: desktopHeaders,
    payload: { deviceId: 'dev_test', name: '测试电脑', platform: 'win32' },
  })
  expect(response.statusCode).toBe(200)
}

describe('会话归属接口', () => {
  it('把已有会话归入本地项目即指向那台电脑，再退回云空间', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    const projectRoot = join(dir, 'demo-project')
    mkdirSync(projectRoot)
    const project = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const sessionId = await createSession(app)

    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: project.id },
    })
    expect(moved.statusCode).toBe(200)
    const movedData = moved.json() as {
      data: {
        moved: boolean
        session: {
          spaceKind: string
          spaceId: string
          environment: string
          deviceId: string
          project: { name: string; deviceId: string }
        }
      }
    }
    expect(movedData.data.moved).toBe(true)
    expect(movedData.data.session.spaceKind).toBe('local')
    expect(movedData.data.session.spaceId).toBe(project.id)
    // 项目自带来源：本地项目只能在那台电脑上做，归入即把执行位置指过去并升成工作任务。
    expect(movedData.data.session.environment).toBe('local')
    expect(movedData.data.session.deviceId).toBe('dev_test')
    expect(movedData.data.session.project.name).toBe('demo-project')

    const row = db.prepare('SELECT space_kind, space_id, environment, device_id FROM chat_sessions WHERE id = ?').get(sessionId) as {
      space_kind: string
      space_id: string | null
      environment: string
      device_id: string | null
    }
    expect(row.space_kind).toBe('local')
    expect(row.space_id).toBe(project.id)
    expect(row.environment).toBe('local')
    expect(row.device_id).toBe('dev_test')

    const back = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'cloud' },
    })
    expect(back.statusCode).toBe(200)
    const after = db.prepare('SELECT space_kind, space_id, environment, device_id FROM chat_sessions WHERE id = ?').get(sessionId) as {
      space_kind: string
      space_id: string | null
      environment: string
      device_id: string | null
    }
    expect(after.space_kind).toBe('cloud')
    expect(after.space_id).toBeNull()
    // 只取消项目归属：执行位置仍在这台电脑上，不会凭空改到云。
    expect(after.environment).toBe('local')
    expect(after.device_id).toBe('dev_test')
  })

  it('本地电脑上的对话归到项目，即升成工作任务并绑项目电脑', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const projectRoot = join(dir, 'computer-project')
    mkdirSync(projectRoot)
    const project = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const sessionId = await createSession(app)

    const bound = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: null },
    })
    expect(bound.statusCode).toBe(200)
    expect((bound.json() as { data: { session: { projectMode: string; environment: string } } }).data.session)
      .toMatchObject({ projectMode: 'chat', environment: 'local' })

    const assigned = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: project.id },
    })
    expect(assigned.statusCode).toBe(200)
    expect((assigned.json() as { data: { session: { projectMode: string; environment: string; deviceId: string; spaceKind: string } } })
      .data.session).toMatchObject({ projectMode: 'task', environment: 'local', deviceId: 'dev_test', spaceKind: 'local' })

    const row = db.prepare('SELECT project_mode, environment, device_id, space_kind, space_id FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { project_mode: string; environment: string; device_id: string; space_kind: string; space_id: string }
    expect(row).toEqual({ project_mode: 'task', environment: 'local', device_id: 'dev_test', space_kind: 'local', space_id: project.id })
  })

  it('云电脑上的会话归到本地项目，会切到那台电脑上做这个项目', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const projectRoot = join(dir, 'cloud-project')
    mkdirSync(projectRoot)
    const project = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const sessionId = await createSession(app)

    const cloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud' },
    })
    expect(cloud.statusCode).toBe(200)

    const assigned = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: project.id },
    })
    expect(assigned.statusCode).toBe(200)
    expect((assigned.json() as {
      data: { session: { projectMode: string; environment: string; deviceId: string | null; spaceKind: string; project: { id: string } | null } }
    }).data.session).toMatchObject({
      projectMode: 'task',
      environment: 'local',
      deviceId: 'dev_test',
      spaceKind: 'local',
      project: { id: project.id },
    })

    const row = db.prepare('SELECT project_mode, environment, device_id, space_kind, space_id FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { project_mode: string; environment: string; device_id: string | null; space_kind: string; space_id: string }
    expect(row).toEqual({ project_mode: 'task', environment: 'local', device_id: 'dev_test', space_kind: 'local', space_id: project.id })
  })

  it('已有项目任务的会话不能取消项目或换项目，但可以切到云电脑', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    await registerDesktop(app)
    const projectRoot = join(dir, 'bound-project')
    mkdirSync(projectRoot)
    const project = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const otherRoot = join(dir, 'other-project')
    mkdirSync(otherRoot)
    const other = createLocalProject(db, 'c1', 'u1', {
      path: otherRoot,
      rootRealPath: otherRoot,
      deviceId: 'dev_test',
    }).project
    const sessionId = await createSession(app)

    const assigned = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: project.id },
    })
    expect(assigned.statusCode).toBe(200)
    await createWorkTask(relationalStoreFor(db), {
      companyId: 'c1',
      userId: 'u1',
      sessionId,
      projectId: project.id,
      deviceId: 'dev_test',
      title: '绑定项目的任务',
      goal: '验证会话不能脱离项目',
      environment: 'local',
      permissionMode: 'smart',
    })
    // 只验证归属保护：把任务收尾，免得「运行中任务禁止切换」先拦下来。
    db.prepare('UPDATE work_tasks SET status = ? WHERE session_id = ?').run('completed', sessionId)

    const toCloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'cloud' },
    })
    expect(toCloud.statusCode).toBe(409)
    expect(toCloud.body).toContain('不能换项目或取消项目')

    // 换执行位置到云电脑：本地项目留在那台电脑上，会话解除本地项目归属（云上用云空间/云项目）。
    const runtimeToCloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud' },
    })
    expect(runtimeToCloud.statusCode).toBe(200)
    expect((runtimeToCloud.json() as {
      data: { session: { projectMode: string; environment: string; deviceId: string | null; spaceKind: string; project: { id: string } | null } }
    }).data.session).toMatchObject({
      projectMode: 'task',
      environment: 'cloud',
      deviceId: null,
      spaceKind: 'cloud',
      project: null,
    })

    // 切回本地电脑：项目还在，设备重新取请求头里的那台。
    const runtimeToLocal = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      headers: desktopHeaders,
      payload: { target: 'local', projectId: project.id },
    })
    expect(runtimeToLocal.statusCode).toBe(200)
    expect((runtimeToLocal.json() as { data: { session: { environment: string; deviceId: string } } }).data.session)
      .toMatchObject({ environment: 'local', deviceId: 'dev_test' })

    const toOther = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: other.id },
    })
    expect(toOther.statusCode).toBe(409)

    const sameProject = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: project.id },
    })
    expect(sameProject.statusCode).toBe(200)
    const row = db.prepare('SELECT space_kind, space_id FROM chat_sessions WHERE id = ?').get(sessionId) as {
      space_kind: string
      space_id: string | null
    }
    expect(row.space_kind).toBe('local')
    expect(row.space_id).toBe(project.id)
  })

  it('项目里的历史任务没带 project_id 时也不能把会话移出项目', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    const projectRoot = join(dir, 'legacy-project')
    mkdirSync(projectRoot)
    const project = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const sessionId = await createSession(app)
    const assigned = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: project.id },
    })
    expect(assigned.statusCode).toBe(200)
    db.prepare(
      `UPDATE chat_sessions SET project_mode = 'task', environment = 'local', device_id = ? WHERE id = ?`,
    ).run('dev_test', sessionId)
    await createWorkTask(relationalStoreFor(db), {
      companyId: 'c1',
      userId: 'u1',
      sessionId,
      projectId: null,
      deviceId: 'dev_test',
      title: '历史任务没带项目',
      goal: '验证会话仍被项目锁定',
      environment: 'local',
      permissionMode: 'smart',
    })

    const toCloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'cloud' },
    })
    expect(toCloud.statusCode).toBe(409)
    expect(toCloud.body).toContain('不能换项目或取消项目')
  })

  it('拒绝不存在的项目和不存在的会话', async () => {
    const { app } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)

    const badProject = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: 'lp_missing' },
    })
    expect(badProject.statusCode).toBe(404)

    const badSession = await app.inject({
      method: 'PATCH',
      url: '/api/chat/sessions/chat_missing/space?as=u1',
      payload: { spaceKind: 'cloud' },
    })
    expect(badSession.statusCode).toBe(404)
  })

  it('空会话不出现在对话列表，首条用户消息后才出现', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)

    const before = await app.inject({ method: 'GET', url: '/api/chat/sessions?as=u1' })
    expect(before.statusCode).toBe(200)
    const beforeIds = (before.json() as { data: { sessions: Array<{ id: string }> } })
      .data.sessions.map((row) => row.id)
    expect(beforeIds).not.toContain(sessionId)

    db.prepare(
      `INSERT INTO chat_messages
         (id, company_id, session_id, user_id, role, text, model_id, model_name, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('m_first_user', 'c1', sessionId, 'u1', 'user', '第一条用户消息', null, null, null, Date.now())

    const after = await app.inject({ method: 'GET', url: '/api/chat/sessions?as=u1' })
    const afterIds = (after.json() as { data: { sessions: Array<{ id: string }> } })
      .data.sessions.map((row) => row.id)
    expect(afterIds).toContain(sessionId)
  })
})
