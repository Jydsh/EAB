import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, migrate, type Db } from '@eab/storage'
import { EabError } from '@eab/domain'
import { storeSecret } from '../src/auth/secrets.js'
import {
  loadProvider,
  buildAuthorizeUrl,
  issueState,
  consumeState,
  exchangeToken,
  refreshToken,
  fetchProfile,
  createPkceChallenge,
  type FetchFn,
  type OAuthProviderConfig,
} from '../src/connector/oauth-flow.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'eab-oauth-flow-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'oauth-flow', 'active', Date.now())
  const fixture = { db, dbPath, dir }
  fixtures.push(fixture)
  return fixture
}

const OAUTH_CONFIG = {
  provider: 'amap',
  clientId: 'amap-app-id',
  authorizeUrl: 'https://auth.amap.com/oauth/authorize',
  tokenUrl: 'https://auth.amap.com/oauth/token',
  profileUrl: 'https://auth.amap.com/oapi/userinfo',
  scopes: ['geo:read', 'poi:read'],
  accountIdField: 'openid',
  accountNameField: 'nickname',
  authStyle: 'body' as const,
}

function insertProvider(db: Db, dbPath: string, overrides: Partial<typeof OAUTH_CONFIG> = {}, enabled = 1): string {
  const config = { ...OAUTH_CONFIG, ...overrides }
  const secretRef = storeSecret(dbPath, '', 'client-secret-value', 'OAUTH')
  const id = 'con-amap'
  const now = Date.now()
  db.prepare(`INSERT INTO connectors
    (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
     config_json, source_ref, enabled, health, last_sync_at, last_error, failure_count, cooldown_until,
     created_by, created_at, updated_at)
    VALUES (?, ?, 'oauth', '高德地图', '', '', '', '', 'none', ?, ?, ?, ?, 'unknown', NULL, '', 0, NULL, ?, ?, ?)`)
    .run(id, 'c1', secretRef, JSON.stringify(config), id, enabled, 'u1', now, now)
  return id
}

function fakeFetch(handler: (url: string, init?: RequestInit) => { ok: boolean; status: number; body: unknown }): FetchFn {
  return (async (url: string, init?: RequestInit) => {
    const r = handler(url, init)
    return { ok: r.ok, status: r.status, text: async () => JSON.stringify(r.body) }
  }) as FetchFn
}

function providerWith(authStyle: 'body' | 'basic'): OAuthProviderConfig {
  return {
    provider: 'amap',
    connectorId: 'con-amap',
    authorizeUrl: OAUTH_CONFIG.authorizeUrl,
    tokenUrl: OAUTH_CONFIG.tokenUrl,
    profileUrl: OAUTH_CONFIG.profileUrl,
    clientId: 'amap-app-id',
    scopes: ['geo:read'],
    accountIdField: 'openid',
    accountNameField: 'nickname',
    authStyle,
    secretRef: 'OAUTH_CLIENT',
  }
}

describe('OAuth 提供方配置读取', () => {
  it('读出 oauth 连接器的授权端点、clientId 与作用域', () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const provider = loadProvider(db, 'c1', 'con-amap')
    expect(provider.authorizeUrl).toBe(OAUTH_CONFIG.authorizeUrl)
    expect(provider.tokenUrl).toBe(OAUTH_CONFIG.tokenUrl)
    expect(provider.clientId).toBe('amap-app-id')
    expect(provider.scopes).toEqual(['geo:read', 'poi:read'])
    expect(provider.accountIdField).toBe('openid')
    expect(provider.secretRef).toBeTruthy()
  })

  it('缺必要配置字段抛校验错误', () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath, { authorizeUrl: '' })
    expect(() => loadProvider(db, 'c1', 'con-amap')).toThrow(EabError)
  })

  it('未登记或停用的连接器抛未找到', () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath, {}, 0)
    expect(() => loadProvider(db, 'c1', 'con-amap')).toThrow(EabError)
    expect(() => loadProvider(db, 'c1', 'con-missing')).toThrow(EabError)
  })
})

