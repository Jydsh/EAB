import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { clearMarketCache } from '../src/marketplace/cache.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const ENV_KEYS = ['EAB_MARKET_CACHE_TTL_SEC', 'EAB_MARKET_RETRY_COOLDOWN_SEC'] as const
const envBackup = new Map<string, string | undefined>()

const TOKEN = 'sess_market.mkt-secret'
const AUTH = { authorization: `Bearer ${TOKEN}` }

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    const value = envBackup.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  envBackup.clear()
})

beforeEach(() => {
  clearMarketCache()
  for (const key of ENV_KEYS) {
    envBackup.set(key, process.env[key])
    delete process.env[key]
  }
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-market-cache-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'market-cache', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
  ).run('sess_market', 'u1', sha256('mkt-secret'), 'vitest', now, now)

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    devAuth: false,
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
  return { app, db }
}

interface MarketBody {
  ok: boolean
  data: {
    items: Array<{ id: string; name: string; source: string; installed: boolean }>
    meta: { fetchedAt: number; cached: boolean; stale: boolean }
  }
}

/** 外部来源替身：npm 正常返回一条，GitHub 一律 403（模拟匿名配额打满）。 */
function stubSources(options: { npmUp: boolean }) {
  const calls = { npm: 0, github: 0 }
  vi.stubGlobal('fetch', async (input: unknown) => {
    const url = String((input as { url?: string })?.url ?? input)
    if (url.includes('/-/v1/search')) {
      calls.npm += 1
      if (!options.npmUp) return new Response('upstream down', { status: 503 })
      return new Response(
        JSON.stringify({
          objects: [
            {
              package: { name: 'eab-plugin-redis', version: '1.2.3', description: 'Redis 工具集' },
              score: { detail: { popularity: 0.9 } },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('api.github.com')) {
      calls.github += 1
      return new Response('rate limit exceeded', { status: 403 })
    }
    return new Response('not found', { status: 404 })
  })
  return calls
}

describe('市场搜索路由：缓存与快照兜底', () => {
  it('首次检索实时抓取，部分来源失败不影响结果并回传 meta', async () => {
    const { app } = makeApp()
    await app.ready()
    const calls = stubSources({ npmUp: true })

    const response = await app.inject({ method: 'GET', url: '/api/my/market?kind=plugin&q=redis', headers: AUTH })
    expect(response.statusCode).toBe(200)
    const body = response.json() as MarketBody

    expect(body.data.items.map((entry) => entry.id)).toEqual(['eab-plugin-redis'])
    expect(body.data.items[0].installed).toBe(false)
    expect(body.data.meta).toMatchObject({ cached: false, stale: false })
    expect(calls).toEqual({ npm: 1, github: 1 })
  })

  it('同键再次检索走缓存，不再打外部来源', async () => {
    const { app } = makeApp()
    await app.ready()
    const calls = stubSources({ npmUp: true })

    const first = await app.inject({ method: 'GET', url: '/api/my/market?kind=plugin&q=redis', headers: AUTH })
    const second = await app.inject({ method: 'GET', url: '/api/my/market?kind=plugin&q=redis', headers: AUTH })
    const firstBody = first.json() as MarketBody
    const secondBody = second.json() as MarketBody

    expect(calls).toEqual({ npm: 1, github: 1 })
    expect(secondBody.data.meta.cached).toBe(true)
    expect(secondBody.data.meta.fetchedAt).toBe(firstBody.data.meta.fetchedAt)
    expect(secondBody.data.items.map((entry) => entry.id)).toEqual(['eab-plugin-redis'])
  })

  it('外部来源全部失败时回退最近快照，并标记 stale 与快照时间', async () => {
    const { app } = makeApp()
    await app.ready()
    const up = stubSources({ npmUp: true })
    const first = await app.inject({ method: 'GET', url: '/api/my/market?kind=plugin&q=redis', headers: AUTH })
    const firstBody = first.json() as MarketBody
    expect(up).toEqual({ npm: 1, github: 1 })

    // 关掉内存缓存，让第二次真的去抓外部源，同时让两个来源都挂。
    process.env.EAB_MARKET_CACHE_TTL_SEC = '0'
    stubSources({ npmUp: false })
    const fallback = await app.inject({ method: 'GET', url: '/api/my/market?kind=plugin&q=redis', headers: AUTH })
    const fallbackBody = fallback.json() as MarketBody

    expect(fallback.statusCode).toBe(200)
    expect(fallbackBody.data.meta.stale).toBe(true)
    expect(fallbackBody.data.meta.fetchedAt).toBe(firstBody.data.meta.fetchedAt)
    expect(fallbackBody.data.items.map((entry) => entry.id)).toEqual(['eab-plugin-redis'])
  })

  it('没有快照且来源全挂时返回空列表，不编造条目', async () => {
    const { app } = makeApp()
    await app.ready()
    stubSources({ npmUp: false })

    const response = await app.inject({ method: 'GET', url: '/api/my/market?kind=plugin&q=nothing', headers: AUTH })
    const body = response.json() as MarketBody

    expect(response.statusCode).toBe(200)
    expect(body.data.items).toEqual([])
    expect(body.data.meta).toMatchObject({ cached: false, stale: false })
  })
})
