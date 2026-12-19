/**
 * 个人 OAuth 授权码流程纯函数模块。
 *
 * 边界：
 * - 只承载授权流的可测逻辑：提供方配置解析、授权 URL 构造、state 签发/消费、
 *   code 换令牌、远端账号 profile 解析；不落连接记录（由路由层接 connections 仓储）；
 * - 外部 HTTP 经可注入的 FetchFn 接缝调用，模块内不直接依赖全局 fetch，便于单测替身；
 * - clientSecret 走 secrets 引用，模块只在换令牌时解析一次明文，不回显、不入库；
 * - 自动刷新调度、授权续期由调度模块承载；PKCE（S256）在本模块生成 verifier/challenge 并随授权/换码携带。
 */
import { randomBytes, createHash } from 'node:crypto'
import { EC, EabError, ulid } from '@eab/domain'
import type { Db } from '@eab/storage'
import { resolveSecret } from '../auth/secrets.js'

export type OAuthAuthStyle = 'body' | 'basic'

export interface OAuthProviderConfig {
  readonly provider: string
  readonly connectorId: string
  readonly authorizeUrl: string
  readonly tokenUrl: string
  readonly profileUrl: string
  readonly clientId: string
  readonly scopes: readonly string[]
  readonly accountIdField: string
  readonly accountNameField: string
  readonly authStyle: OAuthAuthStyle
  readonly secretRef: string
}

export interface IssuedState {
  readonly state: string
  readonly provider: string
  readonly connectorId: string
  readonly scopes: readonly string[]
  readonly expiresAt: number
  readonly codeChallenge: string
  readonly returnTo: string
}

/** 回调消费 state 后还原的会话：verifier 用于换令牌，challenge 不再回传。 */
export interface ConsumedState {
  readonly state: string
  readonly provider: string
  readonly connectorId: string
  readonly scopes: readonly string[]
  readonly expiresAt: number
  readonly codeVerifier: string
  readonly returnTo: string
}

export interface PkceChallenge {
  readonly verifier: string
  readonly challenge: string
}

export interface ExchangedToken {
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresAt: number | null
  readonly scopes: readonly string[]
}

export interface ProfileIdentity {
  readonly externalAccountId: string
  readonly externalAccountName: string
}

