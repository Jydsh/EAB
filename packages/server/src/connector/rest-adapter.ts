/**
 * 通用 REST / LBS 适配器。
 *
 * 边界：
 * - 登记记录在 `connectors` 表（`type='rest'`），公司级隔离，跨公司不共享；
 * - 每个 action 对外暴露一条工具；模型只能调已登记 action，不能传任意 URL；
 * - 鉴权复用 `secrets.ts`：none / bearer / header，凭证不进错误与审计；
 * - 工具目录不写进内置 `TOOLS`，由 `toolSpecsForActor` 追加，`tool_search` 命中后才加载完整 schema；
 * - 连续 3 次网络/协议失败熔断 60 秒；远端业务错误属于任务结果，不计入熔断；
 * - 本批只交付适配器接口与内部样例，不做管理侧 CRUD UI，不接打车/交易类。
 */
import { createHash } from 'node:crypto'
import { EC, EabError, SC, ulid } from '@eab/domain'
import { appendAudit, type Db } from '@eab/storage'
import { deleteSecret, resolveSecret, secretConfigured, storeSecret } from '../auth/secrets.js'

export type RestAuthType = 'none' | 'bearer' | 'header'
export type RestHealth = 'healthy' | 'degraded' | 'offline' | 'unknown'
type RestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface RestActor {
  readonly subject: {
    readonly companyId: string
    readonly userId: string
    readonly scopes: ReadonlySet<string>
    readonly roles?: readonly string[]
  }
}

/** 单个 action：模型参数名映射到远端字段名；GET 走 query，其余方法走 body。 */
export interface RestAction {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly method: RestMethod
  readonly url: string
  /** 模型参数名 -> 远端字段名。 */
  readonly params: Readonly<Record<string, string>>
  readonly resultPath: string
  readonly timeoutMs: number
  /** 凭证注入的 query 字段名（如高德 `key`）；为空表示凭证走 header 鉴权。 */
  readonly queryAuthField?: string
}

export interface RestConnectorConfig {
  readonly id: string
  readonly companyId: string
  readonly name: string
  readonly description: string
  readonly category: string
  readonly endpoint: string
  readonly authType: RestAuthType
  readonly secretRef: string
  readonly enabled: boolean
  readonly health: RestHealth
  readonly lastError: string
  readonly failureCount: number
  readonly cooldownUntil: number | null
  readonly actions: readonly RestAction[]
}

export interface RestToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, { type: string; description?: string }>
      required: string[]
      additionalProperties: false
    }
  }
}

export interface RestCatalogEntry {
  readonly connector: RestConnectorConfig
  readonly action: RestAction
  readonly functionName: string
  readonly toolId: string
  readonly spec: RestToolSpec
}

interface RestConnectorRow {
  id: string
  company_id: string
  name: string
  description: string
  category: string
  endpoint: string
  auth_type: string
  secret_ref: string
  config_json: string
  enabled: number
  health: string
  last_error: string
  failure_count: number
  cooldown_until: number | null
}

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 120_000
const MAX_RESPONSE_BYTES = 256 * 1024

