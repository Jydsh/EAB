import { afterEach, describe, expect, it, vi } from 'vitest'
import { EC, EabError } from '@eab/domain'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { SqliteChatStore } from '../src/backends/sqlite-chat-store.js'
import type { BackendRuntime } from '../src/backends/runtime.js'
import { actorFor, findActivePerson } from '../src/auth/session.js'
import { ensureChannelSession } from '../src/routes/chat.js'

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

function makeApp(
  configureDeps?: (deps: ServerDeps, db: Db) => void,
  surface: 'chat' | 'all' = 'chat',
) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-write-store-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-write-store', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO model_providers (id, company_id, kind, name, base_url, created_at, updated_at)
     VALUES ('p-demo', 'c1', 'demo', '演示回声', '', ?, ?)`,
  ).run(now, now)
  db.prepare(
    `INSERT INTO models
       (id, company_id, provider_id, name, model_key, tags, capabilities, endpoint_kind, roles, priority, enabled, created_at, updated_at)
     VALUES ('model_general', 'c1', 'p-demo', '通用问答', 'demo-chat', '["chat"]', '["chat"]', 'chat', '["member"]', 10, 1, ?, ?)`,
  ).run(now, now)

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
  configureDeps?.(deps, db)
  const app = buildApp(deps, surface)
  apps.push(app)
  return { app, db, deps }
}

interface ChatRow {
  id: string
  title: string
  updated_at: number
  last_message_at: number | null
  references_json: string | null
  model_id: string | null
  space_kind: string | null
}

interface MessageRow {
  id: string
  session_id: string
  role: string
  text: string
  model_id: string | null
  model_name: string | null
}

describe('网页核心聊天写入统一仓储', () => {
  it('新会话、用户消息、助手消息和会话时间戳都从 ChatStore 落库', async () => {
    const { app, db } = makeApp()
    await app.ready()

    const sent = await app.inject({
      method: 'POST',
      url: '/api/chat/messages?as=u1',
      payload: { text: '这条消息应该进入统一仓储' },
    })
    expect(sent.statusCode, JSON.stringify(sent.json())).toBe(200)

    const session = db
      .prepare('SELECT id, title, updated_at, last_message_at, references_json, model_id, space_kind FROM chat_sessions WHERE company_id = ? AND user_id = ?')
      .get('c1', 'u1') as ChatRow | undefined
    expect(session).toBeDefined()
    expect(session?.title).toBe('这条消息应该进入统一仓储')
    expect(session?.last_message_at).toBeTypeOf('number')
    expect(session?.updated_at).toBeTypeOf('number')
    expect(session?.references_json).toBe('[]')
    expect(session?.model_id).toBeNull()
    expect(session?.space_kind).toBe('cloud')

    const messages = db
      .prepare('SELECT id, session_id, role, text, model_id, model_name FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(session!.id) as unknown as MessageRow[]
    expect(messages).toHaveLength(2)
    expect(messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(messages[0]?.text).toBe('这条消息应该进入统一仓储')
    expect(messages[0]?.model_id).toBe('model_general')
    expect(messages[1]?.model_name).toBe('通用问答')
  })

  it('预创建空会话首条消息自动命名，后续消息不再覆盖标题', async () => {
    const { app, db } = makeApp()
    await app.ready()

    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '新对话' },
    })
    expect(created.statusCode).toBe(200)
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id

    const first = await app.inject({
      method: 'POST',
      url: '/api/chat/messages?as=u1',
      payload: { sessionId, text: '第一轮标题' },
    })
    expect(first.statusCode).toBe(200)
    expect(
      (db.prepare('SELECT title FROM chat_sessions WHERE id = ?').get(sessionId) as { title: string }).title,
    ).toBe('第一轮标题')

    const second = await app.inject({
      method: 'POST',
      url: '/api/chat/messages?as=u1',
      payload: { sessionId, text: '第二轮不应该改名' },
    })
    expect(second.statusCode).toBe(200)
    expect(
      (db.prepare('SELECT title FROM chat_sessions WHERE id = ?').get(sessionId) as { title: string }).title,
    ).toBe('第一轮标题')

    const count = db
      .prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?')
      .get(sessionId) as { n: number }
    expect(count.n).toBe(4)
  })

  it('网页主聊天路径优先使用 deps.backends.chatWriteStore', async () => {
    let store: SqliteChatStore | undefined
    const { app } = makeApp((deps, db) => {
      store = new SqliteChatStore(db)
      ;(deps as unknown as { backends?: BackendRuntime }).backends = {
        chatWriteStore: store,
      } as unknown as BackendRuntime
    })
    await app.ready()
    expect(store).toBeDefined()

    const upsertSession = vi.spyOn(store!, 'upsertSession')
    const updateSession = vi.spyOn(store!, 'updateSession')
    const createMessage = vi.spyOn(store!, 'createMessage')

    const sent = await app.inject({
      method: 'POST',
      url: '/api/chat/messages?as=u1',
      payload: { text: '注入仓储验收' },
    })
    expect(sent.statusCode, JSON.stringify(sent.json())).toBe(200)
    expect(upsertSession).toHaveBeenCalledTimes(1)
    expect(createMessage).toHaveBeenCalledTimes(2)
    // 会话上下文更新 + 助手落库后的时间戳更新
    expect(updateSession.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('渠道固定会话通过注入仓储创建，重复入站复用同一个会话', async () => {
    let store: SqliteChatStore | undefined
    const { deps, db } = makeApp((deps, db) => {
      store = new SqliteChatStore(db)
      ;(deps as unknown as { backends?: BackendRuntime }).backends = {
        chatWriteStore: store,
      } as unknown as BackendRuntime
    })
    expect(store).toBeDefined()
    const upsertSession = vi.spyOn(store!, 'upsertSession')
    const person = findActivePerson(db, 'u1')
    expect(person).toBeTruthy()
    const actor = actorFor(db, person!)

    const first = await ensureChannelSession(deps, actor, 'dingtalk', 'ding-ext-1', '第一条钉钉消息')
    const second = await ensureChannelSession(deps, actor, 'dingtalk', 'ding-ext-1', '第二条不能新建会话')

    expect(second).toBe(first)
    expect(upsertSession).toHaveBeenCalledTimes(1)
    const row = db
      .prepare('SELECT source, external_id, title FROM chat_sessions WHERE id = ?')
      .get(first) as { source: string; external_id: string; title: string }
    expect(row.source).toBe('dingtalk')
    expect(row.external_id).toBe('ding-ext-1')
    expect(row.title).toContain('钉钉')
  })

  it('严格主写失败时，创建会话对调用方返回 502 且不落 SQLite', async () => {
    const { app, db } = makeApp((deps) => {
      ;(deps as unknown as { backends?: BackendRuntime }).backends = {
        chatWriteStore: {
          upsertSession: async () => {
            throw new EabError(EC.UPSTREAM, '会话主库 PostgreSQL 不可用，请稍后重试')
          },
        },
      } as unknown as BackendRuntime
    })
    await app.ready()

    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '主库不可用' },
    })
    expect(created.statusCode).toBe(502)
    expect((created.json() as { code: string }).code).toBe(EC.UPSTREAM)
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM chat_sessions WHERE company_id = ?').get('c1') as { n: number }).n,
    ).toBe(0)
  })

  it('入口写闸：PG 探测失败时会话/消息/任务/项目写入口统一 502 且不落本地', async () => {
    let probeShouldFail = false
    const { app, db, deps } = makeApp((deps) => {
      ;(deps as unknown as { backends?: BackendRuntime }).backends = {
        chatPrimaryProbe: async () => {
          if (probeShouldFail) throw new EabError(EC.UPSTREAM, 'PG 不可达')
        },
      } as unknown as BackendRuntime
    }, 'chat')
    await app.ready()

    // 先在 SQLite 模式准备一条会话和一个本地项目。
    const created = await app.inject({
      method: 'POST',
      url: '/api/chat/sessions?as=u1',
      payload: { title: '入口闸基线' },
    })
    expect(created.statusCode).toBe(200)
    const sessionId = (created.json() as { data: { session: { id: string } } }).data.session.id
    const now = Date.now()
    db.prepare(
      `INSERT INTO user_local_spaces
        (id, company_id, user_id, name, root_path, root_realpath, mode, allow_sensitive,
         device_id, instructions, cloud_refs_json, created_at, updated_at, last_used_at, deleted_at)
       VALUES ('lp_gate', 'c1', 'u1', '入口闸项目', ? , ?, 'read_write', 0, NULL, '', '[]', ?, ?, ?, NULL)`,
    ).run('D:\\tmp\\gate', 'D:\\tmp\\gate', now, now, now)

    ;(deps.config as unknown as { chatWrite: 'postgres' }).chatWrite = 'postgres'
    probeShouldFail = true

    const sent = await app.inject({
      method: 'POST',
      url: '/api/chat/messages?as=u1',
      payload: { sessionId, text: '主库不可用时不应写入' },
    })
    expect(sent.statusCode).toBe(502)
    expect((sent.json() as { code: string }).code).toBe(EC.UPSTREAM)

    const task = await app.inject({
      method: 'POST',
      url: '/api/work-tasks?as=u1',
      payload: { sessionId, title: '入口闸任务' },
    })
    expect(task.statusCode).toBe(502)

    const project = await app.inject({
      method: 'DELETE',
      url: '/api/local-projects/lp_gate?as=u1',
    })
    expect(project.statusCode).toBe(502)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/chat/sessions/${sessionId}?as=u1`,
    })
    expect(deleted.statusCode).toBe(502)

    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?').get(sessionId) as { n: number }).n,
    ).toBe(0)
    expect(
      (db.prepare('SELECT COUNT(*) AS n FROM work_tasks WHERE session_id = ?').get(sessionId) as { n: number }).n,
    ).toBe(0)
    expect(
      (db.prepare('SELECT deleted_at FROM chat_sessions WHERE id = ?').get(sessionId) as { deleted_at: number | null }).deleted_at,
    ).toBeNull()
    expect(
      (db.prepare("SELECT deleted_at FROM user_local_spaces WHERE id = 'lp_gate'").get() as { deleted_at: number | null }).deleted_at,
    ).toBeNull()
  })
})
