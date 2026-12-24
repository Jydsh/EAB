import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'

/**
 * 导入路由的对外契约：非结构化来源（Markdown / CSV / 纯文本）同样能落成个人级专家卡，
 * 批量来源一次写多张，并用 count 告诉前端导入了几位。
 */

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

const TOKEN = 'sess_expert.x-secret'
const AUTH = { authorization: `Bearer ${TOKEN}` }

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-expert-import-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'expert-import', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
  ).run('sess_expert', 'u1', sha256('x-secret'), 'vitest', now, now)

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

interface ImportBody {
  ok: boolean
  data?: {
    count: number
    card: { name: string; agentKey: string }
    cards: Array<{ name: string; agentKey: string; prompt?: string }>
  }
  /** 错误信封是扁平的：{ ok:false, code, message, ... } */
  code?: string
  message?: string
}

describe('个人导入专家模板：非结构化来源端到端', () => {
  it('AGENTS.md 文本导入成功，落成个人级卡并回传 count=1', async () => {
    const { app, db } = makeApp()
    const text = ['---', 'name: 日报助手', 'description: 汇总进展', '---', '', '# 日报助手', '', '把当天进展整理成一页简报。'].join('\n')
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/templates/import',
      headers: AUTH,
      payload: { text, filename: 'AGENTS.md' },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as ImportBody
    expect(body.data?.count).toBe(1)
    expect(body.data?.card.name).toBe('日报助手')
    const row = db.prepare('SELECT COUNT(*) AS n FROM agent_cards').get() as { n: number }
    expect(Number(row.n)).toBe(1)
  })

  it('prompts.csv 批量导入：写多张卡，count 与卡片数一致', async () => {
    const { app, db } = makeApp()
    const text = ['act,prompt', '写作教练,你是写作教练', '面试官,你是面试官'].join('\n')
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/templates/import',
      headers: AUTH,
      payload: { text, filename: 'prompts.csv' },
    })
    const body = res.json() as ImportBody
    expect(res.statusCode).toBe(200)
    expect(body.data?.count).toBe(2)
    expect(body.data?.cards.map((card) => card.name)).toEqual(['写作教练', '面试官'])
    const row = db.prepare('SELECT COUNT(*) AS n FROM agent_cards').get() as { n: number }
    expect(Number(row.n)).toBe(2)
  })

  it('解析不出名称时返回 VALIDATION 和可读原因，不写半张卡', async () => {
    const { app, db } = makeApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/templates/import',
      headers: AUTH,
      payload: { text: '{"description":"没有名称也没有提示词"}' },
    })
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    const body = res.json() as ImportBody
    expect(body.ok).toBe(false)
    expect(body.message).toContain('识别不出专家名称')
    const row = db.prepare('SELECT COUNT(*) AS n FROM agent_cards').get() as { n: number }
    expect(Number(row.n)).toBe(0)
  })

  it('外部链接是 Markdown 时走服务端代理并按后缀识别', async () => {
    const { app } = makeApp()
    vi.stubGlobal('fetch', async () =>
      new Response('---\nname: 远端专家\n---\n\n你是远端专家。', { status: 200, headers: { 'content-type': 'text/markdown' } }),
    )
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/experts/templates/import',
      headers: AUTH,
      payload: { url: 'https://example.com/agents/AGENTS.md' },
    })
    const body = res.json() as ImportBody
    expect(res.statusCode).toBe(200)
    expect(body.data?.card.name).toBe('远端专家')
  })
})
