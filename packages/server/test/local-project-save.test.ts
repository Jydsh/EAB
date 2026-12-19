/**
 * 文件浏览器保存通道：PUT /api/local-projects/:id/file。
 * 重点不是「能写」，而是三条边界——外部改过要 409、force 才允许覆盖、只读项目不给写。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { createCloudProject } from '../src/project/local-project.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-project-save-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'project-save', 'active', now)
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

  // 用云项目：deviceId 为空，读写都落在服务端本机，单测里没有在线桌面设备也能跑。
  // 桌面端走 bridge 的那条分支由真机验收覆盖。
  const userDir = join(dir, 'workspaces', 'c1', 'user-u1')
  mkdirSync(userDir, { recursive: true })
  const { project } = createCloudProject(db, 'c1', 'u1', userDir, { name: '保存验证' })
  const root = project.rootPath
  return { app, db, dir, root, project }
}

async function put(app: ReturnType<typeof buildApp>, projectId: string, payload: Record<string, unknown>) {
  return app.inject({
    method: 'PUT',
    url: `/api/local-projects/${projectId}/file?as=u1`,
    payload,
  })
}

describe('项目文件保存', () => {
  it('新建文本文件：落盘、回显大小与 updatedAt', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    const response = await put(app, project.id, { path: '说明.md', text: '# 新文件\n第二行\n' })
    expect(response.statusCode).toBe(200)
    const data = (response.json() as { data: { path: string; size: number; created: boolean; updatedAt: number } }).data
    expect(data.created).toBe(true)
    expect(data.size).toBeGreaterThan(0)
    expect(data.updatedAt).toBeGreaterThan(0)
    expect(readFileSync(join(root, '说明.md'), 'utf8')).toBe('# 新文件\n第二行\n')
  })

  it('带着刚读到的 mtime 保存已有文件：直接通过', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, 'a.txt'), '旧内容', 'utf8')
    const read = await app.inject({ method: 'GET', url: `/api/local-projects/${project.id}/file?as=u1&path=a.txt` })
    expect(read.statusCode).toBe(200)
    const stat = await app.inject({ method: 'GET', url: `/api/local-projects/${project.id}/files?as=u1&path=` })
    expect(stat.statusCode).toBe(200)
    const listed = (stat.json() as { data: { entries: Array<{ path: string; updatedAt: number }> } }).data.entries
      .find((entry) => entry.path === 'a.txt')
    expect(listed?.updatedAt).toBeGreaterThan(0)
    const saved = await put(app, project.id, { path: 'a.txt', text: '新内容', baseUpdatedAt: listed!.updatedAt })
    expect(saved.statusCode).toBe(200)
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('新内容')
  })

  it('外部已经改过（mtime 对不上）：409，且不写盘', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, 'b.txt'), '别人先写的一版', 'utf8')
    const stale = Date.now() - 60_000
    const response = await put(app, project.id, { path: 'b.txt', text: '我要盖掉', baseUpdatedAt: stale })
    expect(response.statusCode).toBe(409)
    expect((response.json() as { code: string }).code).toBe('EAB_CONFLICT')
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('别人先写的一版')
  })

  it('force=true：允许覆盖冲突', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, 'c.txt'), '旧的一版', 'utf8')
    const response = await put(app, project.id, {
      path: 'c.txt',
      text: '强行覆盖后的一版',
      baseUpdatedAt: Date.now() - 60_000,
      force: true,
    })
    expect(response.statusCode).toBe(200)
    expect((response.json() as { data: { forced: boolean } }).data.forced).toBe(true)
    expect(readFileSync(join(root, 'c.txt'), 'utf8')).toBe('强行覆盖后的一版')
  })

  it('只读项目不给写：403', async () => {
    const { app, db, root, project } = makeApp()
    await app.ready()
    db.prepare('UPDATE user_local_spaces SET mode = ? WHERE id = ?').run('read_only', project.id)
    const response = await put(app, project.id, { path: 'd.txt', text: '不许写' })
    expect(response.statusCode).toBe(403)
    expect(existsSync(join(root, 'd.txt'))).toBe(false)
  })

  it('路径指向目录：400，错误信息说清不是文件', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    mkdirSync(join(root, 'sub'))
    const response = await put(app, project.id, { path: 'sub', text: 'x' })
    expect(response.statusCode).toBe(400)
  })

  it('缺少路径：400', async () => {
    const { app, project } = makeApp()
    await app.ready()
    const response = await put(app, project.id, { text: 'x' })
    expect(response.statusCode).toBe(400)
  })

  it('另存为落到新路径：200，created 为 true，原文件不动', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, '原稿.md'), '原稿内容', 'utf8')
    const response = await put(app, project.id, { path: '原稿（副本）.md', text: '副本内容', mustBeNew: true })
    expect(response.statusCode).toBe(200)
    const data = (response.json() as { data: { created: boolean; mustBeNew: boolean } }).data
    expect(data.created).toBe(true)
    expect(data.mustBeNew).toBe(true)
    expect(readFileSync(join(root, '原稿（副本）.md'), 'utf8')).toBe('副本内容')
    expect(readFileSync(join(root, '原稿.md'), 'utf8')).toBe('原稿内容')
  })

  it('另存为撞上已有文件：409，且不动那个文件', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, '占位.md'), '别人的内容', 'utf8')
    const response = await put(app, project.id, { path: '占位.md', text: '想盖掉', mustBeNew: true })
    expect(response.statusCode).toBe(409)
    expect((response.json() as { code: string }).code).toBe('EAB_CONFLICT')
    expect(readFileSync(join(root, '占位.md'), 'utf8')).toBe('别人的内容')
  })
})
