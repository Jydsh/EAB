import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { checkWeComSetup, clearWeComCheckCache } from '../src/wecom/wecom-check.js'

const dirs: string[] = []
const handles: Db[] = []

const CONSOLE_HEADERS = { 'x-eab-console': '1', 'x-eab-console-token': 'test-console-token' }
const AES_KEY = Buffer.alloc(32, 9).toString('base64').slice(0, 43)
const CORP_ID = 'wwfeedface12345678'
const AGENT_ID = '1000002'

afterEach(() => {
  vi.unstubAllGlobals()
  clearWeComCheckCache()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-wecom-check-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'c1',
    '测试公司',
    'wecom-check',
    'active',
    now,
  )
  db.prepare(
    'INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare(
    'INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('u1', 'c1', 'd1', '/c1/d1/', '张三', 'active', now, now)
  const config = {
    host: '127.0.0.1',
    port: 8787,
    adminPort: 8788,
    dbPath: join(dir, 'test.db'),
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
    agentMaxWorkers: 10,
    agentMaxWorkersFromEnv: true,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const app = buildApp(deps, 'console')
  return { app, deps, db }
}

/** 走真实保存接口，让 Secret / EncodingAESKey 落到与 checkWeComSetup 同一个密钥库。 */
async function saveChannel(
  app: ReturnType<typeof buildApp>,
  payload: Record<string, unknown> = {},
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/console/channels/wecom',
    headers: CONSOLE_HEADERS,
    payload: {
      corpId: CORP_ID,
      agentId: AGENT_ID,
      appSecret: 'ww-app-secret',
      encodingAesKey: AES_KEY,
      enabled: true,
      ...payload,
    },
  })
  expect(response.statusCode).toBe(200)
  return response.json() as { data: { channel: { callbackToken: string } } }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** 假企微接口：默认 gettoken 与 agent/get 都成功。 */
function stubWeCom(overrides: { gettoken?: () => Response; agentGet?: () => Response } = {}) {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: URL | string) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    if (url.pathname.endsWith('/gettoken')) {
      return overrides.gettoken?.() ?? jsonResponse({ errcode: 0, access_token: 'at-1', expires_in: 7200 })
    }
    if (url.pathname.endsWith('/agent/get')) {
      return overrides.agentGet?.() ?? jsonResponse({ errcode: 0, name: 'EAB 助手' })
    }
    return jsonResponse({ errcode: 404, errmsg: 'unknown' }, 404)
  })
  return calls
}

