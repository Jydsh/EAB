import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { storeSecret } from '../src/auth/secrets.js'
import { createConnection, getConnection, listConnectionsDueRefresh } from '../src/connector/connections.js'
import { refreshDueConnections, MAX_FAILURES, type RefreshOutcome } from '../src/connector/oauth-refresh.js'
import type { FetchFn } from '../src/connector/oauth-flow.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-oauth-refresh-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'oauth-refresh', 'active', Date.now())
  const fixture = { db, dbPath, dir }
  fixtures.push(fixture)
  return fixture
}

function insertProvider(db: Db, dbPath: string, enabled = 1): void {
  const secretRef = storeSecret(dbPath, '', 'client-secret', 'OAUTH')
  const config = {
    provider: 'amap',
    authorizeUrl: 'https://auth.example.com/oauth/authorize',
    tokenUrl: 'https://auth.example.com/oauth/token',
    profileUrl: '',
    clientId: 'cli-1',
    accountIdField: 'uid',
    accountNameField: 'name',
    authStyle: 'body',
    scopes: ['geo:read'],
    description: '',
    category: '',
    icon: '',
  }
  db.prepare(`INSERT INTO connectors
    (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
     config_json, source_ref, enabled, health, last_sync_at, last_error, failure_count, cooldown_until,
     created_by, created_at, updated_at)
    VALUES (?, ?, 'oauth', '高德地图', '', '', '', '', 'none', ?, ?, ?, ?, 'unknown', NULL, '', 0, NULL, 'u1', ?, ?)`)
    .run('con-amap', 'c1', secretRef, JSON.stringify(config), 'con-amap', enabled, Date.now(), Date.now())
}

function makeDeps(db: Db, dbPath: string, fetch: FetchFn): ServerDeps {
  const config = { dbPath, companyId: 'c1' } as ServerConfig
  return { db, config, companyId: 'c1', migrations: [], consoleToken: '', oauthFetch: fetch } as ServerDeps
}

function fakeFetch(handler: () => { ok: boolean; status: number; body: unknown }): FetchFn {
  return (async () => {
    const r = handler()
    return { ok: r.ok, status: r.status, text: async () => JSON.stringify(r.body) }
  }) as FetchFn
}

