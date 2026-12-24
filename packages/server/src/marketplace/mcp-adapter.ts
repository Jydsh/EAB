/**
 * 官方 MCP Registry 搜索适配器（连接器外部软件接入）。
 *
 * 目录：registry.modelcontextprotocol.io，匿名可达。只做发现与字段映射；
 * 接入仍走既有 MCP 连接器配置（command / endpoint / env，凭证走 secret 登记）。
 * 社区目录（Glama / mcp.so / PulseMCP 等）为后补适配器位，不在首版。
 */
import type { MarketAdapter, MarketItem, MarketSearchInput } from './types.js'

const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers'
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

interface McpIcon {
  readonly src?: string
}

interface McpRegistryResponse {
  readonly servers?: ReadonlyArray<{ readonly server?: McpServer }>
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
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('registry 返回数据过大，已拒绝')
  return JSON.parse(text) as T
}

interface McpRemote {
  readonly type?: string
  readonly url?: string
}

interface McpServer {
  readonly name?: string
  readonly title?: string
  readonly description?: string
  readonly version?: string
  readonly websiteUrl?: string
  readonly repository?: string
  readonly icons?: readonly McpIcon[]
  readonly remotes?: readonly McpRemote[]
}

function transportOf(type?: string): string {
  const t = String(type ?? '').toLowerCase()
  return t === 'sse' ? 'sse' : 'http'
}

function toItem(server: McpServer): MarketItem | null {
  const name = (server.name ?? '').trim()
  if (!name) return null
  const remote = (server.remotes ?? []).find((entry) => (entry.url ?? '').trim())
  const endpoint = (remote?.url ?? '').trim()
  return {
    id: name,
    kind: 'connector',
    name,
    title: (server.title ?? '').trim(),
    description: (server.description ?? '').trim(),
    version: (server.version ?? '').trim(),
    author: '',
    icon: server.icons?.[0]?.src ?? '',
    websiteUrl: server.websiteUrl || server.repository || '',
    source: 'mcp-registry',
    sourceRef: name,
    installed: false,
    endpoint,
    transport: endpoint ? transportOf(remote?.type) : '',
    authType: '',
  }
}

export const mcpRegistryAdapter: MarketAdapter = {
  source: 'mcp-registry',
  kinds: ['connector'],
  async search(input: MarketSearchInput): Promise<MarketItem[]> {
    const q = (input.q ?? '').trim()
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
    // 没给关键词就取最近发布的一批（市场页进门要有一屏真东西，不能空着）；
    // 有词才加 search，registry 侧仍只回真实数据，取不到就空。
    const params = new URLSearchParams({ limit: String(limit) })
    if (q) params.set('search', q)
    const url = `${REGISTRY_URL}?${params.toString()}`
    // 来源侧错误向上抛：由路由按来源隔离（部分失败仍返回其它来源结果，全挂才回退快照）。
    const body = await fetchJson<McpRegistryResponse>(url)
    const seen = new Set<string>()
    const items: MarketItem[] = []
    for (const entry of body.servers ?? []) {
      const item = toItem(entry.server ?? {})
      if (!item || seen.has(item.id)) continue
      seen.add(item.id)
      items.push(item)
    }
    return items
  },
}
