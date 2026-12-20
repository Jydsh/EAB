/**
 * 市场搜索代理路由。
 *
 * 服务端代理查询现成外部 registry，三端不直连外部源；安装 / 卸载仍打既有接口。
 * - `/api/my/market`：员工个人工作台，个人安装态只对本人可见。
 * - `/api/console/market`：管理侧，公司级安装 / 审批使用。
 *
 * 外部条目只负责"找到"，能否安装由基座契约把关：插件装前强制清单校验，连接器接入走既有配置。
 * 无外网 / registry 超时 / 坏数据时对应来源返回空，不编造条目，不影响已安装内容。
 */
import type { FastifyInstance } from 'fastify'
import { SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { buildConnectorCatalog } from '../connector/connector-catalog.js'
import { loadPersonalPluginsForUser, loadPlugins } from '../plugin/plugins.js'
import { loadCompanySkills, loadPersonalSkills } from '../skill/skills.js'
import { githubPluginAdapter, githubSkillAdapter } from './github-adapter.js'
import { mcpRegistryAdapter } from './mcp-adapter.js'
import { npmPluginAdapter, npmSkillAdapter } from './npm-adapter.js'
import type { MarketAdapter, MarketItem, MarketKind } from './types.js'

const ADAPTERS: ReadonlyArray<MarketAdapter> = [
  npmPluginAdapter,
  githubPluginAdapter,
  npmSkillAdapter,
  githubSkillAdapter,
  mcpRegistryAdapter,
]

function adaptersFor(kind: MarketKind, source?: string): MarketAdapter[] {
  return ADAPTERS.filter((adapter) => adapter.kinds.includes(kind) && (!source || adapter.source === source))
}

/** 个人侧已安装标识集合：插件 / 技能按本人记录，连接器按当前可见目录。 */
function installedSetForMy(deps: ServerDeps, req: Parameters<typeof resolveActor>[2]): Set<string> {
  const actor = resolveActor(deps.db, deps.config, req)
  const { companyId, userId } = actor.subject
  const pluginIds = new Set(loadPersonalPluginsForUser(deps.db, companyId, userId).map((item) => item.id))
  const skillIds = new Set(loadPersonalSkills(deps.db, companyId, userId).map((item) => item.id))
  const connectorIds = new Set(buildConnectorCatalog(deps.db, deps.config.dbPath, actor).map((item) => item.id))
  return new Set([...pluginIds, ...skillIds, ...connectorIds])
}

/** 管理侧公司级已安装标识集合。 */
function installedSetForConsole(deps: ServerDeps, req: Parameters<typeof resolveActor>[2]): Set<string> {
  const actor = resolveActor(deps.db, deps.config, req)
  const { companyId } = actor.subject
  const pluginIds = new Set(loadPlugins(deps.db, companyId).map((item) => item.id))
  const skillIds = new Set(loadCompanySkills(deps.db, companyId).map((item) => item.id))
  const connectorIds = new Set(buildConnectorCatalog(deps.db, deps.config.dbPath, actor).map((item) => item.id))
  return new Set([...pluginIds, ...skillIds, ...connectorIds])
}

function requireMarketScope(kind: MarketKind, subject: ReturnType<typeof resolveActor>['subject']): void {
  if (kind === 'plugin') requireScope(subject, SC.PLUGIN_LIST)
  else if (kind === 'skill') requireScope(subject, SC.SKILL_LIST)
  // 连接器复用 /api/connectors 口径：登录可见，不强制独立 LIST scope。
}

interface MarketQuery {
  readonly kind?: string
  readonly q?: string
  readonly source?: string
}

function normalizeKind(raw: string | undefined): MarketKind {
  if (raw === 'plugin' || raw === 'skill' || raw === 'connector') return raw
  return 'plugin'
}

export function registerMarketplaceRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/my/market', async (req) => {
    const query = (req.query ?? {}) as MarketQuery
    const kind = normalizeKind(query.kind)
    const actor = resolveActor(deps.db, deps.config, req)
    requireMarketScope(kind, actor.subject)

    const installed = installedSetForMy(deps, req)
    const items = await searchAll(adaptersFor(kind, query.source), query.q ?? '', installed)
    return ok({ items })
  })

  app.get('/api/console/market', async (req) => {
    const query = (req.query ?? {}) as MarketQuery
    const kind = normalizeKind(query.kind)
    const actor = resolveActor(deps.db, deps.config, req)
    requireMarketScope(kind, actor.subject)

    const installed = installedSetForConsole(deps, req)
    const items = await searchAll(adaptersFor(kind, query.source), query.q ?? '', installed)
    return ok({ items })
  })
}

async function searchAll(adapters: MarketAdapter[], q: string, installed: Set<string>): Promise<MarketItem[]> {
  const settled = await Promise.allSettled(adapters.map((adapter) => adapter.search({ q })))
  const items: MarketItem[] = []
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue
    for (const item of result.value) {
      items.push({ ...item, installed: installed.has(item.id) })
    }
  }
  return items
}
