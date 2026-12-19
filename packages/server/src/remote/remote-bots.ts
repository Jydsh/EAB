/**
 * 远程 Bot / 专家注册表与纯问答工具目录。
 *
 * 边界：
 * - `remote_bots` 是公司级配置，跨公司不共享；模型只能选已登记 Bot，不能传任意 URL；
 * - 第一版只做同步一问一答：入参 message，出参远端文本；不做异步任务、状态回写与产物登记；
 * - function 名统一生成 `bot_<slug>_<hash>`，工具 id 为 `bot:<id>`；
 * - 工具目录不写进内置 `TOOLS`，由 `toolSpecsForActor` 追加，`tool_search` 命中后才加载完整 schema；
 * - 连续 3 次网络/协议失败熔断 60 秒；远端业务错误属于任务结果，不计入熔断。
 */
import { createHash } from 'node:crypto'
import { EC, EabError, SC, ulid } from '@eab/domain'
import { appendAudit, type Db } from '@eab/storage'
import type { ToolParameterSchema } from '../llm.js'
import { deleteSecret, resolveSecret, secretConfigured, storeSecret } from '../auth/secrets.js'
import {
  buildBotRequestBody,
  callRemoteBot,
  extractBotText,
  normalizeBotEndpoint,
} from './remote-bot-client.js'

export type RemoteBotHealth = 'healthy' | 'degraded' | 'offline' | 'unknown'
export type RemoteBotAuthType = 'none' | 'bearer' | 'header'

export interface RemoteBotActor {
  readonly subject: {
    readonly companyId: string
    readonly userId: string
    readonly scopes: ReadonlySet<string>
    readonly roles?: readonly string[]
  }
}

export interface RemoteBotConfig {
  readonly id: string
  readonly companyId: string
  readonly name: string
  readonly description: string
  readonly endpoint: string
  readonly authType: RemoteBotAuthType
  readonly secretRef: string
  readonly requestTemplate: string
  readonly responsePath: string
  readonly enabled: boolean
  readonly health: RemoteBotHealth
  readonly lastSyncAt: number | null
  readonly lastError: string
  readonly failureCount: number
  readonly cooldownUntil: number | null
  readonly createdBy: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface RemoteBotView extends RemoteBotConfig {
  readonly secretConfigured: boolean
}

export interface RemoteBotToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, ToolParameterSchema>
      required: string[]
      additionalProperties: false
    }
  }
}

export interface RemoteBotCatalogEntry {
  readonly bot: RemoteBotConfig
  readonly functionName: string
  readonly toolId: string
  readonly spec: RemoteBotToolSpec
}

interface RemoteBotRow {
  id: string
  company_id: string
  name: string
  description: string
  endpoint: string
  auth_type: string
  secret_ref: string
  request_template: string
  response_path: string
  enabled: number
  health: string
  last_sync_at: number | null
  last_error: string
  failure_count: number
  cooldown_until: number | null
  created_by: string
  created_at: number
  updated_at: number
}

const HEALTH_VALUES = new Set<RemoteBotHealth>(['healthy', 'degraded', 'offline', 'unknown'])
const AUTH_VALUES = new Set<RemoteBotAuthType>(['none', 'bearer', 'header'])

function healthOf(raw: string): RemoteBotHealth {
  return HEALTH_VALUES.has(raw as RemoteBotHealth) ? (raw as RemoteBotHealth) : 'unknown'
}

function authOf(raw: string): RemoteBotAuthType {
  return AUTH_VALUES.has(raw as RemoteBotAuthType) ? (raw as RemoteBotAuthType) : 'none'
}

