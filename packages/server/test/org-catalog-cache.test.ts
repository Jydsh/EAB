import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { bumpHotVersion } from '../src/runtime/hot-cache.js'
import { orgCatalogChanged } from '../src/org/org-catalog.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  await bumpHotVersion('org')
})

function makeApps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-org-cache-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'org-cache', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('d0', 'c1', null, '根部门', '/c1/', 0, 0, now)
  db.prepare('INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', 'd0', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at, requestable) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('role_reader', 'c1', 'org_reader', '组织读者', 'company', 1, now, 0)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)')
    .run('role_reader', SC.ORG_DEPT_READ)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)')
    .run('role_reader', SC.ORG_MEMBER_READ)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)')
    .run('u1', 'role_reader', 'seed', now)

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    devAuth: true,
    consoleToken: 'test-console-token',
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
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const chatApp = buildApp(deps, 'chat')
  apps.push(chatApp)
  const consoleApp = buildApp(deps, 'console')
  apps.push(consoleApp)
  return { chatApp, consoleApp, db }
}

describe('组织目录版本化缓存失效', () => {
  it('新增成员 / 改名后，组织树与成员列表经 org 失效出口立即可见，不读到旧缓存', async () => {
    const { chatApp, db } = makeApps()
    await chatApp.ready()

    const treeBefore = await chatApp.inject({ method: 'GET', url: '/api/org/tree?as=u1' })
    expect(treeBefore.statusCode).toBe(200)
    const beforeRoot = treeBefore.json().data.root
    expect(beforeRoot.children[0].subtreeMemberCount).toBe(1)

    const membersBefore = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    expect(membersBefore.statusCode).toBe(200)
    expect((membersBefore.json().data.members ?? []).map((m: { id: string }) => m.id)).toEqual(['u1'])

    // 模拟成员落库（已收敛写路径提交后统一走 orgCatalogChanged 失效）。
    db.prepare(
      'INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('u2', 'c1', 'd1', '/c1/d1/', '新成员', 'active', Date.now(), Date.now())
    await orgCatalogChanged()

    const treeAfter = await chatApp.inject({ method: 'GET', url: '/api/org/tree?as=u1' })
    expect(treeAfter.statusCode).toBe(200)
    expect(treeAfter.json().data.root.children[0].subtreeMemberCount).toBe(2)

    const membersAfter = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    expect(membersAfter.statusCode).toBe(200)
    const afterList = membersAfter.json().data.members as Array<{ id: string; name: string }>
    expect(afterList.map((m) => m.id)).toContain('u2')
    expect(afterList.find((m) => m.id === 'u2')?.name).toBe('新成员')

    // 改名后再次失效，成员列表读到最新名。
    db.prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?').run('改名成员', Date.now(), 'u2')
    await orgCatalogChanged()

    const membersRenamed = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    const renamedList = membersRenamed.json().data.members as Array<{ id: string; name: string }>
    expect(renamedList.find((m) => m.id === 'u2')?.name).toBe('改名成员')
  })

  it('公司改名同步根部门名后，组织树经 org 失效出口立即可见新名', async () => {
    const { chatApp, consoleApp } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const warm = await chatApp.inject({ method: 'GET', url: '/api/org/tree?as=u1' })
    expect(warm.statusCode).toBe(200)
    expect(warm.json().data.root.name).toBe('根部门')

    const patch = await consoleApp.inject({
      method: 'PATCH',
      url: '/api/console/companies/c1',
      headers: { 'x-eab-console': '1', 'x-eab-console-token': 'test-console-token' },
      payload: { name: '新公司名', status: 'active' },
    })
    expect(patch.statusCode).toBe(200)

    const treeAfter = await chatApp.inject({ method: 'GET', url: '/api/org/tree?as=u1' })
    expect(treeAfter.statusCode).toBe(200)
    expect(treeAfter.json().data.root.name).toBe('新公司名')
  })
})
