/**
 * 管理侧 OAuth 提供方登记仓储。
 *
 * 边界：
 * - 登记记录在 `connectors` 表（`type='oauth'`），公司级隔离，跨公司不共享；
 * - 提供方配置（授权/令牌/资料端点、clientId、账号字段、authStyle、作用域）写入 `config_json`；
 * - clientSecret 走 `secrets.ts` 引用，模块只存 secret_ref，不回显明文或引用；
 * - 配置口径与 `oauth-flow.ts` 的 `loadProvider` 保持一致，缺必要端点/clientId/账号字段抛校验错误；
 * - 不承载授权发起、回调换令牌、令牌自动刷新与 PKCE（分别在路由与后续批次）。
 */
import { EC, EabError, ulid } from '@eab/domain'
import type { Db } from '@eab/storage'
import { deleteSecret, secretConfigured, storeSecret } from '../auth/secrets.js'

export type OAuthAuthStyle = 'body' | 'basic'

/** 写入 config_json 的提供方配置。 */
export interface OAuthProviderConfig {
  readonly provider: string
  readonly authorizeUrl: string
  readonly tokenUrl: string
  readonly profileUrl: string
  readonly clientId: string
  readonly accountIdField: string
  readonly accountNameField: string
  readonly authStyle: OAuthAuthStyle
  readonly scopes: readonly string[]
  readonly description: string
  readonly category: string
  readonly icon: string
}

/** 管理侧返回的 OAuth 连接器视图（不含 secret_ref 明文引用）。 */
export interface OAuthAdminView {
  readonly id: string
  readonly type: 'oauth'
  readonly name: string
  readonly description: string
  readonly category: string
  readonly icon: string
  readonly provider: string
  readonly authorizeUrl: string
  readonly tokenUrl: string
  readonly profileUrl: string
  readonly clientId: string
  readonly accountIdField: string
  readonly accountNameField: string
  readonly authStyle: OAuthAuthStyle
  readonly scopes: readonly string[]
  readonly enabled: boolean
  readonly health: string
  readonly secretConfigured: boolean
  readonly tools: readonly []
}

export interface OAuthAdminInput {
  readonly name?: unknown
  readonly description?: unknown
  readonly category?: unknown
  readonly icon?: unknown
  readonly provider?: unknown
  readonly authorizeUrl?: unknown
  readonly tokenUrl?: unknown
  readonly profileUrl?: unknown
  readonly clientId?: unknown
  readonly accountIdField?: unknown
  readonly accountNameField?: unknown
  readonly authStyle?: unknown
  readonly scopes?: unknown
  readonly secret?: unknown
  readonly secretRef?: unknown
  readonly clearSecret?: unknown
  readonly enabled?: unknown
}

interface OauthRow {
  id: string
  company_id: string
  name: string
  description: string
  category: string
  icon: string
  secret_ref: string | null
  config_json: string | null
  enabled: number
  health: string
}

const MAX_NAME = 64
const MAX_TEXT = 1_024
const AUTH_STYLES = new Set<OAuthAuthStyle>(['body', 'basic'])

function textField(raw: unknown, max: number): string {
  return String(raw ?? '').trim().slice(0, max)
}

function nameInput(raw: unknown): string {
  const name = textField(raw, MAX_NAME)
  if (!name) throw new EabError(EC.VALIDATION, 'OAuth 连接器名称不能为空')
  return name
}

function normalizeUrl(raw: unknown, field: string): string {
  const text = textField(raw, MAX_TEXT)
  if (!text) throw new EabError(EC.VALIDATION, `${field}不能为空`)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new EabError(EC.VALIDATION, `${field}格式不正确`, { hint: '填写完整的 http/https 地址' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EabError(EC.VALIDATION, `${field}只支持 http/https 地址`)
  }
  if (url.username || url.password) {
    throw new EabError(EC.VALIDATION, `${field}不能包含账号密码，凭证请单独登记`)
  }
  url.hash = ''
  return url.href
}

function normalizeAuthStyle(raw: unknown): OAuthAuthStyle {
  const style = textField(raw, 16).toLowerCase()
  return AUTH_STYLES.has(style as OAuthAuthStyle) ? (style as OAuthAuthStyle) : 'body'
}

function normalizeScopes(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new EabError(EC.VALIDATION, 'OAuth 作用域必须是数组')
  return raw.map((item) => String(item ?? '').trim()).filter(Boolean)
}

function enabledInput(raw: unknown, fallback: boolean): 0 | 1 {
  if (raw === undefined) return fallback ? 1 : 0
  return raw === false || raw === 0 || raw === '0' ? 0 : 1
}

function writeOauthSecretIfPresent(
  dbPath: string,
  currentRef: string,
  input: OAuthAdminInput,
  name: string,
): string {
  const secret = typeof input.secret === 'string' ? input.secret.trim() : ''
  if (secret) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    return storeSecret(dbPath, typeof input.secretRef === 'string' ? input.secretRef.trim() : '', secret, `OAUTH_${slug.toUpperCase() || 'SECRET'}`)
  }
  if (input.clearSecret === true) {
    deleteSecret(dbPath, currentRef)
    return ''
  }
  return currentRef || (typeof input.secretRef === 'string' ? input.secretRef.trim() : '')
}

