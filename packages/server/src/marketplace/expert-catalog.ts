/**
 * 外部专家索引源：把一个"提示词集合"文件（典型是 awesome-chatgpt-prompts 的 prompts.csv）
 * 当成可浏览的专家候选，归一为市场条目。
 *
 * 边界：
 * - 只读索引、只做投影，不落库；采用时才由服务端按 id 重新解析索引取提示词、落成 Agent Card，
 *   客户端不能自带提示词，避免绕过长度与白名单校验。
 * - 索引地址由部署侧通过 `EAB_EXPERT_INDEX_URLS` 配置（逗号分隔，多个地址按顺序兜底），
 *   不是用户输入，因此不做私网拦截；`name,prompt` 这类格式由 agent/template-source.ts 解析。
 * - 拉取失败必须抛错：路由按来源隔离，全部失败才回退缓存快照（见 marketplace/cache.ts）。
 */
import { createHash } from 'node:crypto'
import { parseTemplateSource } from '../agent/template-source.js'
import { slugify } from '../agent/template-import.js'
import type { MarketAdapter, MarketItem, MarketSearchInput } from './types.js'

/** 默认索引：先走 jsDelivr 镜像（国内可达性更好），再回退 GitHub raw。 */
const DEFAULT_INDEX_URLS = [
  'https://cdn.jsdelivr.net/gh/f/awesome-chatgpt-prompts@main/prompts.csv',
  'https://raw.githubusercontent.com/f/awesome-chatgpt-prompts/main/prompts.csv',
]

const FETCH_TIMEOUT_MS = 12_000
/** 真实索引（awesome-chatgpt-prompts/prompts.csv）约 12MB、20 万行，上限给到 24MB。 */
const FETCH_MAX_BYTES = 24_000_000
/** 空查询时最多回多少条候选；索引动辄上千条，一次全发给前端没有意义。 */
const DEFAULT_LIMIT = 120
const MAX_LIMIT = 400
const MAX_DESCRIPTION = 160
/** 与 agent/template-import.ts 的 MAX_PROMPT 对齐：超长提示词在入口就截断，内存与落库口径一致。 */
const MAX_PROMPT = 4_000

export interface CatalogEntry {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly prompt: string
}

interface CatalogCache {
  at: number
  entries: CatalogEntry[]
}

let cache: CatalogCache | null = null

/** 索引缓存秒数；0 表示每次实时拉取（调试用）。索引内容变化很慢，默认 1 小时。 */
function cacheTtlMs(): number {
  const raw = process.env.EAB_EXPERT_CATALOG_TTL_SEC
  if (raw === undefined || raw === '') return 60 * 60_000
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds < 0) return 60 * 60_000
  return Math.floor(seconds * 1_000)
}

/** 索引地址：环境变量优先，未配置时用内置默认（镜像 + 原始地址）。 */
export function catalogIndexUrls(): string[] {
  const raw = process.env.EAB_EXPERT_INDEX_URLS
  if (!raw || !raw.trim()) return [...DEFAULT_INDEX_URLS]
  const urls = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => /^https?:\/\//i.test(item))
  return urls.length > 0 ? urls : [...DEFAULT_INDEX_URLS]
}

/** 清空进程内索引缓存（测试与"强制刷新"用）。 */
export function clearExpertCatalogCache(): void {
  cache = null
}

function catalogId(name: string): string {
  return `catalog:${slugify(name)}`
}

function toEntries(text: string): CatalogEntry[] {
  const parsed = parseTemplateSource(text, 'prompts.csv')
  const seen = new Set<string>()
  const entries: CatalogEntry[] = []
  for (const record of parsed.records) {
    const name = String(record.name ?? '').trim()
    // 超长提示词入口截断：采用时 parseExpertTemplateInput 同样按 4000 字截，两边口径一致。
    const prompt = String(record.prompt ?? '').trim().slice(0, MAX_PROMPT)
    if (!name || !prompt) continue
    const id = catalogId(name)
    if (seen.has(id)) continue
    seen.add(id)
    entries.push({
      id,
      name: name.slice(0, 64),
      description: prompt.replace(/\s+/g, ' ').slice(0, MAX_DESCRIPTION),
      prompt,
    })
  }
  if (entries.length === 0) throw new Error('专家索引里没有可用条目')
  return entries
}

