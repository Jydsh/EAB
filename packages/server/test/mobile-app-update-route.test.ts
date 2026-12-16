import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

/**
 * 手机端自更新清单：只读最新一条 Android universal stable 包，按原生 versionName 比较有无更新；
 * 没有可用包时返回 MOBILE_RELEASE_MISSING，不猜设备、不分渠道。
 */
const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function seedRelease(db: Db, overrides: { id?: string; version?: string; enabled?: number } = {}) {
  const now = Date.now()
  db.prepare(
    `INSERT INTO desktop_releases
       (id, platform, arch, version, channel, file_name, stored_path, content_type, size, sha256, notes, enabled, created_by, created_at, updated_at)
     VALUES (?, 'android', 'universal', ?, 'stable', 'eab.apk', 'uploads/eab.apk', 'application/vnd.android.package-archive', 1024, 'sha256-dummy', '测试包', ?, 'test', ?, ?)`,
  ).run(
    overrides.id ?? 'rel-android',
    overrides.version ?? '2026.12.12',
    overrides.enabled === undefined ? 1 : overrides.enabled,
    now,
    now,
  )
}

function makeApp(seed?: (db: Db) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-mobile-app-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'mobile-app', 'active', now)
  if (seed) seed(db)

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

async function checkUpdate(app: ReturnType<typeof buildApp>, currentVersion = '') {
  const qs = currentVersion ? `?currentVersion=${encodeURIComponent(currentVersion)}` : ''
  const res = await app.inject({ method: 'GET', url: `/api/mobile/app/update${qs}` })
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as Record<string, unknown> & { data?: Record<string, unknown>; error?: { code: string } }
}

describe('手机端自更新清单 /api/mobile/app/update', () => {
  it('没有可用 Android 包时返回 MOBILE_RELEASE_MISSING', async () => {
    const { app } = makeApp()
    await app.ready()
    const body = await checkUpdate(app, '2026.12.10')
    expect(body.ok).toBe(false)
    expect(body.error?.code).toBe('MOBILE_RELEASE_MISSING')
  })

  it('停用的包不出现在更新清单里', async () => {
    const { app } = makeApp((db) => seedRelease(db, { enabled: 0 }))
    await app.ready()
    const body = await checkUpdate(app, '2026.12.10')
    expect(body.ok).toBe(false)
    expect(body.error?.code).toBe('MOBILE_RELEASE_MISSING')
  })

  it('未带版本号时判定有更新，并回传下载元信息', async () => {
    const { app } = makeApp(seedRelease)
    await app.ready()
    const body = await checkUpdate(app)
    expect(body.ok).toBe(true)
    const data = body.data as { version: string; hasUpdate: boolean; downloadUrl: string; fileName: string; size: number; channel: string; platform: string }
    expect(data.version).toBe('2026.12.12')
    expect(data.hasUpdate).toBe(true)
    expect(data.platform).toBe('android')
    expect(data.channel).toBe('stable')
    expect(data.downloadUrl).toContain('/download/desktop/artifact/')
    expect(data.fileName).toBe('eab.apk')
  })

  it('旧版本号判定有更新；同版本与带 v 前缀的同版本判定无更新', async () => {
    const { app } = makeApp(seedRelease)
    await app.ready()

    const older = await checkUpdate(app, '2026.12.10')
    expect((older.data as { hasUpdate: boolean }).hasUpdate).toBe(true)

    const same = await checkUpdate(app, '2026.12.12')
    expect((same.data as { hasUpdate: boolean }).hasUpdate).toBe(false)

    const prefixed = await checkUpdate(app, 'v2026.12.12')
    expect((prefixed.data as { hasUpdate: boolean }).hasUpdate).toBe(false)
  })
})
