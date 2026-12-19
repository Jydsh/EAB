/**
 * 个人级连接器连接记录仓储。
 *
 * 边界：
 * - 一条记录表示某公司内某员工在某提供方下绑定了一个外部账号（oauth 类型）；
 * - 公司 + 员工个人双重隔离，所有读取/写入都带 company_id 与 user_id，跨员工不可见；
 * - access_token / refresh_token 只存引用，明文保存在 secrets.json，表内与接口不回显；
 * - 本批只交付记录的创建、刷新、列举、解绑等内部仓储纯函数；OAuth 授权码跳转、
 *   回调换 token、自动刷新调度由后续批次在路由层接入，不在此模块做外部动作。
 */
import { EC, EabError, ulid } from '@eab/domain'
import type { Db } from '@eab/storage'
import { deleteSecret, secretConfigured, storeSecret } from '../auth/secrets.js'

export type ConnectionStatus = 'active' | 'expired' | 'revoked'

const STATUS_VALUES = new Set<ConnectionStatus>(['active', 'expired', 'revoked'])

export interface ConnectionRecord {
  readonly id: string
  readonly companyId: string
  readonly userId: string
  readonly provider: string
  readonly connectorId: string
  readonly externalAccountId: string
  readonly externalAccountName: string
  readonly secretRef: string
  readonly refreshRef: string
  readonly scopes: readonly string[]
  readonly status: ConnectionStatus
  readonly expiresAt: number | null
  readonly connectedAt: number
  readonly refreshedAt: number
  readonly updatedAt: number
  readonly lastError: string
  readonly failureCount: number
}

export interface ConnectionInput {
  readonly provider?: unknown
  readonly connectorId?: unknown
  readonly externalAccountId?: unknown
  readonly externalAccountName?: unknown
  readonly accessToken?: unknown
  readonly refreshToken?: unknown
  readonly scopes?: unknown
  readonly expiresAt?: unknown
  readonly status?: unknown
  readonly lastError?: unknown
  readonly failureCount?: unknown
}

interface ConnectionRow {
  id: string
  company_id: string
  user_id: string
  provider: string
  connector_id: string
  external_account_id: string
  external_account_name: string
  secret_ref: string
  refresh_ref: string
  scopes_json: string
  status: string
  expires_at: number | null
  connected_at: number
  refreshed_at: number
  updated_at: number
  last_error: string
  failure_count: number
}

function textInput(raw: unknown, max: number): string {
  return String(raw ?? '').trim().slice(0, max)
}

function providerInput(raw: unknown): string {
  const provider = textInput(raw, 64)
  if (!provider) throw new EabError(EC.VALIDATION, '连接器连接缺少提供方标识')
  return provider
}

function accountIdInput(raw: unknown): string {
  const accountId = textInput(raw, 128)
  if (!accountId) throw new EabError(EC.VALIDATION, '连接器连接缺少远端账号标识')
  return accountId
}

function scopesInput(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new EabError(EC.VALIDATION, '连接器连接作用域必须是数组')
  return raw.map((item) => String(item ?? '').trim()).filter(Boolean)
}

function statusInput(raw: unknown, fallback: ConnectionStatus): ConnectionStatus {
  const value = String(raw ?? fallback).trim()
  return STATUS_VALUES.has(value as ConnectionStatus) ? (value as ConnectionStatus) : fallback
}

