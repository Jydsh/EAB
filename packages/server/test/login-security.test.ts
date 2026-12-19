import { afterEach, describe, expect, it } from 'vitest'
import { pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { deriveClientVerifier, hashClientVerifier, verifyClientVerifier, verifyPassword } from '../src/auth/password.js'
import { issueEmailCode } from '../src/auth/email-codes.js'
import { maskAccount, maskEmail, maskNationalId, maskPhone } from '../src/auth/national-id.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const PASSWORD = 'member-pass-123'
const NATIONAL_ID = '11010519491231002X'

/** 与前端 EabKdf 同口径：PBKDF2-HMAC-SHA256，固定盐，5 万次，32 字节 hex。 */
function derive(pw: string): string {
  return pbkdf2Sync(pw, 'eab-client-v1:v1', 50000, 32, 'sha256').toString('hex')
}

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-login-security-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'login-security', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  const addUser = (id: string, employeeNo: string, email: string | null = null, mobile: string | null = null) => {
    db.prepare(
      `INSERT INTO users (id, company_id, dept_id, dept_path, name, employee_no, email, mobile, password_hash, password_set_at, status, created_at, updated_at)
       VALUES (?, 'c1', 'd1', '/c1/d1/', ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(id, employeeNo, employeeNo, email, mobile, hashClientVerifier(derive(PASSWORD)), now, now, now)
  }
  addUser('u1', 'M001')
  addUser('u2', 'M002', 'm002@example.com', '13900139002')

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: join(dir, 'eab.db'),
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
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db }
}

async function login(app: ReturnType<typeof buildApp>, account: string, password = PASSWORD) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { account, verifier: derive(password) },
  })
}

function cookieOf(res: { headers: Record<string, unknown> }) {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : [String(raw ?? '')]
  return list.map((item) => String(item).split(';')[0]).filter(Boolean).join('; ')
}

describe('账号密码派生材料登录', () => {
  it('绑定手机号/邮箱/身份证号后，三类账号都能登录，响应只给掩码', async () => {
    const { app, db } = makeApp()
    const first = await login(app, 'M001')
    expect(first.statusCode).toBe(200)
    const cookie = cookieOf(first)

    const bind = await app.inject({
      method: 'POST',
      url: '/api/me/contact',
      headers: { cookie },
      payload: {
        phone: '138 0013 8001',
        email: 'EAB-Test@Example.com',
        nationalId: NATIONAL_ID,
        verifier: derive(PASSWORD),
      },
    })
    expect(bind.statusCode).toBe(200)
    const contact = bind.json().data.contact
    expect(contact).toMatchObject({
      bound: true,
      phoneMasked: '138****8001',
      emailMasked: 'ea***@example.com',
      nationalIdMasked: '**************002X',
    })

    for (const account of ['13800138001', 'eab-test@example.com', NATIONAL_ID]) {
      const res = await login(app, account)
      expect(res.statusCode, account).toBe(200)
      expect(JSON.stringify(res.json())).not.toContain('13800138001')
    }

    const row = db.prepare('SELECT login_phone, login_email, national_id_hash, national_id_last4 FROM users WHERE id = ?').get('u1') as {
      login_phone: string
      login_email: string
      national_id_hash: string
      national_id_last4: string
    }
    expect(row.login_phone).toBe('13800138001')
    expect(row.login_email).toBe('eab-test@example.com')
    expect(row.national_id_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(row.national_id_hash).not.toContain(NATIONAL_ID)
    expect(row.national_id_last4).toBe('002X')
  })

  it('同一公司内手机号/邮箱/身份证号不能重复绑定', async () => {
    const { app } = makeApp()
    for (const user of ['M001', 'M002']) {
      const res = await login(app, user)
      const bind = await app.inject({
        method: 'POST',
        url: '/api/me/contact',
        headers: { cookie: cookieOf(res) },
        payload: { phone: '13800138001', verifier: derive(PASSWORD) },
      })
      if (user === 'M002') expect(bind.statusCode).toBe(400)
      else expect(bind.statusCode).toBe(200)
    }
  })

  it('绑定不能占用其他成员的组织手机号或组织邮箱', async () => {
    const { app } = makeApp()
    const first = await login(app, 'M001')
    const cookie = cookieOf(first)
    for (const payload of [
      { phone: '13900139002', verifier: derive(PASSWORD) },
      { email: 'M002@Example.com', verifier: derive(PASSWORD) },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/me/contact',
        headers: { cookie },
        payload,
      })
      expect(res.statusCode).toBe(400)
      expect(res.json().message).toContain('已被其他成员')
    }
  })

  it('修改密码：旧派生材料校验通过后，新派生材料可登录', async () => {
    const { app } = makeApp()
    const first = await login(app, 'M001')
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie: cookieOf(first) },
      payload: { oldVerifier: derive(PASSWORD), newVerifier: derive('next-pass-456') },
    })
    expect(res.statusCode).toBe(200)
    const next = await login(app, 'M001', 'next-pass-456')
    expect(next.statusCode).toBe(200)
  })

  it('未登录改密仍然拒绝', async () => {
    const { app } = makeApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      payload: { newVerifier: derive('stranger-789') },
    })
    expect(res.statusCode).toBe(401)
  })

  it('忘记密码：验证码校验通过后重置，新派生材料可登录；错误码被拒', async () => {
    const { app, db } = makeApp()
    const code = issueEmailCode(db, {
      companyId: 'c1',
      userId: 'u1',
      emailNorm: 'm001@example.com',
      purpose: 'reset_password',
    })

    const bad = await app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/confirm',
      payload: { account: 'M001', code: '000000', newVerifier: derive('reset-pass-789') },
    })
    expect(bad.statusCode).toBe(400)

    const ok = await app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/confirm',
      payload: { account: 'M001', code, newVerifier: derive('reset-pass-789') },
    })
    expect(ok.statusCode).toBe(200)

    const next = await login(app, 'M001', 'reset-pass-789')
    expect(next.statusCode).toBe(200)
  })

  it('桌面客户端登录返回 Bearer token，网页登录仍只给 Cookie', async () => {
    const { app } = makeApp()
    const desktop = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-eab-client': 'desktop' },
      payload: { account: 'M001', verifier: derive(PASSWORD) },
    })
    expect(desktop.statusCode).toBe(200)
    const token = (desktop.json() as { data: { token?: string; expiresAt?: number } }).data.token
    expect(token).toBeTruthy()
    expect((desktop.json() as { data: { expiresAt?: number } }).data.expiresAt).toBeTypeOf('number')

    const bearer = await app.inject({
      method: 'GET',
      url: '/api/chat/sessions',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(bearer.statusCode).toBe(200)

    const web = await login(app, 'M001')
    expect(web.statusCode).toBe(200)
    expect((web.json() as { data: { token?: string } }).data.token).toBeUndefined()
  })

  it('掩码工具输出稳定，审计不会出现完整账号', () => {
    expect(maskPhone('13800138000')).toBe('138****8000')
    expect(maskEmail('lipeng@example.com')).toBe('li***@example.com')
    expect(maskNationalId('002X')).toBe('**************002X')
    expect(maskAccount('13800138000')).toBe('138****8000')
    expect(maskAccount('11010519491231002X')).toBe('**************002X')
  })

  it('管理员代设密码入库走 cscrypt 派生口径，不再落旧 scrypt 明文哈希', () => {
    // 服务端派生材料与前端/Node pbkdf2 口径一致
    expect(deriveClientVerifier(PASSWORD)).toBe(derive(PASSWORD))

    const stored = hashClientVerifier(deriveClientVerifier(PASSWORD))
    expect(stored.startsWith('cscrypt$')).toBe(true)
    // 派生材料 C 能通过新链路校验
    expect(verifyClientVerifier(stored, derive(PASSWORD))).toBe(true)
    // 原始明文 P 不能通过（确认不是旧 scrypt 明文哈希口径）
    expect(verifyPassword(stored, PASSWORD)).toBe(false)
  })
})