describe('OAuth 连接自动刷新调度', () => {
  it('成功续期：更新令牌/过期时间/作用域，状态保持 active 并清空错误', async () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const now = 1_000_000
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-1',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      scopes: ['geo:read'],
      expiresAt: now + 1_000,
    })

    const fetch = fakeFetch(() => ({
      ok: true,
      status: 200,
      body: { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 1800, scope: 'geo:read poi:read' },
    }))
    const outcomes = await refreshDueConnections(makeDeps(db, dbPath, fetch), now)

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].ok).toBe(true)
    const stored = getConnection(db, 'c1', 'u1', record.id)!
    expect(stored.status).toBe('active')
    expect(stored.lastError).toBe('')
    expect(stored.expiresAt).toBe(now + 1_800_000)
    expect(stored.scopes).toEqual(['geo:read', 'poi:read'])
    expect(stored.secretRef).not.toBe(record.secretRef)
    expect(stored.refreshRef).not.toBe(record.refreshRef)
  })

  it('刷新失败且未过期：保留 active，记录 lastError，不阻断其他条目', async () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const now = 1_000_000
    const failed = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-fail',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: now + 1_000,
    })
    const ok = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-ok',
      accessToken: 'at-ok',
      refreshToken: 'rt-ok',
      expiresAt: now + 1_000,
    })

    const fetch = fakeFetch(() => ({ ok: false, status: 401, body: { error: 'invalid_grant' } }))
    const outcomes = await refreshDueConnections(makeDeps(db, dbPath, fetch), now)

    expect(outcomes).toHaveLength(2)
    const failedOutcome = outcomes.find((o) => o.record.id === failed.id)!
    expect(failedOutcome.ok).toBe(false)
    expect(failedOutcome.error).toContain('401')
    const failedStored = getConnection(db, 'c1', 'u1', failed.id)!
    expect(failedStored.status).toBe('active')
    expect(failedStored.lastError).not.toBe('')

    // 失败不阻断：第二条同样尝试（这里也失败），但记录独立
    const okStored = getConnection(db, 'c1', 'u1', ok.id)!
    expect(okStored.lastError).not.toBe('')
  })

  it('刷新失败且已过期：连接置为 expired', async () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const now = 1_000_000
    const expired = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-expired',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: now - 1_000,
    })

    const fetch = fakeFetch(() => ({ ok: false, status: 400, body: { error: 'revoked' } }))
    const outcomes = await refreshDueConnections(makeDeps(db, dbPath, fetch), now)

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].ok).toBe(false)
    const stored = getConnection(db, 'c1', 'u1', expired.id)!
    expect(stored.status).toBe('expired')
    expect(stored.lastError).not.toBe('')
  })

  it('提供方停用或缺失：按失败降级处理，不抛出中断调度', async () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath, 0)
    const now = 1_000_000
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-off',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: now + 1_000,
    })

    const fetch = fakeFetch(() => ({ ok: true, status: 200, body: { access_token: 'x' } }))
    const outcomes = await refreshDueConnections(makeDeps(db, dbPath, fetch), now)

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].ok).toBe(false)
    expect(outcomes[0].error).toBeTruthy()
    const stored = getConnection(db, 'c1', 'u1', record.id)!
    expect(stored.status).toBe('active')
    expect(stored.lastError).not.toBe('')
  })

  it('刷新失败未达上限：累加连续失败计数，保留降级状态', async () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const now = 1_000_000
    const failed = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-fail',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: now + 1_000,
    })

    const fetch = fakeFetch(() => ({ ok: false, status: 401, body: { error: 'invalid_grant' } }))
    await refreshDueConnections(makeDeps(db, dbPath, fetch), now)

    const stored = getConnection(db, 'c1', 'u1', failed.id)!
    expect(stored.status).toBe('active')
    expect(stored.failureCount).toBe(1)
    expect(stored.lastError).not.toBe('')
  })

  it('连续失败达上限：主动解绑，清除令牌引用并记 unbind 审计', async () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const now = 1_000_000
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-unbind',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: now + 1_000,
    })

    const fetch = fakeFetch(() => ({ ok: false, status: 400, body: { error: 'revoked' } }))
    let last: RefreshOutcome | undefined
    for (let i = 0; i < MAX_FAILURES; i++) {
      const outcomes = await refreshDueConnections(makeDeps(db, dbPath, fetch), now)
      last = outcomes[0]
    }

    expect(last?.unbound).toBe(true)
    const stored = getConnection(db, 'c1', 'u1', record.id)!
    expect(stored.status).toBe('revoked')
    expect(stored.secretRef).toBe('')
    expect(stored.refreshRef).toBe('')

    // 解绑后不再入选到期扫描
    expect(listConnectionsDueRefresh(db, 'c1', now, 300_000)).toHaveLength(0)

    const unbindAudit = db
      .prepare("SELECT action, resource_id, result FROM audit_logs WHERE action = 'connector.oauth.unbind'")
      .all()
    expect(unbindAudit).toHaveLength(1)
    expect((unbindAudit[0] as { resource_id: string }).resource_id).toBe(record.id)
    expect((unbindAudit[0] as { result: string }).result).toBe('failure')
  })

  it('续期成功后连续失败计数清零', async () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const now = 1_000_000
    const record = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-reset',
      accessToken: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: now + 1_000,
    })

    const failFetch = fakeFetch(() => ({ ok: false, status: 401, body: { error: 'x' } }))
    await refreshDueConnections(makeDeps(db, dbPath, failFetch), now)
    expect(getConnection(db, 'c1', 'u1', record.id)!.failureCount).toBe(1)

    const okFetch = fakeFetch(() => ({
      ok: true,
      status: 200,
      body: { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 1800, scope: 'geo:read' },
    }))
    await refreshDueConnections(makeDeps(db, dbPath, okFetch), now)

    const stored = getConnection(db, 'c1', 'u1', record.id)!
    expect(stored.status).toBe('active')
    expect(stored.failureCount).toBe(0)
    expect(stored.lastError).toBe('')
  })
})
