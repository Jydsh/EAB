import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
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

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-brand-icons-'))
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
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return app
}

async function get(url: string) {
  const app = makeApp()
  await app.ready()
  return app.inject({ method: 'GET', url })
}

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url))

describe('品牌图标静态路由', () => {
  it('favicon 走 SVG 母版，色标与圆角和手机图标一致', async () => {
    const response = await get('/favicon.svg')
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('image/svg+xml')
    expect(response.headers['cache-control']).toBe('public, max-age=3600')
    const svg = response.body
    // 渐变两个色标 + 圆角 + 字标都在，说明和 assets/brand/eab-icon.svg 是同一份
    expect(svg).toContain('#0b6e5d')
    expect(svg).toContain('#159a80')
    expect(svg).toContain('rx="168"')
    expect(svg).toContain('>EAB</text>')
  })

  it('位图图标都能取到，且是真的 PNG', async () => {
    const cases = [
      ['/favicon-32.png', 'image/png'],
      ['/favicon-192.png', 'image/png'],
      ['/apple-touch-icon.png', 'image/png'],
      ['/app-icon-512.png', 'image/png'],
    ] as const
    for (const [url, type] of cases) {
      const response = await get(url)
      expect(response.statusCode, url).toBe(200)
      expect(response.headers['content-type'], url).toBe(type)
      // PNG 魔数：89 50 4E 47
      expect([...response.rawPayload.subarray(0, 4)], url).toEqual([0x89, 0x50, 0x4e, 0x47])
      expect(response.rawPayload.length, url).toBeGreaterThan(600)
    }
  })

  it('页面里的图标声明指向这几个文件，不再留空白占位', async () => {
    for (const page of ['chat.html', 'index.html', 'admin-gate.html', 'workspace.html']) {
      const html = readFileSync(join(PUBLIC, page), 'utf8')
      expect(html, page).toContain('rel="icon" type="image/svg+xml" href="/favicon.svg"')
      expect(html, page).toContain('rel="apple-touch-icon"')
      expect(html, page).not.toContain('rel="icon" href="data:,"')
    }
  })

  it('brand.js 里没上传图标时的兜底 favicon 也用同一套渐变', async () => {
    const js = readFileSync(join(PUBLIC, 'brand.js'), 'utf8')
    expect(js).toContain('#0b6e5d')
    expect(js).toContain('#159a80')
    expect(js).not.toContain('#0f766e')
  })
})