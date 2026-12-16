import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

/**
 * 读接口是唯一的出站闸门：导出、分享、以后新接入的端都从这里取正文。
 * 历史库里已经存进去的泄漏脏数据，必须在读的时候清掉，不能指望每个端自己兜。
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
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-leak-read-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-leak-read', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)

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

async function createSession(app: ReturnType<typeof buildApp>, title: string) {
  const response = await app.inject({ method: 'POST', url: '/api/chat/sessions?as=u1', payload: { title } })
  expect(response.statusCode).toBe(200)
  return (response.json() as { data: { session: { id: string } } }).data.session.id
}

const LEAK = '全部子 Agent 已完成，最终汇总已生成。\n\n<tool_call>\n<function=browser>\n\n</tool_call>'
const FENCED = '示例：\n```\n<tool_call>\n<function=browser>\n</tool_call>\n```\n以上是协议原文。'

describe('读消息接口：历史泄漏脏数据在出站处清洗', () => {
  it('assistant 正文被清、用户原话不动、围栏示例保留', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, '泄漏脏数据')
    const now = Date.now()
    const insert = db.prepare(
      'INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    insert.run('m-user', sessionId, 'c1', 'u1', 'user', '<tool_call>这是用户自己贴的</tool_call>', now)
    insert.run('m-leak', sessionId, 'c1', 'u1', 'assistant', LEAK, now + 1)
    insert.run('m-fence', sessionId, 'c1', 'u1', 'assistant', FENCED, now + 2)

    const response = await app.inject({ method: 'GET', url: `/api/chat/sessions/${sessionId}/messages?as=u1` })
    expect(response.statusCode).toBe(200)
    const body = response.json() as { data: { messages: Array<{ id: string; role: string; text: string }> } }
    const byId = new Map(body.data.messages.map((message) => [message.id, message]))

    expect(byId.get('m-leak')?.text).toBe('全部子 Agent 已完成，最终汇总已生成。')
    expect(byId.get('m-user')?.text).toBe('<tool_call>这是用户自己贴的</tool_call>')
    expect(byId.get('m-fence')?.text).toBe(FENCED)
  })

  it('会话搜索的正文摘要也不带协议', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const sessionId = await createSession(app, '搜索摘要')
    db.prepare(
      'INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('m-leak', sessionId, 'c1', 'u1', 'assistant', LEAK, Date.now())

    const response = await app.inject({ method: 'GET', url: '/api/chat/search?as=u1&q=' + encodeURIComponent('子 Agent') })
    expect(response.statusCode).toBe(200)
    const body = response.json() as { data: { items: Array<{ snippet: string }> } }
    const snippet = body.data.items.find((item) => item.snippet)?.snippet ?? ''
    expect(snippet).toContain('全部子 Agent 已完成')
    expect(snippet).not.toContain('<tool_call>')
  })
})