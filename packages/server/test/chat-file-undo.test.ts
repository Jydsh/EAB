import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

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

interface UndoCall {
  op: string
  deviceId: string
  opId: string
}

function makeApp(options: { online?: boolean; failOn?: string; alreadyUndone?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-file-undo-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'chat-file-undo', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)

  const calls: UndoCall[] = []
  const desktopBridge = {
    attachLeaseIssuer() {},
    async isOnlineAsync() {
      return options.online !== false
    },
    async resolveOnlineDeviceAsync() {
      return options.online === false ? null : 'dev-1'
    },
    async call(
      _companyId: string,
      _userId: string,
      deviceId: string,
      op: string,
      _projectId: string,
      args: Record<string, unknown>,
    ) {
      const opId = String(args.opId ?? '')
      calls.push({ op, deviceId, opId })
      if (options.failOn && options.failOn === opId) throw new Error('文件被占用')
      return {
        opId,
        restored: [{ kind: 'write', path: 'D:\\资料\\十月周报.docx' }],
        failed: [],
        alreadyUndone: options.alreadyUndone === true,
        undoable: true,
      }
    },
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
  const deps = {
    db,
    config,
    companyId: 'c1',
    migrations: [],
    consoleToken: '',
    desktopBridge,
  } as unknown as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db, calls }
}

function recordOperation(db: Db, opId: string, extra: Record<string, unknown> = {}) {
  const now = Date.now()
  db.prepare(
    `INSERT INTO tool_operations
       (id, company_id, user_id, tool_id, idempotency_key, status, result_json, error_message, created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'succeeded', ?, NULL, ?, ?, ?)`,
  ).run(
    `oprow_${opId}`,
    'c1',
    'u1',
    'office.replace',
    `key_${opId}`,
    JSON.stringify({ wrote: true, path: 'D:\\资料\\十月周报.docx', undoId: opId, undoable: true, ...extra }),
    now,
    now,
    now + 24 * 60 * 60 * 1000,
  )
}

async function createSession(app: ReturnType<typeof buildApp>) {
  const response = await app.inject({ method: 'POST', url: '/api/chat/sessions?as=u1', payload: { title: '撤回测试' } })
  expect(response.statusCode).toBe(200)
  return (response.json() as { data: { session: { id: string } } }).data.session.id
}

function postUndo(app: ReturnType<typeof buildApp>, payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/chat/files/undo?as=u1', payload })
}

describe('右栏本轮改动的撤回接口', () => {
  it('按 opId 撤回并逆序执行，返回恢复条数', async () => {
    const { app, db, calls } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)
    recordOperation(db, 'op_first001')
    recordOperation(db, 'op_second002')

    const response = await postUndo(app, { sessionId, opIds: ['op_first001', 'op_second002'] })
    expect(response.statusCode).toBe(200)
    const data = (response.json() as { data: { restored: number; failed: number; allDone: boolean } }).data
    expect(data.restored).toBe(2)
    expect(data.failed).toBe(0)
    expect(data.allDone).toBe(true)
    // 逆序：同一文件改过多次时，必须从最后一次往回退。
    expect(calls.map((item) => item.opId)).toEqual(['op_second002', 'op_first001'])
    expect(calls.every((item) => item.op === 'undo' && item.deviceId === 'dev-1')).toBe(true)
  })

  it('只认本会话产生过的编号，其余 403 且不碰磁盘', async () => {
    const { app, db, calls } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)
    recordOperation(db, 'op_mine0001')

    const bad = await postUndo(app, { sessionId, opIds: ['op_unknown01'] })
    expect(bad.statusCode).toBe(403)
    expect(calls).toHaveLength(0)

    const mixed = await postUndo(app, { sessionId, opIds: ['op_mine0001', 'op_unknown02'] })
    expect(mixed.statusCode).toBe(403)
    expect(calls).toHaveLength(0)
  })

  it('历史轮靠消息轨迹里的编号也能撤回', async () => {
    const { app, db, calls } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)
    const now = Date.now()
    db.prepare(
      `INSERT INTO chat_messages (id, session_id, company_id, user_id, role, text, meta_json, created_at)
       VALUES (?, ?, ?, ?, 'assistant', '改好了', ?, ?)`,
    ).run(
      'm-ai',
      sessionId,
      'c1',
      'u1',
      JSON.stringify({
        rich: { toolCalls: [{ id: 't1', toolId: 'office.replace', status: 'done', undo: { undoId: 'op_fromhist01', undoable: true } }] },
      }),
      now,
    )

    const response = await postUndo(app, { sessionId, opIds: ['op_fromhist01'] })
    expect(response.statusCode).toBe(200)
    expect(calls.map((item) => item.opId)).toEqual(['op_fromhist01'])
  })

  it('单条失败不影响其它条，结果如实返回', async () => {
    const { app, db } = makeApp({ failOn: 'op_broken01' })
    await app.ready()
    const sessionId = await createSession(app)
    recordOperation(db, 'op_ok0001')
    recordOperation(db, 'op_broken01')

    const response = await postUndo(app, { sessionId, opIds: ['op_ok0001', 'op_broken01'] })
    expect(response.statusCode).toBe(200)
    const data = (response.json() as { data: { restored: number; failed: number; allDone: boolean; undone: Array<{ reason?: string }> } }).data
    expect(data.restored).toBe(1)
    expect(data.failed).toBe(1)
    expect(data.allDone).toBe(false)
    expect(JSON.stringify(data.undone)).toContain('文件被占用')
  })

  it('已经撤回过的编号返回 alreadyUndone，不重复报成功', async () => {
    const { app, db } = makeApp({ alreadyUndone: true })
    await app.ready()
    const sessionId = await createSession(app)
    recordOperation(db, 'op_done001')

    const response = await postUndo(app, { sessionId, opIds: ['op_done001'] })
    expect(response.statusCode).toBe(200)
    const data = (response.json() as { data: { undone: Array<{ alreadyUndone: boolean }> } }).data
    expect(data.undone[0].alreadyUndone).toBe(true)
  })

  it('电脑离线时明确拒绝，不假装撤回', async () => {
    const { app, db, calls } = makeApp({ online: false })
    await app.ready()
    const sessionId = await createSession(app)
    recordOperation(db, 'op_ok0001')

    const response = await postUndo(app, { sessionId, opIds: ['op_ok0001'] })
    expect(response.statusCode).toBe(409)
    expect(calls).toHaveLength(0)
  })

  it('编号与数量校验，别人的会话也拦下', async () => {
    const { app } = makeApp()
    await app.ready()
    const sessionId = await createSession(app)

    expect((await postUndo(app, { sessionId, opIds: [] })).statusCode).toBe(400)
    expect((await postUndo(app, { sessionId, opIds: ['chg_1'] })).statusCode).toBe(400)
    expect((await postUndo(app, { sessionId, opIds: ['op_ok0001'], nonsese: 1 })).statusCode).toBe(403)
    const tooMany = Array.from({ length: 51 }, (_, index) => `op_bulk0001_${index}`)
    expect((await postUndo(app, { sessionId, opIds: tooMany })).statusCode).toBe(400)
    expect((await postUndo(app, { sessionId: 's_nope', opIds: ['op_ok0001'] })).statusCode).toBe(404)
  })
})


