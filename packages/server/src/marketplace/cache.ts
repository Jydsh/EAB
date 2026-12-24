/**
 * 市场搜索缓存与快照兜底。
 *
 * 合同（对应总体架构方案 §9.13 市场章节）：
 * - identity：`(kind, source, 关键词)` 归一后为一个键；关键词去首尾空白并转小写，未指定来源记为 `*`。
 * - representation：内存只存聚合后的 MarketItem 列表与 fetchedAt；不存 installed——安装态随主体变化，
 *   由路由在返回前按当前主体叠加，所以同一份缓存 / 快照不会被某个人的已装状态污染。
 * - freshness：一次成功聚合后 TTL 内直接复用，TTL 由 `EAB_MARKET_CACHE_TTL_SEC` 覆盖（0 表示不缓存）。
 * - read：命中返回 cached=true / stale=false；回退快照返回 cached=true / stale=true 并带快照时间。
 * - change：外部列表只在本模块写入；本地安装、卸载不改外部列表（架构上本来也不该改）。
 * - failure：全部来源失败时不写空结果（不把"取不到"落成"没有"），改为短冷却
 *   `EAB_MARKET_RETRY_COOLDOWN_SEC`，冷却期内回退最近快照；没有快照就返回空且 stale=false，不编造条目。
 * - coordination：同键并发只发起一次外部请求（单飞），后来者共享同一次结果。
 */
import type { Db } from '@eab/storage'
import type { MarketItem, MarketKind } from './types.js'

export interface MarketSearchMeta {
  /** 结果时间（毫秒）：实时抓取为本轮时间，命中缓存为写入时间，回退快照为快照时间。 */
  readonly fetchedAt: number
  /** 本轮是否没有实时打外部源（命中进程缓存、冷却期或快照）。 */
  readonly cached: boolean
  /** 结果是否来自最近快照（外部来源本轮全部失败）。 */
  readonly stale: boolean
  /** 命中总数：只有能给出总数的来源（专家索引 + 内部投影）才有，前端据此显示"共 N 条"。 */
  readonly total?: number
  /** 是否还有下一页：同样只在能给总数时出现。 */
  readonly hasMore?: boolean
}

export interface MarketSearchOutcome {
  readonly items: readonly MarketItem[]
  readonly meta: MarketSearchMeta
}

export interface MarketSearchPlan {
  readonly kind: MarketKind
  /** 指定来源；缺省为空串，表示该类别下全部来源。 */
  readonly source: string
  readonly query: string
  /** 分页参数进缓存键：不同页是不同的结果集，不能互相顶掉。 */
  readonly limit?: number
  readonly offset?: number
}

interface CacheEntry {
  readonly items: readonly MarketItem[]
  readonly fetchedAt: number
}

interface SnapshotRow {
  items_json: string
  fetched_at: number
}

const DEFAULT_TTL_SECONDS = 600
const DEFAULT_COOLDOWN_SECONDS = 60
/** 内存缓存条目上限：关键词是用户自由输入，必须有界，超出按写入顺序淘汰最早的。 */
const MAX_ENTRIES = 200

const entries = new Map<string, CacheEntry>()
const coolingUntil = new Map<string, number>()
const inflight = new Map<string, Promise<MarketSearchOutcome>>()

function envSeconds(name: string, fallbackSeconds: number): number {
  const raw = (process.env[name] ?? '').trim()
  const parsed = raw ? Number(raw) : Number.NaN
  const seconds = Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackSeconds
  return Math.round(seconds * 1000)
}

/** 归一后的缓存键；对外可见用于排查与手动清理。分页参数一并进键，页码不同即不同结果集。 */
export function marketCacheKey(
  kind: MarketKind,
  source: string | undefined,
  query: string,
  limit?: number,
  offset?: number,
): string {
  const normalizedSource = (source ?? '').trim() || '*'
  const base = `${kind}|${normalizedSource}|${query.trim().toLowerCase()}`
  if (limit === undefined && offset === undefined) return base
  return `${base}|l${limit ?? 0}|o${offset ?? 0}`
}

function readFresh(key: string, now: number): CacheEntry | null {
  const entry = entries.get(key)
  if (!entry) return null
  const ttl = envSeconds('EAB_MARKET_CACHE_TTL_SEC', DEFAULT_TTL_SECONDS)
  if (ttl <= 0 || now - entry.fetchedAt >= ttl) {
    entries.delete(key)
    return null
  }
  return entry
}

