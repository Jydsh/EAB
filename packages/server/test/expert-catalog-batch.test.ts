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
import { clearMarketCache } from '../src/marketplace/cache.js'
import { MAX_CATALOG_ADOPT_BATCH } from '../src/agent/catalog-adopt.js'

/**
 * 外部索引候选「批量收录」契约：
 * 一次请求收录一批（上限 50），已有同名卡跳过且不覆盖，缺条目跳过不中断整批，
 * 公司级与员工个人级各走自己的层级。
 */

const CSV = [
  'act,prompt',
  '终端教练,我想让你充当 Linux 终端。我会输入命令，你回复输出。',
  '写作教练,你是写作教练，帮我改文章。',
  '面试教练,你是面试教练，帮我模拟面试。',
].join('\n')

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

const TOKEN = 'sess_batch.x-secret'
const AUTH = { authorization: `Bearer ${TOKEN}` }
const CONSOLE_HEADERS = { 'x-eab-console': '1', 'x-eab-console-token': 'test-console-token' }

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function stubIndex(text: string, status = 200) {
  vi.stubGlobal('fetch', async () => new Response(text, { status, headers: { 'content-type': 'text/csv' } }))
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

interface BatchBody {
  ok: boolean
  data?: {
    count: number
    adopted: string[]
    skipped: Array<{ id: string; reason: string }>
    cards: Array<{ agentKey: string }>
  }
  code?: string
  message?: string
}

function cardCount(db: Db, ownerUserId?: string): number {
  const row = ownerUserId
    ? (db.prepare('SELECT COUNT(*) AS n FROM agent_cards WHERE owner_user_id = ?').get(ownerUserId) as { n: number })
    : (db.prepare('SELECT COUNT(*) AS n FROM agent_cards').get() as { n: number })
  return Number(row.n)
}

function makeChatApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-catalog-batch-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'catalog-batch', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
  ).run('sess_batch', 'u1', sha256('x-secret'), 'vitest', now, now)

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

function makeConsoleApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-catalog-batch-console-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'catalog-batch-console', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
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
    agentWorkerIdleMs: 60_000,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const app = buildApp(deps, 'console')
  apps.push(app)
  return { app, db }
}

describe('员工侧批量收录外部专家', () => {
  it('一次收录一批，返回收录与跳过明细', async () => {
    stubIndex(CSV)
    const { app, db } = makeChatApp()
    const items = await expertCatalogAdapter.search({ q: '' })
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt-batch',
      headers: AUTH,
      payload: { ids: items.map((item) => item.id) },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as BatchBody
    expect(body.data?.count).toBe(3)
    expect(body.data?.adopted).toHaveLength(3)
    expect(body.data?.skipped).toEqual([])
    expect(cardCount(db, 'u1')).toBe(3)
  })

  it('重复收录同一批全部跳过，不重复建卡', async () => {
    stubIndex(CSV)
    const { app, db } = makeChatApp()
    const items = await expertCatalogAdapter.search({ q: '' })
    const ids = items.map((item) => item.id)
    await app.inject({ method: 'POST', url: '/api/my/experts/catalog/adopt-batch', headers: AUTH, payload: { ids } })
    const again = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt-batch',
      headers: AUTH,
      payload: { ids },
    })
    const body = again.json() as BatchBody
    expect(body.data?.count).toBe(0)
    expect(body.data?.skipped.map((item) => item.reason)).toEqual(['already', 'already', 'already'])
    expect(cardCount(db, 'u1')).toBe(3)
  })

  it('同批内重名条目只收录一张，索引缺失的 id 跳过不中断', async () => {
    // 索引里两条同名（小写差异归一为同一 templateKey），验证批内去重
    stubIndex(['act,prompt', '写作教练,你是写作教练，帮我改文章。', '写作教练 ,你是写作教练，另一个提示词。'].join('\n'))
    const { app, db } = makeChatApp()
    const items = await expertCatalogAdapter.search({ q: '' })
    expect(items).toHaveLength(1) // 索引 id 已按 name 归一
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt-batch',
      headers: AUTH,
      payload: { ids: [items[0].id, 'catalog:nobody'] },
    })
    const body = res.json() as BatchBody
    expect(body.data?.count).toBe(1)
    expect(body.data?.skipped).toEqual([{ id: 'catalog:nobody', reason: 'missing' }])
    expect(cardCount(db, 'u1')).toBe(1)
  })

  it('超过单批上限、空列表都拒绝且不写卡', async () => {
    stubIndex(CSV)
    const { app, db } = makeChatApp()
    const tooMany = Array.from({ length: MAX_CATALOG_ADOPT_BATCH + 1 }, (_, i) => `catalog:x${i}`)
    const over = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt-batch',
      headers: AUTH,
      payload: { ids: tooMany },
    })
    expect(over.statusCode).toBeGreaterThanOrEqual(400)
    expect((over.json() as BatchBody).message).toContain(String(MAX_CATALOG_ADOPT_BATCH))

    const empty = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt-batch',
      headers: AUTH,
      payload: { ids: [] },
    })
    expect(empty.statusCode).toBeGreaterThanOrEqual(400)
    expect(cardCount(db)).toBe(0)
  })
})