function parseConfig(raw: string | null): Partial<OAuthProviderConfig> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Partial<OAuthProviderConfig>)
      : {}
  } catch {
    return {}
  }
}

function rowToView(dbPath: string, row: OauthRow): OAuthAdminView {
  const config = parseConfig(row.config_json)
  const provider = config.provider || row.id
  return {
    id: row.id,
    type: 'oauth',
    name: row.name,
    description: config.description ?? row.description,
    category: config.category ?? row.category,
    icon: config.icon ?? row.icon,
    provider,
    authorizeUrl: config.authorizeUrl ?? '',
    tokenUrl: config.tokenUrl ?? '',
    profileUrl: config.profileUrl ?? '',
    clientId: config.clientId ?? '',
    accountIdField: config.accountIdField ?? '',
    accountNameField: config.accountNameField ?? '',
    authStyle: config.authStyle === 'basic' ? 'basic' : 'body',
    scopes: config.scopes ?? [],
    enabled: Number(row.enabled) === 1,
    health: row.health,
    secretConfigured: secretConfigured(dbPath, row.secret_ref),
    tools: [],
  }
}

function readRow(db: Db, companyId: string, id: string): OauthRow | null {
  const row = db
    .prepare(
      `SELECT id, company_id, name, description, category, icon, secret_ref, config_json, enabled, health
         FROM connectors WHERE company_id = ? AND id = ? AND type = 'oauth' LIMIT 1`,
    )
    .get(companyId, id) as OauthRow | undefined
  return row ?? null
}

export function listOauthConnectorViews(db: Db, dbPath: string, companyId: string): OAuthAdminView[] {
  let rows: OauthRow[] = []
  try {
    rows = db
      .prepare(
        `SELECT id, company_id, name, description, category, icon, secret_ref, config_json, enabled, health
           FROM connectors WHERE company_id = ? AND type = 'oauth'`,
      )
      .all(companyId) as unknown as OauthRow[]
  } catch {
    return []
  }
  return rows.map((row) => rowToView(dbPath, row))
}

export function getOauthConnectorView(db: Db, dbPath: string, companyId: string, id: string): OAuthAdminView {
  const row = readRow(db, companyId, id)
  if (!row) throw new EabError(EC.NOT_FOUND, `OAuth 连接器不存在：${id}`)
  return rowToView(dbPath, row)
}

function requireCompleteConfig(config: OAuthProviderConfig): void {
  if (!config.authorizeUrl || !config.tokenUrl || !config.clientId || !config.accountIdField) {
    throw new EabError(EC.VALIDATION, 'OAuth 连接器配置不完整：需要 authorizeUrl、tokenUrl、clientId、accountIdField')
  }
}

export function createOauthConnector(
  db: Db,
  dbPath: string,
  companyId: string,
  createdBy: string,
  input: OAuthAdminInput,
): OAuthAdminView {
  const name = nameInput(input.name)
  const description = textField(input.description, MAX_TEXT)
  const category = textField(input.category, MAX_NAME)
  const icon = textField(input.icon, MAX_NAME)
  const provider = textField(input.provider, MAX_NAME)
  const authorizeUrl = normalizeUrl(input.authorizeUrl, '授权地址')
  const tokenUrl = normalizeUrl(input.tokenUrl, '令牌地址')
  const profileUrl = input.profileUrl === undefined || input.profileUrl === null ? '' : normalizeUrl(input.profileUrl, '资料地址')
  const clientId = textField(input.clientId, 128)
  const accountIdField = textField(input.accountIdField, MAX_NAME)
  const accountNameField = textField(input.accountNameField, MAX_NAME)
  const authStyle = normalizeAuthStyle(input.authStyle)
  const scopes = normalizeScopes(input.scopes)
  const enabled = enabledInput(input.enabled, true)

  const config: OAuthProviderConfig = {
    provider, description, category, icon, authorizeUrl, tokenUrl, profileUrl,
    clientId, accountIdField, accountNameField, authStyle, scopes,
  }
  requireCompleteConfig(config)

  const now = Date.now()
  const id = ulid()
  const secretRef = writeOauthSecretIfPresent(dbPath, '', input, name)
  const configJson = JSON.stringify(config)
  try {
    db.prepare(`INSERT INTO connectors
      (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
       config_json, source_ref, enabled, health, last_sync_at, last_error, failure_count, cooldown_until,
       created_by, created_at, updated_at)
      VALUES (?, ?, 'oauth', ?, ?, ?, '', '', 'none', ?, ?, ?, ?, 'unknown', NULL, '', 0, NULL, ?, ?, ?)`)
      .run(
        id, companyId, name, description, category, secretRef,
        configJson, id, enabled, createdBy, now, now,
      )
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
      throw new EabError(EC.VALIDATION, `公司里已有同名的 OAuth 连接器：${name}`)
    }
    throw error
  }
  const view = getOauthConnectorView(db, dbPath, companyId, id)
  if (!view) throw new EabError(EC.INTERNAL, 'OAuth 连接器保存后读取失败')
  return view
}

