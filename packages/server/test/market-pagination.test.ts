import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { clearExpertCatalogCache, expertCatalogAdapter } from '../src/marketplace/expert-catalog.js'
import { clearMarketCache, marketCacheKey } from '../src/marketplace/cache.js'

/**
 * 专家市场分页与计数契约：
 * - 适配器按 offset / limit 真切页，相邻两页不重叠、拼起来等于全量；
 * - count 给出匹配总数（不额外打网络）；
 * - 路由回 meta.total / meta.hasMore，末页 hasMore=false；
 * - 分页参数进缓存键，第二页不会被第一页的缓存顶掉。
 */

const ROWS = Array.from({ length: 7 }, (_, index) => `教练${index + 1},你是第 ${index + 1} 号教练，负责带人。`)
const CSV = ['act,prompt', ...ROWS].join('\n')

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

const TOKEN = 'sess_page.x-secret'
const AUTH = { authorization: `Bearer ${TOKEN}` }

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

beforeEach(() => {
  clearExpertCatalogCache()
  clearMarketCache()
  process.env.EAB_EXPERT_INDEX_URLS = 'https://index.example.com/prompts.csv'
  process.env.EAB_EXPERT_CATALOG_TTL_SEC = '600'
  vi.stubGlobal('fetch', async () => new Response(CSV, { status: 200, headers: { 'content-type': 'text/csv' } }))
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
  delete process.env.EAB_EXPERT_INDEX_URLS
  delete process.env.EAB_EXPERT_CATALOG_TTL_SEC
  clearExpertCatalogCache()
  clearMarketCache()
})

function makeChatApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-market-page-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'market-page', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
  ).run('sess_page', 'u1', sha256('x-secret'), 'vitest', now, now)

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
  data?: { items: Array<{ id: string; source: string }>; meta?: { total?: number; hasMore?: boolean; cached?: boolean } }
  code?: string
  message?: string
}

describe('专家索引适配器分页', () => {
  it('offset/limit 切页不重叠，拼起来等于全量', async () => {
    const page1 = await expertCatalogAdapter.search({ q: '', limit: 3, offset: 0 })
    const page2 = await expertCatalogAdapter.search({ q: '', limit: 3, offset: 3 })
    const page3 = await expertCatalogAdapter.search({ q: '', limit: 3, offset: 6 })
    expect(page1.length).toBe(3)
    expect(page2.length).toBe(3)
    expect(page3.length).toBe(1)
    const all = [...page1, ...page2, ...page3].map((item) => item.id)
    expect(new Set(all).size).toBe(7)
  })

  it('count 返回匹配总数，且按关键词收窄', async () => {
    expect(await expertCatalogAdapter.count?.({ q: '' })).toBe(7)
    const matched = await expertCatalogAdapter.count?.({ q: '第 2 号' })
    expect(matched).toBe(1)
  })
})

describe('市场路由分页 meta', () => {
  it('首屏带 limit/offset 时回 total 与 hasMore，末页 hasMore=false', async () => {
    const { app } = makeChatApp()
    const first = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert&limit=3&offset=0', headers: AUTH })
    const firstBody = first.json() as MarketBody
    expect(first.statusCode, first.body).toBe(200)
    const firstItems = firstBody.data?.items ?? []
    // 内部投影（内置模板）只在第一页出现，外部索引严格按 limit 切页。
    const firstExternal = firstItems.filter((item) => item.source === 'expert-catalog')
    const internalCount = firstItems.length - firstExternal.length
    expect(firstExternal.length).toBe(3)
    expect(firstBody.data?.meta?.total).toBe(internalCount + 7)
    expect(firstBody.data?.meta?.hasMore).toBe(true)

    const last = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert&limit=3&offset=6', headers: AUTH })
    const lastBody = last.json() as MarketBody
    const lastItems = lastBody.data?.items ?? []
    expect(lastItems.length).toBe(1)
    expect(lastItems[0].source).toBe('expert-catalog')
    expect(lastBody.data?.meta?.hasMore).toBe(false)

    const firstIds = new Set(firstExternal.map((item) => item.id))
    expect(lastItems.some((item) => firstIds.has(item.id))).toBe(false)
  })

  it('分页参数进缓存键：第二页不会被第一页缓存顶掉', async () => {
    const { app } = makeChatApp()
    const first = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert&limit=3&offset=0', headers: AUTH })
    const second = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert&limit=3&offset=3', headers: AUTH })
    const pick = (body: string) => ((JSON.parse(body) as MarketBody).data?.items ?? [])
      .filter((item) => item.source === 'expert-catalog')
      .map((item) => item.id)
    const a = pick(first.body)
    const b = pick(second.body)
    expect(a.length).toBe(3)
    expect(b.length).toBe(3)
    expect(b.some((id) => a.includes(id))).toBe(false)
  })

  it('缓存键区分分页参数，不带分页时保持旧格式', () => {
    const base = { kind: 'expert' as const, source: '', query: '' }
    expect(marketCacheKey('expert', '', '')).toBe(marketCacheKey('expert', '', ''))
    expect(marketCacheKey('expert', '', '', 60, 0)).not.toBe(marketCacheKey('expert', '', '', 60, 60))
    expect(marketCacheKey('expert', '', '')).not.toBe(marketCacheKey('expert', '', '', 60, 0))
    expect(base.kind).toBe('expert')
  })
})
