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

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const CONSOLE_HEADERS = { 'x-eab-console': '1', 'x-eab-console-token': 'test-console-token' }

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  await bumpHotVersion('org')
})

function makeApps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-org-crud-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()

  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'org-crud', 'active', now)
  db.prepare(
    'INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, created_at) VALUES (?, ?, NULL, ?, ?, 0, 0, ?)',
  ).run('d0', 'c1', '公司总部', '/c1/', now)
  db.prepare(
    'INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?)',
  ).run('d1', 'c1', 'd0', '测试部门', '/c1/d1/', now)

  db.prepare(
    'INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
  ).run('r_member', 'c1', 'member', '成员', 'self', now)
  db.prepare(
    'INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
  ).run('r_reader', 'c1', 'org_reader', '组织读者', 'company', now)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)').run('r_reader', SC.ORG_DEPT_READ)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)').run('r_reader', SC.ORG_MEMBER_READ)

  db.prepare(
    'INSERT INTO users (id, company_id, dept_id, dept_path, name, employee_no, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('u1', 'c1', 'd1', '/c1/d1/', '成员甲', 'M001', 'active', now, now)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)')
    .run('u1', 'r_reader', 'seed', now)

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

interface DeptNode {
  id: string
  name: string
  children: DeptNode[]
}

function findDept(node: DeptNode | null, id: string): DeptNode | null {
  if (!node) return null
  if (node.id === id) return node
  for (const child of node.children) {
    const hit = findDept(child, id)
    if (hit) return hit
  }
  return null
}

describe('部门 CRUD 路由级对账', () => {
  it('新建部门后组织树立即可见（缓存失效重取）', async () => {
    const { chatApp, consoleApp } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const warm = await chatApp.inject({ method: 'GET', url: '/api/org/tree?as=u1' })
    expect(warm.statusCode).toBe(200)
    expect(findDept(warm.json().data.root as DeptNode, 'd1')).not.toBeNull()

    const create = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/departments',
      headers: CONSOLE_HEADERS,
      payload: { name: '研发部' },
    })
    expect(create.statusCode).toBe(200)
    const newId = create.json().data.id as string

    const tree = await chatApp.inject({ method: 'GET', url: '/api/org/tree?as=u1' })
    expect(tree.statusCode).toBe(200)
    const node = findDept(tree.json().data.root as DeptNode, newId)
    expect(node?.name).toBe('研发部')
  })

  it('移动部门后后代路径与成员 dept_path 级联，成员目录立即可见', async () => {
    const { chatApp, consoleApp, db } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const parent = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/departments',
      headers: CONSOLE_HEADERS,
      payload: { name: '支撑部' },
    })
    expect(parent.statusCode).toBe(200)
    const parentId = parent.json().data.id as string

    const move = await consoleApp.inject({
      method: 'PATCH',
      url: '/api/console/departments/d1',
      headers: CONSOLE_HEADERS,
      payload: { parentId },
    })
    expect(move.statusCode).toBe(200)

    const deptPath = (id: string) =>
      (db.prepare('SELECT path FROM departments WHERE id = ?').get(id) as { path: string }).path
    expect(deptPath('d1')).toBe(`/c1/${parentId}/d1/`)
    const userPath = (id: string) =>
      (db.prepare('SELECT dept_path FROM users WHERE id = ?').get(id) as { dept_path: string }).dept_path
    expect(userPath('u1')).toBe(`/c1/${parentId}/d1/`)

    const members = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    expect(members.statusCode).toBe(200)
    const u1 = (members.json().data.members as Array<{ id: string; deptPath: string }>).find((m) => m.id === 'u1')
    expect(u1?.deptPath).toBe(`/c1/${parentId}/d1/`)
  })

  it('部门下有成员时删除被阻塞 400，成员移走后可删除并从树移除', async () => {
    const { chatApp, consoleApp } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const blocked = await consoleApp.inject({
      method: 'DELETE',
      url: '/api/console/departments/d1',
      headers: CONSOLE_HEADERS,
    })
    expect(blocked.statusCode).toBe(400)

    const moveMember = await consoleApp.inject({
      method: 'PATCH',
      url: '/api/console/members/u1',
      headers: CONSOLE_HEADERS,
      payload: { deptId: 'd0' },
    })
    expect(moveMember.statusCode).toBe(200)

    const removed = await consoleApp.inject({
      method: 'DELETE',
      url: '/api/console/departments/d1',
      headers: CONSOLE_HEADERS,
    })
    expect(removed.statusCode).toBe(200)

    const tree = await chatApp.inject({ method: 'GET', url: '/api/org/tree?as=u1' })
    expect(tree.statusCode).toBe(200)
    expect(findDept(tree.json().data.root as DeptNode, 'd1')).toBeNull()
  })
})

