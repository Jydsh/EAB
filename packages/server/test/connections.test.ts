import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, migrate, type Db } from '@eab/storage'
import { EabError } from '@eab/domain'
import {
  createConnection,
  findConnection,
  getConnection,
  listConnectionsByUser,
  listConnectionsDueRefresh,
  revokeConnection,
  updateConnectionToken,
  connectionSecretConfigured,
} from '../src/connector/connections.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-conn-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'conn', 'active', Date.now())
  const fixture = { db, dbPath, dir }
  fixtures.push(fixture)
  return fixture
}

describe('个人连接器连接记录仓储', () => {
  it('创建后落库：token 已配置、作用域与账号信息回填', () => {
    const { db, dbPath } = makeDb()
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-user-001',
      externalAccountName: '高德账号',
      accessToken: 'access-token-123',
      refreshToken: 'refresh-token-456',
      scopes: ['geo:read', 'poi:read'],
      expiresAt: Date.now() + 3_600_000,
    })
    expect(record.provider).toBe('amap')
    expect(record.externalAccountId).toBe('amap-user-001')
    expect(record.externalAccountName).toBe('高德账号')
    expect(record.scopes).toEqual(['geo:read', 'poi:read'])
    expect(record.status).toBe('active')
    expect(record.secretRef).not.toBe('')
    expect(record.refreshRef).not.toBe('')
    expect(connectionSecretConfigured(dbPath, record)).toBe(true)

    const stored = getConnection(db, 'c1', 'u1', record.id)
    expect(stored?.externalAccountId).toBe('amap-user-001')
  })

  it('同员工在同提供方下绑定同一远端账号触发唯一冲突', () => {
    const { db, dbPath } = makeDb()
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-user-001',
      accessToken: 'token-a',
    })
    expect(() =>
      createConnection(db, dbPath, 'c1', 'u1', {
        provider: 'amap',
        externalAccountId: 'amap-user-001',
        accessToken: 'token-b',
      }),
    ).toThrow(EabError)
  })

  it('公司 + 员工双重隔离：只见本人连接，跨员工读取返回 null', () => {
    const { db, dbPath } = makeDb()
    const mine = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-user-001',
      accessToken: 'token-a',
    })
    createConnection(db, dbPath, 'c1', 'u2', {
      provider: 'amap',
      externalAccountId: 'amap-user-002',
      accessToken: 'token-b',
    })

    const mineList = listConnectionsByUser(db, 'c1', 'u1')
    expect(mineList).toHaveLength(1)
    expect(mineList[0].id).toBe(mine.id)

    expect(getConnection(db, 'c1', 'u2', mine.id)).toBeNull()
    expect(getConnection(db, 'c1', 'u1', mine.id)?.externalAccountId).toBe('amap-user-001')
  })

  it('更新 token：传入新值覆盖引用，未传保留；作用域/过期/状态同步更新', () => {
    const { db, dbPath } = makeDb()
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-user-001',
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      scopes: ['geo:read'],
    })
    const updated = updateConnectionToken(db, dbPath, 'c1', 'u1', record.id, {
      accessToken: 'new-access',
      scopes: ['geo:read', 'poi:read'],
      expiresAt: Date.now() + 7_200_000,
      status: 'active',
    })
    expect(updated.secretRef).not.toBe(record.secretRef)
    expect(updated.refreshRef).toBe(record.refreshRef)
    expect(updated.scopes).toEqual(['geo:read', 'poi:read'])
    expect(updated.expiresAt).not.toBeNull()

    const stored = getConnection(db, 'c1', 'u1', record.id)!
    expect(stored.refreshRef).toBe(record.refreshRef)
  })

  it('失败计数：创建默认为 0；更新可覆盖计数，未传保留原值', () => {
    const { db, dbPath } = makeDb()
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-count',
      accessToken: 'a',
    })
    expect(record.failureCount).toBe(0)

    updateConnectionToken(db, dbPath, 'c1', 'u1', record.id, { failureCount: 3 })
    expect(getConnection(db, 'c1', 'u1', record.id)!.failureCount).toBe(3)

    updateConnectionToken(db, dbPath, 'c1', 'u1', record.id, { lastError: '重试中' })
    expect(getConnection(db, 'c1', 'u1', record.id)!.failureCount).toBe(3)
  })

  it('解绑：置 revoked、清除令牌引用并保留记录行以便审计', () => {
    const { db, dbPath } = makeDb()
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-user-001',
      accessToken: 'token-a',
      refreshToken: 'token-b',
    })
    expect(connectionSecretConfigured(dbPath, record)).toBe(true)

    const revoked = revokeConnection(db, dbPath, 'c1', 'u1', record.id)
    expect(revoked.status).toBe('revoked')
    expect(revoked.secretRef).toBe('')
    expect(revoked.refreshRef).toBe('')
    expect(connectionSecretConfigured(dbPath, revoked)).toBe(false)

    const row = getConnection(db, 'c1', 'u1', record.id)
    expect(row?.status).toBe('revoked')
  })

  it('校验拦截：缺提供方、缺远端账号、作用域非数组均抛校验错误', () => {
    const { db, dbPath } = makeDb()
    expect(() => createConnection(db, dbPath, 'c1', 'u1', { externalAccountId: 'x' })).toThrow(EabError)
    expect(() => createConnection(db, dbPath, 'c1', 'u1', { provider: 'amap' })).toThrow(EabError)
    expect(() =>
      createConnection(db, dbPath, 'c1', 'u1', {
        provider: 'amap',
        externalAccountId: 'x',
        scopes: 'geo:read',
      }),
    ).toThrow(EabError)
  })

  it('列表按最近更新时间倒序', () => {
    const { db, dbPath } = makeDb()
    const first = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-1',
      accessToken: 'a',
    })
    updateConnectionToken(db, dbPath, 'c1', 'u1', first.id, { lastError: 'refresh 重试中' })
    const second = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'wecom',
      externalAccountId: 'wecom-1',
      accessToken: 'b',
    })
    const list = listConnectionsByUser(db, 'c1', 'u1')
    expect(list.map((item) => item.id)).toEqual([second.id, first.id])
  })

  it('findConnection 按提供方与远端账号定位记录', () => {
    const { db, dbPath } = makeDb()
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-user-001',
      accessToken: 'token-a',
    })
    const found = findConnection(db, 'c1', 'u1', 'amap', 'amap-user-001')
    expect(found?.id).toBe(record.id)
    expect(findConnection(db, 'c1', 'u1', 'amap', 'amap-missing')).toBeNull()
  })

  it('到期扫描：临近/已过期且持有刷新令牌的 active 记录入选，其余排除', () => {
    const { db, dbPath } = makeDb()
    const now = 1_000_000
    const skewMs = 300_000
    // 临近过期，持有刷新令牌 → 入选
    const due = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-due',
      accessToken: 'a',
      refreshToken: 'rt-a',
      expiresAt: 1_200_000,
    })
    // 尚未临近过期 → 排除
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-fresh',
      accessToken: 'b',
      refreshToken: 'rt-b',
      expiresAt: 1_500_000,
    })
    // 无刷新令牌 → 排除
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-no-refresh',
      accessToken: 'c',
      expiresAt: 1_200_000,
    })
    // 已解绑/过期状态 → 排除
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-expired',
      accessToken: 'd',
      refreshToken: 'rt-d',
      expiresAt: 1_200_000,
      status: 'expired',
    })
    // 无过期时间 → 排除
    createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      externalAccountId: 'amap-no-expiry',
      accessToken: 'e',
      refreshToken: 'rt-e',
      expiresAt: null,
    })

    const dueList = listConnectionsDueRefresh(db, 'c1', now, skewMs)
    expect(dueList.map((item) => item.id)).toEqual([due.id])
  })
})
