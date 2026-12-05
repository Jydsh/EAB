/**
 * 安全边界回归：认证入口、重放、代理伪造、跨租户参数。
 *
 * 这些用例对应设计里最容易“改一处就漏”的几道闸门：
 * 1. 登录信封用过一次就不能再用（否则抓包重放等于拿到凭据）；
 * 2. 只有本机直连才允许发明文信封（反代后 req.ip 恒为 127.0.0.1，不能骗过闸门）；
 * 3. 平台控制台登录同样只认本机直连；
 * 4. `?company=` 改参数不能把身份切到别的公司；
 * 5. 员工接口没会话就是没会话，不能靠改地址读到数据。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { constants, createCipheriv, publicEncrypt, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { FastifyRequest } from 'fastify'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { hashPassword } from '../src/password.js'
import { createEmployeeSession } from '../src/employee-session.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const PASSWORD = 'member-pass-123'

function makeApp(options: { devAuth?: boolean; surface?: 'chat' | 'console' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-security-boundary-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'security-boundary', 'active', now)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c2', '另一家公司', 'security-boundary-2', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '本部', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d2', 'c2', '别家部门', '/c2/d2/', 1, 0, now)
  const addUser = (id: string, companyId: string, deptId: string, employeeNo: string) => {
    db.prepare(
      `INSERT INTO users (id, company_id, dept_id, dept_path, name, employee_no, password_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(id, companyId, deptId, `/${companyId}/${deptId}/`, id, employeeNo, hashPassword(PASSWORD), now, now)
  }
  addUser('u1', 'c1', 'd1', 'M001')
  addUser('u2', 'c2', 'd2', 'M002')
  // 普通成员角色：只有组织架构读权限，够用来验证“改 ?company= 也只看本公司”
  db.prepare(
    'INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('r1', 'c1', 'member', '普通成员', 'self', 1, now)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)').run('r1', SC.ORG_DEPT_READ)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)').run(
    'u1',
    'r1',
    'test',
    now,
  )

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    devAuth: options.devAuth === true,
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
    agentMaxWorkers: 2,
    agentMaxWorkersFromEnv: true,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const app = buildApp(deps, options.surface === 'console' ? 'console' : 'chat')
  apps.push(app)
  return { app, db, deps, dir }
}

async function encrypt(app: ReturnType<typeof buildApp>, payload: Record<string, unknown>) {
  const keyRes = await app.inject({ method: 'GET', url: '/api/security/public-key' })
  const info = keyRes.json().data as { keyId: string; publicKey: string }
  const aesKey = randomBytes(32)
  const iv = randomBytes(12)
  const plain = JSON.stringify({ ...payload, __ts: Date.now(), __nonce: randomBytes(24).toString('hex') })
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()])
  const wrapped = publicEncrypt(
    { key: info.publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    aesKey,
  )
  return {
    __enc: 'v1',
    keyId: info.keyId,
    key: wrapped.toString('base64'),
    iv: iv.toString('base64'),
    data: data.toString('base64'),
  }
}

function staffCookie(db: Db, userId: string) {
  const fake = { headers: {}, ip: '127.0.0.1' } as unknown as FastifyRequest
  const { cookie } = createEmployeeSession(db, userId, fake)
  return `eab_session=${encodeURIComponent(cookie)}`
}

describe('登录信封与认证入口', () => {
  it('同一份加密登录包重放一次就被拒', async () => {
    const { app } = makeApp({ devAuth: false })
    const envelope = await encrypt(app, { account: 'M001', password: PASSWORD })
    const first = await app.inject({ method: 'POST', url: '/api/auth/login', payload: envelope })
    expect(first.statusCode).toBe(200)

    const replay = await app.inject({ method: 'POST', url: '/api/auth/login', payload: envelope })
    expect(replay.statusCode).toBe(401)
    expect(replay.json().message).toContain('已经被使用过')
  })

  it('带转发头的请求即使来自回环地址也不能发明文', async () => {
    const { app } = makeApp({ devAuth: false })
    for (const header of ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { [header]: '203.0.113.7' },
        payload: { account: 'M001', password: PASSWORD },
      })
      expect(res.statusCode, header).toBe(401)
      expect(res.json().message).toContain('加密传输')
    }

    // 真本机直连（没有转发头）仍保留命令行兼容入口
    const local = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { account: 'M001', password: PASSWORD },
    })
    expect(local.statusCode).toBe(200)
  })

  it('伪造转发头不能把控制台登录伪装成本机', async () => {
    const { app } = makeApp({ devAuth: false, surface: 'console' })
    const res = await app.inject({
      method: 'POST',
      url: '/api/console/login',
      headers: { 'x-eab-console': '1', 'x-forwarded-for': '203.0.113.7' },
      payload: await encrypt(app, { username: 'admin', password: 'test-admin-password' }),
    })
    expect(res.statusCode).toBe(403)
    expect(res.json().message).toContain('只允许在服务器本机登录')

    const local = await app.inject({
      method: 'POST',
      url: '/api/console/login',
      headers: { 'x-eab-console': '1' },
      payload: await encrypt(app, { username: 'admin', password: 'test-admin-password' }),
    })
    expect(local.statusCode).toBe(200)
  })
})

describe('跨租户与未登录访问', () => {
  it('改 ?company= 不能读到别的公司的组织树', async () => {
    const { app, db } = makeApp({ devAuth: false })
    const res = await app.inject({
      method: 'GET',
      url: '/api/org/tree?company=c2',
      headers: { cookie: staffCookie(db, 'u1') },
    })
    // 员工默认就带组织架构读权限：这里必须真的读到本公司树，且里面没有 c2 的部门
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('本部')
    expect(res.body).not.toContain('别家部门')
  })

  it('别家公司的账号在自己的会话里进不了本实例', async () => {
    const { app, db } = makeApp({ devAuth: false })
    const res = await app.inject({
      method: 'GET',
      url: '/api/org/tree',
      headers: { cookie: staffCookie(db, 'u2') },
    })
    expect(res.statusCode).toBe(401)
    expect(res.body).not.toContain('别家部门')
  })

  it('没有会话就改不了别人或自己的会话', async () => {
    const { app } = makeApp({ devAuth: false })
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/chat/sessions/any-session',
      payload: { title: '越权改名' },
    })
    expect(res.statusCode).toBe(401)
  })
})
