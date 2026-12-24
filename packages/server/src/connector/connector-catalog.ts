/**
 * 连接器目录聚合器。
 *
 * 从 MCP / 远程 Bot / REST 适配器 / IM 渠道 / OAuth 账号型登记记录 / 内置知识上下文读取条目，投影成统一 ConnectorView；
 *
 * 权限口径：沿用各来源注册表的角色白名单与 scope 过滤，目录层不做二次放开。
 */
import { loadKbCollectionAcls, type Db } from '@eab/storage'
import { resolveVisibleCollections, SC, type Subject } from '@eab/domain'
import { secretConfigured } from '../auth/secrets.js'
import { buildMcpCatalog, type McpActor } from '../mcp/mcp-registry.js'
import { buildRemoteBotCatalog, type RemoteBotActor } from '../remote/remote-bots.js'
import { buildRestCatalog, type RestActor } from './rest-adapter.js'
import { listConnectionsByUser, type ConnectionRecord } from './connections.js'
import {
  healthOf,
  type ConnectorAccountView,
  type ConnectorHealth,
  type ConnectorTool,
  type ConnectorType,
  type ConnectorView,
} from './connector-types.js'

export interface ConnectorActor {
  readonly subject: {
    readonly companyId: string
    readonly userId: string
    readonly scopes: ReadonlySet<string>
    readonly roles?: readonly string[]
  }
}

/** 纳入连接器目录的 IM 渠道；qq 仅桌面会话渠道，不进目录。 */
const IM_PROVIDERS = ['dingtalk', 'feishu', 'wecom'] as const

const IM_PROVIDER_LABEL: Record<string, string> = {
  dingtalk: '钉钉',
  feishu: '飞书',
  wecom: '企业微信',
}

const IM_PROVIDER_DESC: Record<string, string> = {
  dingtalk: '连接钉钉中的工作信息与服务',
  feishu: '连接飞书中的工作信息与服务',
  wecom: '连接企业微信中的工作信息与服务',
}

interface ImChannelRow {
  id: string
  provider: string
  status: string
  enabled: number
  secret_ref: string | null
  sync_mode: string | null
  tenant_name: string | null
}

interface OAuthConnectorRow {
  id: string
  name: string
  description: string
  category: string
  icon: string
  secret_ref: string | null
  config_json: string | null
  enabled: number
  health: string
}

interface OAuthConfigView {
  provider: string
  description: string
  category: string
  icon: string
}

function parseOAuthConfig(raw: string | null): OAuthConfigView {
  const fallback: OAuthConfigView = { provider: '', description: '', category: '', icon: '' }
  if (!raw) return fallback
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fallback
  }
  const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  return {
    provider: typeof record.provider === 'string' ? record.provider.trim() : '',
    description: typeof record.description === 'string' ? record.description.trim() : '',
    category: typeof record.category === 'string' ? record.category.trim() : '',
    icon: typeof record.icon === 'string' ? record.icon.trim() : '',
  }
}