/** 最小 HTTP 接缝：覆盖真实 fetch 与单测替身共同需要的部分。 */
export interface FetchResponse {
  readonly ok: boolean
  readonly status: number
  text(): Promise<string>
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<FetchResponse>

interface OAuthConfigRow {
  id: string
  secret_ref: string | null
  config_json: string | null
  enabled: number
}

function parseConfigJson(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function textField(config: Record<string, unknown>, key: string): string {
  const value = config[key]
  return typeof value === 'string' ? value.trim() : ''
}

function scopesField(config: Record<string, unknown>): string[] {
  const raw = config.scopes
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new EabError(EC.VALIDATION, '连接器 OAuth 配置的作用域必须是数组')
  return raw.map((item) => String(item ?? '').trim()).filter(Boolean)
}

/**
 * 从 connectors 表读取一个已启用的 oauth 型提供方配置。
 * 缺必要端点 / clientId / 账号字段时抛校验错误；未登记或停用抛未找到。
 */
export function loadProvider(db: Db, companyId: string, connectorId: string): OAuthProviderConfig {
  const row = db
    .prepare(
      `SELECT id, secret_ref, config_json, enabled
         FROM connectors
        WHERE company_id = ? AND id = ? AND type = 'oauth' AND enabled = 1 LIMIT 1`,
    )
    .get(companyId, connectorId) as OAuthConfigRow | undefined
  if (!row) throw new EabError(EC.NOT_FOUND, 'OAuth 连接器不存在或未启用')

  const config = parseConfigJson(row.config_json)
  const provider = textField(config, 'provider') || row.id
  const authorizeUrl = textField(config, 'authorizeUrl')
  const tokenUrl = textField(config, 'tokenUrl')
  const profileUrl = textField(config, 'profileUrl')
  const clientId = textField(config, 'clientId')
  const accountIdField = textField(config, 'accountIdField')
  const accountNameField = textField(config, 'accountNameField')
  const authStyleRaw = textField(config, 'authStyle')
  const authStyle: OAuthAuthStyle = authStyleRaw === 'basic' ? 'basic' : 'body'
  const scopes = scopesField(config)

  if (!authorizeUrl || !tokenUrl || !clientId || !accountIdField) {
    throw new EabError(EC.VALIDATION, 'OAuth 连接器配置不完整：需要 authorizeUrl、tokenUrl、clientId、accountIdField')
  }

  return {
    provider,
    connectorId: row.id,
    authorizeUrl,
    tokenUrl,
    profileUrl,
    clientId,
    scopes,
    accountIdField,
    accountNameField,
    authStyle,
    secretRef: row.secret_ref ?? '',
  }
}

/**
 * 生成 PKCE code_verifier 与 S256 code_challenge（RFC 7636）。
 * verifier 为 64 字节随机数的 base64url（43–128 字符、字符集合规）；
 * challenge = BASE64URL(SHA256(verifier))，method 固定 S256。
 */
export function createPkceChallenge(): PkceChallenge {
  const verifier = randomBytes(64).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** 拼出第三方授权页地址（response_type=code）；携带 PKCE challenge 时附 code_challenge/method。 */
export function buildAuthorizeUrl(config: OAuthProviderConfig, redirectUri: string, state: string, codeChallenge?: string): string {
  const url = new URL(config.authorizeUrl)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.clientId)
  if (redirectUri) url.searchParams.set('redirect_uri', redirectUri)
  if (config.scopes.length > 0) url.searchParams.set('scope', config.scopes.join(' '))
  url.searchParams.set('state', state)
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  return url.toString()
}

/** 签发一条一次性授权 state；ttlMs 为有效期（毫秒）。同时生成 PKCE verifier 入库，返回 S256 challenge。 */
export function issueState(
  db: Db,
  companyId: string,
  userId: string,
  provider: string,
  connectorId: string,
  scopes: readonly string[],
  ttlMs: number,
  now: number,
  returnTo = '',
): IssuedState {
  const state = randomBytes(24).toString('base64url')
  const pkce = createPkceChallenge()
  const expiresAt = now + Math.max(0, ttlMs)
  db.prepare(
    `INSERT INTO connector_oauth_states
      (id, state, company_id, user_id, provider, connector_id, scopes_json, code_verifier, expires_at, consumed_at, created_at, return_to)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(ulid(now), state, companyId, userId, provider, connectorId, JSON.stringify(scopes), pkce.verifier, expiresAt, now, returnTo)
  return { state, provider, connectorId, scopes, expiresAt, codeChallenge: pkce.challenge, returnTo }
}

interface StateRow {
  state: string
  provider: string
  connector_id: string
  scopes_json: string | null
  code_verifier: string | null
  expires_at: number
  consumed_at: number | null
  return_to: string | null
}

/**
 * 消费一条授权 state：必须匹配公司 + 员工 + state；未消费、未过期才放行。
 * 消费后写 consumed_at，重复回调不得再用。
 */
export function consumeState(
  db: Db,
  companyId: string,
  userId: string,
  state: string,
  now: number,
): ConsumedState {
  const row = db
    .prepare(
      `SELECT state, provider, connector_id, scopes_json, code_verifier, expires_at, consumed_at, return_to
         FROM connector_oauth_states
        WHERE company_id = ? AND user_id = ? AND state = ? LIMIT 1`,
    )
    .get(companyId, userId, state) as StateRow | undefined
  if (!row) throw new EabError(EC.NOT_FOUND, '授权状态不存在或已失效，请重新发起授权')
  if (row.consumed_at !== null) throw new EabError(EC.VALIDATION, '授权状态已被使用，请重新发起授权')
  if (row.expires_at < now) throw new EabError(EC.VALIDATION, '授权状态已过期，请重新发起授权')

  let scopes: string[] = []
  try {
    const parsed = JSON.parse(row.scopes_json ?? '[]') as unknown
    if (Array.isArray(parsed)) scopes = parsed.map((item) => String(item ?? '').trim()).filter(Boolean)
  } catch {
    scopes = []
  }

  db.prepare('UPDATE connector_oauth_states SET consumed_at = ? WHERE state = ?').run(now, row.state)
  return { state: row.state, provider: row.provider, connectorId: row.connector_id, scopes, expiresAt: row.expires_at, codeVerifier: row.code_verifier ?? '', returnTo: row.return_to ?? '' }
}

async function readJson(res: FetchResponse, stage: string): Promise<Record<string, unknown>> {
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    throw new EabError(EC.UPSTREAM, `${stage}：第三方接口返回非 JSON（HTTP ${res.status}）`)
  }
  if (!res.ok) {
    const message = String(body.error_description ?? body.message ?? body.error ?? text).slice(0, 240)
    throw new EabError(EC.UPSTREAM, `${stage}失败（HTTP ${res.status}）：${message}`)
  }
  return body
}

/**
 * 用授权码换取访问令牌。clientSecret 从 secrets 引用解析；authStyle=basic 时走
 * Authorization Basic，否则放入表单字段。返回 access/refresh 令牌与过期时间。
 */
export async function exchangeToken(
  config: OAuthProviderConfig,
  dbPath: string,
  code: string,
  redirectUri: string,
  fetch: FetchFn,
  now: number,
  codeVerifier?: string,
): Promise<ExchangedToken> {
  const clientSecret = resolveSecret(dbPath, config.secretRef)
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: config.clientId,
  })
  if (redirectUri) params.set('redirect_uri', redirectUri)
  if (codeVerifier) params.set('code_verifier', codeVerifier)
  if (config.authStyle === 'body') params.set('client_secret', clientSecret)

  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
  if (config.authStyle === 'basic' && clientSecret) {
    const basic = Buffer.from(`${config.clientId}:${clientSecret}`).toString('base64')
    headers.authorization = `Basic ${basic}`
  }

  const res = await fetch(config.tokenUrl, { method: 'POST', headers, body: params.toString() })
  const body = await readJson(res, '换取访问令牌')
  const accessToken = String(body.access_token ?? '')
  if (!accessToken) throw new EabError(EC.UPSTREAM, '第三方没有返回访问令牌')
  const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : ''

  const expiresIn = Number(body.expires_in)
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : null

  const rawScope = typeof body.scope === 'string' ? body.scope.trim() : ''
  const scopes = rawScope ? rawScope.split(/[\s,]+/).filter(Boolean) : [...config.scopes]

  return { accessToken, refreshToken, expiresAt, scopes }
}

/**
 * 用刷新令牌换取新的访问令牌。clientSecret 解析与凭证样式同 `exchangeToken`；
 * 远端未回 `refresh_token` 时沿用旧刷新令牌，过期时间按返回的 `expires_in` 推算。
 */
export async function refreshToken(
  config: OAuthProviderConfig,
  dbPath: string,
  refreshTokenValue: string,
  fetch: FetchFn,
  now: number,
): Promise<ExchangedToken> {
  const clientSecret = resolveSecret(dbPath, config.secretRef)
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshTokenValue,
    client_id: config.clientId,
  })
  if (config.authStyle === 'body') params.set('client_secret', clientSecret)

  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
  if (config.authStyle === 'basic' && clientSecret) {
    const basic = Buffer.from(`${config.clientId}:${clientSecret}`).toString('base64')
    headers.authorization = `Basic ${basic}`
  }

  const res = await fetch(config.tokenUrl, { method: 'POST', headers, body: params.toString() })
  const body = await readJson(res, '刷新访问令牌')
  const accessToken = String(body.access_token ?? '')
  if (!accessToken) throw new EabError(EC.UPSTREAM, '第三方没有返回访问令牌')
  const nextRefreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : ''

  const expiresIn = Number(body.expires_in)
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : null

  const rawScope = typeof body.scope === 'string' ? body.scope.trim() : ''
  const scopes = rawScope ? rawScope.split(/[\s,]+/).filter(Boolean) : [...config.scopes]

  return { accessToken, refreshToken: nextRefreshToken, expiresAt, scopes }
}

/** 拉取远端账号资料，按配置字段取账号标识与名称。 */
export async function fetchProfile(
  config: OAuthProviderConfig,
  accessToken: string,
  fetch: FetchFn,
): Promise<ProfileIdentity> {
  if (!config.profileUrl) return { externalAccountId: '', externalAccountName: '' }
  const res = await fetch(config.profileUrl, {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}` },
  })
  const body = await readJson(res, '读取远端账号资料')
  const externalAccountId = String(body[config.accountIdField] ?? '')
  if (!externalAccountId) throw new EabError(EC.UPSTREAM, '远端账号资料里缺少账号标识字段')
  const externalAccountName = config.accountNameField ? String(body[config.accountNameField] ?? '') : ''
  return { externalAccountId, externalAccountName }
}