describe('授权 URL 构造', () => {
  it('拼出 response_type=code 及 client_id/redirect_uri/scope/state', () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const provider = loadProvider(db, 'c1', 'con-amap')
    const url = new URL(buildAuthorizeUrl(provider, 'https://eab.example.com/callback', 'state-123'))
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('amap-app-id')
    expect(url.searchParams.get('redirect_uri')).toBe('https://eab.example.com/callback')
    expect(url.searchParams.get('scope')).toBe('geo:read poi:read')
    expect(url.searchParams.get('state')).toBe('state-123')
  })

  it('带 PKCE challenge 时附 code_challenge 与 S256 method', () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const provider = loadProvider(db, 'c1', 'con-amap')
    const { challenge } = createPkceChallenge()
    const url = new URL(buildAuthorizeUrl(provider, 'https://eab.example.com/callback', 'state-123', challenge))
    expect(url.searchParams.get('code_challenge')).toBe(challenge)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
  })

  it('不带 challenge 时不出现 code_challenge 字段', () => {
    const { db, dbPath } = makeDb()
    insertProvider(db, dbPath)
    const provider = loadProvider(db, 'c1', 'con-amap')
    const url = new URL(buildAuthorizeUrl(provider, '', 'state-123'))
    expect(url.searchParams.has('code_challenge')).toBe(false)
    expect(url.searchParams.has('code_challenge_method')).toBe(false)
  })
})

describe('PKCE verifier/challenge 生成', () => {
  it('verifier 长度在 43–128 且仅含 base64url 字符，challenge 为其 S256 摘要', () => {
    const { verifier, challenge } = createPkceChallenge()
    expect(verifier.length).toBeGreaterThanOrEqual(43)
    expect(verifier.length).toBeLessThanOrEqual(128)
    expect(verifier).toMatch(/^[A-Za-z0-9\-_]+$/)
    const expected = createHash('sha256').update(verifier).digest('base64url')
    expect(challenge).toBe(expected)
  })

  it('两次生成的 verifier 与 challenge 互不相同', () => {
    const a = createPkceChallenge()
    const b = createPkceChallenge()
    expect(a.verifier).not.toBe(b.verifier)
    expect(a.challenge).not.toBe(b.challenge)
  })
})

describe('授权 state 签发与消费', () => {
  it('签发后可消费，返回提供方、连接器、作用域与 PKCE verifier', () => {
    const { db } = makeDb()
    const now = 1_000_000
    const issued = issueState(db, 'c1', 'u1', 'amap', 'con-amap', ['geo:read'], 600_000, now)
    const row = db.prepare('SELECT code_verifier AS v FROM connector_oauth_states WHERE state = ?').get(issued.state) as { v: string | null }
    expect(row.v).toBeTruthy()
    expect(issued.codeChallenge).toBe(createHash('sha256').update(row.v as string).digest('base64url'))
    const consumed = consumeState(db, 'c1', 'u1', issued.state, now)
    expect(consumed.provider).toBe('amap')
    expect(consumed.connectorId).toBe('con-amap')
    expect(consumed.scopes).toEqual(['geo:read'])
    expect(consumed.codeVerifier).toBe(row.v)
  })

  it('returnTo 随 state 签发并在消费时原样返回，缺省为空串', () => {
    const { db } = makeDb()
    const now = 1_000_000
    const issued = issueState(db, 'c1', 'u1', 'amap', 'con-amap', ['geo:read'], 600_000, now, '/app.html')
    const consumed = consumeState(db, 'c1', 'u1', issued.state, now)
    expect(consumed.returnTo).toBe('/app.html')

    const issuedPlain = issueState(db, 'c1', 'u1', 'amap', 'con-amap', [], 600_000, now)
    const consumedPlain = consumeState(db, 'c1', 'u1', issuedPlain.state, now)
    expect(consumedPlain.returnTo).toBe('')
  })

  it('重复消费同一 state 被拒', () => {
    const { db } = makeDb()
    const now = 1_000_000
    const issued = issueState(db, 'c1', 'u1', 'amap', 'con-amap', [], 600_000, now)
    consumeState(db, 'c1', 'u1', issued.state, now)
    expect(() => consumeState(db, 'c1', 'u1', issued.state, now)).toThrow(EabError)
  })

  it('过期 state 被拒', () => {
    const { db } = makeDb()
    const now = 1_000_000
    const issued = issueState(db, 'c1', 'u1', 'amap', 'con-amap', [], 60_000, now)
    expect(() => consumeState(db, 'c1', 'u1', issued.state, now + 61_000)).toThrow(EabError)
  })

  it('跨员工不可消费他人 state', () => {
    const { db } = makeDb()
    const now = 1_000_000
    const issued = issueState(db, 'c1', 'u1', 'amap', 'con-amap', [], 600_000, now)
    expect(() => consumeState(db, 'c1', 'u2', issued.state, now)).toThrow(EabError)
  })
})

