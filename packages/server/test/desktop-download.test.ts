import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { buildApp } from '../src/app.js'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []
const servers: Server[] = []
const previousHomes: Array<string | undefined> = []
const previousReleaseDirs: Array<string | undefined> = []
const previousReleaseUrls: Array<string | undefined> = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const home of previousHomes.splice(0)) {
    if (home === undefined) delete process.env.EAB_HOME
    else process.env.EAB_HOME = home
  }
  for (const dir of previousReleaseDirs.splice(0)) {
    if (dir === undefined) delete process.env.EAB_DESKTOP_RELEASE_DIR
    else process.env.EAB_DESKTOP_RELEASE_DIR = dir
  }
  for (const url of previousReleaseUrls.splice(0)) {
    if (url === undefined) delete process.env.EAB_DESKTOP_RELEASE_URL
    else process.env.EAB_DESKTOP_RELEASE_URL = url
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeApp(withLocalRelease = true, surface: 'chat' | 'console' | 'all' = 'chat') {
  const dir = mkdtempSync(join(tmpdir(), 'eab-desktop-download-'))
  dirs.push(dir)
  previousHomes.push(process.env.EAB_HOME)
  previousReleaseDirs.push(process.env.EAB_DESKTOP_RELEASE_DIR)
  previousReleaseUrls.push(process.env.EAB_DESKTOP_RELEASE_URL)
  process.env.EAB_HOME = dir
  const releaseDir = join(dir, 'desktop-release')
  process.env.EAB_DESKTOP_RELEASE_DIR = releaseDir
  mkdirSync(releaseDir, { recursive: true })
  if (!withLocalRelease) process.env.EAB_DESKTOP_RELEASE_URL = 'http://127.0.0.1:9'

  if (withLocalRelease) {
    const exe = Buffer.from('fake-eab-setup')
    writeFileSync(join(releaseDir, 'EAB-Setup-2026.11.26-x64.exe'), exe)
    writeFileSync(
      join(releaseDir, 'desktop-release.json'),
      JSON.stringify({
        version: '2026.11.26',
        platform: 'win32',
        arch: 'x64',
        file: 'EAB-Setup-2026.11.26-x64.exe',
        size: exe.length,
        sha256: createHash('sha256').update(exe).digest('hex'),
        publishedAt: '2026-11-27T00:00:00.000Z',
        notes: '测试安装包',
      }),
    )
  }

  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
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
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const app = buildApp(deps, surface)
  apps.push(app)
  return { app, releaseDir, dir }
}

function installerRequest(
  app: ReturnType<typeof buildApp>,
  meta: { platform: string; arch: string; version: string; channel?: string; notes?: string },
  fileName: string,
  content: Buffer,
) {
  const boundary = '----EABDesktopReleaseTest'
  const parts = [
    `--${boundary}\r\n`,
    `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n`,
    'Content-Type: application/octet-stream\r\n\r\n',
  ].join('')
  const body = Buffer.concat([Buffer.from(parts, 'utf8'), content, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')])
  const query = new URLSearchParams({
    platform: meta.platform,
    arch: meta.arch,
    version: meta.version,
    channel: meta.channel || 'stable',
    notes: meta.notes || '',
  })
  return app.inject({
    method: 'POST',
    url: `/api/console/desktop-releases?${query.toString()}`,
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.length),
      'x-eab-console': '1',
      'x-eab-console-token': 'test-console-token',
    },
    payload: body,
  })
}

describe('桌面安装包后台分发', () => {
  it('上传 Windows 安装包后优先本机分发，并可从公开地址下载', async () => {
    const { app } = makeApp(false, 'console')
    await app.ready()
    const installer = Buffer.from('uploaded-eab-setup-2026.11.30')
    const uploaded = await installerRequest(
      app,
      { platform: 'win32', arch: 'x64', version: '2026.11.30', notes: '后台上传测试' },
      'EAB-Setup-2026.11.30-x64.exe',
      installer,
    )
    expect(uploaded.statusCode).toBe(200)
    const release = uploaded.json().data.release
    expect(release).toMatchObject({ platform: 'win32', arch: 'x64', version: '2026.11.30', enabled: true })
    expect(release.downloadUrl).toBe(`/download/desktop/artifact/${release.id}`)

    const artifact = await app.inject({ method: 'GET', url: release.downloadUrl })
    expect(artifact.statusCode).toBe(200)
    expect(artifact.body).toBe(installer.toString())

    const update = await app.inject({ method: 'GET', url: '/api/desktop/update?currentVersion=2026.11.28' })
    expect(update.statusCode).toBe(200)
    expect(update.json()).toMatchObject({ data: { version: '2026.11.30', hasUpdate: true } })

    const setup = await app.inject({ method: 'GET', url: '/download/desktop/setup' })
    expect(setup.statusCode).toBe(200)
    expect(setup.body).toBe(installer.toString())
    expect(setup.headers['content-disposition']).toContain('EAB-Setup-2026.11.30-x64.exe')
  })

  it('后台上传旧版本时更新清单仍取上传与本地构建中的最新版本', async () => {
    const { app } = makeApp(true, 'console')
    await app.ready()
    const older = Buffer.from('uploaded-older-installer')
    const uploaded = await installerRequest(
      app,
      { platform: 'win32', arch: 'x64', version: '2026.11.25', notes: '旧包不应盖住本地新包' },
      'EAB-Setup-2026.11.25-x64.exe',
      older,
    )
    expect(uploaded.statusCode).toBe(200)
    const update = await app.inject({ method: 'GET', url: '/api/desktop/update?currentVersion=2026.11.24' })
    expect(update.statusCode).toBe(200)
    expect(update.json()).toMatchObject({ data: { version: '2026.11.26', hasUpdate: true } })
    const setup = await app.inject({ method: 'GET', url: '/download/desktop/setup' })
    expect(setup.statusCode).toBe(200)
    expect(setup.body).toBe(Buffer.from('fake-eab-setup').toString())
  })

  it('同平台同架构同版本重复上传时覆盖旧包，仅保留一个槽位', async () => {
    const { app } = makeApp(false, 'console')
    await app.ready()
    const first = await installerRequest(
      app,
      { platform: 'win32', arch: 'x64', version: '2026.11.30' },
      'EAB-Setup-first.exe',
      Buffer.from('first-installer'),
    )
    const firstRelease = first.json().data.release
    const second = await installerRequest(
      app,
      { platform: 'win32', arch: 'x64', version: '2026.11.30' },
      'EAB-Setup-second.exe',
      Buffer.from('second-installer'),
    )
    expect(second.statusCode).toBe(200)
    expect(second.json().data.replaced).toBe(firstRelease.id)
    expect((await app.inject({ method: 'GET', url: firstRelease.downloadUrl })).statusCode).toBe(404)

    const list = await app.inject({
      method: 'GET',
      url: '/api/console/desktop-releases',
      headers: { 'x-eab-console': '1', 'x-eab-console-token': 'test-console-token' },
    })
    expect(list.statusCode).toBe(200)
    const items = list.json().data.items
    expect(items).toHaveLength(1)
    expect(items[0].fileName).toBe('EAB-Setup-second.exe')
    expect(list.json().data.limits.targets.map((target: { id: string }) => target.id)).toEqual([
      'windows-x64',
      'windows-arm64',
      'macos-arm64',
      'macos-intel',
      'linux-x64',
      'android',
      'ios',
      'harmony',
    ])
  })

  it('拒绝下载页没有承接位的平台与架构组合', async () => {
    const { app } = makeApp(false, 'console')
    await app.ready()
    const rejected = await installerRequest(
      app,
      { platform: 'win32', arch: 'universal', version: '2026.11.30' },
      'EAB-Setup-2026.11.30-universal.exe',
      Buffer.from('universal-installer'),
    )
    expect(rejected.statusCode).toBe(400)
  })

  it('停用后公开地址不可下载，下载页不再把该平台标成可下载', async () => {
    const { app } = makeApp(false, 'console')
    await app.ready()
    const installer = Buffer.from('mac-installer')
    const uploaded = await installerRequest(
      app,
      { platform: 'darwin', arch: 'arm64', version: '2026.11.30' },
      'EAB-2026.11.30-arm64.dmg',
      installer,
    )
    const release = uploaded.json().data.release
    const page = await app.inject({ method: 'GET', url: '/download/desktop' })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('EAB-2026.11.30-arm64.dmg')

    const disabled = await app.inject({
      method: 'PATCH',
      url: `/api/console/desktop-releases/${release.id}`,
      headers: {
        'content-type': 'application/json',
        'x-eab-console': '1',
        'x-eab-console-token': 'test-console-token',
      },
      payload: { enabled: false },
    })
    expect(disabled.statusCode).toBe(200)
    expect(disabled.json().data.release.enabled).toBe(false)
    expect((await app.inject({ method: 'GET', url: release.downloadUrl })).statusCode).toBe(404)
  })

  it('上传超过全局 multipart 50MB 限制的安装包仍按单次上限接收', async () => {
    const { app } = makeApp(false, 'console')
    await app.ready()
    const installer = Buffer.alloc(52 * 1024 * 1024, 0x45)
    const uploaded = await installerRequest(
      app,
      { platform: 'win32', arch: 'x64', version: '2026.12.01' },
      'EAB-Setup-2026.12.01-x64.exe',
      installer,
    )
    expect(uploaded.statusCode).toBe(200)
    const artifact = await app.inject({ method: 'GET', url: uploaded.json().data.release.downloadUrl })
    expect(artifact.statusCode).toBe(200)
    expect(artifact.rawPayload.length).toBe(installer.length)
  }, 20_000)

  it('拒绝不匹配平台扩展名的文件，并支持删除记录与文件', async () => {
    const { app } = makeApp(false, 'console')
    await app.ready()
    const wrong = await installerRequest(
      app,
      { platform: 'win32', arch: 'x64', version: '2026.11.30' },
      'EAB-Setup-2026.11.30-x64.txt',
      Buffer.from('wrong-extension'),
    )
    expect(wrong.statusCode).toBe(400)

    const uploaded = await installerRequest(
      app,
      { platform: 'linux', arch: 'x64', version: '2026.11.30' },
      'EAB-2026.11.30-x64.AppImage',
      Buffer.from('linux-installer'),
    )
    const release = uploaded.json().data.release
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/console/desktop-releases/${release.id}`,
      headers: { 'x-eab-console': '1', 'x-eab-console-token': 'test-console-token' },
    })
    expect(deleted.statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: release.downloadUrl })).statusCode).toBe(404)
  })
})

describe('桌面版下载发布目录', () => {
  it('优先读数据目录并返回与网页一致的版本清单', async () => {
    const { app } = makeApp()
    await app.ready()

    const version = await app.inject({ method: 'GET', url: '/api/desktop/version' })
    expect(version.statusCode).toBe(200)
    expect(version.json()).toMatchObject({
      data: { version: '2026.11.26', fileName: 'EAB-Setup-2026.11.26-x64.exe', available: true },
    })

    const update = await app.inject({ method: 'GET', url: '/api/desktop/update?currentVersion=2026.11.24' })
    expect(update.statusCode).toBe(200)
    expect(update.json()).toMatchObject({
      data: { version: '2026.11.26', hasUpdate: true, downloadUrl: '/download/desktop/setup' },
    })

    const page = await app.inject({ method: 'GET', url: '/download/desktop' })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('v2026.11.26')
    expect(page.body).not.toContain('Windows x64 便携版')
    expect(page.body).not.toContain('portable-block')
    expect(page.body).toContain('data-platform="windows-x64"')
    expect(page.body).toContain('navigator.userAgentData')
  })

  it('版本档案列出历史安装包，并支持按版本下载', async () => {
    const { app, releaseDir } = makeApp()
    const older = Buffer.from('older-eab-setup')
    writeFileSync(join(releaseDir, 'EAB-Setup-2026.11.24-x64.exe'), older)
    await app.ready()

    const page = await app.inject({ method: 'GET', url: '/download/desktop' })
    expect(page.statusCode).toBe(200)
    expect(page.body).toContain('v2026.11.24')
    expect(page.body).toContain('/download/desktop/setup?version=2026.11.24')
    expect(page.body).not.toContain('/download/desktop/portable')
    expect(page.body).toContain('history-chip')
    expect(page.body).toContain('id="eab-favicon"')
    expect(page.body).toContain('data:image/svg+xml')

    const olderDownload = await app.inject({ method: 'GET', url: '/download/desktop/setup?version=2026.11.24' })
    expect(olderDownload.statusCode).toBe(200)
    expect(olderDownload.headers['content-disposition']).toContain('EAB-Setup-2026.11.24-x64.exe')

    const missing = await app.inject({ method: 'GET', url: '/download/desktop/setup?version=2026.10.01' })
    expect(missing.statusCode).toBe(404)
    expect(missing.body).toContain('未找到该版本的安装包')
  })

  it('安装包从当前发布目录下载', async () => {
    const { app } = makeApp()
    await app.ready()

    const setup = await app.inject({ method: 'GET', url: '/download/desktop/setup' })
    expect(setup.statusCode).toBe(200)
    expect(setup.headers['content-disposition']).toContain('EAB-Setup-2026.11.26-x64.exe')

    const portable = await app.inject({ method: 'GET', url: '/download/desktop/portable' })
    expect(portable.statusCode).toBe(404)
  })

  it('本地无包时从远端清单回源一次并缓存，第二次不再请求远端', async () => {
    const { app, dir } = makeApp(false)
    const exe = Buffer.from('remote-eab-setup')
    let exeHits = 0
    const server = createServer((req, res) => {
      if (req.url === '/desktop-release.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            version: '2026.11.26',
            platform: 'win32',
            arch: 'x64',
            file: 'EAB-Setup-2026.11.26-x64.exe',
            size: exe.length,
            sha256: createHash('sha256').update(exe).digest('hex'),
          }),
        )
        return
      }
      if (req.url === '/EAB-Setup-2026.11.26-x64.exe') {
        exeHits += 1
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(exe.length) })
        res.end(exe)
        return
      }
      res.writeHead(404)
      res.end()
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    process.env.EAB_DESKTOP_RELEASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    await app.ready()
    const first = await app.inject({ method: 'GET', url: '/download/desktop/setup' })
    expect(first.statusCode).toBe(200)
    expect(exeHits).toBe(1)
    expect(readFileSync(join(dir, 'desktop-release', 'EAB-Setup-2026.11.26-x64.exe')).length).toBe(exe.length)

    const second = await app.inject({ method: 'GET', url: '/download/desktop/setup' })
    expect(second.statusCode).toBe(200)
    expect(exeHits).toBe(1)
  })
})
