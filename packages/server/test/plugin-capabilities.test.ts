import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '@eab/storage'
import { loadPlugins, pluginRoot, setPluginRoot } from '../src/plugin/plugins.js'

const originalRoot = pluginRoot()
const temps: string[] = []

afterEach(() => {
  setPluginRoot(originalRoot)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function memoryDb() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  return db
}

function rootWithPlugin(id: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'eab-plugin-capabilities-'))
  temps.push(root)
  const pluginDir = join(root, 'plugins', id)
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(manifest), 'utf8')
  for (const [name, body] of Object.entries(files)) writeFileSync(join(pluginDir, name), body, 'utf8')
  setPluginRoot(join(root, 'plugins'))
  return pluginDir
}

function eabManifest(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: id,
    version: '1.0.0',
    pages: [{ id: 'home', title: '首页', file: 'index.html' }],
    ...extra,
  }
}

describe('插件能力声明', () => {
  it('EAB plugin.json 的能力声明被归一化并随清单返回', () => {
    const db = memoryDb()
    rootWithPlugin(
      'cap-eab',
      eabManifest('cap-eab', {
        capabilities: {
          network: 'outbound',
          files: { read: ['plugin', 'data', 'temp'], write: ['data', 'temp'] },
          childProcess: true,
        },
      }),
      { 'index.html': '<h1>ok</h1>' },
    )

    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(true)
    expect(plugin.capabilities).toEqual({
      declared: true,
      network: 'outbound',
      fileRead: ['plugin', 'data', 'temp'],
      fileWrite: ['data', 'temp'],
      childProcess: true,
      database: { declared: false, read: [], write: [] },
    })
    db.close()
  })

  it('DSH package.json 的 dsh.capabilities 同样生效，未声明网络时按禁止处理', () => {
    const db = memoryDb()
    const root = mkdtempSync(join(tmpdir(), 'eab-plugin-capabilities-dsh-'))
    temps.push(root)
    const pluginDir = join(root, 'plugins', 'cap-dsh')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'cap-dsh',
        version: '1.0.0',
        main: 'index.js',
        dsh: {
          client: { platform: 'web' },
          capabilities: {
            files: { read: ['data'], write: ['data'] },
          },
        },
      }),
      'utf8',
    )
    writeFileSync(join(pluginDir, 'index.js'), 'export function apply() {}', 'utf8')
    setPluginRoot(join(root, 'plugins'))

    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(true)
    expect(plugin.capabilities).toEqual({
      declared: true,
      network: 'none',
      fileRead: ['data'],
      fileWrite: ['data'],
      childProcess: false,
      database: { declared: false, read: [], write: [] },
    })
    db.close()
  })

  it('数据库读表和写目标会被归一化，未知表让清单不合法', () => {
    const db = memoryDb()
    rootWithPlugin(
      'cap-db',
      eabManifest('cap-db', {
        capabilities: {
          database: {
            read: ['chat_sessions', 'users', 'chat_sessions'],
            write: ['companies.settings_json'],
          },
        },
      }),
      { 'index.html': '<h1>ok</h1>' },
    )
    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(true)
    expect(plugin.capabilities.database).toEqual({
      declared: true,
      read: ['chat_sessions', 'users'],
      write: ['companies.settings_json'],
    })

    rootWithPlugin(
      'cap-db-bad',
      eabManifest('cap-db-bad', {
        capabilities: { database: { read: ['secrets'] } },
      }),
      { 'index.html': '<h1>ok</h1>' },
    )
    const bad = loadPlugins(db, 'c1')[0]
    expect(bad.valid).toBe(false)
    expect(bad.error).toContain('未知表')
    db.close()
  })

  it('同意范围内的数据库写目标才会被接受', () => {
    const db = memoryDb()
    rootWithPlugin(
      'cap-db-write-bad',
      eabManifest('cap-db-write-bad', {
        capabilities: { database: { read: ['companies'], write: ['users.password_hash'] } },
      }),
      { 'index.html': '<h1>ok</h1>' },
    )
    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(false)
    expect(plugin.error).toContain('未知写入目标')
    db.close()
  })

  it('完全没有能力声明时保持兼容，标记为未声明并使用拒绝默认值', () => {
    const db = memoryDb()
    rootWithPlugin('cap-none', eabManifest('cap-none'), { 'index.html': '<h1>ok</h1>' })

    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(true)
    expect(plugin.capabilities).toEqual({
      declared: false,
      network: 'none',
      fileRead: [],
      fileWrite: [],
      childProcess: false,
      database: { declared: false, read: [], write: [] },
    })
    db.close()
  })

  it('private 和 any 是合法网络模式，分别表示内网和公网+内网', () => {
    const db = memoryDb()
    for (const network of ['private', 'any']) {
      rootWithPlugin(
        `cap-net-${network}`,
        eabManifest(`cap-net-${network}`, { capabilities: { network } }),
        { 'index.html': '<h1>ok</h1>' },
      )
      const plugin = loadPlugins(db, 'c1')[0]
      expect(plugin.valid).toBe(true)
      expect(plugin.capabilities.network).toBe(network)
    }
    db.close()
  })

  it('非法网络模式让清单不合法，而不是悄悄按允许处理', () => {
    const db = memoryDb()
    rootWithPlugin(
      'cap-bad-network',
      eabManifest('cap-bad-network', { capabilities: { network: 'lan' } }),
      { 'index.html': '<h1>ok</h1>' },
    )

    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(false)
    expect(plugin.error).toContain('capabilities.network')
    expect(plugin.capabilities).toEqual({
      declared: true,
      network: 'none',
      fileRead: [],
      fileWrite: [],
      childProcess: false,
      database: { declared: false, read: [], write: [] },
    })
    db.close()
  })

  it('写入范围必须包含在读取范围内，否则清单不合法', () => {
    const db = memoryDb()
    rootWithPlugin(
      'cap-bad-files',
      eabManifest('cap-bad-files', { capabilities: { files: { read: ['plugin'], write: ['data'] } } }),
      { 'index.html': '<h1>ok</h1>' },
    )

    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(false)
    expect(plugin.error).toContain('写入范围')
    db.close()
  })

  it('未知文件范围和未知字段会被拒绝，不把笔误当成新能力', () => {
    const db = memoryDb()
    rootWithPlugin(
      'cap-bad-scope',
      eabManifest('cap-bad-scope', {
        capabilities: { files: { read: ['whole-disk'] }, sandbox: true },
      }),
      { 'index.html': '<h1>ok</h1>' },
    )

    const plugin = loadPlugins(db, 'c1')[0]
    expect(plugin.valid).toBe(false)
    expect(plugin.error).toContain('未知能力字段')
    db.close()
  })
})
