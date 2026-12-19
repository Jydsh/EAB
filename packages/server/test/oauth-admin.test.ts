import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, migrate, type Db } from '@eab/storage'
import { EabError } from '@eab/domain'
import {
  createOauthConnector,
  deleteOauthConnector,
  getOauthConnectorView,
  listOauthConnectorViews,
  updateOauthConnector,
} from '../src/connector/oauth-admin.js'

interface Fixture {
  db: Db
  dbPath: string
  dir: string
}

const fixtures: Fixture[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.db.close()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

function makeDb(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'eab-oauth-admin-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'oauth-admin', 'active', Date.now())
  const fixture: Fixture = { db, dbPath, dir }
  fixtures.push(fixture)
  return fixture
}

const validInput = {
  name: '高德地图',
  description: '位置与服务',
  category: '出行服务',
  provider: 'amap',
  authorizeUrl: 'https://amap.example.com/oauth/authorize',
  tokenUrl: 'https://amap.example.com/oauth/token',
  profileUrl: 'https://amap.example.com/oauth/profile',
  clientId: 'cli-123',
  accountIdField: 'uid',
  accountNameField: 'name',
  authStyle: 'body',
  scopes: ['geo:read'],
  secret: 'secret-value',
  enabled: true,
}

describe('管理侧 OAuth 连接器仓储', () => {
  it('创建后落库：配置回填、凭证已配置、不回显 secret_ref', () => {
    const { db, dbPath } = makeDb()
    const view = createOauthConnector(db, dbPath, 'c1', 'u1', validInput)

    expect(view.type).toBe('oauth')
    expect(view.name).toBe('高德地图')
    expect(view.provider).toBe('amap')
    expect(view.authorizeUrl).toBe(validInput.authorizeUrl)
    expect(view.tokenUrl).toBe(validInput.tokenUrl)
    expect(view.profileUrl).toBe(validInput.profileUrl)
    expect(view.clientId).toBe('cli-123')
    expect(view.accountIdField).toBe('uid')
    expect(view.accountNameField).toBe('name')
    expect(view.authStyle).toBe('body')
    expect(view.scopes).toEqual(['geo:read'])
    expect(view.enabled).toBe(true)
    expect(view.secretConfigured).toBe(true)
    expect(view.tools).toEqual([])
    expect('secretRef' in view).toBe(false)

    const row = db.prepare('SELECT secret_ref, config_json FROM connectors WHERE id = ?').get(view.id) as { secret_ref: string; config_json: string }
    expect(row.secret_ref).toBeTruthy()
    expect(row.config_json).toContain('amap')
    expect(row.config_json).not.toContain('secret-value')
  })

  it('更新：未传字段保留，重写凭证；清空凭证后 secretConfigured 为 false', () => {
    const { db, dbPath } = makeDb()
    const created = createOauthConnector(db, dbPath, 'c1', 'u1', validInput)

    const updated = updateOauthConnector(db, dbPath, 'c1', created.id, {
      description: '更新后的位置服务',
      secret: 'rotated-secret',
    })
    expect(updated.description).toBe('更新后的位置服务')
    expect(updated.provider).toBe('amap')
    expect(updated.accountIdField).toBe('uid')
    expect(updated.secretConfigured).toBe(true)

    const cleared = updateOauthConnector(db, dbPath, 'c1', created.id, { clearSecret: true })
    expect(cleared.secretConfigured).toBe(false)
  })

  it('列表只返回 oauth 型连接器；读取不存在抛 NOT_FOUND', () => {
    const { db, dbPath } = makeDb()
    createOauthConnector(db, dbPath, 'c1', 'u1', validInput)
    // 插一条 rest 行，不应出现在 oauth 列表
    db.prepare(`INSERT INTO connectors
      (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
       config_json, source_ref, enabled, health, last_sync_at, last_error, failure_count, cooldown_until,
       created_by, created_at, updated_at)
      VALUES ('r1', 'c1', 'rest', 'REST 服务', '', '', '', 'https://rest.example.com', 'none', '',
        '{}', 'r1', 1, 'unknown', NULL, '', 0, NULL, 'u1', ?, ?)`)
      .run(Date.now(), Date.now())

    const list = listOauthConnectorViews(db, dbPath, 'c1')
    expect(list).toHaveLength(1)
    expect(list[0].name).toBe('高德地图')

    expect(() => getOauthConnectorView(db, dbPath, 'c1', 'missing')).toThrow(EabError)
  })

  it('删除：移除行并清除凭证；重复删除抛 NOT_FOUND', () => {
    const { db, dbPath } = makeDb()
    const created = createOauthConnector(db, dbPath, 'c1', 'u1', validInput)
    const deleted = deleteOauthConnector(db, dbPath, 'c1', created.id)
    expect(deleted.id).toBe(created.id)

    const row = db.prepare('SELECT id FROM connectors WHERE id = ?').get(created.id)
    expect(row).toBeUndefined()
    expect(() => deleteOauthConnector(db, dbPath, 'c1', created.id)).toThrow(EabError)
  })

  it('校验拦截：名称为空、授权地址非法、缺 clientId 均抛 VALIDATION', () => {
    const { db, dbPath } = makeDb()
    const badName = { ...validInput, name: '   ' }
    expect(() => createOauthConnector(db, dbPath, 'c1', 'u1', badName)).toThrow(/名称不能为空/)

    const badUrl = { ...validInput, authorizeUrl: 'ftp://bad' }
    expect(() => createOauthConnector(db, dbPath, 'c1', 'u1', badUrl)).toThrow(/http\/https/)

    const badClient = { ...validInput, clientId: '' }
    expect(() => createOauthConnector(db, dbPath, 'c1', 'u1', badClient)).toThrow(/配置不完整/)
  })

  it('公司隔离：跨公司读取不到本公司连接器', () => {
    const { db, dbPath } = makeDb()
    db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('c2', '另一家公司', 'oauth2', 'active', Date.now())
    const created = createOauthConnector(db, dbPath, 'c1', 'u1', validInput)

    expect(listOauthConnectorViews(db, dbPath, 'c2')).toHaveLength(0)
    expect(() => getOauthConnectorView(db, dbPath, 'c2', created.id)).toThrow(EabError)
  })
})
