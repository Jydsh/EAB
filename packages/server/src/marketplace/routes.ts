/**
 * 市场搜索代理路由。
 *
 * 服务端代理查询现成外部 registry，三端不直连外部源；安装 / 卸载仍打既有接口。
 * - `/api/my/market`：员工个人工作台，个人安装态只对本人可见。
 * - `/api/console/market`：管理侧，公司级安装 / 审批使用。
 *
 * 外部条目只负责"找到"，能否安装由基座契约把关：插件装前强制清单校验，连接器接入走既有配置。
 * 结果按 (类别, 来源, 关键词) 走缓存与快照兜底（见 cache.ts）：外部源限流、断网或内网部署时
 * 回退最近一次成功结果并标 stale，绝不编造条目；安装态每次读取时按当前主体叠加，不进缓存。
 */
import type { FastifyInstance } from 'fastify'
import type { Db } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { buildConnectorCatalog } from '../connector/connector-catalog.js'
import { loadPersonalPluginsForUser, loadPlugins } from '../plugin/plugins.js'
import { loadCompanySkills, loadPersonalSkills } from '../skill/skills.js'
import { searchWithCache, type MarketSearchMeta } from './cache.js'
import { githubPluginAdapter, githubSkillAdapter } from './github-adapter.js'
import { mcpRegistryAdapter } from './mcp-adapter.js'
import { communityMcpAdapter } from './community-mcp-adapter.js'
import { npmPluginAdapter, npmSkillAdapter } from './npm-adapter.js'
import { listExpertMarketItems } from './expert-projection.js'
import { expertCatalogAdapter, catalogPromptHash, loadCatalogEntries } from './expert-catalog.js'
import {
  listCompanyTemplateKeys,
  listPersonalTemplateKeys,
  readTemplateCatalogProvenance,
} from '../agent/agent-capability-registry.js'
import type { MarketAdapter, MarketItem, MarketKind } from './types.js'

const ADAPTERS: ReadonlyArray<MarketAdapter> = [
  npmPluginAdapter,
  githubPluginAdapter,
  npmSkillAdapter,
  githubSkillAdapter,
  mcpRegistryAdapter,
  communityMcpAdapter,
  expertCatalogAdapter,
]

function adaptersFor(kind: MarketKind, source?: string): MarketAdapter[] {
  return ADAPTERS.filter((adapter) => adapter.kinds.includes(kind) && (!source || adapter.source === source))
}