describe('code 换令牌', () => {
  it('body 样式：表单携带授权码与 client_secret，返回令牌与过期时间', async () => {
    const { dbPath } = makeDb()
    storeSecret(dbPath, 'OAUTH_CLIENT', 'client-secret-value', 'OAUTH')
    let captured: { body?: string; authorization?: string } = {}
    const fetch: FetchFn = fakeFetch((_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      captured = { body: String(init?.body ?? ''), authorization: String(headers.authorization ?? '') }
      return {
        ok: true,
        status: 200,
        body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'geo:read' },
      }
    })
    const token = await exchangeToken(providerWith('body'), dbPath, 'code-1', 'https://eab.example.com/callback', fetch, 1_000_000)
    const params = new URLSearchParams(captured.body)
    expect(params.get('grant_type')).toBe('authorization_code')
    expect(params.get('code')).toBe('code-1')
    expect(params.get('client_id')).toBe('amap-app-id')
    expect(params.get('client_secret')).toBe('client-secret-value')
    expect(token.accessToken).toBe('at-1')
    expect(token.refreshToken).toBe('rt-1')
    expect(token.expiresAt).toBe(1_000_000 + 3_600_000)
    expect(token.scopes).toEqual(['geo:read'])
  })

  it('携带 PKCE verifier 时表单提交 code_verifier', async () => {
    const { dbPath } = makeDb()
    storeSecret(dbPath, 'OAUTH_CLIENT', 'client-secret-value', 'OAUTH')
    let captured = ''
    const fetch: FetchFn = fakeFetch((_url, init) => {
      captured = String(init?.body ?? '')
      return { ok: true, status: 200, body: { access_token: 'at-pkce', expires_in: 1800 } }
    })
    const token = await exchangeToken(providerWith('body'), dbPath, 'code-pkce', '', fetch, 1_000_000, 'pkce-verifier-123')
    const params = new URLSearchParams(captured)
    expect(params.get('code_verifier')).toBe('pkce-verifier-123')
    expect(token.accessToken).toBe('at-pkce')
  })

  it('不传 verifier 时表单不带 code_verifier 字段', async () => {
    const { dbPath } = makeDb()
    storeSecret(dbPath, 'OAUTH_CLIENT', 'client-secret-value', 'OAUTH')
    let captured = ''
    const fetch: FetchFn = fakeFetch((_url, init) => {
      captured = String(init?.body ?? '')
      return { ok: true, status: 200, body: { access_token: 'at-nopkce', expires_in: 1800 } }
    })
    await exchangeToken(providerWith('body'), dbPath, 'code-nopkce', '', fetch, 1_000_000)
    expect(captured).not.toContain('code_verifier')
  })

  it('basic 样式：凭证走 Authorization Basic，不放表单', async () => {
    const { dbPath } = makeDb()
    storeSecret(dbPath, 'OAUTH_CLIENT', 'client-secret-value', 'OAUTH')
    let captured: { body?: string; authorization?: string } = {}
    const fetch: FetchFn = fakeFetch((_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      captured = { body: String(init?.body ?? ''), authorization: String(headers.authorization ?? '') }
      return { ok: true, status: 200, body: { access_token: 'at-2', expires_in: 7200 } }
    })
    const token = await exchangeToken(providerWith('basic'), dbPath, 'code-2', '', fetch, 1_000_000)
    expect((captured.authorization ?? '').startsWith('Basic ')).toBe(true)
    expect(captured.body).not.toContain('client_secret')
    expect(token.accessToken).toBe('at-2')
    expect(token.expiresAt).toBe(1_000_000 + 7_200_000)
  })

  it('远端非 2xx 抛上游错误', async () => {
    const { dbPath } = makeDb()
    const fetch: FetchFn = fakeFetch(() => ({ ok: false, status: 401, body: { error: 'invalid_client' } }))
    await expect(exchangeToken(providerWith('body'), dbPath, 'code-3', '', fetch, 1_000_000)).rejects.toThrow(EabError)
  })

  it('返回里缺访问令牌抛上游错误', async () => {
    const { dbPath } = makeDb()
    const fetch: FetchFn = fakeFetch(() => ({ ok: true, status: 200, body: { refresh_token: 'rt-x' } }))
    await expect(exchangeToken(providerWith('body'), dbPath, 'code-4', '', fetch, 1_000_000)).rejects.toThrow(EabError)
  })
})