describe('成员 CRUD 路由级对账', () => {
  it('新建成员后成员目录立即可见并授予默认 member 角色', async () => {
    const { chatApp, consoleApp } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const create = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/members',
      headers: CONSOLE_HEADERS,
      payload: { name: '新成员', deptId: 'd0' },
    })
    expect(create.statusCode).toBe(200)
    const newId = create.json().data.id as string

    const members = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    expect(members.statusCode).toBe(200)
    const list = members.json().data.members as Array<{ id: string; name: string; roles: Array<{ code: string }> }>
    const created = list.find((m) => m.id === newId)
    expect(created?.name).toBe('新成员')
    expect(created?.roles.map((r) => r.code)).toContain('member')
  })

  it('重复工号与未知角色返回 400', async () => {
    const { consoleApp } = makeApps()
    await consoleApp.ready()

    const first = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/members',
      headers: CONSOLE_HEADERS,
      payload: { name: '工号甲', deptId: 'd0', employeeNo: 'DUP-1' },
    })
    expect(first.statusCode).toBe(200)

    const dupNo = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/members',
      headers: CONSOLE_HEADERS,
      payload: { name: '工号乙', deptId: 'd0', employeeNo: 'DUP-1' },
    })
    expect(dupNo.statusCode).toBe(400)

    const unknownRole = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/members',
      headers: CONSOLE_HEADERS,
      payload: { name: '角色丙', deptId: 'd0', roles: ['nobody'] },
    })
    expect(unknownRole.statusCode).toBe(400)
  })

  it('改资料 / 调岗 / 停用后成员目录立即可见', async () => {
    const { chatApp, consoleApp } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const create = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/members',
      headers: CONSOLE_HEADERS,
      payload: { name: '待调岗', deptId: 'd0' },
    })
    expect(create.statusCode).toBe(200)
    const uid = create.json().data.id as string

    const update = await consoleApp.inject({
      method: 'PATCH',
      url: `/api/console/members/${uid}`,
      headers: CONSOLE_HEADERS,
      payload: { title: '主管', deptId: 'd1' },
    })
    expect(update.statusCode).toBe(200)

    let members = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    let row = (members.json().data.members as Array<{ id: string; title: string; deptPath: string }>).find(
      (m) => m.id === uid,
    )
    expect(row?.title).toBe('主管')
    expect(row?.deptPath).toBe('/c1/d1/')

    const disable = await consoleApp.inject({
      method: 'PATCH',
      url: `/api/console/members/${uid}`,
      headers: CONSOLE_HEADERS,
      payload: { status: 'disabled' },
    })
    expect(disable.statusCode).toBe(200)

    members = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    const disabledRow = (members.json().data.members as Array<{ id: string; status: string }>).find(
      (m) => m.id === uid,
    )
    expect(disabledRow?.status).toBe('disabled')
  })

  it('删除成员后成员目录移除', async () => {
    const { chatApp, consoleApp } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const create = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/members',
      headers: CONSOLE_HEADERS,
      payload: { name: '待删除', deptId: 'd0' },
    })
    expect(create.statusCode).toBe(200)
    const uid = create.json().data.id as string

    const removed = await consoleApp.inject({
      method: 'DELETE',
      url: `/api/console/members/${uid}`,
      headers: CONSOLE_HEADERS,
    })
    expect(removed.statusCode).toBe(200)

    const members = await chatApp.inject({ method: 'GET', url: '/api/org/members?as=u1' })
    expect(members.statusCode).toBe(200)
    const list = members.json().data.members as Array<{ id: string }>
    expect(list.find((m) => m.id === uid)).toBeUndefined()
  })

  it('成员会话清单同时列出员工会话与控制台会话，可勾选吊销或全部吊销', async () => {
    const { chatApp, consoleApp, db } = makeApps()
    await chatApp.ready()
    await consoleApp.ready()

    const create = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/members',
      headers: CONSOLE_HEADERS,
      payload: { name: '会话成员', deptId: 'd1' },
    })
    expect(create.statusCode).toBe(200)
    const uid = create.json().data.id as string
    const now = Date.now()

    db.prepare(
      'INSERT INTO sessions (id, user_id, refresh_hash, user_agent, last_ip, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('sess_e1', uid, 'h1', 'agent', '127.0.0.1', now, now, now + 7_200_000)
    db.prepare(
      'INSERT INTO sessions (id, user_id, refresh_hash, user_agent, last_ip, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('sess_e2', uid, 'h2', 'agent', '127.0.0.1', now, now, now + 7_200_000)
    db.prepare(
      'INSERT INTO console_member_sessions (id, company_id, user_id, token_hash, created_at, expires_at, last_seen_at, user_agent, last_ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('sess_c1', 'c1', uid, 'ch1', now, now + 7_200_000, now, 'console', '127.0.0.1')

    const listed = await consoleApp.inject({
      method: 'GET',
      url: `/api/console/members/${uid}/sessions`,
      headers: CONSOLE_HEADERS,
    })
    expect(listed.statusCode).toBe(200)
    const sessions = listed.json().data.sessions as Array<{ id: string; kind: string; revoked: boolean }>
    const kinds = sessions.map((s) => `${s.id}:${s.kind}`).sort()
    expect(kinds).toEqual(['sess_c1:console', 'sess_e1:employee', 'sess_e2:employee'])

    // 勾选只吊销指定员工会话，其余会话保留
    const partial = await consoleApp.inject({
      method: 'DELETE',
      url: `/api/console/members/${uid}/sessions`,
      headers: CONSOLE_HEADERS,
      payload: { sessionIds: ['sess_e1'] },
    })
    expect(partial.statusCode).toBe(200)
    expect(partial.json().data.revoked).toBe(1)
    const e2 = db.prepare('SELECT revoked_at FROM sessions WHERE id = ?').get('sess_e2') as { revoked_at: number | null }
    const c1 = db.prepare('SELECT revoked_at FROM console_member_sessions WHERE id = ?').get('sess_c1') as { revoked_at: number | null }
    expect(e2.revoked_at).toBeNull()
    expect(c1.revoked_at).toBeNull()

    // 不传会话清单则吊销全部员工会话与控制台会话
    const all = await consoleApp.inject({
      method: 'DELETE',
      url: `/api/console/members/${uid}/sessions`,
      headers: CONSOLE_HEADERS,
    })
    expect(all.statusCode).toBe(200)
    expect(all.json().data.revoked).toBe(1)
    const e2After = db.prepare('SELECT revoked_at FROM sessions WHERE id = ?').get('sess_e2') as { revoked_at: number | null }
    const c1After = db.prepare('SELECT revoked_at FROM console_member_sessions WHERE id = ?').get('sess_c1') as { revoked_at: number | null }
    expect(e2After.revoked_at).not.toBeNull()
    expect(c1After.revoked_at).not.toBeNull()
  })
})
