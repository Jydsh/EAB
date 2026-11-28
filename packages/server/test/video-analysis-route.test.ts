import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import ffmpegStatic from 'ffmpeg-static'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

const dirs: string[] = []
const dbs: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const previousHomes: Array<string | undefined> = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of dbs.splice(0)) db.close()
  for (const home of previousHomes.splice(0)) {
    if (home === undefined) delete process.env.EAB_HOME
    else process.env.EAB_HOME = home
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sampleVideo(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'eab-video-route-'))
  dirs.push(dir)
  const path = join(dir, 'sample.mp4')
  if (typeof ffmpegStatic !== 'string') throw new Error('ffmpeg-static 没有返回路径')
  execFileSync(
    ffmpegStatic,
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-pix_fmt', 'yuv420p', path],
    { windowsHide: true, timeout: 30_000 },
  )
  return readFileSync(path)
}

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-video-analysis-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  process.env.EAB_HOME = dir
  const db = openDatabase({ path: ':memory:' })
  dbs.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'video-route', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO model_providers (id, company_id, kind, name, base_url, created_at, updated_at)
     VALUES ('p1', 'c1', 'demo', '演示供应商', NULL, ?, ?)`,
  ).run(now, now)
  db.prepare(
    `INSERT INTO models
       (id, company_id, provider_id, name, model_key, tags, capabilities, endpoint_kind, priority, enabled, created_at, updated_at)
     VALUES ('m1', 'c1', 'p1', '演示视觉', 'demo-vision', '["chat"]', '["vision", "multimodal"]', 'chat', 10, 1, ?, ?)`,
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
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return app
}

describe('视频理解接口', () => {
  it('上传视频后返回摘要、抽帧、报告文件，并能下载 Markdown', async () => {
    const app = makeApp()
    const video = sampleVideo()
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/workspace/files?as=u1',
      payload: { name: 'sample.mp4', contentBase64: video.toString('base64'), mime: 'video/mp4' },
    })
    expect(uploaded.statusCode).toBe(200)
    const uploadedBody = uploaded.json() as { data?: { id?: string } }
    expect(uploadedBody.data?.id).toBeTruthy()

    const analysis = await app.inject({
      method: 'POST',
      url: '/api/content/videos/analyze?as=u1',
      payload: { fileId: uploadedBody.data?.id },
    })
    expect(analysis.statusCode).toBe(200)
    const body = analysis.json() as {
      data?: {
        result?: { durationSec?: number; frames?: unknown[]; hasAudio?: boolean; summary?: string }
        reportFile?: { name?: string }
        downloadUrl?: string
      }
    }
    expect(body.data?.result?.durationSec).toBeGreaterThan(1.5)
    expect(body.data?.result?.frames?.length).toBeGreaterThan(0)
    expect(body.data?.result?.hasAudio).toBe(false)
    expect(body.data?.result?.summary).toContain('sample.mp4')
    expect(body.data?.reportFile?.name).toMatch(/^视频分析-sample/)
    expect(body.data?.downloadUrl).toMatch(/^\/api\/workspace\/files\//)

    const report = await app.inject({ method: 'GET', url: `${body.data?.downloadUrl}?as=u1` })
    expect(report.statusCode).toBe(200)
    expect(report.headers['content-type']).toContain('text/markdown')
    expect(report.body).toContain('## 抽帧时间点')
  }, 90_000)

  it('非视频文件明确拒绝，不进入 ffmpeg', async () => {
    const app = makeApp()
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/workspace/files?as=u1',
      payload: { name: 'notes.md', text: '# 不是视频' },
    })
    const fileId = (uploaded.json() as { data?: { id?: string } }).data?.id
    const analysis = await app.inject({
      method: 'POST',
      url: '/api/content/videos/analyze?as=u1',
      payload: { fileId },
    })
    expect(analysis.statusCode).toBe(400)
    expect((analysis.json() as { message?: string }).message).toContain('不是视频')
  })
})