function toImViews(db: Db, dbPath: string, actor?: ConnectorActor): ConnectorView[] {
  const companyId = actor?.subject.companyId ?? ''
  const rows = db
    .prepare(
      `SELECT id, provider, status, enabled, secret_ref, sync_mode, tenant_name
         FROM channel_configs WHERE company_id = ?`,
    )
    .all(companyId) as unknown as ImChannelRow[]
  return rows
    .filter((row) => (IM_PROVIDERS as readonly string[]).includes(row.provider))
    .map((row) => {
      const bound = row.status === 'bound'
      const enabled = Number(row.enabled) === 1
      return {
        id: `im:${row.provider}`,
        type: 'im' as ConnectorType,
        name: IM_PROVIDER_LABEL[row.provider] ?? row.provider,
        description: IM_PROVIDER_DESC[row.provider] ?? '',
        category: '沟通协作',
        icon: '',
        transport: row.sync_mode || row.provider,
        health: healthOf(bound && enabled ? 'healthy' : 'degraded'),
        connected: bound,
        installed: enabled,
        sourceRef: row.id,
        secretConfigured: secretConfigured(dbPath, row.secret_ref),
        connectionId: null,
        accounts: [],
        tools: [],
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

function toMcpViews(db: Db, dbPath: string, actor?: ConnectorActor): ConnectorView[] {
  const companyId = actor?.subject.companyId ?? ''
  const entries = buildMcpCatalog(db, companyId, actor as McpActor | undefined)
  const byServer = new Map<string, ConnectorView>()
  for (const entry of entries) {
    const existing = byServer.get(entry.server.id)
    const tool: ConnectorTool = {
      toolId: entry.toolId,
      name: entry.tool.name,
      description: entry.tool.description,
    }
    if (existing) {
      byServer.set(entry.server.id, { ...existing, tools: [...existing.tools, tool] })
      continue
    }
    byServer.set(entry.server.id, {
      id: entry.server.id,
      type: 'mcp' as ConnectorType,
      name: entry.server.name,
      description: '',
      category: '',
      icon: '',
      transport: entry.server.transport,
      health: healthOf(entry.server.health),
      connected: entry.server.enabled,
      installed: entry.server.enabled,
      sourceRef: entry.server.id,
      secretConfigured: secretConfigured(dbPath, entry.server.secretRef),
      connectionId: null,
      accounts: [],
      tools: [tool],
      personal: entry.server.ownerUserId !== null,
    })
  }
  return [...byServer.values()]
}

function toBotViews(db: Db, dbPath: string, actor?: ConnectorActor): ConnectorView[] {
  const companyId = actor?.subject.companyId ?? ''
  const entries = buildRemoteBotCatalog(db, companyId, actor as RemoteBotActor | undefined)
  return entries.map((entry) => ({
    id: entry.bot.id,
    type: 'bot' as ConnectorType,
    name: entry.bot.name,
    description: entry.bot.description,
    category: '',
    icon: '',
    transport: 'http-bot',
    health: healthOf(entry.bot.health),
    connected: entry.bot.enabled,
    installed: entry.bot.enabled,
    sourceRef: entry.bot.id,
    secretConfigured: secretConfigured(dbPath, entry.bot.secretRef),
    connectionId: null,
    accounts: [],
    tools: [
      {
        toolId: entry.toolId,
        name: entry.bot.name,
        description: entry.bot.description || '远程专家问答',
      },
    ],
  }))
}

function toRestViews(db: Db, dbPath: string, actor?: ConnectorActor): ConnectorView[] {
  const companyId = actor?.subject.companyId ?? ''
  const entries = buildRestCatalog(db, companyId, actor as RestActor | undefined)
  const byConnector = new Map<string, ConnectorView>()
  for (const entry of entries) {
    const existing = byConnector.get(entry.connector.id)
    const tool: ConnectorTool = {
      toolId: entry.toolId,
      name: entry.action.name,
      description: entry.action.description,
    }
    if (existing) {
      byConnector.set(entry.connector.id, { ...existing, tools: [...existing.tools, tool] })
      continue
    }
    byConnector.set(entry.connector.id, {
      id: entry.connector.id,
      type: 'rest' as ConnectorType,
      name: entry.connector.name,
      description: entry.connector.description,
      category: entry.connector.category,
      icon: '',
      transport: 'http-rest',
      health: healthOf(entry.connector.health),
      connected: entry.connector.enabled,
      installed: entry.connector.enabled,
      sourceRef: entry.connector.id,
      secretConfigured: secretConfigured(dbPath, entry.connector.secretRef),
      connectionId: null,
      accounts: [],
      tools: [tool],
    })
  }
  return [...byConnector.values()]
}

/**
 * 按当前员工的个人连接记录推导 OAuth 视图健康态。
 * - active 且无未决失败：healthy；active 但仍带连续失败计数：degraded；
 * - expired：degraded；revoked 或无记录：回退主行登记健康态。
 */
function oauthConnectionHealth(
  conn: ConnectionRecord | undefined,
  fallback: ConnectorHealth,
): ConnectorHealth {
  if (!conn) return fallback
  if (conn.status === 'active') return conn.failureCount > 0 ? 'degraded' : 'healthy'
  if (conn.status === 'expired') return 'degraded'
  return fallback
}

/** 同提供方下绑定的全部非解绑账号；active 在前，其余按最近更新倒序。 */
function oauthAccounts(connections: ConnectionRecord[], provider: string, fallback: ConnectorHealth): ConnectorAccountView[] {
  return connections
    .filter((conn) => conn.provider === provider && conn.status !== 'revoked')
    .sort((a, b) => {
      const rank = (conn: ConnectionRecord) => (conn.status === 'active' ? 0 : 1)
      const diff = rank(a) - rank(b)
      return diff !== 0 ? diff : b.updatedAt - a.updatedAt
    })
    .map((conn) => ({
      id: conn.id,
      externalAccountId: conn.externalAccountId,
      externalAccountName: conn.externalAccountName,
      status: conn.status,
      health: oauthConnectionHealth(conn, fallback),
    }))
}

function toOAuthViews(db: Db, dbPath: string, actor?: ConnectorActor): ConnectorView[] {
  const companyId = actor?.subject.companyId ?? ''
  const userId = actor?.subject.userId ?? ''
  let rows: OAuthConnectorRow[] = []
  try {
    rows = db
      .prepare(
        `SELECT id, name, description, category, icon, secret_ref, config_json, enabled, health
           FROM connectors WHERE company_id = ? AND type = 'oauth'`,
      )
      .all(companyId) as unknown as OAuthConnectorRow[]
  } catch {
    return []
  }
  const connections = listConnectionsByUser(db, companyId, userId)
  return rows
    .filter((row) => Number(row.enabled) === 1)
    .map((row) => {
      const config = parseOAuthConfig(row.config_json)
      const provider = config.provider || row.id
      const accounts = oauthAccounts(connections, provider, healthOf(row.health))
      const matched = connections.find((conn) => conn.provider === provider)
      const active = accounts.find((account) => account.status === 'active')
      const connected = Boolean(active)
      return {
        id: row.id,
        type: 'oauth' as ConnectorType,
        name: row.name,
        description: config.description || row.description,
        category: config.category || row.category,
        icon: config.icon || row.icon,
        transport: 'oauth',
        health: oauthConnectionHealth(matched, healthOf(row.health)),
        connected,
        installed: true,
        sourceRef: row.id,
        secretConfigured: secretConfigured(dbPath, row.secret_ref),
        connectionId: active?.id ?? null,
        accounts,
        tools: [],
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

interface KbCollectionRow {
  id: string
  name: string
  description: string | null
}

/**
 * 内置知识上下文投影：当前员工可见的 active 知识库集合。
 * 复用库级 ACL 判定；无知识库读取权限、或集合对其不可见则不投影。
 * 内置上下文不做安装包，connected/installed 恒为 true，tools 为空。
 */
function toContextViews(db: Db, actor?: ConnectorActor): ConnectorView[] {
  if (!actor) return []
  const subject = actor.subject as unknown as Subject
  if (!subject.scopes.has(SC.KB_READ)) return []
  const acls = loadKbCollectionAcls(db, subject.companyId)
  const visible = resolveVisibleCollections(subject, acls)
  if (visible.size === 0) return []
  let rows: KbCollectionRow[] = []
  try {
    rows = db
      .prepare(
        `SELECT id, name, description
           FROM kb_collections
          WHERE company_id = ? AND deleted_at IS NULL AND status = 'active'`,
      )
      .all(subject.companyId) as unknown as KbCollectionRow[]
  } catch {
    return []
  }
  return rows
    .filter((row) => visible.has(row.id))
    .map((row) => ({
      id: `context:${row.id}`,
      type: 'context' as ConnectorType,
      name: row.name,
      description: row.description || '企业知识上下文',
      category: '知识上下文',
      icon: '',
      transport: 'kb',
      health: healthOf('healthy'),
      connected: true,
      installed: true,
      sourceRef: row.id,
      secretConfigured: false,
      connectionId: null,
      accounts: [],
      tools: [],
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

interface OrgCountRow {
  n: number
}

/** 统计公司内未软删的部门/成员数；表名固定为组织域常量，不接受外部输入。 */
function countOrgRows(db: Db, companyId: string, table: 'departments' | 'users'): number {
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE company_id = ? AND deleted_at IS NULL`)
      .get(companyId) as unknown as OrgCountRow
    return Number(row.n)
  } catch {
    return 0
  }
}

/**
 * 内置组织上下文投影：当前员工可见的部门架构与成员目录两条聚合条目。
 * 复用组织域读取 scope：缺 ORG_DEPT_READ 不投影部门，缺 ORG_MEMBER_READ 不投影成员；
 * 目录只代表这一类内置上下文已接入，部门/成员明细仍走 /api/org/tree、/api/org/members。
 * 内置上下文不做安装包，connected/installed 恒为 true，tools 为空。
 */
function toOrgViews(db: Db, actor?: ConnectorActor): ConnectorView[] {
  if (!actor) return []
  const subject = actor.subject as unknown as Subject
  const views: ConnectorView[] = []

  if (subject.scopes.has(SC.ORG_DEPT_READ)) {
    const deptCount = countOrgRows(db, subject.companyId, 'departments')
    if (deptCount > 0) {
      views.push({
        id: 'context:org-depts',
        type: 'context' as ConnectorType,
        name: '部门架构',
        description: `${deptCount} 个部门`,
        category: '组织架构',
        icon: '',
        transport: 'org-dept',
        health: healthOf('healthy'),
        connected: true,
        installed: true,
        sourceRef: 'org-depts',
        secretConfigured: false,
        connectionId: null,
        accounts: [],
        tools: [],
      })
    }
  }

  if (subject.scopes.has(SC.ORG_MEMBER_READ)) {
    const memberCount = countOrgRows(db, subject.companyId, 'users')
    if (memberCount > 0) {
      views.push({
        id: 'context:org-members',
        type: 'context' as ConnectorType,
        name: '成员目录',
        description: `${memberCount} 名成员`,
        category: '组织架构',
        icon: '',
        transport: 'org-member',
        health: healthOf('healthy'),
        connected: true,
        installed: true,
        sourceRef: 'org-members',
        secretConfigured: false,
        connectionId: null,
        accounts: [],
        tools: [],
      })
    }
  }

  return views
}

/**
 * 构造当前员工可见的连接器目录。
 * 顺序：MCP → 远程 Bot → REST → IM 渠道 → OAuth 账号型 → 内置知识上下文；同来源内按名称排序保持稳定。
 */
export function buildConnectorCatalog(
  db: Db,
  dbPath: string,
  actor?: ConnectorActor,
): ConnectorView[] {
  const mcp = toMcpViews(db, dbPath, actor).sort((a, b) => a.name.localeCompare(b.name))
  const bots = toBotViews(db, dbPath, actor).sort((a, b) => a.name.localeCompare(b.name))
  const rest = toRestViews(db, dbPath, actor).sort((a, b) => a.name.localeCompare(b.name))
  const im = toImViews(db, dbPath, actor)
  const oauth = toOAuthViews(db, dbPath, actor)
  const context = [...toContextViews(db, actor), ...toOrgViews(db, actor)]
  return [...mcp, ...bots, ...rest, ...im, ...oauth, ...context]
}