function writeCache(key: string, entry: CacheEntry): void {
  entries.delete(key)
  entries.set(key, entry)
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next()
    if (oldest.done) break
    entries.delete(oldest.value)
  }
}

function readSnapshot(db: Db, key: string): CacheEntry | null {
  try {
    const row = db
      .prepare('SELECT items_json, fetched_at FROM market_snapshots WHERE cache_key = ?')
      .get(key) as SnapshotRow | undefined
    if (!row) return null
    const parsed = JSON.parse(row.items_json) as unknown
    if (!Array.isArray(parsed)) return null
    return { items: parsed as MarketItem[], fetchedAt: Number(row.fetched_at) || 0 }
  } catch {
    // 表缺失（未迁移）或内容损坏都按"没有快照"处理：兜底能力缺失不阻断搜索本身。
    return null
  }
}

function writeSnapshot(db: Db, key: string, plan: MarketSearchPlan, entry: CacheEntry): void {
  try {
    db.prepare(
      `INSERT INTO market_snapshots (cache_key, kind, source, query, items_json, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         kind = excluded.kind,
         source = excluded.source,
         query = excluded.query,
         items_json = excluded.items_json,
         fetched_at = excluded.fetched_at`,
    ).run(key, plan.kind, plan.source, plan.query, JSON.stringify(entry.items), entry.fetchedAt)
  } catch {
    // 快照是兜底能力：写失败不影响本次返回，下次成功抓取时再补写。
  }
}

function snapshotOutcome(db: Db, key: string, now: number): MarketSearchOutcome {
  const snapshot = readSnapshot(db, key)
  if (snapshot) {
    return { items: snapshot.items, meta: { fetchedAt: snapshot.fetchedAt, cached: true, stale: true } }
  }
  return { items: [], meta: { fetchedAt: now, cached: true, stale: false } }
}

async function perform(
  db: Db,
  plan: MarketSearchPlan,
  key: string,
  run: () => Promise<MarketItem[]>,
): Promise<MarketSearchOutcome> {
  const now = Date.now()
  let items: MarketItem[]
  try {
    items = await run()
  } catch {
    const cooldown = envSeconds('EAB_MARKET_RETRY_COOLDOWN_SEC', DEFAULT_COOLDOWN_SECONDS)
    if (cooldown > 0) coolingUntil.set(key, now + cooldown)
    const snapshot = readSnapshot(db, key)
    if (snapshot) {
      return { items: snapshot.items, meta: { fetchedAt: snapshot.fetchedAt, cached: true, stale: true } }
    }
    // 没有任何快照时如实返回空：不编造条目，也不写空结果污染缓存。
    return { items: [], meta: { fetchedAt: now, cached: false, stale: false } }
  }

  coolingUntil.delete(key)
  const entry: CacheEntry = { items, fetchedAt: now }
  writeCache(key, entry)
  writeSnapshot(db, key, plan, entry)
  return { items, meta: { fetchedAt: now, cached: false, stale: false } }
}

/**
 * 取一次市场搜索结果：优先进程缓存，其次打外部源，外部源全挂时回退快照。
 * `run` 负责真正的来源扇出与聚合，全部来源失败时抛错（部分失败仍返回已拿到的那部分）。
 */
export async function searchWithCache(
  db: Db,
  plan: MarketSearchPlan,
  run: () => Promise<MarketItem[]>,
): Promise<MarketSearchOutcome> {
  const key = marketCacheKey(plan.kind, plan.source, plan.query, plan.limit, plan.offset)
  const now = Date.now()

  const fresh = readFresh(key, now)
  if (fresh) return { items: fresh.items, meta: { fetchedAt: fresh.fetchedAt, cached: true, stale: false } }

  const cooling = coolingUntil.get(key) ?? 0
  if (cooling > now) return snapshotOutcome(db, key, now)

  const pending = inflight.get(key)
  if (pending) return pending

  const task = perform(db, plan, key, run)
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

/** 清空进程内缓存与冷却（运维手动刷新用；不清理已落库快照）。 */
export function clearMarketCache(): void {
  entries.clear()
  coolingUntil.clear()
}
