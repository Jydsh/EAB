/**
 * 社区 MCP 目录适配器（连接器外部软件接入）。
 *
 * 接入现成目录 mcp.so（匿名可达，收录公开 MCP 服务）；只做发现与字段映射，
 * 接入仍走既有 MCP 连接器配置（command / endpoint / env，凭证走 secret 登记）。
 * 其它社区目录（Glama 需 API key、mcp.so 之外的站点）为后补适配器位。
 */
import type { MarketAdapter, MarketItem, MarketSearchInput } from './types.js'

const DIRECTORY_URL = 'https://mcp.so/api/mcp-servers'
const DETAIL_BASE = 'https://mcp.so/servers'
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

interface CommunityServer {
  readonly id?: string
  readonly slug?: string
  readonly name?: string
  readonly tagline?: string
  readonly iconUrl?: string
  readonly authorName?: string
  readonly stars?: number
  readonly verified?: boolean
  readonly categoryName?: string
  readonly status?: string
}

interface CommunityResponse {
  readonly data?: ReadonlyArray<CommunityServer> | {
    readonly total?: number
    readonly servers?: ReadonlyArray<CommunityServer>
  }
}

function serversOf(body: CommunityResponse): ReadonlyArray<CommunityServer> {
  const data = body.data
  if (!data) return []
  if (Array.isArray(data)) return data
  return (data as { servers?: ReadonlyArray<CommunityServer> }).servers ?? []
}

async function fetchJson<T>(url: string, timeoutMs = 20_000): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'EAB-marketplace' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new Error(`请求 ${url} 失败：${(err as Error).message}`)
  }
  if (!response.ok) throw new Error(`请求 ${url} 返回 ${response.status}`)
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('目录返回数据过大，已拒绝')
  return JSON.parse(text) as T
}

/** 网络连接抖动（含双栈偶发超时）时重试一次；HTTP 状态错误不重试。 */
async function fetchJsonWithRetry<T>(url: string, timeoutMs = 20_000): Promise<T> {
  try {
    return await fetchJson<T>(url, timeoutMs)
  } catch (err) {
    const message = (err as Error).message
    if (message.includes('返回')) throw err
    return fetchJson<T>(url, timeoutMs)
  }
}

function starsOf(server: CommunityServer): number {
  return Number.isFinite(server.stars) ? Math.max(0, Math.floor(server.stars!)) : 0
}

function scoreOf(stars: number): number {
  if (stars <= 0) return 0
  return Math.min(1, Math.log10(stars + 1) / 4)
}

function toItem(server: CommunityServer): MarketItem | null {
  const slug = (server.slug ?? '').trim()
  const name = (server.name ?? '').trim() || slug
  if (!name) return null
  const stars = starsOf(server)
  return {
    id: slug || name,
    kind: 'connector',
    name,
    title: '',
    description: (server.tagline ?? '').trim(),
    version: '',
    author: (server.authorName ?? '').trim(),
    icon: server.iconUrl ?? '',
    websiteUrl: slug ? `${DETAIL_BASE}/${slug}` : '',
    source: 'mcp-community',
    sourceRef: slug || name,
    installed: false,
    score: scoreOf(stars),
    stars,
  }
}

export const communityMcpAdapter: MarketAdapter = {
  source: 'mcp-community',
  kinds: ['connector'],
  async search(input: MarketSearchInput): Promise<MarketItem[]> {
    const q = (input.q ?? '').trim()
    const limit = Math.min(Math.max(input.limit ?? 24, 1), 50)
    const params = new URLSearchParams({ limit: String(limit) })
    if (q) params.set('q', q)
    const url = `${DIRECTORY_URL}?${params.toString()}`
    // 来源侧错误向上抛：由路由按来源隔离（部分失败仍返回其它来源结果，全挂才回退快照）。
    const body = await fetchJsonWithRetry<CommunityResponse>(url)
    const seen = new Set<string>()
    const items: MarketItem[] = []
    for (const server of serversOf(body)) {
      const item = toItem(server)
      if (!item || seen.has(item.id)) continue
      seen.add(item.id)
      items.push(item)
    }
    items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    return items
  },
}
