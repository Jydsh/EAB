import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

/**
 * 会话搜索：标题优先、正文子串兜底；只返回当前公司 + 当前本人的会话，
 * 跨用户不可见；软删除会话与过程流消息不参与命中。
 */
const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const previousHomes: Array<string | undefined> = []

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-search-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-search', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  for (const [id, name] of [['u1', '员工一'], ['u2', '员工二']] as const) {
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'c1', 'd1', '/c1/d1/', name, 'active', now, now)
  }

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    devAuth: true,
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

async function seedSession(db: Db, userId: string, title: string, messages: Array<{ id: string; role: 'user' | 'assistant'; text: string }>, softDeleted = false) {
  const now = Date.now()
  const sessionId = 'sess-' + userId + '-' + title.length + '-' + Math.random().toString(36).slice(2, 7)
  db.prepare('INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at, last_message_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sessionId, 'c1', userId, title, now, now, now, softDeleted ? now : null)
  const insert = db.prepare('INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  messages.forEach((m, index) => insert.run(m.id, 'c1', sessionId, userId, m.role, m.text, now + index))
  return sessionId
}

async function search(app: ReturnType<typeof buildApp>, as: string, q: string) {
  const response = await app.inject({ method: 'GET', url: `/api/chat/search?as=${as}&q=${encodeURIComponent(q)}` })
  expect(response.statusCode).toBe(200)
  return (response.json() as { data: { query: string; items: Array<{ sessionId: string; title: string; matchedIn: string; snippet: string }>; titleHits: number; messageHits: number } }).data
}

describe('会话搜索 /api/chat/search', () => {
  it('标题命中优先，正文命中兜底，并按当前本人隔离', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const s1 = await seedSession(db, 'u1', '巡检计划周报', [
      { id: 'm1', role: 'user', text: '本周巡检路线安排' },
      { id: 'm2', role: 'assistant', text: '合同条款需复核确认' },
    ])
    const s3 = await seedSession(db, 'u2', '巡检专项记录', [{ id: 'm3', role: 'user', text: '备件库存盘点' }])

    // 标题命中：u1 能看到自己标题含「巡检」的会话，看不到 u2 的
    const byTitle = await search(app, 'u1', '巡检')
    expect(byTitle.titleHits).toBeGreaterThan(0)
    expect(byTitle.items.map((i) => i.sessionId)).toEqual([s1])
    expect(byTitle.items[0].matchedIn).toBe('title')

    // 正文命中：标题不含「合同」，只从 assistant 消息摘要里找到
    const byBody = await search(app, 'u1', '合同')
    expect(byBody.messageHits).toBeGreaterThan(0)
    expect(byBody.items.map((i) => i.sessionId)).toEqual([s1])
    expect(byBody.items[0].matchedIn).toBe('message')
    expect(byBody.items[0].snippet).toContain('合同')

    // 跨用户隔离：u2 搜不到 u1 的会话与正文
    const other = await search(app, 'u2', '合同')
    expect(other.items).toHaveLength(0)
    const otherTitle = await search(app, 'u2', '巡检')
    expect(otherTitle.items.map((i) => i.sessionId)).toEqual([s3])
  })

  it('空查询返回空结果；单字不进入正文检索', async () => {
    const { app, db } = makeApp()
    await app.ready()
    await seedSession(db, 'u1', '巡检计划', [
      { id: 'm1', role: 'user', text: '巡检路线' },
      { id: 'm2', role: 'assistant', text: '复查站点温度' },
    ])

    const empty = await search(app, 'u1', '   ')
    expect(empty.query).toBe('')
    expect(empty.items).toHaveLength(0)
    expect(empty.titleHits).toBe(0)
    expect(empty.messageHits).toBe(0)

    // 单字：只做标题子串匹配，正文分支按设计跳过
    const oneChar = await search(app, 'u1', '巡')
    expect(oneChar.items.map((i) => i.sessionId)).toHaveLength(1)
    expect(oneChar.items[0].matchedIn).toBe('title')
  })

  it('软删除会话不参与命中', async () => {
    const { app, db } = makeApp()
    await app.ready()
    await seedSession(db, 'u1', '温度记录', [{ id: 'm1', role: 'assistant', text: '明日站点温度记录' }], true)
    const result = await search(app, 'u1', '温度')
    expect(result.items).toHaveLength(0)
  })
})