function toBot(row: RemoteBotRow): RemoteBotConfig {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    description: row.description,
    endpoint: row.endpoint,
    authType: authOf(row.auth_type),
    secretRef: row.secret_ref,
    requestTemplate: row.request_template,
    responsePath: row.response_path,
    enabled: Number(row.enabled) === 1,
    health: healthOf(row.health),
    lastSyncAt: row.last_sync_at === null ? null : Number(row.last_sync_at),
    lastError: row.last_error,
    failureCount: Number(row.failure_count),
    cooldownUntil: row.cooldown_until === null ? null : Number(row.cooldown_until),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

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

/** OpenAI function 名限制 64 字符；hash 让重名和中文名也保持稳定不冲突。 */
export function botFunctionName(botName: string, botId = ''): string {
  const slug = safeSlug(botName).slice(0, 12) || `b_${shortHash(botName)}`
  const tag = shortHash(botId || botName)
  return `bot_${slug}_${tag}`.slice(0, 64)
}

function missingBotTable(error: unknown): boolean {
  return /no such table: remote_bots/.test(error instanceof Error ? error.message : String(error))
}

export function listRemoteBots(db: Db, companyId: string): RemoteBotConfig[] {
  try {
    const rows = db
      .prepare('SELECT * FROM remote_bots WHERE company_id = ? ORDER BY updated_at DESC, name ASC')
      .all(companyId) as unknown as RemoteBotRow[]
    return rows.map(toBot)
  } catch (error) {
    // 迁移尚未跑完或嵌入式调用只建了部分表时，目录按空处理，不影响原有工具。
    if (missingBotTable(error)) return []
    throw error
  }
}

export function getRemoteBot(db: Db, companyId: string, id: string): RemoteBotConfig | null {
  const row = db
    .prepare('SELECT * FROM remote_bots WHERE company_id = ? AND id = ? LIMIT 1')
    .get(companyId, id) as RemoteBotRow | undefined
  return row ? toBot(row) : null
}

export function listRemoteBotViews(db: Db, dbPath: string, companyId: string): RemoteBotView[] {
  return listRemoteBots(db, companyId).map((bot) => ({
    ...bot,
    secretConfigured: bot.authType === 'none' ? false : secretConfigured(dbPath, bot.secretRef),
  }))
}

export function getRemoteBotView(db: Db, dbPath: string, companyId: string, id: string): RemoteBotView {
  const bot = getRemoteBot(db, companyId, id)
  if (!bot) throw new EabError(EC.NOT_FOUND, `远程 Bot 不存在：${id}`)
  return {
    ...bot,
    secretConfigured: bot.authType === 'none' ? false : secretConfigured(dbPath, bot.secretRef),
  }
}

export interface RemoteBotInput {
  readonly name?: unknown
  readonly description?: unknown
  readonly endpoint?: unknown
  readonly authType?: unknown
  readonly secret?: unknown
  readonly secretRef?: unknown
  readonly clearSecret?: unknown
  readonly requestTemplate?: unknown
  readonly responsePath?: unknown
  readonly enabled?: unknown
}

function nameInput(raw: unknown): string {
  const name = String(raw ?? '').trim()
  if (!name) throw new EabError(EC.VALIDATION, '远程 Bot 名称不能为空')
  if (name.length > 64) throw new EabError(EC.VALIDATION, '远程 Bot 名称不能超过 64 个字符')
  return name
}

function descriptionInput(raw: unknown): string {
  return String(raw ?? '').trim().slice(0, 1_024)
}

function authTypeInput(raw: unknown): RemoteBotAuthType {
  const type = String(raw ?? 'none').trim().toLowerCase()
  if (!AUTH_VALUES.has(type as RemoteBotAuthType)) {
    throw new EabError(EC.VALIDATION, '远程 Bot 鉴权方式只支持 none / bearer / header')
  }
  return type as RemoteBotAuthType
}

function templateInput(raw: unknown): string {
  const template = String(raw ?? '').trim()
  if (template) buildBotRequestBody(template, '__probe__')
  return template
}

function pathInput(raw: unknown): string {
  return String(raw ?? '').trim().slice(0, 200)
}

function writeSecretIfPresent(
  dbPath: string,
  currentRef: string,
  input: RemoteBotInput,
  name: string,
): string {
  const secret = typeof input.secret === 'string' ? input.secret.trim() : ''
  if (secret) {
    return storeSecret(dbPath, typeof input.secretRef === 'string' ? input.secretRef.trim() : '', secret, `BOT_${safeSlug(name).toUpperCase() || 'TOKEN'}`)
  }
  if (input.clearSecret === true) {
    deleteSecret(dbPath, currentRef)
    return ''
  }
  return currentRef || (typeof input.secretRef === 'string' ? input.secretRef.trim() : '')
}

export function createRemoteBot(
  db: Db,
  dbPath: string,
  companyId: string,
  createdBy: string,
  input: RemoteBotInput,
): RemoteBotConfig {
  const name = nameInput(input.name)
  const description = descriptionInput(input.description)
  const endpoint = normalizeBotEndpoint(input.endpoint)
  const authType = authTypeInput(input.authType)
  const requestTemplate = templateInput(input.requestTemplate)
  const responsePath = pathInput(input.responsePath)
  const enabled = input.enabled === false || input.enabled === 0 || input.enabled === '0' ? 0 : 1
  const now = Date.now()
  const id = ulid()
  const secretRef = writeSecretIfPresent(dbPath, '', input, name)
  try {
    db.prepare(`INSERT INTO remote_bots
      (id, company_id, name, description, endpoint, auth_type, secret_ref, request_template, response_path,
       enabled, health, last_sync_at, last_error, failure_count, cooldown_until, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', NULL, '', 0, NULL, ?, ?, ?)`)
      .run(
        id, companyId, name, description, endpoint, authType, secretRef, requestTemplate, responsePath,
        enabled, createdBy, now, now,
      )
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
      throw new EabError(EC.VALIDATION, `公司里已有同名的远程 Bot：${name}`)
    }
    throw error
  }
  const bot = getRemoteBot(db, companyId, id)
  if (!bot) throw new EabError(EC.INTERNAL, '远程 Bot 保存后读取失败')
  return bot
}

