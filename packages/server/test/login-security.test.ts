import { afterEach, describe, expect, it } from 'vitest'
import { constants, createCipheriv, publicEncrypt, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { hashPassword } from '../src/password.js'
import { maskAccount, maskEmail, maskNationalId, maskPhone } from '../src/national-id.js'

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
    ).run(id, employeeNo, employeeNo, email, mobile, hashPassword(PASSWORD), now, now, now)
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

async function login(app: ReturnType<typeof buildApp>, account: string) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: await encrypt(app, { account, password: PASSWORD }),
  })
}

function cookieOf(res: { headers: Record<string, unknown> }) {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : [String(raw ?? '')]
  return list.map((item) => String(item).split(';')[0]).filter(Boolean).join('; ')
}

describe('登录账号与信封加密', () => {
  it('绑定手机号/邮箱/身份证号后，三类账号都能登录，响应只给掩码', async () => {
    const { app, db } = makeApp()
    const first = await login(app, 'M001')
    expect(first.statusCode).toBe(200)
    const cookie = cookieOf(first)

    const bind = await app.inject({
      method: 'POST',
      url: '/api/me/contact',
      headers: { cookie },
      payload: await encrypt(app, {
        phone: '138 0013 8001',
        email: 'EAB-Test@Example.com',
        nationalId: NATIONAL_ID,
        password: PASSWORD,
      }),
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
        payload: await encrypt(app, { phone: '13800138001', password: PASSWORD }),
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
      { phone: '13900139002', password: PASSWORD },
      { email: 'M002@Example.com', password: PASSWORD },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/me/contact',
        headers: { cookie },
        payload: await encrypt(app, payload),
      })
      expect(res.statusCode).toBe(400)
      expect(res.json().message).toContain('已被其他成员')
    }
  })

  it('修改密码也走信封加密，旧密码改完后新密码可登录', async () => {
    const { app } = makeApp()
    const first = await login(app, 'M001')
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie: cookieOf(first) },
      payload: await encrypt(app, { oldPassword: PASSWORD, newPassword: 'next-pass-456' }),
    })
    expect(res.statusCode).toBe(200)
    const next = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: await encrypt(app, { account: 'M001', password: 'next-pass-456' }),
    })
    expect(next.statusCode).toBe(200)
  })

  it('非回环地址的明文登录直接拒绝，回环 inject 仍保留兼容', async () => {
    const { app } = makeApp()
    const plain = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '192.168.1.50',
      payload: { account: 'M001', password: PASSWORD },
    })
    expect(plain.statusCode).toBe(401)
    expect(plain.json().message).toContain('加密传输')

    const loopback = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { account: 'M001', password: PASSWORD },
    })
    expect(loopback.statusCode).toBe(200)
  })

  it('掩码工具输出稳定，审计不会出现完整账号', () => {
    expect(maskPhone('13800138000')).toBe('138****8000')
    expect(maskEmail('lipeng@example.com')).toBe('li***@example.com')
    expect(maskNationalId('002X')).toBe('**************002X')
    expect(maskAccount('13800138000')).toBe('138****8000')
    expect(maskAccount('11010519491231002X')).toBe('**************002X')
  })
})
