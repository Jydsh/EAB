import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { createConnection, type ConnectionRecord } from '../src/connector/connections.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-conn-route-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'conn-route', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  for (const [id, name] of [['u1', '员工一'], ['u2', '员工二'], ['u3', '员工三']]) {
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'c1', 'd1', '/c1/d1/', name, 'active', now, now)
  }
  // u1/u2 持有查看工具清单权限；u3 不绑角色，用于 403 校验。
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('r1', 'c1', 'member', '普通员工', 'member', 0, now)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)').run('r1', 'agent:tool:list')
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u1', 'r1', now)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u2', 'r1', now)
  // guest 角色不含工具清单权限，用于 403 校验。
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('r3', 'c1', 'guest', '外部访客', 'self', 0, now)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u3', 'r3', now)

  const dbPath = join(dir, 'test.db')
  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath,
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
  return { app, db, dbPath }
}

type View = {
  id: string
  provider: string
  connectorId: string
  externalAccountId: string
  externalAccountName: string
  scopes: string[]
  status: string
  secretConfigured: boolean
  lastError: string
}

function listViews(body: unknown): View[] {
  return (body as { data: { connections: View[] } }).data.connections
}

describe('员工侧个人连接器连接记录接口', () => {
  it('GET 只返回本人连接，回显令牌是否已配置，但不暴露引用或明文', async () => {
    const { app, db, dbPath } = makeApp()
    await app.ready()
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-001',
      externalAccountName: '高德账号',
      accessToken: 'access-token-secret',
      scopes: ['geo:read'],
    })
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'dingtalk',
      connectorId: 'con-dingtalk',
      externalAccountId: 'dt-001',
      externalAccountName: '钉钉账号',
    })
    createConnection(db, dbPath, 'c1', 'u2', {
      provider: 'wecom',
      connectorId: 'con-wecom',
      externalAccountId: 'wc-001',
      externalAccountName: '企微账号',
      accessToken: 'wecom-token',
    })

    const mine = await app.inject({ method: 'GET', url: '/api/connector-connections?as=u1' })
    expect(mine.statusCode).toBe(200)
    const mineViews = listViews(mine.json())
    expect(mineViews.map((v) => v.provider).sort()).toEqual(['amap', 'dingtalk'])
    const amap = mineViews.find((v) => v.provider === 'amap')!
    const dingtalk = mineViews.find((v) => v.provider === 'dingtalk')!
    expect(amap.secretConfigured).toBe(true)
    expect(dingtalk.secretConfigured).toBe(false)
    // 不回显引用与明文令牌
    const mineText = JSON.stringify(mine.json())
    expect(mineText).not.toContain('access-token-secret')
    expect(mineText).not.toContain('secretRef')
    expect(mineText).not.toContain('refreshRef')

    const other = await app.inject({ method: 'GET', url: '/api/connector-connections?as=u2' })
    expect(other.statusCode).toBe(200)
    const otherViews = listViews(other.json())
    expect(otherViews.map((v) => v.provider)).toEqual(['wecom'])
    expect(otherViews[0].externalAccountId).toBe('wc-001')
  })

  it('DELETE 解绑本人：置 revoked、清令牌引用、保留记录行并记审计', async () => {
    const { app, db, dbPath } = makeApp()
    await app.ready()
    const record: ConnectionRecord = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-001',
      externalAccountName: '高德账号',
      accessToken: 'access-token-secret',
      refreshToken: 'refresh-token-secret',
      scopes: ['geo:read'],
    })

    const revoked = await app.inject({ method: 'DELETE', url: `/api/connector-connections/${record.id}?as=u1` })
    expect(revoked.statusCode).toBe(200)
    const view = (revoked.json() as { data: { connection: View } }).data.connection
    expect(view.status).toBe('revoked')
    expect(view.secretConfigured).toBe(false)

    // 记录行仍在，便于审计追溯
    const listed = await app.inject({ method: 'GET', url: '/api/connector-connections?as=u1' })
    const listedViews = listViews(listed.json())
    expect(listedViews).toHaveLength(1)
    expect(listedViews[0].status).toBe('revoked')

    const audit = db
      .prepare("SELECT action, resource_type, actor_user_id, channel FROM audit_logs WHERE resource_id = ?")
      .get(record.id) as { action: string; resource_type: string; actor_user_id: string; channel: string }
    expect(audit.action).toBe('connector.connection.revoke')
    expect(audit.resource_type).toBe('connector-connection')
    expect(audit.actor_user_id).toBe('u1')
    expect(audit.channel).toBe('member')
  })

  it('跨员工不可解绑：拿他人记录 id 返回 404', async () => {
    const { app, db, dbPath } = makeApp()
    await app.ready()
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-001',
      accessToken: 'access-token-secret',
    })
    const foreign = await app.inject({ method: 'DELETE', url: `/api/connector-connections/${record.id}?as=u2` })
    expect(foreign.statusCode).toBe(404)
    // 原记录未被改动
    const listed = await app.inject({ method: 'GET', url: '/api/connector-connections?as=u1' })
    expect(listViews(listed.json())[0].status).toBe('active')
  })

  it('无查看权限身份被 403 拒绝', async () => {
    const { app } = makeApp()
    await app.ready()
    const deniedList = await app.inject({ method: 'GET', url: '/api/connector-connections?as=u3' })
    expect(deniedList.statusCode).toBe(403)
    const deniedDelete = await app.inject({ method: 'DELETE', url: '/api/connector-connections/con-missing?as=u3' })
    expect(deniedDelete.statusCode).toBe(403)
  })
})