function expiresAtInput(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

function failureCountInput(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function rowToRecord(row: ConnectionRow): ConnectionRecord {
  let scopes: string[] = []
  try {
    const parsed = JSON.parse(row.scopes_json)
    if (Array.isArray(parsed)) scopes = parsed.map((item) => String(item))
  } catch {
    scopes = []
  }
  return {
    id: row.id,
    companyId: row.company_id,
    userId: row.user_id,
    provider: row.provider,
    connectorId: row.connector_id,
    externalAccountId: row.external_account_id,
    externalAccountName: row.external_account_name,
    secretRef: row.secret_ref,
    refreshRef: row.refresh_ref,
    scopes,
    status: STATUS_VALUES.has(row.status as ConnectionStatus) ? (row.status as ConnectionStatus) : 'revoked',
    expiresAt: row.expires_at,
    connectedAt: row.connected_at,
    refreshedAt: row.refreshed_at,
    updatedAt: row.updated_at,
    lastError: row.last_error,
    failureCount: Number(row.failure_count ?? 0),
  }
}

function readRow(db: Db, companyId: string, userId: string, id: string): ConnectionRow | null {
  const row = db
    .prepare(
      `SELECT id, company_id, user_id, provider, connector_id, external_account_id, external_account_name,
              secret_ref, refresh_ref, scopes_json, status, expires_at, connected_at, refreshed_at,
              updated_at, last_error, failure_count
         FROM connector_connections
        WHERE company_id = ? AND user_id = ? AND id = ?`,
    )
    .get(companyId, userId, id) as unknown as ConnectionRow | undefined
  return row ?? null
}

function storeToken(dbPath: string, token: unknown, prefix: string): string {
  const value = typeof token === 'string' ? token.trim() : ''
  if (!value) return ''
  return storeSecret(dbPath, '', value, prefix)
}

/** 当前员工在某提供方下是否已绑定该远端账号（唯一约束的前置判定）。 */
export function findConnection(
  db: Db,
  companyId: string,
  userId: string,
  provider: string,
  externalAccountId: string,
): ConnectionRecord | null {
  const row = db
    .prepare(
      `SELECT id, company_id, user_id, provider, connector_id, external_account_id, external_account_name,
              secret_ref, refresh_ref, scopes_json, status, expires_at, connected_at, refreshed_at,
              updated_at, last_error, failure_count
         FROM connector_connections
        WHERE company_id = ? AND user_id = ? AND provider = ? AND external_account_id = ?`,
    )
    .get(companyId, userId, provider, externalAccountId) as unknown as ConnectionRow | undefined
  return row ? rowToRecord(row) : null
}

/** 创建一条个人连接记录；token 走 secrets 引用，不落明文。 */
export function createConnection(
  db: Db,
  dbPath: string,
  companyId: string,
  userId: string,
  input: ConnectionInput,
): ConnectionRecord {
  const provider = providerInput(input.provider)
  const externalAccountId = accountIdInput(input.externalAccountId)
  const connectorId = textInput(input.connectorId, 128)
  const externalAccountName = textInput(input.externalAccountName, 128)
  const scopes = scopesInput(input.scopes)
  const expiresAt = expiresAtInput(input.expiresAt)
  const status = statusInput(input.status, 'active')
  const now = Date.now()
  const id = ulid()
  const secretRef = storeToken(dbPath, input.accessToken, `CONN_${provider.toUpperCase()}`)
  const refreshRef = storeToken(dbPath, input.refreshToken, `CONNREF_${provider.toUpperCase()}`)
  try {
    db.prepare(`INSERT INTO connector_connections
      (id, company_id, user_id, provider, connector_id, external_account_id, external_account_name,
       secret_ref, refresh_ref, scopes_json, status, expires_at, connected_at, refreshed_at,
       updated_at, last_error, failure_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
      .run(
        id, companyId, userId, provider, connectorId, externalAccountId, externalAccountName,
        secretRef, refreshRef, JSON.stringify(scopes), status, expiresAt, now, now, now,
        textInput(input.lastError, 1_024),
      )
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
      throw new EabError(EC.VALIDATION, '该员工在该提供方下已绑定此账号')
    }
    throw error
  }
  const row = readRow(db, companyId, userId, id)
  if (!row) throw new EabError(EC.INTERNAL, '连接器连接保存后读取失败')
  return rowToRecord(row)
}

/**
 * 刷新已有连接的 token / 作用域 / 过期时间 / 状态。
 * 未传新 token 时保留原引用；传空字符串不清除既有引用（解绑走 revokeConnection）。
 */
export function updateConnectionToken(
  db: Db,
  dbPath: string,
  companyId: string,
  userId: string,
  id: string,
  input: ConnectionInput,
): ConnectionRecord {
  const current = readRow(db, companyId, userId, id)
  if (!current) throw new EabError(EC.NOT_FOUND, '连接器连接不存在')
  const accessToken = typeof input.accessToken === 'string' ? input.accessToken.trim() : ''
  const refreshToken = typeof input.refreshToken === 'string' ? input.refreshToken.trim() : ''
  const secretRef = accessToken ? storeToken(dbPath, input.accessToken, `CONN_${current.provider.toUpperCase()}`) : current.secret_ref
  const refreshRef = refreshToken ? storeToken(dbPath, input.refreshToken, `CONNREF_${current.provider.toUpperCase()}`) : current.refresh_ref
  const scopes = input.scopes === undefined ? JSON.parse(current.scopes_json || '[]') : scopesInput(input.scopes)
  const expiresAt = input.expiresAt === undefined ? current.expires_at : expiresAtInput(input.expiresAt)
  const status = statusInput(input.status, current.status as ConnectionStatus)
  const failureCount = failureCountInput(input.failureCount) ?? Number(current.failure_count ?? 0)
  const now = Date.now()
  db.prepare(`UPDATE connector_connections SET
      secret_ref = ?, refresh_ref = ?, scopes_json = ?, status = ?, expires_at = ?,
      refreshed_at = ?, updated_at = ?, last_error = ?, failure_count = ?
    WHERE company_id = ? AND user_id = ? AND id = ?`)
    .run(
      secretRef, refreshRef, JSON.stringify(scopes), status, expiresAt, now, now,
      textInput(input.lastError, 1_024), failureCount, companyId, userId, id,
    )
  const row = readRow(db, companyId, userId, id)
  if (!row) throw new EabError(EC.INTERNAL, '连接器连接更新后读取失败')
  return rowToRecord(row)
}

/** 列出当前员工的连接记录，按最近更新时间倒序。 */
export function listConnectionsByUser(db: Db, companyId: string, userId: string): ConnectionRecord[] {
  const rows = db
    .prepare(
      `SELECT id, company_id, user_id, provider, connector_id, external_account_id, external_account_name,
              secret_ref, refresh_ref, scopes_json, status, expires_at, connected_at, refreshed_at,
              updated_at, last_error, failure_count
         FROM connector_connections
        WHERE company_id = ? AND user_id = ?
        ORDER BY updated_at DESC, id DESC`,
    )
    .all(companyId, userId) as unknown as ConnectionRow[]
  return rows.map(rowToRecord)
}

/**
 * 列出需要续期的连接：active、持有刷新令牌、且已过期或临近过期（now + skewMs 内）。
 * 无刷新令牌、已过期、已解绑的记录不纳入。
 */
export function listConnectionsDueRefresh(
  db: Db,
  companyId: string,
  now: number,
  skewMs: number,
): ConnectionRecord[] {
  const threshold = now + Math.max(0, skewMs)
  const rows = db
    .prepare(
      `SELECT id, company_id, user_id, provider, connector_id, external_account_id, external_account_name,
              secret_ref, refresh_ref, scopes_json, status, expires_at, connected_at, refreshed_at,
              updated_at, last_error, failure_count
         FROM connector_connections
        WHERE company_id = ? AND status = 'active' AND refresh_ref <> ''
          AND expires_at IS NOT NULL AND expires_at <= ?
        ORDER BY updated_at ASC, id ASC`,
    )
    .all(companyId, threshold) as unknown as ConnectionRow[]
  return rows.map(rowToRecord)
}

/** 取单条连接（带公司 + 员工隔离）。 */
export function getConnection(
  db: Db,
  companyId: string,
  userId: string,
  id: string,
): ConnectionRecord | null {
  const row = readRow(db, companyId, userId, id)
  return row ? rowToRecord(row) : null
}

/** 解绑：置 revoked 并清除已保存的 token 引用；不删除记录行，便于审计追溯。 */
export function revokeConnection(
  db: Db,
  dbPath: string,
  companyId: string,
  userId: string,
  id: string,
): ConnectionRecord {
  const current = readRow(db, companyId, userId, id)
  if (!current) throw new EabError(EC.NOT_FOUND, '连接器连接不存在')
  deleteSecret(dbPath, current.secret_ref)
  deleteSecret(dbPath, current.refresh_ref)
  const now = Date.now()
  db.prepare(`UPDATE connector_connections SET
      secret_ref = '', refresh_ref = '', status = 'revoked', updated_at = ?
    WHERE company_id = ? AND user_id = ? AND id = ?`)
    .run(now, companyId, userId, id)
  const row = readRow(db, companyId, userId, id)
  if (!row) throw new EabError(EC.INTERNAL, '连接器连接解绑后读取失败')
  return rowToRecord(row)
}

/** 连接是否已配置访问令牌（只返回布尔，不回显值）。 */
export function connectionSecretConfigured(dbPath: string, record: ConnectionRecord): boolean {
  return secretConfigured(dbPath, record.secretRef)
}
