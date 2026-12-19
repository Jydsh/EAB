/**
 * 目录树上的三条写操作：POST /mkdir、POST /rename、DELETE /file。
 * 边界优先级：只读项目不给写 > 路径不存在/非法 > 撞名（只 409 不覆盖）> 正常落盘。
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
  const dir = mkdtempSync(join(tmpdir(), 'eab-project-entries-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'project-entries', 'active', now)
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

  // 云项目 deviceId 为空：写操作落在服务端本机目录，单测里不依赖在线桌面设备。
  const userDir = join(dir, 'workspaces', 'c1', 'user-u1')
  mkdirSync(userDir, { recursive: true })
  const { project } = createCloudProject(db, 'c1', 'u1', userDir, { name: '目录操作验证' })
  const root = project.rootPath
  return { app, db, dir, root, project }
}

async function mkdir(app: ReturnType<typeof buildApp>, projectId: string, path: string) {
  return app.inject({ method: 'POST', url: `/api/local-projects/${projectId}/mkdir?as=u1`, payload: { path } })
}

async function rename(app: ReturnType<typeof buildApp>, projectId: string, path: string, name: string) {
  return app.inject({ method: 'POST', url: `/api/local-projects/${projectId}/rename?as=u1`, payload: { path, name } })
}

async function remove(app: ReturnType<typeof buildApp>, projectId: string, path: string) {
  return app.inject({
    method: 'DELETE',
    url: `/api/local-projects/${projectId}/file?as=u1&path=${encodeURIComponent(path)}`,
  })
}

async function move(app: ReturnType<typeof buildApp>, projectId: string, path: string, to: string) {
  return app.inject({ method: 'POST', url: `/api/local-projects/${projectId}/move?as=u1`, payload: { path, to } })
}

describe('项目目录树写操作', () => {
  it('新建文件夹：落盘；同名再建不报错，回 created=false', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    const first = await mkdir(app, project.id, '归档')
    expect(first.statusCode).toBe(200)
    expect((first.json() as { data: { created: boolean; path: string } }).data.created).toBe(true)
    expect(existsSync(join(root, '归档'))).toBe(true)

    const again = await mkdir(app, project.id, '归档')
    expect(again.statusCode).toBe(200)
    const data = (again.json() as { data: { created: boolean; existed: boolean } }).data
    expect(data.created).toBe(false)
    expect(data.existed).toBe(true)
  })

  it('新建文件夹撞上同名文件：409，不覆盖文件', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, '占位'), '内容', 'utf8')
    const response = await mkdir(app, project.id, '占位')
    expect(response.statusCode).toBe(409)
    expect(readFileSync(join(root, '占位'), 'utf8')).toBe('内容')
  })

  it('改名：文件与目录都能改，旧名字消失', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    mkdirSync(join(root, '旧目录'))
    writeFileSync(join(root, '旧目录', 'a.md'), 'A', 'utf8')

    const file = await rename(app, project.id, '旧目录/a.md', 'b.md')
    expect(file.statusCode).toBe(200)
    expect((file.json() as { data: { from: string; to: string; renamed: boolean } }).data.renamed).toBe(true)
    expect(existsSync(join(root, '旧目录', 'b.md'))).toBe(true)
    expect(existsSync(join(root, '旧目录', 'a.md'))).toBe(false)

    const dir = await rename(app, project.id, '旧目录', '新目录')
    expect(dir.statusCode).toBe(200)
    expect(existsSync(join(root, '新目录', 'b.md'))).toBe(true)
    expect(existsSync(join(root, '旧目录'))).toBe(false)
  })

  it('改名撞上同层已有条目：409，两边都还在', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, '甲.md'), '甲', 'utf8')
    writeFileSync(join(root, '乙.md'), '乙', 'utf8')
    const response = await rename(app, project.id, '甲.md', '乙.md')
    expect(response.statusCode).toBe(409)
    expect((response.json() as { code: string }).code).toBe('EAB_CONFLICT')
    expect(readFileSync(join(root, '甲.md'), 'utf8')).toBe('甲')
    expect(readFileSync(join(root, '乙.md'), 'utf8')).toBe('乙')
  })

  it('名字里带路径分隔符或 Windows 保留字符：400', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, 'a.md'), 'A', 'utf8')
    for (const bad of ['x/y.md', 'x:y.md', 'x*y.md', '..']) {
      const response = await rename(app, project.id, 'a.md', bad)
      expect(response.statusCode).toBe(400)
    }
    expect(readFileSync(join(root, 'a.md'), 'utf8')).toBe('A')
  })

  it('改名路径不存在：404', async () => {
    const { app, project } = makeApp()
    await app.ready()
    const response = await rename(app, project.id, '不存在.md', '新.md')
    expect(response.statusCode).toBe(404)
  })

  it('删除文件：落盘消失；删除目录整棵删且回报文件数；项目根不能被删', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, '临时.md'), 'x', 'utf8')
    mkdirSync(join(root, '整个删掉', 'sub'), { recursive: true })
    writeFileSync(join(root, '整个删掉', 'a.md'), 'a', 'utf8')
    writeFileSync(join(root, '整个删掉', 'sub', 'b.md'), 'bb', 'utf8')

    const file = await remove(app, project.id, '临时.md')
    expect(file.statusCode).toBe(200)
    expect((file.json() as { data: { deleted: boolean; type: string } }).data).toMatchObject({ deleted: true, type: 'file' })
    expect(existsSync(join(root, '临时.md'))).toBe(false)

    const dir = await remove(app, project.id, '整个删掉')
    expect(dir.statusCode).toBe(200)
    const payload = (dir.json() as { data: { deleted: boolean; type: string; files: number } }).data
    expect(payload).toMatchObject({ deleted: true, type: 'dir', files: 2 })
    expect(existsSync(join(root, '整个删掉'))).toBe(false)

    // 根目录本身不允许删：删掉整个项目不该从「删一个文件」这条路由上去。
    expect((await remove(app, project.id, '')).statusCode).toBe(400)
    expect(existsSync(root)).toBe(true)
  })

  it('移动：文件与文件夹都能换层，名字不变；空 to 表示项目根', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    mkdirSync(join(root, '归档', '深一层'), { recursive: true })
    mkdirSync(join(root, '外层'), { recursive: true })
    writeFileSync(join(root, 'a.md'), 'A', 'utf8')

    const file = await move(app, project.id, 'a.md', '归档')
    expect(file.statusCode).toBe(200)
    const fileData = (file.json() as { data: { from: string; to: string; moved: boolean; type: string } }).data
    expect(fileData).toMatchObject({ from: 'a.md', to: '归档/a.md', moved: true, type: 'file' })
    expect(existsSync(join(root, 'a.md'))).toBe(false)
    expect(readFileSync(join(root, '归档', 'a.md'), 'utf8')).toBe('A')

    // 整棵文件夹换层：子目录跟着走，回文件数。
    const dir = await move(app, project.id, '归档', '外层')
    expect(dir.statusCode).toBe(200)
    const dirData = (dir.json() as { data: { from: string; to: string; files: number; type: string } }).data
    expect(dirData).toMatchObject({ from: '归档', to: '外层/归档', type: 'dir', files: 1 })
    expect(existsSync(join(root, '外层', '归档', '深一层'))).toBe(true)
    expect(existsSync(join(root, '外层', '归档', 'a.md'))).toBe(true)

    // 空 to 回到项目根，名字保持原样。
    const back = await move(app, project.id, '外层/归档', '')
    expect(back.statusCode).toBe(200)
    expect(existsSync(join(root, '归档', 'a.md'))).toBe(true)
  })

  it('移动的拒绝面：目标已存在 409、搬进自己子目录 400、目标不存在 404、根目录不能搬 400', async () => {
    const { app, root, project } = makeApp()
    await app.ready()
    mkdirSync(join(root, '甲', '乙'), { recursive: true })
    mkdirSync(join(root, '目标'), { recursive: true })
    writeFileSync(join(root, '甲', '同名.md'), '甲', 'utf8')
    writeFileSync(join(root, '目标', '同名.md'), '目标里的同名', 'utf8')

    // 目标目录里已经有同名条目：409，两边都原样保留。
    expect((await move(app, project.id, '甲/同名.md', '目标')).statusCode).toBe(409)
    expect(readFileSync(join(root, '甲', '同名.md'), 'utf8')).toBe('甲')
    expect(readFileSync(join(root, '目标', '同名.md'), 'utf8')).toBe('目标里的同名')

    // 把文件夹搬进它自己的子目录：400。
    expect((await move(app, project.id, '甲', '甲/乙')).statusCode).toBe(400)
    expect(existsSync(join(root, '甲', '乙'))).toBe(true)

    expect((await move(app, project.id, '甲/同名.md', '不存在')).statusCode).toBe(404)
    expect((await move(app, project.id, '', '目标')).statusCode).toBe(400)
    // 原地不动按 unchanged 返回，不算失败。
    const same = await move(app, project.id, '甲/同名.md', '甲')
    expect(same.statusCode).toBe(200)
    expect((same.json() as { data: { unchanged: boolean; moved: boolean } }).data).toMatchObject({ unchanged: true, moved: false })
  })

  it('只读项目：新建、改名、删除、移动都是 403', async () => {
    const { app, db, root, project } = makeApp()
    await app.ready()
    writeFileSync(join(root, 'a.md'), 'A', 'utf8')
    db.prepare('UPDATE user_local_spaces SET mode = ? WHERE id = ?').run('read_only', project.id)

    expect((await mkdir(app, project.id, '新目录')).statusCode).toBe(403)
    expect((await rename(app, project.id, 'a.md', 'b.md')).statusCode).toBe(403)
    expect((await remove(app, project.id, 'a.md')).statusCode).toBe(403)
    expect((await move(app, project.id, 'a.md', '')).statusCode).toBe(403)
    expect(existsSync(join(root, '新目录'))).toBe(false)
    expect(existsSync(join(root, 'a.md'))).toBe(true)
  })
})