export function updateRemoteBot(
  db: Db,
  dbPath: string,
  companyId: string,
  id: string,
  input: RemoteBotInput,
): RemoteBotConfig {
  const current = getRemoteBot(db, companyId, id)
  if (!current) throw new EabError(EC.NOT_FOUND, `远程 Bot 不存在：${id}`)
  const name = input.name === undefined ? current.name : nameInput(input.name)
  const description = input.description === undefined ? current.description : descriptionInput(input.description)
  const endpoint = input.endpoint === undefined ? current.endpoint : normalizeBotEndpoint(input.endpoint)
  const authType = input.authType === undefined ? current.authType : authTypeInput(input.authType)
  const requestTemplate = input.requestTemplate === undefined ? current.requestTemplate : templateInput(input.requestTemplate)
  const responsePath = input.responsePath === undefined ? current.responsePath : pathInput(input.responsePath)
  const enabled = input.enabled === undefined
    ? (current.enabled ? 1 : 0)
    : (input.enabled === false || input.enabled === 0 || input.enabled === '0' ? 0 : 1)
  const secretRef = writeSecretIfPresent(dbPath, current.secretRef, input, name)
  const now = Date.now()
  try {
    db.prepare(`UPDATE remote_bots SET
      name = ?, description = ?, endpoint = ?, auth_type = ?, secret_ref = ?, request_template = ?, response_path = ?,
      enabled = ?, health = ?, updated_at = ?
      WHERE company_id = ? AND id = ?`)
      .run(
        name, description, endpoint, authType, secretRef, requestTemplate, responsePath,
        enabled, enabled === 0 ? 'offline' : (current.enabled ? current.health : 'unknown'), now, companyId, id,
      )
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes('UNIQUE')) {
      throw new EabError(EC.VALIDATION, `公司里已有同名的远程 Bot：${name}`)
    }
    throw error
  }
  const bot = getRemoteBot(db, companyId, id)
  if (!bot) throw new EabError(EC.INTERNAL, '远程 Bot 更新后读取失败')
  return bot
}

export function deleteRemoteBot(db: Db, dbPath: string, companyId: string, id: string): RemoteBotConfig {
  const bot = getRemoteBot(db, companyId, id)
  if (!bot) throw new EabError(EC.NOT_FOUND, `远程 Bot 不存在：${id}`)
  db.prepare('DELETE FROM remote_bots WHERE company_id = ? AND id = ?').run(companyId, id)
  deleteSecret(dbPath, bot.secretRef)
  return bot
}

function botUsable(bot: RemoteBotConfig, now: number): boolean {
  // 远程 Bot 不做启动探测：登记启用即视为可用；仅离线、熔断冷却时不可见。
  if (!bot.enabled || bot.health === 'offline') return false
  if (bot.cooldownUntil !== null && bot.cooldownUntil > now) return false
  return true
}

/** 供工具目录判断是否直接下发远程 Bot 工具；缺表时返回空。 */
export function hasUsableRemoteBots(db: Db, companyId: string, now = Date.now()): boolean {
  return listRemoteBots(db, companyId).some((bot) => botUsable(bot, now))
}

function toolSpec(bot: RemoteBotConfig, functionName: string): RemoteBotToolSpec {
  const description = `[远程专家 · ${bot.name}] ${bot.description || '通过外部对话 API 回答本轮问题或完成轻量问答任务'}`.slice(0, 1_024)
  return {
    type: 'function',
    function: {
      name: functionName,
      description,
      parameters: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: '要交给该远程专家的问题、背景或任务描述；把必要上下文一次说清。',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
    },
  }
}

/** 构造当前员工可见的远程 Bot 工具目录；启用状态、健康、熔断、scope 在这里统一处理。 */
export function buildRemoteBotCatalog(db: Db, companyId: string, actor?: RemoteBotActor): RemoteBotCatalogEntry[] {
  const now = Date.now()
  const entries: RemoteBotCatalogEntry[] = []
  for (const bot of listRemoteBots(db, companyId)) {
    if (!botUsable(bot, now)) continue
    if (actor && !actor.subject.scopes.has(SC.AGENT_TOOL_INVOKE)) continue
    const functionName = botFunctionName(bot.name, bot.id)
    entries.push({
      bot,
      functionName,
      toolId: `bot:${bot.id}`,
      spec: toolSpec(bot, functionName),
    })
  }
  return entries
}

export function remoteBotToolSpecsFor(db: Db, actor: RemoteBotActor): RemoteBotToolSpec[] {
  return buildRemoteBotCatalog(db, actor.subject.companyId, actor).map((entry) => entry.spec)
}

