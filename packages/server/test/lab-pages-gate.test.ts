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

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeDeps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-lab-gate-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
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
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
  return deps
}

function makeApp(surface: 'chat' | 'console' | 'all') {
  const app = buildApp(makeDeps(), surface)
  apps.push(app)
  return app
}

const LAB_PAGES = ['/ui-motion-lab.html', '/ui-overlay-lab.html', '/plugin-kernel-lab.html']

describe('Lab 原型页门禁收口', () => {
  it('对话端口不注册任何 lab 原型页', async () => {
    const app = makeApp('chat')
    await app.ready()
    for (const page of LAB_PAGES) {
      const response = await app.inject({ method: 'GET', url: page })
      expect(response.statusCode, page).toBe(404)
    }
  })

  it('管理端口未授权访问 lab 页返回 404，不回登录门页', async () => {
    const app = makeApp('console')
    await app.ready()
    for (const page of LAB_PAGES) {
      const response = await app.inject({ method: 'GET', url: page })
      expect(response.statusCode, page).toBe(404)
      expect(response.headers['content-type'] ?? '', page).not.toContain('text/html')
    }
  })

  it('两端共享的动效/浮层运行时仍对对话端口开放', async () => {
    const app = makeApp('chat')
    await app.ready()
    for (const asset of ['/ui-motion.js', '/ui-motion.css', '/ui-overlay.js', '/ui-overlay.css']) {
      const response = await app.inject({ method: 'GET', url: asset })
      expect(response.statusCode, asset).toBe(200)
    }
  })
})