function safeSlug(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function shortHash(raw: string): string {
  return createHash('sha1').update(raw).digest('hex').slice(0, 6)
}

/** OpenAI function 名限制 64 字符；hash 让重名和中文名保持稳定不冲突。 */
export function restFunctionName(connectorName: string, connectorId: string, actionId: string): string {
  const slug = safeSlug(connectorName).slice(0, 10) || `r_${shortHash(connectorName)}`
  const action = safeSlug(actionId).slice(0, 10) || 'action'
  const tag = shortHash(`${connectorId}:${actionId}`)
  return `rest_${slug}_${action}_${tag}`.slice(0, 64)
}

const METHODS = new Set<RestMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

/** 解析 config_json 里的 actions；缺表/坏 JSON/非数组时回退空数组，不阻断目录加载。 */
export function parseRestActions(configJson: string): RestAction[] {
  const trimmed = String(configJson ?? '').trim()
  if (!trimmed) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null
  const actions = Array.isArray(record?.actions) ? (record.actions as unknown[]) : []
  const out: RestAction[] = []
  for (const item of actions) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = String(row.id ?? '').trim()
    if (!id) continue
    const methodRaw = String(row.method ?? 'GET').trim().toUpperCase() as RestMethod
    const method = METHODS.has(methodRaw) ? methodRaw : 'GET'
    const paramsRaw = row.params && typeof row.params === 'object' && !Array.isArray(row.params)
      ? (row.params as Record<string, unknown>)
      : {}
    const params: Record<string, string> = {}
    for (const [key, field] of Object.entries(paramsRaw)) {
      if (typeof key === 'string' && key.trim()) params[key.trim()] = String(field ?? key)
    }
    const timeoutMs = Number(row.timeoutMs)
    const queryAuthField = String(row.queryAuthField ?? '').trim()
    out.push({
      id,
      name: String(row.name ?? id),
      description: String(row.description ?? ''),
      method,
      url: String(row.url ?? '').trim(),
      params,
      resultPath: String(row.resultPath ?? '').trim(),
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(MAX_TIMEOUT_MS, timeoutMs) : DEFAULT_TIMEOUT_MS,
      queryAuthField: queryAuthField || undefined,
    })
  }
  return out
}

/** 构造鉴权头；none 为空；bearer 为 Authorization；header 凭证格式 `Header-Name: 值`。 */
export function restAuthHeaders(authType: string, secretRef: string, dbPath: string): Record<string, string> {
  if (authType === 'none') return {}
  const secret = resolveSecret(dbPath, secretRef)
  if (!secret) {
    throw new EabError(EC.FORBIDDEN, 'REST 连接器缺少凭证', {
      hint: '在控制台重新保存该连接器的密钥，或配置对应的环境变量',
    })
  }
  if (authType === 'bearer') return { authorization: `Bearer ${secret}` }
  const match = /^([A-Za-z0-9-]+)\s*:\s*(.+)$/.exec(secret)
  if (!match) {
    throw new EabError(EC.VALIDATION, 'REST 连接器的 header 凭证格式不正确', {
      hint: 'header 凭证应保存为「Header-Name: 值」',
    })
  }
  return { [match[1].toLowerCase()]: match[2].trim() }
}

function readPath(payload: unknown, path: string): unknown {
  const segments = path.split('.').map((segment) => segment.trim()).filter(Boolean)
  let current: unknown = payload
  for (const segment of segments) {
    if (current && typeof current !== 'object') return undefined
    if (/^\d+$/.test(segment)) {
      const arr = current as unknown[]
      if (!Array.isArray(arr)) return undefined
      current = arr[Number(segment)]
    } else {
      current = (current as Record<string, unknown>)[segment]
    }
  }
  return current
}

/** 按 resultPath 抽取结构化结果；路径缺失或取不到时回退整包。 */
export function extractRestResult(payload: unknown, resultPath: string): unknown {
  const configured = String(resultPath ?? '').trim()
  if (!configured) return payload
  const direct = readPath(payload, configured)
  return direct === undefined ? payload : direct
}