export function resolveRemoteBotForActor(
  db: Db,
  actor: RemoteBotActor,
  functionName: string,
): RemoteBotCatalogEntry | null {
  const clean = String(functionName ?? '').trim()
  if (!clean) return null
  return buildRemoteBotCatalog(db, actor.subject.companyId, actor)
    .find((entry) => entry.functionName === clean) ?? null
}

function authHeaders(bot: RemoteBotConfig, dbPath: string): Record<string, string> {
  if (bot.authType === 'none') return {}
  const secret = resolveSecret(dbPath, bot.secretRef)
  if (!secret) {
    throw new EabError(EC.FORBIDDEN, `远程 Bot「${bot.name}」缺少凭证`, {
      hint: '在控制台重新保存该 Bot 的密钥，或配置对应的环境变量',
    })
  }
  if (bot.authType === 'bearer') return { authorization: `Bearer ${secret}` }
  const match = /^([A-Za-z0-9-]+)\s*:\s*(.+)$/.exec(secret)
  if (!match) {
    throw new EabError(EC.VALIDATION, `远程 Bot「${bot.name}」的 header 凭证格式不正确`, {
      hint: 'header 凭证应保存为「Header-Name: 值」',
    })
  }
  return { [match[1].toLowerCase()]: match[2].trim() }
}

function markCallFailure(db: Db, bot: RemoteBotConfig, error: string): void {
  const current = getRemoteBot(db, bot.companyId, bot.id)
  if (!current) return
  const count = current.failureCount + 1
  const cooldown = count >= 3 ? Date.now() + 60_000 : current.cooldownUntil
  db.prepare(`UPDATE remote_bots SET health = 'degraded', failure_count = ?, cooldown_until = ?, last_error = ?, updated_at = ?
    WHERE company_id = ? AND id = ?`)
    .run(count, cooldown, error.slice(0, 500), Date.now(), bot.companyId, bot.id)
}

function markCallSuccess(db: Db, bot: RemoteBotConfig): void {
  db.prepare(`UPDATE remote_bots SET health = 'healthy', failure_count = 0, cooldown_until = NULL, last_error = '', updated_at = ?
    WHERE company_id = ? AND id = ?`)
    .run(Date.now(), bot.companyId, bot.id)
}

export interface ExecuteRemoteBotInput {
  readonly db: Db
  readonly dbPath: string
  readonly actor: RemoteBotActor
  readonly functionName: string
  readonly args: Record<string, unknown>
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly channel?: string | null
}

/** 从聊天工具循环调用远程 Bot；返回文本直接作为工具结果进入模型上下文。 */
export async function executeRemoteBotForActor(input: ExecuteRemoteBotInput): Promise<string> {
  const entry = resolveRemoteBotForActor(input.db, input.actor, input.functionName)
  if (!entry) throw new EabError(EC.NOT_FOUND, `远程 Bot 未对当前员工或公司开放: ${input.functionName}`)
  const { bot, toolId } = entry
  if (!input.actor.subject.scopes.has(SC.AGENT_TOOL_INVOKE)) {
    throw EabError.scopeDenied('当前身份没有调用远程专家的权限', '需要 AGENT_TOOL_INVOKE 权限')
  }

  const message = String(input.args.message ?? '').trim()
  if (!message) throw new EabError(EC.VALIDATION, '调用远程专家需要提供问题或任务描述')

  const startedAt = Date.now()
  const headers = authHeaders(bot, input.dbPath)
  const body = buildBotRequestBody(bot.requestTemplate, message)

  let payload: unknown
  try {
    payload = await callRemoteBot({
      endpoint: bot.endpoint,
      headers,
      body,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    })
  } catch (error) {
    const messageText = error instanceof EabError ? error.message : (error instanceof Error ? error.message : String(error))
    markCallFailure(input.db, bot, messageText)
    appendAudit(input.db, {
      companyId: bot.companyId,
      actorUserId: input.actor.subject.userId,
      action: 'remote_bot.call',
      resourceType: 'remote_bot',
      resourceId: toolId,
      result: 'failure',
      detail: {
        bot: bot.name,
        durationMs: Date.now() - startedAt,
        error: messageText.slice(0, 300),
      },
      channel: input.channel ?? 'chat',
    })
    throw error
  }

  const text = extractBotText(payload, bot.responsePath)
  markCallSuccess(input.db, bot)
  appendAudit(input.db, {
    companyId: bot.companyId,
    actorUserId: input.actor.subject.userId,
    action: 'remote_bot.call',
    resourceType: 'remote_bot',
    resourceId: toolId,
    result: 'success',
    detail: { bot: bot.name, durationMs: Date.now() - startedAt },
    channel: input.channel ?? 'chat',
  })
  return text
}
