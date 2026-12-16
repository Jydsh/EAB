import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

/**
 * 手机端分片上传：init 登记元信息、status 续传、chunk 收片、complete 拼装回写工作区、abort 清理。
 * 这里只覆盖分片收片与校验边界；真正落工作区仍走 /api/workspace/files 主链路（配额、审计、附件安全检查）。
 */
const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const previousUploadDir: Array<string | undefined> = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const saved of previousUploadDir.splice(0)) {
    if (saved === undefined) delete process.env.EAB_MOBILE_UPLOAD_DIR
    else process.env.EAB_MOBILE_UPLOAD_DIR = saved
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-mobile-upload-'))
  dirs.push(dir)
  previousUploadDir.push(process.env.EAB_MOBILE_UPLOAD_DIR)
  process.env.EAB_MOBILE_UPLOAD_DIR = join(dir, 'mobile-upload')

  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'mobile-upload', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '上传测试', 'active', now, now)
  for (const scope of ['workspace:read', 'workspace:write']) {
    db.prepare(
      `INSERT INTO permission_overrides
         (id, company_id, user_id, scope, effect, reason, expires_at, created_by, created_at, revoked_at)
       VALUES (?, 'c1', 'u1', ?, 'allow', NULL, NULL, 'test', ?, NULL)`,
    ).run(`po_${scope}`, scope, now)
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
    workspacesDir: join(dir, 'workspaces'),
    tmpDir: join(dir, 'tmp'),
    agentWorkerIdleMs: 60_000,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db, dir }
}

async function initUpload(app: ReturnType<typeof buildApp>, body: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/api/mobile/upload/init?as=u1',
    headers: { 'content-type': 'application/json' },
    payload: body,
  })
}

async function putChunk(app: ReturnType<typeof buildApp>, uploadId: string, index: number, chunk: Buffer) {
  return app.inject({
    method: 'PUT',
    url: `/api/mobile/upload/chunk?uploadId=${uploadId}&index=${index}`,
    headers: { 'content-type': 'application/octet-stream' },
    payload: chunk,
  })
}

async function completeUpload(app: ReturnType<typeof buildApp>, uploadId: string) {
  return app.inject({
    method: 'POST',
    url: '/api/mobile/upload/complete?as=u1',
    headers: { 'content-type': 'application/json' },
    payload: { uploadId },
  })
}

