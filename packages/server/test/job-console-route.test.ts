import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { JOB_KINDS, submitJob } from '../src/runtime/job-queue.js'
import { relationalStoreFor } from '../src/backends/relational-store.js'

const dirs: string[] = []
const dbs: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const CONSOLE_HEADERS = {
  'x-eab-console': '1',
  'x-eab-console-token': 'test-console-token',
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-job-console-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  dbs.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '作业控制台测试', 'job-console', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: join(dir, 'test.db'),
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
    agentMaxWorkers: 10,
    agentMaxWorkersFromEnv: true,
  } as ServerConfig
  const deps = {
    db,
    config,
    companyId: 'c1',
    migrations: [],
    consoleToken: 'test-console-token',
  } as ServerDeps
  const app = buildApp(deps, 'console')
  apps.push(app)
  return { app, db }
}

describe('控制台异步作业接口', () => {
  it('列表、详情和取消都从仓储回读真实状态', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const job = await submitJob(relationalStoreFor(db), {
      companyId: 'c1',
      kind: JOB_KINDS.pluginChannelRefresh,
      title: '控制台作业',
      payload: { channelId: 'ch1' },
    })

    const listed = await app.inject({
      method: 'GET',
      url: '/api/console/jobs',
      headers: CONSOLE_HEADERS,
    })
    expect(listed.statusCode, listed.body).toBe(200)
    const listedBody = listed.json() as {
      data: {
        jobs: Array<{ id: string; status: string }>
        stats: { queued: number; deadLetter: number }
        leader: { instanceId: string } | null
      }
    }
    expect(listedBody.data.jobs).toMatchObject([{ id: job.id, status: 'queued' }])
    expect(listedBody.data.stats).toMatchObject({ queued: 1, deadLetter: 0 })
    expect(listedBody.data.leader?.instanceId).toBeTruthy()

    const detail = await app.inject({
      method: 'GET',
      url: `/api/console/jobs/${job.id}`,
      headers: CONSOLE_HEADERS,
    })
    expect(detail.statusCode).toBe(200)
    expect((detail.json() as { data: { status: string } }).data.status).toBe('queued')

    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/console/jobs/${job.id}/cancel`,
      headers: CONSOLE_HEADERS,
    })
    expect(cancelled.statusCode).toBe(200)
    expect((cancelled.json() as { data: { cancelled: boolean } }).data.cancelled).toBe(true)

    const after = await app.inject({
      method: 'GET',
      url: `/api/console/jobs/${job.id}`,
      headers: CONSOLE_HEADERS,
    })
    expect((after.json() as { data: { status: string } }).data.status).toBe('cancelled')
  })

  it('不存在的作业返回 404，别的公司看不到', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const other = await submitJob(relationalStoreFor(db), {
      companyId: 'c2',
      kind: JOB_KINDS.pluginChannelRefresh,
    })
    const response = await app.inject({
      method: 'GET',
      url: `/api/console/jobs/${other.id}`,
      headers: CONSOLE_HEADERS,
    })
    expect(response.statusCode).toBe(404)
  })
})