describe('已采用模板跟随远端更新', () => {
  const BASE = ['act,prompt', '终端教练,第一版提示词：充当 Linux 终端。'].join('\n')
  const UPDATED = ['act,prompt', '终端教练,第二版提示词：充当 Linux 终端并解释每条命令。'].join('\n')

  it('索引提示词变了才标"可更新"，刷新后落新版本并清标记', async () => {
    let text = BASE
    vi.stubGlobal('fetch', async () => new Response(text, { status: 200, headers: { 'content-type': 'text/csv' } }))
    const { app, db } = makeChatApp()
    const items = await expertCatalogAdapter.search({ q: '' })
    const target = items[0]
    await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt-batch',
      headers: AUTH,
      payload: { ids: [target.id] },
    })

    interface MarketBody2 {
      data?: { items: Array<{ id: string; installed: boolean; updateAvailable?: boolean }> }
    }
    const before = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert', headers: AUTH })
    const beforeItem = (before.json() as MarketBody2).data?.items.find((item) => item.id === target.id)
    expect(beforeItem?.installed).toBe(true)
    expect(beforeItem?.updateAvailable).toBeUndefined()

    // 索引侧改写提示词：清进程内缓存与市场缓存，模拟下一轮拉到新内容
    text = UPDATED
    clearExpertCatalogCache()
    clearMarketCache()
    const changed = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert', headers: AUTH })
    const changedItem = (changed.json() as MarketBody2).data?.items.find((item) => item.id === target.id)
    expect(changedItem?.updateAvailable).toBe(true)

    const refreshed = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/refresh',
      headers: AUTH,
      payload: { ids: [target.id] },
    })
    const body = refreshed.json() as { data?: { count: number; updated: string[] } }
    expect(body.data?.count).toBe(1)
    expect(body.data?.updated).toEqual([target.id])
    const row = db.prepare('SELECT description FROM agent_cards WHERE owner_user_id = ?').get('u1') as {
      description: string
    }
    expect(row.description).toContain('第二版提示词')

    const after = await app.inject({ method: 'GET', url: '/api/my/market?kind=expert', headers: AUTH })
    const afterItem = (after.json() as MarketBody2).data?.items.find((item) => item.id === target.id)
    expect(afterItem?.updateAvailable).toBeUndefined()
  })

  it('重复刷新回 up-to-date，没采用过的条目回 not-adopted，且不会顺手装进来', async () => {
    stubIndex(CSV)
    const { app, db } = makeChatApp()
    const items = await expertCatalogAdapter.search({ q: '' })
    const adopted = items[0]
    const untouched = items[1]
    await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/adopt-batch',
      headers: AUTH,
      payload: { ids: [adopted.id] },
    })
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/catalog/refresh',
      headers: AUTH,
      payload: { ids: [adopted.id, untouched.id] },
    })
    const body = res.json() as { data?: { count: number; skipped: Array<{ id: string; reason: string }> } }
    expect(body.data?.count).toBe(0)
    expect(body.data?.skipped).toEqual([
      { id: adopted.id, reason: 'up-to-date' },
      { id: untouched.id, reason: 'not-adopted' },
    ])
    expect(cardCount(db, 'u1')).toBe(1)
  })
})

describe('后台公司级批量收录', () => {
  it('收录为公司级卡，员工个人卡不受影响', async () => {
    stubIndex(CSV)
    const { app, db } = makeConsoleApp()
    const items = await expertCatalogAdapter.search({ q: '' })
    const res = await app.inject({
      method: 'POST',
      url: '/api/console/experts/catalog/adopt-batch',
      headers: CONSOLE_HEADERS,
      payload: { ids: items.map((item) => item.id) },
    })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as BatchBody
    expect(body.data?.count).toBe(3)
    const companyCards = db
      .prepare('SELECT COUNT(*) AS n FROM agent_cards WHERE owner_user_id IS NULL')
      .get() as { n: number }
    expect(Number(companyCards.n)).toBe(3)
    const personal = db
      .prepare('SELECT COUNT(*) AS n FROM agent_cards WHERE owner_user_id IS NOT NULL')
      .get() as { n: number }
    expect(Number(personal.n)).toBe(0)
  })
})
