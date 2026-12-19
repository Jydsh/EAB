import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { storeSecret } from '../src/auth/secrets.js'
import { createConnection, listConnectionsByUser } from '../src/connector/connections.js'
import type { FetchFn } from '../src/connector/oauth-flow.js'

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

const OAUTH_CONFIG = {
  provider: 'amap',
  clientId: 'amap-app-id',
  authorizeUrl: 'https://auth.amap.com/oauth/authorize',
  tokenUrl: 'https://auth.amap.com/oauth/token',
  profileUrl: 'https://auth.amap.com/oapi/userinfo',
  scopes: ['geo:read'],
  accountIdField: 'openid',
  accountNameField: 'nickname',
  authStyle: 'body' as const,
}

function makeApp(oauthFetch?: FetchFn) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-oauth-route-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'oauth-route', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  for (const [id, name] of [['u1', '员工一'], ['u2', '员工二'], ['u3', '员工三']]) {
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'c1', 'd1', '/c1/d1/', name, 'active', now, now)
  }
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('r1', 'c1', 'member', '普通员工', 'member', 0, now)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)').run('r1', 'agent:tool:list')
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u1', 'r1', now)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u2', 'r1', now)
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('r3', 'c1', 'guest', '外部访客', 'self', 0, now)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u3', 'r3', now)

  const dbPath = join(dir, 'test.db')
  const secretRef = storeSecret(dbPath, '', 'client-secret-value', 'OAUTH')
  db.prepare(`INSERT INTO connectors
    (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
     config_json, source_ref, enabled, health, last_sync_at, last_error, failure_count, cooldown_until,
     created_by, created_at, updated_at)
    VALUES (?, ?, 'oauth', '高德地图', '', '', '', '', 'none', ?, ?, ?, ?, 'unknown', NULL, '', 0, NULL, ?, ?, ?)`)
    .run('con-amap', 'c1', secretRef, JSON.stringify(OAUTH_CONFIG), 'con-amap', 1, 'u1', now, now)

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
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '', oauthFetch } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db, dbPath, deps }
}

function tokenFetch(): FetchFn {
  return (async (url: string) => {
    if (url.includes('/oauth/token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'geo:read' }),
      }
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ openid: 'amap-001', nickname: '高德账号' }),
    }
  }) as FetchFn
}

