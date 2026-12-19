import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { BackendRuntime } from '../src/backends/runtime.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * §214：`/api/chat/sync` 的日志源必须跟读源一致。
 * 以前只要注入了 any backends 就整份 reset —— 只接了 Redis 的部署也在白刷。
 */
function makeApp(backends?: Partial<BackendRuntime>) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-sync-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'sync-route', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)

  const secret = 'sync-secret'
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, NULL)`,
  ).run('sess_sync', 'u1', sha256(secret), 'vitest', now, now)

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
    agentMaxWorkers: 10,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '', backends } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db, token: `sess_sync.${secret}` }
}

describe('§214 /api/chat/sync 日志源选择', () => {
  it('只接了缓存（读还是 SQLite）时走 SQLite 日志，不整份白刷', async () => {
    const { app, db, token } = makeApp({ chatRead: { id: 'sqlite' } as never })
    await app.ready()
    const now = Date.now()
    db.prepare(
      `INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at, last_message_at)
       VALUES ('s1', 'c1', 'u1', '会话', ?, ?, ?)`,
    ).run(now, now, now)

    const baseline = await app.inject({
      method: 'GET',
      url: '/api/chat/sync',
      headers: { authorization: `Bearer ${token}` },
    })
    const base = baseline.json() as { data: { cursor: number; reset: boolean } }
    expect(base.data.reset).toBe(false)
    expect(base.data.cursor).toBe(1)

    const next = await app.inject({
      method: 'GET',
      url: `/api/chat/sync?since=${base.data.cursor}`,
      headers: { authorization: `Bearer ${token}` },
    })
    expect((next.json() as { data: { sessions: string[] } }).data.sessions).toEqual([])
  })

  it('读 PG 但 PG 日志没建起来：整份重来，不给假结论', async () => {
    const { app, token } = makeApp({ chatRead: { id: 'postgres' } as never })
    await app.ready()
    const response = await app.inject({
      method: 'GET',
      url: '/api/chat/sync?since=1',
      headers: { authorization: `Bearer ${token}` },
    })
    expect((response.json() as { data: { reset: boolean } }).data.reset).toBe(true)
  })

  it('读 PG 且 PG 日志就绪：游标与变更来自 PG 日志', async () => {
    const asked: Array<{ since: number | null; userId: string }> = []
    const { app, token } = makeApp({
      chatRead: { id: 'postgres' } as never,
      chatSync: {
        read: async (query: { since: number | null; userId: string }) => {
          asked.push({ since: query.since, userId: query.userId })
          return { cursor: 42, reset: false, hasMore: false, sessions: ['s_pg'], messages: ['s_pg'] }
        },
      } as never,
    })
    await app.ready()
    const response = await app.inject({
      method: 'GET',
      url: '/api/chat/sync?since=41',
      headers: { authorization: `Bearer ${token}` },
    })
    const body = response.json() as { data: { cursor: number; sessions: string[] } }
    expect(body.data).toMatchObject({ cursor: 42, sessions: ['s_pg'] })
    expect(asked).toEqual([{ since: 41, userId: 'u1' }])
  })

  it('脏游标直接拒掉，不当 0 用', async () => {
    const { app, token } = makeApp()
    await app.ready()
    const response = await app.inject({
      method: 'GET',
      url: '/api/chat/sync?since=abc',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(response.statusCode).toBe(400)
  })
})