function buildQuery(params: Readonly<Record<string, string>>, args: Record<string, unknown>): string {
  const search = new URLSearchParams()
  for (const [argKey, field] of Object.entries(params)) {
    const value = args[argKey]
    if (value === undefined || value === null || value === '') continue
    search.append(field, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

function buildBody(params: Readonly<Record<string, string>>, args: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  for (const [argKey, field] of Object.entries(params)) {
    const value = args[argKey]
    if (value === undefined || value === null || value === '') continue
    body[field] = value
  }
  return body
}

function normalizeEndpoint(raw: unknown, path: string): string {
  const base = String(raw ?? '').trim()
  if (!base) throw new EabError(EC.VALIDATION, 'REST 连接器地址不能为空')
  let url: URL
  try {
    url = new URL(path ? `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}` : base)
  } catch {
    throw new EabError(EC.VALIDATION, 'REST 连接器地址格式不正确', { hint: '填写完整的 http/https 地址' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EabError(EC.VALIDATION, 'REST 连接器只支持 http/https 地址')
  }
  if (url.username || url.password) {
    throw new EabError(EC.VALIDATION, 'REST 连接器地址不能包含账号密码，凭证请单独登记')
  }
  url.hash = ''
  return url.href
}

export interface RestCallTarget {
  readonly endpoint: string
  readonly method: RestMethod
  readonly headers: Record<string, string>
  readonly body?: Record<string, unknown>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** 同步调用远端 REST 端点，返回解析后的 JSON；纯文本退化为字符串。 */
export async function callRestAction(target: RestCallTarget): Promise<unknown> {
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, target.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  const innerSignal = target.signal
  innerSignal?.addEventListener('abort', onAbort)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const init: RequestInit = {
      method: target.method,
      headers: { accept: 'application/json', ...target.headers },
      signal: controller.signal,
    }
    if (target.method !== 'GET' && target.body && Object.keys(target.body).length > 0) {
      init.headers = { 'content-type': 'application/json', ...(init.headers as Record<string, string>) }
      init.body = JSON.stringify(target.body)
    }
    const response = await fetch(target.endpoint, init)
    const text = await response.text()
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new EabError(EC.UPSTREAM, 'REST 连接器响应超过大小上限')
    }
    if (!response.ok) {
      throw new EabError(EC.UPSTREAM, `REST 连接器返回 HTTP ${response.status}${text ? `：${text.slice(0, 300)}` : ''}`)
    }
    const trimmed = text.trim()
    if (!trimmed) return ''
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return trimmed
    }
  } catch (error) {
    if (error instanceof EabError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      throw new EabError(EC.UPSTREAM, `REST 连接器请求超时（${Math.round(timeoutMs / 1000)} 秒）`, {
        hint: '检查远端服务是否在线，或稍后重试',
      })
    }
    throw new EabError(EC.UPSTREAM, `REST 连接器请求失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
    innerSignal?.removeEventListener('abort', onAbort)
  }
}

function restUsable(connector: RestConnectorConfig, now: number): boolean {
  if (!connector.enabled || connector.health === 'offline') return false
  if (connector.cooldownUntil !== null && connector.cooldownUntil > now) return false
  return true
}

function rowToConnector(row: RestConnectorRow): RestConnectorConfig {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    description: row.description,
    category: row.category,
    endpoint: row.endpoint,
    authType: row.auth_type === 'bearer' || row.auth_type === 'header' ? row.auth_type : 'none',
    secretRef: row.secret_ref,
    enabled: Number(row.enabled) === 1,
    health: row.health as RestHealth,
    lastError: row.last_error,
    failureCount: Number(row.failure_count),
    cooldownUntil: row.cooldown_until === null ? null : Number(row.cooldown_until),
    actions: parseRestActions(row.config_json),
  }
}

export function listRestConnectors(db: Db, companyId: string): RestConnectorConfig[] {
  let rows: RestConnectorRow[] = []
  try {
    rows = db.prepare(
      `SELECT id, company_id, name, description, category, endpoint, auth_type, secret_ref,
              config_json, enabled, health, last_error, failure_count, cooldown_until
         FROM connectors WHERE company_id = ? AND type = 'rest'`,
    ).all(companyId) as unknown as RestConnectorRow[]
  } catch {
    return []
  }
  return rows.map(rowToConnector)
}

export interface RestConnectorView extends RestConnectorConfig {
  readonly secretConfigured: boolean
}

export interface RestConnectorInput {
  readonly name?: unknown
  readonly description?: unknown
  readonly category?: unknown
  readonly endpoint?: unknown
  readonly authType?: unknown
  readonly secret?: unknown
  readonly secretRef?: unknown
  readonly clearSecret?: unknown
  readonly actions?: unknown
  readonly enabled?: unknown
}

const AUTH_VALUES = new Set<RestAuthType>(['none', 'bearer', 'header'])

function restNameInput(raw: unknown): string {
  const name = String(raw ?? '').trim()
  if (!name) throw new EabError(EC.VALIDATION, 'REST 连接器名称不能为空')
  if (name.length > 64) throw new EabError(EC.VALIDATION, 'REST 连接器名称不能超过 64 个字符')
  return name
}

function restDescriptionInput(raw: unknown): string {
  return String(raw ?? '').trim().slice(0, 1_024)
}

function restCategoryInput(raw: unknown): string {
  return String(raw ?? '').trim().slice(0, 64)
}

function normalizeBaseEndpoint(raw: unknown): string {
  const text = String(raw ?? '').trim()
  if (!text) throw new EabError(EC.VALIDATION, 'REST 连接器地址不能为空')
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new EabError(EC.VALIDATION, 'REST 连接器地址格式不正确', { hint: '填写完整的 http/https 地址' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EabError(EC.VALIDATION, 'REST 连接器只支持 http/https 地址')
  }
  if (url.username || url.password) {
    throw new EabError(EC.VALIDATION, 'REST 连接器地址不能包含账号密码，凭证请单独登记')
  }
  url.hash = ''
  return url.href
}

function restAuthTypeInput(raw: unknown): RestAuthType {
  const type = String(raw ?? 'none').trim().toLowerCase()
  if (!AUTH_VALUES.has(type as RestAuthType)) {
    throw new EabError(EC.VALIDATION, 'REST 连接器鉴权方式只支持 none / bearer / header')
  }
  return type as RestAuthType
}

/** 规范化并校验 action 数组；非法条目抛校验错误，空数组允许保存（暂不暴露工具）。 */
function normalizeActionsInput(raw: unknown): RestAction[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new EabError(EC.VALIDATION, 'REST 连接器 actions 必须是数组')
  const out: RestAction[] = []
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== 'object') throw new EabError(EC.VALIDATION, `第 ${index + 1} 个 action 格式不正确`)
    const row = item as Record<string, unknown>
    const id = String(row.id ?? '').trim()
    if (!id) throw new EabError(EC.VALIDATION, `第 ${index + 1} 个 action 缺少 id`)
    const methodRaw = String(row.method ?? 'GET').trim().toUpperCase() as RestMethod
    const method = METHODS.has(methodRaw) ? methodRaw : 'GET'
    const paramsRaw = row.params && typeof row.params === 'object' && !Array.isArray(row.params)
      ? (row.params as Record<string, unknown>)
      : {}
    const params: Record<string, string> = {}
    for (const [key, field] of Object.entries(paramsRaw)) {
      if (key.trim()) params[key.trim()] = String(field ?? key)
    }
    const timeoutMs = Number(row.timeoutMs)
    const queryAuthField = String(row.queryAuthField ?? '').trim()
    out.push({
      id,
      name: String(row.name ?? id),
      description: String(row.description ?? ''),
      method,
      url: String(row.url ?? '').trim(),
      params,
      resultPath: String(row.resultPath ?? '').trim(),
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(MAX_TIMEOUT_MS, timeoutMs) : DEFAULT_TIMEOUT_MS,
      queryAuthField: queryAuthField || undefined,
    })
  }
  return out
}

function restEnabledInput(raw: unknown, fallback: boolean): 0 | 1 {
  if (raw === undefined) return fallback ? 1 : 0
  return raw === false || raw === 0 || raw === '0' ? 0 : 1
}

function writeRestSecretIfPresent(
  dbPath: string,
  currentRef: string,
  input: RestConnectorInput,
  name: string,
): string {
  const secret = typeof input.secret === 'string' ? input.secret.trim() : ''
  if (secret) {
    return storeSecret(dbPath, typeof input.secretRef === 'string' ? input.secretRef.trim() : '', secret, `REST_${safeSlug(name).toUpperCase() || 'TOKEN'}`)
  }
  if (input.clearSecret === true) {
    deleteSecret(dbPath, currentRef)
    return ''
  }
  return currentRef || (typeof input.secretRef === 'string' ? input.secretRef.trim() : '')
}

function getRestConnector(db: Db, companyId: string, id: string): RestConnectorConfig | null {
  const row = db
    .prepare(`SELECT id, company_id, name, description, category, endpoint, auth_type, secret_ref,
              config_json, enabled, health, last_error, failure_count, cooldown_until
         FROM connectors WHERE company_id = ? AND id = ? AND type = 'rest' LIMIT 1`)
    .get(companyId, id) as RestConnectorRow | undefined
  return row ? rowToConnector(row) : null
}

function toView(dbPath: string, connector: RestConnectorConfig): RestConnectorView {
  return {
    ...connector,
    secretConfigured: connector.authType === 'none' ? false : secretConfigured(dbPath, connector.secretRef),
  }
}

export function listRestConnectorViews(db: Db, dbPath: string, companyId: string): RestConnectorView[] {
  return listRestConnectors(db, companyId).map((connector) => toView(dbPath, connector))
}

export function getRestConnectorView(db: Db, dbPath: string, companyId: string, id: string): RestConnectorView {
  const connector = getRestConnector(db, companyId, id)
  if (!connector) throw new EabError(EC.NOT_FOUND, `REST 连接器不存在：${id}`)
  return toView(dbPath, connector)
}

export function createRestConnector(
  db: Db,
  dbPath: string,
  companyId: string,
  createdBy: string,
  input: RestConnectorInput,
): RestConnectorConfig {
  const name = restNameInput(input.name)
  const description = restDescriptionInput(input.description)
  const category = restCategoryInput(input.category)
  const endpoint = normalizeBaseEndpoint(input.endpoint)
  const authType = restAuthTypeInput(input.authType)
  const actions = normalizeActionsInput(input.actions)
  const enabled = restEnabledInput(input.enabled, true)
  const now = Date.now()
  const id = ulid()
  const secretRef = writeRestSecretIfPresent(dbPath, '', input, name)
  const configJson = JSON.stringify({ actions })
  try {
    db.prepare(`INSERT INTO connectors
      (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
       config_json, source_ref, enabled, health, last_error, failure_count, cooldown_until,
       created_by, created_at, updated_at)
      VALUES (?, ?, 'rest', ?, ?, ?, '', ?, ?, ?, ?, ?, ?, 'unknown', '', 0, NULL, ?, ?, ?)`)
      .run(
        id, companyId, name, description, category, endpoint, authType, secretRef,
        configJson, id, enabled, createdBy, now, now,
      )
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
      throw new EabError(EC.VALIDATION, `公司里已有同名的 REST 连接器：${name}`)
    }
    throw error
  }
  const connector = getRestConnector(db, companyId, id)
  if (!connector) throw new EabError(EC.INTERNAL, 'REST 连接器保存后读取失败')
  return connector
}

export function updateRestConnector(
  db: Db,
  dbPath: string,
  companyId: string,
  id: string,
  input: RestConnectorInput,
): RestConnectorConfig {
  const current = getRestConnector(db, companyId, id)
  if (!current) throw new EabError(EC.NOT_FOUND, `REST 连接器不存在：${id}`)
  const name = input.name === undefined ? current.name : restNameInput(input.name)
  const description = input.description === undefined ? current.description : restDescriptionInput(input.description)
  const category = input.category === undefined ? current.category : restCategoryInput(input.category)
  const endpoint = input.endpoint === undefined ? current.endpoint : normalizeBaseEndpoint(input.endpoint)
  const authType = input.authType === undefined ? current.authType : restAuthTypeInput(input.authType)
  const actions = input.actions === undefined ? current.actions : normalizeActionsInput(input.actions)
  const enabled = restEnabledInput(input.enabled, current.enabled)
  const secretRef = writeRestSecretIfPresent(dbPath, current.secretRef, input, name)
  const configJson = JSON.stringify({ actions })
  const now = Date.now()
  try {
    db.prepare(`UPDATE connectors SET
      name = ?, description = ?, category = ?, endpoint = ?, auth_type = ?, secret_ref = ?, config_json = ?,
      enabled = ?, health = ?, updated_at = ?
      WHERE company_id = ? AND id = ? AND type = 'rest'`)
      .run(
        name, description, category, endpoint, authType, secretRef, configJson,
        enabled, enabled === 0 ? 'offline' : current.health, now, companyId, id,
      )
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
      throw new EabError(EC.VALIDATION, `公司里已有同名的 REST 连接器：${name}`)
    }
    throw error
  }
  const connector = getRestConnector(db, companyId, id)
  if (!connector) throw new EabError(EC.INTERNAL, 'REST 连接器更新后读取失败')
  return connector
}

export function deleteRestConnector(db: Db, dbPath: string, companyId: string, id: string): RestConnectorConfig {
  const connector = getRestConnector(db, companyId, id)
  if (!connector) throw new EabError(EC.NOT_FOUND, `REST 连接器不存在：${id}`)
  db.prepare('DELETE FROM connectors WHERE company_id = ? AND id = ? AND type = \'rest\'').run(companyId, id)
  deleteSecret(dbPath, connector.secretRef)
  return connector
}

function actionSpec(connector: RestConnectorConfig, action: RestAction, functionName: string): RestToolSpec {
  const properties: RestToolSpec['function']['parameters']['properties'] = {}
  const required: string[] = []
  for (const [argKey, field] of Object.entries(action.params)) {
    properties[argKey] = { type: 'string', description: field === argKey ? action.description : `远端字段 ${field}` }
    required.push(argKey)
  }
  const description = `[REST · ${connector.name}] ${action.description || connector.description || '调用外部 REST 服务获取结构化结果'}`.slice(0, 1_024)
  return {
    type: 'function',
    function: {
      name: functionName,
      description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
    },
  }
}

/** 构造当前员工可见的 REST 工具目录；启用、健康、熔断、scope 在这里统一处理。 */
export function buildRestCatalog(db: Db, companyId: string, actor?: RestActor): RestCatalogEntry[] {
  const now = Date.now()
  const entries: RestCatalogEntry[] = []
  for (const connector of listRestConnectors(db, companyId)) {
    if (!restUsable(connector, now)) continue
    if (actor && !actor.subject.scopes.has(SC.AGENT_TOOL_INVOKE)) continue
    for (const action of connector.actions) {
      const functionName = restFunctionName(connector.name, connector.id, action.id)
      entries.push({
        connector,
        action,
        functionName,
        toolId: `rest:${connector.id}:${action.id}`,
        spec: actionSpec(connector, action, functionName),
      })
    }
  }
  return entries
}

export function restToolSpecsFor(db: Db, actor: RestActor): RestToolSpec[] {
  return buildRestCatalog(db, actor.subject.companyId, actor).map((entry) => entry.spec)
}

export function resolveRestToolForActor(db: Db, actor: RestActor, functionName: string): RestCatalogEntry | null {
  const clean = String(functionName ?? '').trim()
  if (!clean) return null
  return buildRestCatalog(db, actor.subject.companyId, actor).find((entry) => entry.functionName === clean) ?? null
}

function markCallFailure(db: Db, connector: RestConnectorConfig, error: string): void {
  const current = listRestConnectors(db, connector.companyId).find((item) => item.id === connector.id)
  if (!current) return
  const count = current.failureCount + 1
  const cooldown = count >= 3 ? Date.now() + 60_000 : current.cooldownUntil
  db.prepare(`UPDATE connectors SET health = 'degraded', failure_count = ?, cooldown_until = ?, last_error = ?, updated_at = ?
    WHERE company_id = ? AND id = ?`)
    .run(count, cooldown, error.slice(0, 500), Date.now(), connector.companyId, connector.id)
}

function markCallSuccess(db: Db, connector: RestConnectorConfig): void {
  db.prepare(`UPDATE connectors SET health = 'healthy', failure_count = 0, cooldown_until = NULL, last_error = '', updated_at = ?
    WHERE company_id = ? AND id = ?`)
    .run(Date.now(), connector.companyId, connector.id)
}

export interface ExecuteRestInput {
  readonly db: Db
  readonly dbPath: string
  readonly actor: RestActor
  readonly functionName: string
  readonly args: Record<string, unknown>
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly channel?: string | null
}

/** 从聊天工具循环调用 REST action；返回结构化结果进入模型上下文。 */
export async function executeRestToolForActor(input: ExecuteRestInput): Promise<unknown> {
  const entry = resolveRestToolForActor(input.db, input.actor, input.functionName)
  if (!entry) throw new EabError(EC.NOT_FOUND, `REST 连接器未对当前员工或公司开放: ${input.functionName}`)
  const { connector, action, toolId } = entry
  if (!input.actor.subject.scopes.has(SC.AGENT_TOOL_INVOKE)) {
    throw EabError.scopeDenied('当前身份没有调用外部 REST 服务的权限', '需要 AGENT_TOOL_INVOKE 权限')
  }

  const startedAt = Date.now()
  const headers = restAuthHeaders(connector.authType, connector.secretRef, input.dbPath)
  const method = action.method
  const url = normalizeEndpoint(connector.endpoint, action.url)
  let query = method === 'GET' ? buildQuery(action.params, input.args) : ''
  if (action.queryAuthField) {
    const secret = resolveSecret(input.dbPath, connector.secretRef)
    if (!secret) {
      throw new EabError(EC.FORBIDDEN, 'REST 连接器缺少凭证', {
        hint: '在控制台重新保存该连接器的密钥，或配置对应的环境变量',
      })
    }
    const search = new URLSearchParams(query.replace(/^\?/, ''))
    search.set(action.queryAuthField, secret)
    query = `?${search.toString()}`
  }
  const body = method === 'GET' ? undefined : buildBody(action.params, input.args)

  let payload: unknown
  try {
    payload = await callRestAction({
      endpoint: `${url}${query}`,
      method,
      headers,
      body,
      timeoutMs: action.timeoutMs ?? input.timeoutMs,
      signal: input.signal,
    })
  } catch (error) {
    const messageText = error instanceof EabError ? error.message : (error instanceof Error ? error.message : String(error))
    markCallFailure(input.db, connector, messageText)
    appendAudit(input.db, {
      companyId: connector.companyId,
      actorUserId: input.actor.subject.userId,
      action: 'rest_connector.call',
      resourceType: 'connector',
      resourceId: toolId,
      result: 'failure',
      detail: { connector: connector.name, action: action.id, durationMs: Date.now() - startedAt, error: messageText.slice(0, 300) },
      channel: input.channel ?? 'chat',
    })
    throw error
  }

  const result = extractRestResult(payload, action.resultPath)
  markCallSuccess(input.db, connector)
  appendAudit(input.db, {
    companyId: connector.companyId,
    actorUserId: input.actor.subject.userId,
    action: 'rest_connector.call',
    resourceType: 'connector',
    resourceId: toolId,
    result: 'success',
    detail: { connector: connector.name, action: action.id, durationMs: Date.now() - startedAt },
    channel: input.channel ?? 'chat',
  })
  return result
}