it('全部配好时九项全绿，并读回应用名与绑定人数', async () => {
  const { app, deps, db } = makeApp()
  await saveChannel(app)
  db.prepare(
    'INSERT INTO channel_identities (id, company_id, provider, external_id, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('ci1', 'c1', 'wecom', 'zhangsan', 'u1', Date.now())

  stubWeCom()
  const check = await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com', force: true })

  expect(check.ok).toBe(true)
  expect(check.items.filter((item) => !item.ok)).toEqual([])
  expect(check.appName).toBe('EAB 助手')
  expect(check.boundMembers).toBe(1)
  expect(check.callbackUrl).toBe('https://eab.example.com/api/channel/webhooks/wecom')
  expect(check.message).toContain('企业微信自检通过')
  expect(check.message).toContain('EAB 助手')
})

it('Secret 与 CorpId 不配对时点名 Secret，且不再去查应用', async () => {
  const { app, deps } = makeApp()
  await saveChannel(app)
  const calls = stubWeCom({
    gettoken: () => jsonResponse({ errcode: 40001, errmsg: 'invalid credential' }),
  })

  const check = await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com', force: true })

  const secret = check.items.find((item) => item.key === 'secret')
  expect(secret?.ok).toBe(false)
  expect(secret?.detail).toContain('40001')
  expect(check.message).toContain('应用 Secret')
  // 拿不到 access_token 就不该再打 agent/get
  expect(calls.some((path) => path.endsWith('/agent/get'))).toBe(false)
})

it('AgentId 与应用对不上时点名应用存在性', async () => {
  const { app, deps } = makeApp()
  await saveChannel(app)
  stubWeCom({
    agentGet: () => jsonResponse({ errcode: 60020, errmsg: 'not allow to access from ip' }),
  })

  const check = await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com', force: true })
  const agentApp = check.items.find((item) => item.key === 'agent-app')
  expect(agentApp?.ok).toBe(false)
  expect(agentApp?.detail).toContain('60020')
  expect(check.message).toContain('应用存在性')
})

it('只填了 CorpId 的非法形态时当面指出，不靠 Secret 兜底', async () => {
  const { app, deps } = makeApp()
  await saveChannel(app, { corpId: 'corp-123' })
  stubWeCom()

  const check = await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com', force: true })
  const corp = check.items.find((item) => item.key === 'corp')
  expect(corp?.ok).toBe(false)
  expect(corp?.detail).toContain('ww')
})

it('EncodingAESKey 长度够但解不出 32 字节时报不可用', async () => {
  const { app, deps } = makeApp()
  await saveChannel(app, { encodingAesKey: '!'.repeat(43) })
  stubWeCom()

  const check = await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com', force: true })
  const aes = check.items.find((item) => item.key === 'aes')
  expect(aes?.ok).toBe(false)
  expect(aes?.detail).toContain('不可用')
})

it('内网回调地址与未绑定成员各自成为一条问题', async () => {
  const { app, deps } = makeApp()
  await saveChannel(app)
  stubWeCom()

  const check = await checkWeComSetup(deps, { publicUrl: 'http://127.0.0.1:8787', force: true })
  expect(check.ok).toBe(false)
  expect(check.items.find((item) => item.key === 'public')?.ok).toBe(false)
  expect(check.items.find((item) => item.key === 'members')?.ok).toBe(false)
  // 公网地址不合格，但应用与密钥仍然通过
  expect(check.items.find((item) => item.key === 'secret')?.ok).toBe(true)
})

it('完全没有渠道配置时只报一条“还没保存”', async () => {
  const { deps } = makeApp()
  stubWeCom()

  const check = await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com', force: true })
  expect(check.ok).toBe(false)
  expect(check.items).toHaveLength(1)
  expect(check.items[0].detail).toContain('还没有保存')
})

it('测试连接接口对企微返回逐项自检结果', async () => {
  const { app, db } = makeApp()
  await saveChannel(app)
  db.prepare(
    'INSERT INTO channel_identities (id, company_id, provider, external_id, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('ci1', 'c1', 'wecom', 'zhangsan', 'u1', Date.now())
  stubWeCom()

  const response = await app.inject({
    method: 'POST',
    url: '/api/console/channels/wecom/test',
    headers: CONSOLE_HEADERS,
    payload: { publicUrl: 'https://eab.example.com' },
  })
  expect(response.statusCode).toBe(200)
  const body = response.json() as {
    data: { ok: boolean; tested: boolean; message: string; check: { items: { key: string; ok: boolean }[] } }
  }
  expect(body.data.tested).toBe(true)
  expect(body.data.ok).toBe(true)
  expect(body.data.check.items.map((item) => item.key)).toContain('aes')
})

it('渠道列表下发的回调地址用对话端口，不用管理端口', async () => {
  const { app } = makeApp()
  await saveChannel(app)

  const response = await app.inject({ method: 'GET', url: '/api/console/channels', headers: CONSOLE_HEADERS })
  const body = response.json() as {
    data: { channels: { provider: string; callbackUrl: string }[] }
  }
  const wecom = body.data.channels.find((row) => row.provider === 'wecom')
  // inject 的 Host 是 localhost，端口必须是对话端口 8787 而不是管理端口 8788
  expect(wecom?.callbackUrl).toBe('http://localhost:8787/api/channel/webhooks/wecom')
})

it('60 秒内重复自检命中缓存，不再打企微接口', async () => {
  const { app, deps } = makeApp()
  await saveChannel(app)
  const calls = stubWeCom()

  await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com' })
  const first = calls.length
  expect(first).toBeGreaterThan(0)
  await checkWeComSetup(deps, { publicUrl: 'https://eab.example.com' })
  expect(calls.length).toBe(first)
})
