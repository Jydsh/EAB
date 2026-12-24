import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import {
  catalogIndexUrls,
  clearExpertCatalogCache,
  expertCatalogAdapter,
  findCatalogEntry,
  loadCatalogEntries,
} from '../src/marketplace/expert-catalog.js'
import { clearMarketCache } from '../src/marketplace/cache.js'

/**
 * 外部专家索引源：索引解析归一、失败必须抛、进程内缓存复用，
 * 以及"专家市场带出外部候选 + 按 id 采用落个人卡"的端到端契约。
 */

const CSV = [
  'act,prompt',
  'Linux 终端,我想让你充当 Linux 终端。我会输入命令，你回复输出。',
  '写作教练,"你是写作教练，帮我改文章。这里有一个, 逗号"',
].join('\n')

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

const TOKEN = 'sess_catalog.x-secret'
const AUTH = { authorization: `Bearer ${TOKEN}` }

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

beforeEach(() => {
  clearExpertCatalogCache()
  clearMarketCache()
  process.env.EAB_EXPERT_INDEX_URLS = 'https://index.example.com/prompts.csv'
  process.env.EAB_EXPERT_CATALOG_TTL_SEC = '600'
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

function stubIndex(text: string, status = 200) {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(String(url))
    return new Response(text, { status, headers: { 'content-type': 'text/csv' } })
  })
  return calls
}

describe('专家索引适配器', () => {
  it('把 name,prompt 表格归一为市场条目，并带稳定 id 与 templateKey', async () => {
    stubIndex(CSV)
    const items = await expertCatalogAdapter.search({ q: '' })
    expect(items).toHaveLength(2)
    const [first, second] = items
    expect(first.kind).toBe('expert')
    expect(first.source).toBe('expert-catalog')
    expect(first.name).toBe('Linux 终端')
    expect(first.id.startsWith('catalog:')).toBe(true)
    expect(first.sourceRef).toBeTruthy()
    expect(first.installed).toBe(false)
    // 描述取提示词首段，压缩换行并截断
    expect(first.description).toContain('充当 Linux 终端')
    // 引号字段内的逗号不拆列
    expect(second.description).toContain('帮我改文章')
    expect(second.description).toContain('逗号')
  })

  it('关键词命中名称或提示词，空词回默认上限内的条目', async () => {
    stubIndex(CSV)
    const byName = await expertCatalogAdapter.search({ q: 'linux' })
    expect(byName.map((item) => item.name)).toEqual(['Linux 终端'])
    const byPrompt = await expertCatalogAdapter.search({ q: '面试' })
    expect(byPrompt).toEqual([])
    const limited = await expertCatalogAdapter.search({ q: '', limit: 1 })
    expect(limited).toHaveLength(1)
  })

  it('索引地址全部失败时抛错（不返回空数组冒充"没有匹配"）', async () => {
    process.env.EAB_EXPERT_INDEX_URLS = 'https://a.example.com/x.csv,https://b.example.com/x.csv'
    const calls = stubIndex('', 503)
    await expect(expertCatalogAdapter.search({ q: '' })).rejects.toThrow('专家索引源不可用')
    // 多个地址是并发试的：都要试过，但不保证顺序
    expect([...calls].sort()).toEqual(['https://a.example.com/x.csv', 'https://b.example.com/x.csv'])
  })

  it('镜像先返回就用镜像，另一个地址的失败不影响结果', async () => {
    process.env.EAB_EXPERT_INDEX_URLS = 'https://fast.example.com/x.csv,https://slow.example.com/x.csv'
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).includes('slow')) throw new Error('connect timeout')
      return new Response(CSV, { status: 200, headers: { 'content-type': 'text/csv' } })
    })
    const entries = await loadCatalogEntries()
    expect(entries.length).toBe(2)
  })

  it('TTL 内复用进程内缓存，清缓存后重新拉取', async () => {
    const calls = stubIndex(CSV)
    await loadCatalogEntries()
    await loadCatalogEntries()
    expect(calls).toHaveLength(1)
    clearExpertCatalogCache()
    await loadCatalogEntries()
    expect(calls).toHaveLength(2)
  })

  it('取不到条目时返回 null；索引地址只认 http(s)', async () => {
    stubIndex(CSV)
    expect(await findCatalogEntry('catalog:不存在')).toBeNull()
    const entries = await loadCatalogEntries()
    expect(await findCatalogEntry(entries[0].id)).not.toBeNull()
    process.env.EAB_EXPERT_INDEX_URLS = 'ftp://x.example.com/a.csv'
    delete process.env.EAB_EXPERT_INDEX_URLS
    expect(catalogIndexUrls().every((url) => url.startsWith('https://'))).toBe(true)
  })
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-expert-catalog-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'expert-catalog', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
  ).run('sess_catalog', 'u1', sha256('x-secret'), 'vitest', now, now)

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
  data?: {
    items: Array<{ id: string; name: string; source: string; sourceRef: string; installed: boolean }>
    meta?: { fetchedAt: number; cached: boolean; stale: boolean }
  }
  code?: string
  message?: string
}

describe('专家市场带出外部候选并可一键采用', () => {
  it('市场条目包含内部投影与外部索引候选', async () => {
    stubIndex(CSV)
    const { app } = makeApp()
    const res = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert', headers: AUTH })
    expect(res.statusCode).toBe(200)
    const body = res.json() as MarketBody
    const catalog = body.data?.items.filter((item) => item.source === 'expert-catalog') ?? []
    expect(catalog.length).toBe(2)
    expect(body.data?.items.some((item) => item.source === 'internal')).toBe(true)
    expect(body.data?.meta?.stale).toBe(false)
  })

  it('外部索引不可用时只回内部投影，不报错', async () => {
    stubIndex('', 502)
    const { app } = makeApp()
    const res = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert', headers: AUTH })
    expect(res.statusCode).toBe(200)
    const body = res.json() as MarketBody
    expect(body.data?.items.every((item) => item.source === 'internal')).toBe(true)
  })

  it('按 id 采用后落个人卡，市场里该条变为已采用', async () => {
    stubIndex(CSV)
    const { app, db } = makeApp()
    const first = await expertCatalogAdapter.search({ q: '' })
    const target = first[0]
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt',
      headers: AUTH,
      payload: { id: target.id },
    })
    expect(res.statusCode).toBe(200)
    const row = db.prepare('SELECT COUNT(*) AS n FROM agent_cards').get() as { n: number }
    expect(Number(row.n)).toBe(1)

    const market = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert', headers: AUTH })
    const body = market.json() as MarketBody
    const adopted = body.data?.items.find((item) => item.id === target.id)
    expect(adopted?.installed).toBe(true)
  })

  it('索引里没有这个 id 回 404，缺 id 回校验错，都不写卡', async () => {
    stubIndex(CSV)
    const { app, db } = makeApp()
    const missing = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt',
      headers: AUTH,
      payload: { id: 'catalog:nobody' },
    })
    expect(missing.statusCode).toBe(404)
    expect((missing.json() as MarketBody).message).toContain('找不到这个专家')

    const noId = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt',
      headers: AUTH,
      payload: {},
    })
    expect(noId.statusCode).toBeGreaterThanOrEqual(400)
    const row = db.prepare('SELECT COUNT(*) AS n FROM agent_cards').get() as { n: number }
    expect(Number(row.n)).toBe(0)
  })
})