async function fetchIndex(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { accept: 'text/csv, text/plain, */*', 'user-agent': 'EAB-marketplace' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`索引返回 ${response.status}`)
  const text = await response.text()
  if (text.length > FETCH_MAX_BYTES) throw new Error('索引内容过大')
  return text
}

/**
 * 取索引条目：进程内缓存 TTL 内直接复用，过期后重新拉取。
 * 多个地址**并发**试（镜像与原始地址互为兜底）：串行试在冷启动网络不稳时会连续吃满超时，
 * 整次市场请求要等 2×timeout 才降级；并发后最坏只等一个超时，谁先成功用谁。
 */
export async function loadCatalogEntries(): Promise<CatalogEntry[]> {
  const ttl = cacheTtlMs()
  if (cache && ttl > 0 && Date.now() - cache.at < ttl) return cache.entries
  const urls = catalogIndexUrls()
  const attempts = urls.map(async (url) => {
    const text = await fetchIndex(url)
    return toEntries(text)
  })
  try {
    const entries = await Promise.any(attempts)
    cache = { at: Date.now(), entries }
    return entries
  } catch (err) {
    // Promise.any 把所有失败包成 AggregateError；这里还原成可读原因，不让并发细节漏到前端。
    const reasons = (err as AggregateError).errors
    const detail = Array.isArray(reasons) ? reasons.map((item) => (item as Error).message).join('；') : String(err)
    throw new Error(`专家索引源不可用：${detail}`)
  }
}

/** 按市场条目 id 取回原始条目（采用时用）；找不到返回 null。 */
export async function findCatalogEntry(id: string): Promise<CatalogEntry | null> {
  const entries = await loadCatalogEntries()
  return entries.find((entry) => entry.id === id) ?? null
}

/** 批量取条目：只加载一次索引，命中不到的 id 不出现在结果里（批量收录按"缺失跳过"处理）。 */
export async function findCatalogEntries(ids: readonly string[]): Promise<CatalogEntry[]> {
  const entries = await loadCatalogEntries()
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const found: CatalogEntry[] = []
  for (const id of ids) {
    const entry = byId.get(id)
    if (entry) found.push(entry)
  }
  return found
}

/** 条目提示词指纹：采用时记进卡片 endpoint.catalog，回索引复核时比对"远端是否已更新"。 */
export function catalogPromptHash(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 16)
}

function toItem(entry: CatalogEntry): MarketItem {
  return {
    id: entry.id,
    kind: 'expert',
    name: entry.name,
    title: '',
    description: entry.description,
    version: '',
    author: '外部提示词索引',
    icon: '',
    websiteUrl: '',
    source: 'expert-catalog',
    // 采用后落库的 templateKey 与这里同源，路由据此判断"已采用"。
    sourceRef: slugify(entry.name),
    installed: false,
  }
}

/** 专家索引适配器：按关键词在名称与提示词上过滤，空词回默认热门条数；支持 offset 分页。 */
export const expertCatalogAdapter: MarketAdapter = {
  source: 'expert-catalog',
  kinds: ['expert'],
  async search(input: MarketSearchInput): Promise<MarketItem[]> {
    const entries = await loadCatalogEntries()
    const matched = matchEntries(entries, input.q)
    const limit = Math.min(MAX_LIMIT, Math.max(1, input.limit ?? DEFAULT_LIMIT))
    const offset = Math.max(0, Math.floor(input.offset ?? 0))
    return matched.slice(offset, offset + limit).map(toItem)
  },
  /** 命中总数：前端用它在"加载更多"旁显示还剩多少，不必猜。 */
  async count(input: MarketSearchInput): Promise<number> {
    const entries = await loadCatalogEntries()
    return matchEntries(entries, input.q).length
  },
}

function matchEntries(entries: CatalogEntry[], rawQuery: string): CatalogEntry[] {
  const keyword = rawQuery.trim().toLowerCase()
  if (!keyword) return entries
  return entries.filter((entry) => `${entry.name} ${entry.prompt}`.toLowerCase().includes(keyword))
}