describe('个人 OAuth 授权链路路由', () => {
  it('authorize 返回授权页地址与一次性 state，记审计', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const res = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/authorize?connectorId=con-amap&as=u1' })
    expect(res.statusCode).toBe(200)
    const data = res.json().data as { authorizeUrl: string; state: string; provider: string }
    expect(data.provider).toBe('amap')
    const url = new URL(data.authorizeUrl)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('amap-app-id')
    expect(url.searchParams.get('state')).toBe(data.state)
    expect(url.searchParams.get('code_challenge')).toBeTruthy()
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(data.state).toBeTruthy()

    const audit = db.prepare("SELECT action, actor_user_id, channel FROM audit_logs WHERE action = 'connector.oauth.authorize'").get()
    expect(audit).toBeTruthy()
    expect((audit as { actor_user_id: string }).actor_user_id).toBe('u1')
    expect((audit as { channel: string }).channel).toBe('member')
  })

  it('callback 首次回调：换令牌、拉账号资料并新建个人连接记录，302 回跳连接器页', async () => {
    const { app, db } = makeApp(tokenFetch())
    await app.ready()
    const issued = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/authorize?connectorId=con-amap&returnTo=/chat&as=u1' })
    const state = (issued.json().data as { state: string }).state

    const cb = await app.inject({ method: 'GET', url: `/api/connector-connections/oauth/callback?code=code-1&state=${state}&as=u1` })
    expect(cb.statusCode).toBe(302)
    const location = new URL(cb.headers.location ?? '')
    expect(location.pathname).toBe('/chat')
    expect(location.searchParams.get('connector-oauth')).toBe('connected')
    expect(location.searchParams.get('provider')).toBe('amap')

    const listed = listConnectionsByUser(db, 'c1', 'u1')
    expect(listed).toHaveLength(1)
    expect(listed[0].provider).toBe('amap')
    expect(listed[0].externalAccountId).toBe('amap-001')
    expect(listed[0].externalAccountName).toBe('高德账号')
    expect(listed[0].status).toBe('active')
    expect(listed[0].secretRef).toBeTruthy()
    expect(listed[0].secretRef).not.toBe('client-secret-value')

    const audit = db.prepare("SELECT action, resource_id FROM audit_logs WHERE action = 'connector.oauth.bind'").get()
    expect(audit).toBeTruthy()
    expect((audit as { resource_id: string }).resource_id).toBe(listed[0].id)
  })

  it('callback 对已有连接刷新令牌：状态置 active、作用域与过期时间更新', async () => {
    const { app, db, dbPath } = makeApp(tokenFetch())
    await app.ready()
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-001',
      externalAccountName: '旧昵称',
      accessToken: 'old-token',
      scopes: [],
    })
    const issued = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/authorize?connectorId=con-amap&as=u1' })
    const state = (issued.json().data as { state: string }).state

    const cb = await app.inject({ method: 'GET', url: `/api/connector-connections/oauth/callback?code=code-2&state=${state}&as=u1` })
    expect(cb.statusCode).toBe(302)
    const location = new URL(cb.headers.location ?? '')
    expect(location.searchParams.get('connector-oauth')).toBe('connected')
    expect(location.searchParams.get('provider')).toBe('amap')
    const listed = listConnectionsByUser(db, 'c1', 'u1')
    expect(listed).toHaveLength(1)
    expect(listed[0].status).toBe('active')
    expect(listed[0].scopes).toEqual(['geo:read'])
    // 刷令牌路径保留绑定账号名，不随远端资料覆盖
    expect(listed[0].externalAccountName).toBe('旧昵称')
  })

  it('非法 returnTo 不被记入 state，回调回跳缺省 /chat', async () => {
    const { app } = makeApp(tokenFetch())
    await app.ready()
    const issued = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/authorize?connectorId=con-amap&returnTo=//evil.com&as=u1' })
    const state = (issued.json().data as { state: string }).state

    const cb = await app.inject({ method: 'GET', url: `/api/connector-connections/oauth/callback?code=x&state=${state}&as=u1` })
    expect(cb.statusCode).toBe(302)
    const location = new URL(cb.headers.location ?? '')
    expect(location.hostname).not.toBe('evil.com')
    expect(location.pathname).toBe('/chat')
    expect(location.searchParams.get('connector-oauth')).toBe('connected')
  })

  it('换码失败时 302 回跳错误提示，不落连接记录', async () => {
    const { app, db } = makeApp((async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: 'invalid_grant' }),
    })) as FetchFn)
    await app.ready()
    const issued = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/authorize?connectorId=con-amap&as=u1' })
    const state = (issued.json().data as { state: string }).state

    const cb = await app.inject({ method: 'GET', url: `/api/connector-connections/oauth/callback?code=bad&state=${state}&as=u1` })
    expect(cb.statusCode).toBe(302)
    const location = new URL(cb.headers.location ?? '')
    expect(location.searchParams.get('connector-oauth')).toBe('error')
    expect(location.searchParams.get('msg')).toBeTruthy()
    expect(listConnectionsByUser(db, 'c1', 'u1')).toHaveLength(0)
  })

  it('跨员工不可消费他人 state：有权限但 state 不属于本人返回 404', async () => {
    const { app, db } = makeApp(tokenFetch())
    await app.ready()
    const issued = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/authorize?connectorId=con-amap&as=u1' })
    const state = (issued.json().data as { state: string }).state

    const cb = await app.inject({ method: 'GET', url: `/api/connector-connections/oauth/callback?code=code-3&state=${state}&as=u2` })
    expect(cb.statusCode).toBe(404)
    // 未产生新连接
    expect(listConnectionsByUser(db, 'c1', 'u2')).toHaveLength(0)
  })

  it('无查看权限身份被 403 拒绝；缺 code/state 返回 400', async () => {
    const { app } = makeApp(tokenFetch())
    await app.ready()
    const deniedAuthorize = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/authorize?connectorId=con-amap&as=u3' })
    expect(deniedAuthorize.statusCode).toBe(403)
    const deniedCallback = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/callback?code=x&state=y&as=u3' })
    expect(deniedCallback.statusCode).toBe(403)

    const missing = await app.inject({ method: 'GET', url: '/api/connector-connections/oauth/callback?as=u1' })
    expect(missing.statusCode).toBe(400)
  })
})
