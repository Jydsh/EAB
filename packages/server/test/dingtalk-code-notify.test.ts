import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, migrate, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { hashClientVerifier } from '../src/auth/password.js'
import { sendDingTalkText, dingTalkExternalId } from '../src/dingtalk/dingtalk-code-notify.js'

const dirs: string[] = []
const apps: ReturnType<typeof buildApp>[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.EAB_TEST_DING_SECRET
  for (const app of apps.splice(0)) void app.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-ding-code-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'ding-code', 'active', Date.now())
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, Date.now())
  return { db, dir }
}

function bindDingTalk(db: Db, userId: string, externalId: string) {
  db.prepare(
    `INSERT INTO channel_configs (id, company_id, provider, enabled, status, app_id, secret_ref, created_at, updated_at)
     VALUES (?, ?, 'dingtalk', 1, 'bound', ?, ?, ?, ?)`,
  ).run('cc1', 'c1', 'app_test', 'EAB_TEST_DING_SECRET', Date.now(), Date.now())
  db.prepare(
    `INSERT INTO channel_identities (id, company_id, provider, external_id, user_id, created_at)
     VALUES (?, ?, 'dingtalk', ?, ?, ?)`,
  ).run('ci1', 'c1', externalId, userId, Date.now())
  process.env.EAB_TEST_DING_SECRET = 'secret-value'
}

function mockFetch() {
  const calls: Array<{ url: string; body?: string }> = []
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const text = String(url)
    calls.push({ url: text, body: String(init?.body ?? '') })
    if (text.includes('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'token_test', expireIn: 7200 }), { status: 200 })
    }
    if (text.includes('/oToMessages/batchSend')) {
      return new Response(JSON.stringify({ invalidStaffIdList: [] }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return calls
}

describe('验证码钉钉降级通知', () => {
  it('渠道未配置：返回 false，不发起消息', async () => {
    const { db } = setupDb()
    await expect(sendDingTalkText(db, '', 'c1', 'u1', '验证码 123456')).resolves.toBe(false)
  })

  it('已绑定钉钉身份：机器人单发验证码文本，返回 true', async () => {
    const { db, dir } = setupDb()
    bindDingTalk(db, 'u1', 'staff_ext')
    expect(dingTalkExternalId(db, 'u1')).toBe('staff_ext')
    const calls = mockFetch()

    const ok = await sendDingTalkText(db, dir, 'c1', 'u1', '【EAB】验证码 123456，10 分钟内有效。')
    expect(ok).toBe(true)

    const send = calls.find((c) => c.url.includes('/oToMessages/batchSend'))
    expect(send).toBeTruthy()
    const body = JSON.parse(send!.body ?? '')
    expect(body.robotCode).toBe('app_test')
    expect(body.userIds).toEqual(['staff_ext'])
    expect(body.msgKey).toBe('sampleText')
    expect(JSON.parse(body.msgParam).content).toContain('123456')
  })

  it('有渠道配置但成员无钉钉身份：返回 false', async () => {
    const { db, dir } = setupDb()
    db.prepare(
      `INSERT INTO channel_configs (id, company_id, provider, enabled, status, app_id, secret_ref, created_at, updated_at)
       VALUES (?, ?, 'dingtalk', 1, 'bound', ?, ?, ?, ?)`,
    ).run('cc1', 'c1', 'app_test', 'EAB_TEST_DING_SECRET', Date.now(), Date.now())
    process.env.EAB_TEST_DING_SECRET = 'secret-value'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ accessToken: 't' }), { status: 200 })))

    await expect(sendDingTalkText(db, dir, 'c1', 'u1', 'x')).resolves.toBe(false)
    expect(dingTalkExternalId(db, 'u1')).toBeNull()
  })
})

describe('忘记密码发码：邮件未配置时降级钉钉', () => {
  it('未配 SMTP 且成员已绑钉钉：机器人单发验证码，审计记 dingtalk/success', async () => {
    const { db, dir } = setupDb()
    const now = Date.now()
    db.prepare(
      `INSERT INTO users (id, company_id, dept_id, dept_path, name, employee_no, email, mobile, password_hash, password_set_at, status, created_at, updated_at)
       VALUES (?, 'c1', 'd1', '/c1/d1/', ?, ?, NULL, NULL, ?, ?, 'active', ?, ?)`,
    ).run('u1', 'M001', 'M001', hashClientVerifier('x'.repeat(64)), now, now, now)
    bindDingTalk(db, 'u1', 'staff_ext')
    const calls = mockFetch()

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

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password/reset/request',
      payload: { account: 'M001' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.sent).toBe(true)

    const send = calls.find((c) => c.url.includes('/oToMessages/batchSend'))
    expect(send).toBeTruthy()
    expect(JSON.parse(send!.body ?? '').userIds).toEqual(['staff_ext'])

    const audit = db
      .prepare("SELECT action, result, channel FROM audit_logs WHERE action = 'auth.password.reset.request' ORDER BY seq DESC LIMIT 1")
      .get() as { action: string; result: string; channel: string }
    expect(audit.result).toBe('success')
    expect(audit.channel).toBe('dingtalk')
  })
})