export function updateOauthConnector(
  db: Db,
  dbPath: string,
  companyId: string,
  id: string,
  input: OAuthAdminInput,
): OAuthAdminView {
  const current = readRow(db, companyId, id)
  if (!current) throw new EabError(EC.NOT_FOUND, `OAuth 连接器不存在：${id}`)
  const currentConfig = parseConfig(current.config_json)

  const name = input.name === undefined ? current.name : nameInput(input.name)
  const description = input.description === undefined ? (currentConfig.description ?? current.description) : textField(input.description, MAX_TEXT)
  const category = input.category === undefined ? (currentConfig.category ?? current.category) : textField(input.category, MAX_NAME)
  const icon = input.icon === undefined ? (currentConfig.icon ?? current.icon) : textField(input.icon, MAX_NAME)
  const provider = input.provider === undefined ? (currentConfig.provider ?? '') : textField(input.provider, MAX_NAME)
  const authorizeUrl = input.authorizeUrl === undefined ? (currentConfig.authorizeUrl ?? '') : normalizeUrl(input.authorizeUrl, '授权地址')
  const tokenUrl = input.tokenUrl === undefined ? (currentConfig.tokenUrl ?? '') : normalizeUrl(input.tokenUrl, '令牌地址')
  const profileUrl = input.profileUrl === undefined
    ? (currentConfig.profileUrl ?? '')
    : input.profileUrl === null || input.profileUrl === '' ? '' : normalizeUrl(input.profileUrl, '资料地址')
  const clientId = input.clientId === undefined ? (currentConfig.clientId ?? '') : textField(input.clientId, 128)
  const accountIdField = input.accountIdField === undefined ? (currentConfig.accountIdField ?? '') : textField(input.accountIdField, MAX_NAME)
  const accountNameField = input.accountNameField === undefined ? (currentConfig.accountNameField ?? '') : textField(input.accountNameField, MAX_NAME)
  const authStyle = input.authStyle === undefined ? (currentConfig.authStyle === 'basic' ? 'basic' : 'body') : normalizeAuthStyle(input.authStyle)
  const scopes = input.scopes === undefined ? (currentConfig.scopes ?? []) : normalizeScopes(input.scopes)
  const enabled = enabledInput(input.enabled, Number(current.enabled) === 1)

  const config: OAuthProviderConfig = {
    provider, description, category, icon, authorizeUrl, tokenUrl, profileUrl,
    clientId, accountIdField, accountNameField, authStyle, scopes,
  }
  requireCompleteConfig(config)

  const secretRef = writeOauthSecretIfPresent(dbPath, current.secret_ref ?? '', input, name)
  const configJson = JSON.stringify(config)
  const now = Date.now()
  try {
    db.prepare(`UPDATE connectors SET
      name = ?, description = ?, category = ?, icon = ?, secret_ref = ?, config_json = ?,
      enabled = ?, health = ?, updated_at = ?
      WHERE company_id = ? AND id = ? AND type = 'oauth'`)
      .run(
        name, description, category, icon, secretRef, configJson,
        enabled, enabled === 0 ? 'offline' : current.health, now, companyId, id,
      )
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
      throw new EabError(EC.VALIDATION, `公司里已有同名的 OAuth 连接器：${name}`)
    }
    throw error
  }
  const view = getOauthConnectorView(db, dbPath, companyId, id)
  if (!view) throw new EabError(EC.INTERNAL, 'OAuth 连接器更新后读取失败')
  return view
}

export function deleteOauthConnector(db: Db, dbPath: string, companyId: string, id: string): OAuthAdminView {
  const row = readRow(db, companyId, id)
  if (!row) throw new EabError(EC.NOT_FOUND, `OAuth 连接器不存在：${id}`)
  db.prepare("DELETE FROM connectors WHERE company_id = ? AND id = ? AND type = 'oauth'").run(companyId, id)
  deleteSecret(dbPath, row.secret_ref)
  return rowToView(dbPath, row)
}