/** 从复合 sourceRef 解析外部源原始标识：npm 包名、GitHub owner/repo；解析不了返回空串。 */
export function externalSourceKey(source: string | null | undefined, sourceRef: string | null | undefined): string {
  if (!sourceRef) return ''
  const protoIdx = sourceRef.indexOf(':')
  if (protoIdx < 0) return ''
  const proto = sourceRef.slice(0, protoIdx)
  const body = sourceRef.slice(protoIdx + 1)
  if (source === 'npm' || proto === 'npm') {
    // scoped 包名以 @ 开头，版本 @ 位于最后一个 @；查询串用 ? 分隔。
    const qIdx = body.indexOf('?')
    const beforeQ = qIdx >= 0 ? body.slice(0, qIdx) : body
    const atIdx = beforeQ.lastIndexOf('@')
    return (atIdx >= 0 ? beforeQ.slice(0, atIdx) : beforeQ).trim()
  }
  if (source === 'git' || source === 'github' || proto === 'github') {
    const stop = body.search(/[#?]/)
    return (stop >= 0 ? body.slice(0, stop) : body).trim()
  }
  return ''
}

/** 收集一条已安装记录在市场条目上可能命中的全部匹配键。 */
export function collectInstallKeys(
  keys: Set<string>,
  entry: { id: string; source?: string | null; sourceRef?: string | null },
  name?: string,
): void {
  keys.add(entry.id)
  const ext = externalSourceKey(entry.source, entry.sourceRef)
  if (ext) keys.add(ext)
  if (name) keys.add(name)
}

/** 个人侧已安装标识集合：插件 / 技能按本人记录，连接器按当前可见目录。 */
function installedSetForMy(deps: ServerDeps, req: Parameters<typeof resolveActor>[2]): Set<string> {
  const actor = resolveActor(deps.db, deps.config, req)
  const { companyId, userId } = actor.subject
  const keys = new Set<string>()
  for (const item of loadPersonalPluginsForUser(deps.db, companyId, userId)) {
    collectInstallKeys(keys, { id: item.id, source: item.install?.source, sourceRef: item.install?.sourceRef })
  }
  for (const item of loadPersonalSkills(deps.db, companyId, userId)) {
    collectInstallKeys(keys, item)
  }
  for (const item of buildConnectorCatalog(deps.db, deps.config.dbPath, actor)) {
    collectInstallKeys(keys, item, item.name)
  }
  return keys
}

/** 管理侧公司级已安装标识集合。 */
function installedSetForConsole(deps: ServerDeps, req: Parameters<typeof resolveActor>[2]): Set<string> {
  const actor = resolveActor(deps.db, deps.config, req)
  const { companyId } = actor.subject
  const keys = new Set<string>()
  for (const item of loadPlugins(deps.db, companyId)) {
    collectInstallKeys(keys, { id: item.id, source: item.install?.source, sourceRef: item.install?.sourceRef })
  }
  for (const item of loadCompanySkills(deps.db, companyId)) {
    collectInstallKeys(keys, item)
  }
  for (const item of buildConnectorCatalog(deps.db, deps.config.dbPath, actor)) {
    collectInstallKeys(keys, item, item.name)
  }
  return keys
}

function requireMarketScope(kind: MarketKind, subject: ReturnType<typeof resolveActor>['subject']): void {
  if (kind === 'plugin') requireScope(subject, SC.PLUGIN_LIST)
  else if (kind === 'skill') requireScope(subject, SC.SKILL_LIST)
  // 连接器、专家复用登录可见口径，不强制独立 LIST scope。
}

/** 专家"已采用"标识：已落地模板的 templateKey；员工视角并上本人个人级模板。 */
function expertInstalledKeys(deps: ServerDeps, companyId: string, userId?: string): Set<string> {
  const keys = new Set<string>(listCompanyTemplateKeys(deps.db, companyId))
  if (userId) for (const key of listPersonalTemplateKeys(deps.db, companyId, userId)) keys.add(key)
  return keys
}

/**
 * 已采用的索引候选标出"远端已更新"：拿卡上记的提示词指纹和索引当前指纹比。
 * 索引取用的是进程内缓存（市场刚搜过就是热的），失败时只是不标更新，不影响列表。
 */
async function withCatalogUpdates(
  deps: ServerDeps,
  companyId: string,
  items: MarketItem[],
  ownerUserId?: string,
): Promise<MarketItem[]> {
  const targets = items.filter((item) => item.source === 'expert-catalog' && item.installed)
  if (!targets.length) return items
  let hashById: Map<string, string>
  try {
    const entries = await loadCatalogEntries()
    hashById = new Map(entries.map((entry) => [entry.id, catalogPromptHash(entry.prompt)]))
  } catch {
    return items
  }
  const stale = new Set<string>()
  for (const item of targets) {
    const provenance = readTemplateCatalogProvenance(deps.db, companyId, ownerUserId ?? null, item.sourceRef)
    if (!provenance) continue
    const current = hashById.get(item.id)
    if (current && current !== provenance.promptHash) stale.add(item.id)
  }
  if (!stale.size) return items
  return items.map((item) => (stale.has(item.id) ? { ...item, updateAvailable: true } : item))
}

/** 专家目录 = 内部投影 + 外部提示词索引候选；外部索引不可用只回内部投影，不拖垮整页。 */
async function expertMarketResult(
  deps: ServerDeps,
  companyId: string,
  q: string,
  source: string | undefined,
  installed: Set<string>,
  opts: { ownerUserId?: string; limit?: number; offset?: number },
): Promise<{ items: MarketItem[]; meta: MarketSearchMeta }> {
  // 内部投影本来就少，只在第一页出现；外部候选按 offset / limit 真分页。
  const offset = Math.max(0, Math.floor(opts.offset ?? 0))
  const items = offset === 0 ? listExpertMarketItems(deps.db, companyId, q, opts) : []
  try {
    const external = await searchAll(
      deps.db,
      adaptersFor('expert', source),
      'expert',
      source,
      q,
      installed,
      { limit: opts.limit, offset },
    )
    const merged = await withCatalogUpdates(deps, companyId, [...items, ...external.items], opts.ownerUserId)
    const meta = await withExpertTotals(adaptersFor('expert', source), q, external.meta, {
      offset,
      externalCount: external.items.length,
      internalCount: items.length,
    })
    return { items: merged, meta }
  } catch {
    // 首次失败连快照都没有：如实只回内部条目（外部候选不可见），不编造。
    return { items, meta: { fetchedAt: Date.now(), cached: false, stale: false } }
  }
}

/**
 * 补 `total` / `hasMore`：总数来自适配器 count（专家索引是本地列表，取总数不额外打网络），
 * 取不到 total 时这两个字段不出现，前端就不显示"加载更多"，也不编造条数。
 */
async function withExpertTotals(
  adapters: MarketAdapter[],
  q: string,
  meta: MarketSearchMeta,
  page: { offset: number; externalCount: number; internalCount: number },
): Promise<MarketSearchMeta> {
  const counter = adapters.find((adapter) => typeof adapter.count === 'function')
  if (!counter?.count) return meta
  try {
    const externalTotal = await counter.count({ q })
    return {
      ...meta,
      total: page.internalCount + externalTotal,
      hasMore: page.offset + page.externalCount < externalTotal,
    }
  } catch {
    return meta
  }
}

interface MarketQuery {
  readonly kind?: string
  readonly q?: string
  readonly source?: string
  readonly limit?: string
  readonly offset?: string
}

/** 专家市场每页条数：默认 60，最大 200（索引几千条，一次全发没有意义）。 */
const EXPERT_PAGE_DEFAULT = 60
const EXPERT_PAGE_MAX = 200

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw ?? '')
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

function pageOf(query: MarketQuery): { limit: number; offset: number } {
  return {
    limit: clampInt(query.limit, EXPERT_PAGE_DEFAULT, 1, EXPERT_PAGE_MAX),
    offset: clampInt(query.offset, 0, 0, 100_000),
  }
}

function normalizeKind(raw: string | undefined): MarketKind {
  if (raw === 'plugin' || raw === 'skill' || raw === 'connector' || raw === 'expert') return raw
  return 'plugin'
}

export function registerMarketplaceRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/my/market', async (req) => {
    const query = (req.query ?? {}) as MarketQuery
    const kind = normalizeKind(query.kind)
    const actor = resolveActor(deps.db, deps.config, req)
    requireMarketScope(kind, actor.subject)

    const q = query.q ?? ''
    if (kind === 'expert') {
      // 员工视角：公司级 + 本人个人级模板，模板全部带出以便自助采用；
      // 个人级仅本人，公司级已采用条目对全员可见，个人不能解除公司级。
      return ok(
        await expertMarketResult(
          deps,
          actor.subject.companyId,
          q,
          query.source,
          expertInstalledKeys(deps, actor.subject.companyId, actor.subject.userId),
          { ownerUserId: actor.subject.userId, ...pageOf(query) },
        ),
      )
    }
    const installed = installedSetForMy(deps, req)
    const result = await searchAll(deps.db, adaptersFor(kind, query.source), kind, query.source, q, installed)
    return ok(result)
  })

  app.get('/api/console/market', async (req) => {
    const query = (req.query ?? {}) as MarketQuery
    const kind = normalizeKind(query.kind)
    const actor = resolveActor(deps.db, deps.config, req)
    requireMarketScope(kind, actor.subject)

    const q = query.q ?? ''
    if (kind === 'expert') {
      return ok(
        await expertMarketResult(
          deps,
          actor.subject.companyId,
          q,
          query.source,
          expertInstalledKeys(deps, actor.subject.companyId),
          { ...pageOf(query) },
        ),
      )
    }
    const installed = installedSetForConsole(deps, req)
    const result = await searchAll(deps.db, adaptersFor(kind, query.source), kind, query.source, q, installed)
    return ok(result)
  })
}