describe('手机端分片上传 /api/mobile/upload', () => {
  it('单片收齐后拼装写入本人工作区，成功后清理分片目录', async () => {
    const { app, dir } = makeApp()
    await app.ready()
    const content = Buffer.from('设备运行正常，巡检无异常', 'utf8')

    const init = await initUpload(app, { path: '巡检/记录.txt', size: content.length, mime: 'text/plain' })
    expect(init.statusCode, init.body).toBe(200)
    const initBody = init.json() as { data: { uploadId: string; totalChunks: number; received: number[] } }
    expect(initBody.data.totalChunks).toBe(1)
    const uploadId = initBody.data.uploadId

    const put = await putChunk(app, uploadId, 0, content)
    expect(put.statusCode, put.body).toBe(200)

    const complete = await completeUpload(app, uploadId)
    expect(complete.statusCode, complete.body).toBe(200)
    const completeBody = complete.json() as { ok: boolean; data: { id: string; relPath: string } }
    expect(completeBody.ok).toBe(true)
    expect(completeBody.data.relPath).toBe('巡检/记录.txt')

    const target = join(dir, 'workspaces', 'c1', 'user-u1', '巡检', '记录.txt')
    expect(readFileSync(target, 'utf8')).toBe('设备运行正常，巡检无异常')
    // 成功后分片目录被回收，不再残留半截文件
    expect(existsSync(join(dir, 'mobile-upload', uploadId))).toBe(false)
  })

  it('缺片时不回写工作区，返回缺失序号', async () => {
    const { app, dir } = makeApp()
    await app.ready()
    const init = await initUpload(app, { path: '巡检/缺片.txt', size: 20, mime: 'text/plain' })
    expect(init.statusCode, init.body).toBe(200)
    const uploadId = (init.json() as { data: { uploadId: string } }).data.uploadId

    const complete = await completeUpload(app, uploadId)
    expect(complete.statusCode).toBe(200)
    const body = complete.json() as { data: { ok: boolean; missing: number[]; received: number[] } }
    expect(body.data.ok).toBe(false)
    expect(body.data.missing).toEqual([0])

    const root = join(dir, 'workspaces')
    expect(existsSync(root) ? readdirSync(root, { recursive: true }).length : 0).toBe(0)
  })

  it('拼装字节数与声明 size 不符时拒绝保存', async () => {
    const { app } = makeApp()
    await app.ready()
    const init = await initUpload(app, { path: '巡检/不符.txt', size: 10, mime: 'text/plain' })
    const uploadId = (init.json() as { data: { uploadId: string } }).data.uploadId
    await putChunk(app, uploadId, 0, Buffer.from('只有八字节', 'utf8'))

    const complete = await completeUpload(app, uploadId)
    expect(complete.statusCode).toBe(400)
    expect(complete.json()).toMatchObject({ ok: false, code: 'EAB_VALIDATION' })
  })

  it('init 拒绝非法相对路径', async () => {
    const { app } = makeApp()
    await app.ready()
    for (const bad of ['../跳出.txt', '/绝对路径.txt', 'a/../../跳出.txt']) {
      const res = await initUpload(app, { path: bad, size: 5, mime: 'text/plain' })
      expect(res.statusCode, bad).toBe(400)
      expect(res.json()).toMatchObject({ ok: false, code: 'EAB_VALIDATION' })
    }
  })

  it('init 拒绝空文件与超过上限的文件', async () => {
    const { app } = makeApp()
    await app.ready()
    const empty = await initUpload(app, { path: '空.txt', size: 0, mime: 'text/plain' })
    expect(empty.statusCode).toBe(400)

    const tooLarge = await initUpload(app, { path: '超大.bin', size: 80 * 1024 * 1024 + 1, mime: 'application/octet-stream' })
    expect(tooLarge.statusCode).toBe(400)
    expect(tooLarge.json().message).toContain('MB')
  })

  it('chunk 拒绝越界序号与空片', async () => {
    const { app } = makeApp()
    await app.ready()
    const init = await initUpload(app, { path: '巡检/分片.txt', size: 5, mime: 'text/plain' })
    const uploadId = (init.json() as { data: { uploadId: string } }).data.uploadId

    const outOfRange = await putChunk(app, uploadId, 9, Buffer.from('x'))
    expect(outOfRange.statusCode).toBe(400)

    const emptyChunk = await putChunk(app, uploadId, 0, Buffer.alloc(0))
    expect(emptyChunk.statusCode).toBe(400)
  })

  it('status 找不到上传标识回 404；abort 清理本地分片', async () => {
    const { app, dir } = makeApp()
    await app.ready()
    const missing = await app.inject({ method: 'GET', url: '/api/mobile/upload/status?uploadId=does-not-exist' })
    expect(missing.statusCode).toBe(404)

    const init = await initUpload(app, { path: '巡检/放弃.txt', size: 6, mime: 'text/plain' })
    const uploadId = (init.json() as { data: { uploadId: string } }).data.uploadId
    await putChunk(app, uploadId, 0, Buffer.from('abcdef', 'utf8'))

    const abort = await app.inject({
      method: 'POST',
      url: '/api/mobile/upload/abort',
      headers: { 'content-type': 'application/json' },
      payload: { uploadId },
    })
    expect(abort.statusCode).toBe(200)
    expect(existsSync(join(dir, 'mobile-upload', uploadId))).toBe(false)
  })
})