describe('刷新令牌换访问令牌', () => {
  it('body 样式：表单携带 refresh_token 与 client_secret，返回新令牌与过期时间', async () => {
    const { dbPath } = makeDb()
    storeSecret(dbPath, 'OAUTH_CLIENT', 'client-secret-value', 'OAUTH')
    let captured: { body?: string; authorization?: string } = {}
    const fetch: FetchFn = fakeFetch((_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      captured = { body: String(init?.body ?? ''), authorization: String(headers.authorization ?? '') }
      return {
        ok: true,
        status: 200,
        body: { access_token: 'at-refresh', refresh_token: 'rt-refresh', expires_in: 1800, scope: 'geo:read' },
      }
    })
    const token = await refreshToken(providerWith('body'), dbPath, 'rt-1', fetch, 1_000_000)
    const params = new URLSearchParams(captured.body)
    expect(params.get('grant_type')).toBe('refresh_token')
    expect(params.get('refresh_token')).toBe('rt-1')
    expect(params.get('client_id')).toBe('amap-app-id')
    expect(params.get('client_secret')).toBe('client-secret-value')
    expect(token.accessToken).toBe('at-refresh')
    expect(token.refreshToken).toBe('rt-refresh')
    expect(token.expiresAt).toBe(1_000_000 + 1_800_000)
    expect(token.scopes).toEqual(['geo:read'])
  })

  it('basic 样式：凭证走 Authorization Basic，不放表单', async () => {
    const { dbPath } = makeDb()
    storeSecret(dbPath, 'OAUTH_CLIENT', 'client-secret-value', 'OAUTH')
    let captured: { body?: string; authorization?: string } = {}
    const fetch: FetchFn = fakeFetch((_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      captured = { body: String(init?.body ?? ''), authorization: String(headers.authorization ?? '') }
      return { ok: true, status: 200, body: { access_token: 'at-3', expires_in: 3600 } }
    })
    const token = await refreshToken(providerWith('basic'), dbPath, 'rt-2', fetch, 1_000_000)
    expect((captured.authorization ?? '').startsWith('Basic ')).toBe(true)
    expect(captured.body).not.toContain('client_secret')
    expect(token.accessToken).toBe('at-3')
    expect(token.expiresAt).toBe(1_000_000 + 3_600_000)
  })

  it('返回里缺访问令牌抛上游错误', async () => {
    const { dbPath } = makeDb()
    const fetch: FetchFn = fakeFetch(() => ({ ok: true, status: 200, body: { refresh_token: 'rt-x' } }))
    await expect(refreshToken(providerWith('body'), dbPath, 'rt-3', fetch, 1_000_000)).rejects.toThrow(EabError)
  })
})

describe('远端账号资料解析', () => {
  it('按配置字段取账号标识与名称', async () => {
    const provider = providerWith('body')
    const fetch: FetchFn = fakeFetch(() => ({
      ok: true,
      status: 200,
      body: { openid: 'u-openid-1', nickname: '高德用户' },
    }))
    const profile = await fetchProfile(provider, 'at-1', fetch)
    expect(profile.externalAccountId).toBe('u-openid-1')
    expect(profile.externalAccountName).toBe('高德用户')
  })

  it('缺账号标识抛上游错误', async () => {
    const provider = providerWith('body')
    const fetch: FetchFn = fakeFetch(() => ({ ok: true, status: 200, body: { nickname: '无名' } }))
    await expect(fetchProfile(provider, 'at-1', fetch)).rejects.toThrow(EabError)
  })
})