/** 市场条目与本地已安装记录的多键命中：id / sourceRef / name 任一命中即视为已安装。 */
export function isInstalled(installed: Set<string>, item: Pick<MarketItem, 'id' | 'sourceRef' | 'name'>): boolean {
  return installed.has(item.id) || installed.has(item.sourceRef) || installed.has(item.name)
}

async function searchAll(
  db: Db,
  adapters: MarketAdapter[],
  kind: MarketKind,
  source: string | undefined,
  q: string,
  installed: Set<string>,
  page: { limit?: number; offset?: number } = {},
): Promise<{ items: MarketItem[]; meta: MarketSearchMeta }> {
  const plan = { kind, source: (source ?? '').trim(), query: q, limit: page.limit, offset: page.offset }
  if (!adapters.length) {
    // 没有可用来源（类别不支持或来源名写错）：如实返回空，不落缓存也不写空快照。
    return { items: [], meta: { fetchedAt: Date.now(), cached: false, stale: false } }
  }

  const outcome = await searchWithCache(db, plan, async () => {
    const settled = await Promise.allSettled(
      adapters.map((adapter) => adapter.search({ q, limit: page.limit, offset: page.offset })),
    )
    // 全挂才算"取不到"：抛给缓存层回退快照；只要有一个来源成交，就按真实结果返回。
    if (settled.every((result) => result.status === 'rejected')) throw new Error('外部市场来源全部失败')
    const merged: MarketItem[] = []
    const seen = new Set<string>()
    for (const result of settled) {
      if (result.status !== 'fulfilled') continue
      for (const item of result.value) {
        // 跨来源按稳定标识去重（同名 npm 包 / GitHub 仓库 / MCP server），保留先到来源。
        if (seen.has(item.id)) continue
        seen.add(item.id)
        merged.push(item)
      }
    }
    // 聚合后按来源侧排序权重统一降序；无权重的保持源侧顺序。
    merged.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    return merged
  })

  return {
    // 安装态随主体变化，必须在缓存之外叠加，否则 A 的已装状态会写给 B。
    items: outcome.items.map((item) => ({ ...item, installed: isInstalled(installed, item) })),
    meta: outcome.meta,
  }
}
