/**
 * 云空间项目：文件放在服务端个人云空间，而不是任何一台电脑的磁盘。
 * 这组用例只覆盖「谁在哪建、文件落在哪、会话怎么绑」，不覆盖 UI。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { createLocalProject } from '../src/project/local-project.js'
import { subscribeChatEvents } from '../src/chat/chat-events.js'
import type { RequestActor } from '../src/auth/session.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-cloud-project-route-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'cloud-project-route', 'active', now)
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
    workspacesDir: join(dir, 'workspaces'),
    tmpDir: join(dir, 'tmp'),
    agentWorkerIdleMs: 60_000,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      status: 'active',
      deptId: 'd1',
      deptPath: '/c1/d1/',
      deptChain: [],
      roles: [],
    },
    person: {
      id: 'u1',
      name: '测试员工',
      title: null,
      deptId: 'd1',
      deptPath: '/c1/d1/',
      deptName: '测试部门',
      companyId: 'c1',
      companyName: '测试公司',
    },
  } as unknown as RequestActor
  return { app, db, dir, deps, actor }
}

type ProjectView = {
  id: string
  name: string
  origin: 'local' | 'cloud'
  deviceId: string | null
  rootPath: string
  projectPath: string
  deviceOnline: boolean
}

async function createCloud(app: ReturnType<typeof buildApp>, name: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/local-projects?as=u1',
    // 刻意不带 x-eab-desktop：云项目由服务端建目录，网页端也能建。
    payload: { origin: 'cloud', name },
  })
  expect(response.statusCode).toBe(200)
  return response.json() as { data: { project: ProjectView; created: boolean } }
}

describe('云空间项目接口', () => {
  it('网页端只给名字即可建云项目，目录落在个人云空间 projects/<名>/', async () => {
    const { app, dir } = makeApp()
    await app.ready()

    const { data } = await createCloud(app, '云上验收')
    expect(data.created).toBe(true)
    expect(data.project.origin).toBe('cloud')
    expect(data.project.deviceId).toBeNull()
    // 云项目没有「哪台电脑」，恒为可用。
    expect(data.project.deviceOnline).toBe(true)
    expect(data.project.projectPath).toMatch(/^projects\/.+$/)
    const slug = data.project.projectPath.slice('projects/'.length)
    expect(slug).toBe('云上验收')
    expect(data.project.rootPath).toBe(join(dir, 'workspaces', 'c1', 'user-u1', 'projects', slug))
    expect(existsSync(data.project.rootPath)).toBe(true)
  })

  it('同名再建不会覆盖已有项目，自动加序号', async () => {
    const { app } = makeApp()
    await app.ready()
    const first = await createCloud(app, '同名项目')
    const second = await createCloud(app, '同名项目')
    expect(second.data.created).toBe(true)
    expect(second.data.project.id).not.toBe(first.data.project.id)
    expect(second.data.project.projectPath).toBe('projects/同名项目-2')
  })

  it('列表可按来源过滤：origin=cloud 只给云项目，origin=local 只给本地项目', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    const projectRoot = join(dir, 'local-project')
    mkdirSync(projectRoot)
    const local = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const cloud = await createCloud(app, '云项目')

    const onlyCloud = await app.inject({ method: 'GET', url: '/api/local-projects?as=u1&origin=cloud' })
    expect(onlyCloud.statusCode).toBe(200)
    const cloudList = (onlyCloud.json() as { data: { projects: ProjectView[] } }).data.projects
    expect(cloudList.map((item) => item.id)).toEqual([cloud.data.project.id])
    expect(cloudList[0]).toMatchObject({ origin: 'cloud', deviceId: null, deviceOnline: true })

    const onlyLocal = await app.inject({ method: 'GET', url: '/api/local-projects?as=u1&origin=local' })
    expect(onlyLocal.statusCode).toBe(200)
    const localList = (onlyLocal.json() as { data: { projects: ProjectView[] } }).data.projects
    expect(localList.map((item) => item.id)).toEqual([local.id])
    expect(localList[0]).toMatchObject({ origin: 'local', deviceId: 'dev_test', projectPath: '' })

    const all = await app.inject({ method: 'GET', url: '/api/local-projects?as=u1' })
    expect((all.json() as { data: { projects: ProjectView[] } }).data.projects).toHaveLength(2)
  })

  it('会话归到云项目即放到云电脑上做，项目跟着会话走', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const cloud = await createCloud(app, '云上任务')
    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '云项目会话' },
    })
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id

    const assigned = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: cloud.data.project.id },
    })
    expect(assigned.statusCode).toBe(200)
    expect((assigned.json() as {
      data: { session: { projectMode: string; environment: string; deviceId: string | null; spaceKind: string; project: { id: string; origin: string } | null } }
    }).data.session).toMatchObject({
      projectMode: 'task',
      environment: 'cloud',
      deviceId: null,
      // spaceKind=local 表示「归某个项目」，云项目也算项目；文件在哪看 project.origin。
      spaceKind: 'local',
      project: { id: cloud.data.project.id, origin: 'cloud' },
    })

    const row = db.prepare('SELECT project_mode, environment, device_id, space_kind, space_id FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { project_mode: string; environment: string; device_id: string | null; space_kind: string; space_id: string }
    expect(row).toEqual({ project_mode: 'task', environment: 'cloud', device_id: null, space_kind: 'local', space_id: cloud.data.project.id })
  })

  it('云项目只能在云电脑上用：显式指到本地电脑被拒绝，切到云电脑则保留', async () => {
    const { app } = makeApp()
    await app.ready()
    const cloud = await createCloud(app, '云上只读')
    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '云项目执行位置' },
    })
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id

    const toLocal = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'local', deviceId: 'dev_test', projectId: cloud.data.project.id },
    })
    expect(toLocal.statusCode).toBe(400)
    expect(toLocal.body).toContain('只能在云电脑上使用')

    const toCloud = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud', projectId: cloud.data.project.id },
    })
    expect(toCloud.statusCode).toBe(200)
    expect((toCloud.json() as {
      data: { session: { projectMode: string; environment: string; deviceId: string | null; spaceKind: string; project: { id: string } | null } }
    }).data.session).toMatchObject({
      projectMode: 'task',
      environment: 'cloud',
      deviceId: null,
      spaceKind: 'local',
      project: { id: cloud.data.project.id },
    })
  })

  it('本地项目切到云电脑会被解除（不复用到云上）；显式把本地项目指给云电脑被拒绝', async () => {
    const { app, db, dir } = makeApp()
    await app.ready()
    const projectRoot = join(dir, 'device-project')
    mkdirSync(projectRoot)
    const local = createLocalProject(db, 'c1', 'u1', {
      path: projectRoot,
      rootRealPath: projectRoot,
      deviceId: 'dev_test',
    }).project
    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '本地项目切云' },
    })
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id

    const rejected = await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/runtime?as=u1`,
      payload: { target: 'cloud', projectId: local.id },
    })
    expect(rejected.statusCode).toBe(400)
    expect(rejected.body).toContain('只能在它那台电脑上使用')
  })

  it('删除云项目：项目内文件进个人云空间回收区、目录清掉，项目会话一并解除', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const cloud = await createCloud(app, '要删的云项目')
    const prefix = cloud.data.project.projectPath
    // saveUserWorkspaceFile 会把路径压成根目录下的单文件名，这里直接按 projects/<名>/ 造行与磁盘文件。
    const projectFile = join(cloud.data.project.rootPath, '回收我.md')
    writeFileSync(projectFile, '项目内文件', 'utf8')
    db.prepare(
      `INSERT INTO workspace_files
         (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, mime, created_at, updated_at)
       VALUES (?, ?, 'user', ?, ?, ?, ?, ?, 'text/markdown', ?, ?)`,
    ).run(
      'wf_project',
      'c1',
      'u1',
      'u1',
      `${prefix}/回收我.md`,
      '回收我.md',
      Buffer.byteLength('项目内文件', 'utf8'),
      Date.now(),
      Date.now(),
    )
    // 云空间根下的无关文件不能被项目删除误伤。
    const rootFile = join(cloud.data.project.rootPath, '..', '..', '留着我.md')
    writeFileSync(rootFile, '根目录文件', 'utf8')
    db.prepare(
      `INSERT INTO workspace_files
         (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, mime, created_at, updated_at)
       VALUES (?, ?, 'user', ?, ?, ?, ?, ?, 'text/markdown', ?, ?)`,
    ).run('wf_root', 'c1', 'u1', 'u1', '留着我.md', '留着我.md', Buffer.byteLength('根目录文件', 'utf8'), Date.now(), Date.now())
    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '要删的项目会话' },
    })
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id
    await app.inject({
      method: 'PATCH',
      url: `/api/chat/sessions/${sessionId}/space?as=u1`,
      payload: { spaceKind: 'local', spaceId: cloud.data.project.id },
    })

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/local-projects/${cloud.data.project.id}?as=u1`,
    })
    expect(removed.statusCode).toBe(200)
    expect((removed.json() as { data: Record<string, unknown> }).data).toMatchObject({
      deleted: true,
      origin: 'cloud',
      recycled: true,
      recycledFiles: 1,
    })

    // 目录整个清掉；项目内文件的行记了回收路径并软删；根目录同名文件不受影响。
    expect(existsSync(cloud.data.project.rootPath)).toBe(false)
    const recycledRow = db
      .prepare('SELECT deleted_at, recycled_path FROM workspace_files WHERE id = ?')
      .get('wf_project') as { deleted_at: number | null; recycled_path: string | null }
    expect(recycledRow.deleted_at).toBeTruthy()
    expect(recycledRow.recycled_path).toContain('_recycle')
    expect(existsSync(recycledRow.recycled_path as string)).toBe(true)
    const outsideRow = db
      .prepare('SELECT deleted_at FROM workspace_files WHERE id = ?')
      .get('wf_root') as { deleted_at: number | null }
    expect(outsideRow.deleted_at).toBeNull()

    const sessionRow = db
      .prepare('SELECT deleted_at FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { deleted_at: number | null }
    expect(sessionRow.deleted_at).toBeTruthy()

    const list = await app.inject({ method: 'GET', url: '/api/local-projects?as=u1&origin=cloud' })
    expect((list.json() as { data: { projects: ProjectView[] } }).data.projects).toHaveLength(0)
  })
})

describe('项目列表跨端同步', () => {
  it('项目新建/改名/删除都会通知同一员工的其它页面', async () => {
    const { app } = makeApp()
    await app.ready()
    const events: Array<{ action: string; projectId: string; userId: string; origin: string }> = []
    const off = subscribeChatEvents((event) => {
      if (event.type !== 'project') return
      events.push({ action: event.action, projectId: event.projectId, userId: event.userId, origin: event.origin })
    })
    try {
      const cloud = await createCloud(app, '同步验证项目')
      const projectId = cloud.data.project.id
      const renamed = await app.inject({
        method: 'PATCH',
        url: `/api/local-projects/${projectId}?as=u1`,
        payload: { name: '同步验证项目改名' },
      })
      expect(renamed.statusCode).toBe(200)
      const removed = await app.inject({ method: 'DELETE', url: `/api/local-projects/${projectId}?as=u1` })
      expect(removed.statusCode).toBe(200)

      expect(events.map((event) => event.action)).toEqual(['created', 'updated', 'deleted'])
      expect(events.every((event) => event.projectId === projectId)).toBe(true)
      expect(events.every((event) => event.userId === 'u1')).toBe(true)
      expect(events.every((event) => event.origin === 'cloud')).toBe(true)
    } finally {
      off()
    }
  })
})