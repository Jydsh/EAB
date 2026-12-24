import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { installPluginFromArchiveUrl } from '../src/plugin/plugins.js'

const MANIFEST = {
  id: 'archive-demo',
  name: '压缩包示例',
  version: '1.0.0',
  description: '从压缩包直链安装的插件',
  pages: [{ id: 'main', title: '主页', file: 'client.html' }],
}

function makeArchive(root: string, folder: string, archive: string): void {
  execFileSync('tar', ['-czf', archive, '-C', root, folder], { stdio: 'ignore' })
}

describe('插件压缩包直链安装', () => {
  let root: string
  let server: Server
  let baseUrl: string
  let db: Db
  let previousAllowPrivate: string | undefined

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'eab-plugin-archive-test-'))
    previousAllowPrivate = process.env.EAB_SKILL_ALLOW_PRIVATE_NETWORK
    process.env.EAB_SKILL_ALLOW_PRIVATE_NETWORK = '1'

    const pkgDir = join(root, 'archive-demo')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'plugin.json'), JSON.stringify(MANIFEST, null, 2))
    writeFileSync(join(pkgDir, 'client.html'), '<!doctype html><title>主页</title>')
    const archive = join(root, 'archive-demo.tar.gz')
    makeArchive(root, 'archive-demo', archive)
    const archiveBody = readFileSync(archive)

    // 空包：只有一个 README，没有插件清单
    const emptyDir = join(root, 'no-manifest')
    mkdirSync(emptyDir, { recursive: true })
    writeFileSync(join(emptyDir, 'README.md'), '# 不是插件包')
    const emptyArchive = join(root, 'no-manifest.tar.gz')
    makeArchive(root, 'no-manifest', emptyArchive)
    const emptyBody = readFileSync(emptyArchive)

    server = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.pathname === '/archive-demo.tar.gz') {
        res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': archiveBody.length })
        res.end(archiveBody)
        return
      }
      if (url.pathname === '/no-manifest.tar.gz') {
        res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': emptyBody.length })
        res.end(emptyBody)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test server did not bind')
    baseUrl = `http://127.0.0.1:${address.port}`

    db = openDatabase({ path: ':memory:' })
    migrate(db)
    db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('c1', '测试公司', 'archive-install', 'active', Date.now())
  })

  afterEach(() => {
    server.close()
    rmSync(root, { recursive: true, force: true })
    db.close()
    if (previousAllowPrivate === undefined) delete process.env.EAB_SKILL_ALLOW_PRIVATE_NETWORK
    else process.env.EAB_SKILL_ALLOW_PRIVATE_NETWORK = previousAllowPrivate
  })

  it('下载 tar.gz 直链，按清单落库，source 记为 archive 且不保留查询串', async () => {
    const result = await installPluginFromArchiveUrl(db, {
      companyId: 'c1',
      installedBy: 'u1',
      url: `${baseUrl}/archive-demo.tar.gz?token=secret`,
    })
    expect(result.plugin.id).toBe('archive-demo')
    expect(result.plugin.valid).toBe(true)
    expect(result.plugin.install?.source).toBe('archive')
    expect(result.plugin.install?.sourceRef).toBe(`archive:${baseUrl}/archive-demo.tar.gz`)
    expect(result.plugin.install?.sourceRef).not.toContain('token')

    const row = db
      .prepare('SELECT company_id, plugin_id, removed_at FROM plugin_company_installs WHERE company_id = ? AND plugin_id = ?')
      .get('c1', 'archive-demo') as { company_id: string; plugin_id: string; removed_at: number | null } | undefined
    expect(row?.company_id).toBe('c1')
    expect(row?.removed_at).toBeNull()
  })

  it('个人级安装：落个人归属，仅本人可见', async () => {
    const result = await installPluginFromArchiveUrl(db, {
      companyId: 'c1',
      installedBy: 'u1',
      scope: 'user',
      userId: 'u1',
      url: `${baseUrl}/archive-demo.tar.gz`,
    })
    expect(result.plugin.id).toBe('archive-demo')
    const row = db
      .prepare('SELECT company_id, user_id, plugin_id, removed_at FROM plugin_user_installs WHERE company_id = ? AND user_id = ? AND plugin_id = ?')
      .get('c1', 'u1', 'archive-demo') as { user_id: string; removed_at: number | null } | undefined
    expect(row?.user_id).toBe('u1')
    expect(row?.removed_at).toBeNull()
  })

  it('未开启私网开关时拒绝本地 / 内网地址', async () => {
    delete process.env.EAB_SKILL_ALLOW_PRIVATE_NETWORK
    await expect(
      installPluginFromArchiveUrl(db, { companyId: 'c1', installedBy: 'u1', url: `${baseUrl}/archive-demo.tar.gz` }),
    ).rejects.toThrow('EAB_SKILL_ALLOW_PRIVATE_NETWORK')
  })

  it('拒绝非 http/https 协议', async () => {
    await expect(
      installPluginFromArchiveUrl(db, { companyId: 'c1', installedBy: 'u1', url: 'ftp://example.com/archive-demo.tar.gz' }),
    ).rejects.toThrow('http/https')
  })

  it('拒绝非压缩包扩展名', async () => {
    await expect(
      installPluginFromArchiveUrl(db, { companyId: 'c1', installedBy: 'u1', url: `${baseUrl}/archive-demo.zip` }),
    ).rejects.toThrow('.tgz / .tar.gz')
  })

  it('包里没有插件清单时拒绝安装', async () => {
    await expect(
      installPluginFromArchiveUrl(db, { companyId: 'c1', installedBy: 'u1', url: `${baseUrl}/no-manifest.tar.gz` }),
    ).rejects.toThrow('没有 plugin.json')
  })
})
