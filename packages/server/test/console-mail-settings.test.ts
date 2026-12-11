import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const previousHomes: Array<string | undefined> = []

const CONSOLE_HEADERS = {
  'x-eab-console': '1',
  'x-eab-console-token': 'test-console-token',
}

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-console-mail-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'console-mail', 'active', now)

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
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const app = buildApp(deps, 'console')
  apps.push(app)
  return { app, db }
}

describe('控制台邮件 SMTP 配置', () => {
  it('默认未启用；保存后回显配置且口令不回显，可清除口令', async () => {
    const { app } = makeApp()
    await app.ready()

    const before = await app.inject({ method: 'GET', url: '/api/console/mail', headers: CONSOLE_HEADERS })
    expect(before.statusCode).toBe(200)
    expect(before.json().data.mail).toMatchObject({ enabled: false, secretConfigured: false })

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/console/mail',
      headers: CONSOLE_HEADERS,
      payload: {
        enabled: true,
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        username: 'bot',
        fromName: 'EAB',
        fromAddress: 'bot@example.com',
        password: 'smtp-secret-pwd',
      },
    })
    expect(saved.statusCode).toBe(200)
    const mail = saved.json().data.mail
    expect(mail).toMatchObject({
      enabled: true,
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      username: 'bot',
      fromName: 'EAB',
      fromAddress: 'bot@example.com',
      secretConfigured: true,
    })
    // 回包与落盘都不能出现明文口令
    expect(JSON.stringify(mail)).not.toContain('smtp-secret-pwd')

    const cleared = await app.inject({
      method: 'PUT',
      url: '/api/console/mail',
      headers: CONSOLE_HEADERS,
      payload: { clearPassword: true },
    })
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json().data.mail.secretConfigured).toBe(false)
  })

  it('保存时校验主机与发件邮箱格式', async () => {
    const { app } = makeApp()
    await app.ready()
    const badHost = await app.inject({
      method: 'PUT',
      url: '/api/console/mail',
      headers: CONSOLE_HEADERS,
      payload: { enabled: true, host: 'bad host!', fromAddress: 'bot@example.com' },
    })
    expect(badHost.statusCode).toBe(400)

    const badEmail = await app.inject({
      method: 'PUT',
      url: '/api/console/mail',
      headers: CONSOLE_HEADERS,
      payload: { enabled: true, host: 'smtp.example.com', fromAddress: 'not-an-email' },
    })
    expect(badEmail.statusCode).toBe(400)
  })

  it('测试邮件：收件格式校验；未配置 SMTP 时拒绝发送', async () => {
    const { app } = makeApp()
    await app.ready()

    const badTo = await app.inject({
      method: 'POST',
      url: '/api/console/mail/test',
      headers: CONSOLE_HEADERS,
      payload: { to: 'not-an-email' },
    })
    expect(badTo.statusCode).toBe(400)

    const notConfigured = await app.inject({
      method: 'POST',
      url: '/api/console/mail/test',
      headers: CONSOLE_HEADERS,
      payload: { to: 'someone@example.com' },
    })
    expect(notConfigured.statusCode).toBe(400)
    expect(notConfigured.json().message).toContain('未配置')
  })

  it('设置聚合接口返回 mail 段', async () => {
    const { app } = makeApp()
    await app.ready()
    const res = await app.inject({ method: 'GET', url: '/api/console/settings', headers: CONSOLE_HEADERS })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.mail).toMatchObject({ enabled: false, secretConfigured: false })
  })
})
