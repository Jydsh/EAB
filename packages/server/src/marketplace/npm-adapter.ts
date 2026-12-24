/**
 * npm registry 搜索适配器（插件 / 技能共用）。
 *
 * 复用既有 PLUGIN_REGISTRIES 镜像配置；只做发现与字段映射，安装仍走既有 npm 安装链路。
 * 外部包是否为合法 EAB 插件，由基座清单校验把关，市场层不放宽。
 * 空关键词也取一批按流行度排序的包（市场进门要有一屏真东西）；排序权重取 popularity。
 */
import { PLUGIN_REGISTRIES } from '../plugin/plugins.js'
import type { MarketAdapter, MarketItem, MarketKind, MarketSearchInput } from './types.js'

const DEFAULT_REGISTRY_ID = 'npmmirror'
const SEARCH_PATH = '/-/v1/search'
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

interface NpmLink {
  readonly npm?: string
  readonly homepage?: string
  readonly repository?: string
}

interface NpmPackage {
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly links?: NpmLink
  readonly publisher?: { readonly username?: string }
  readonly maintainers?: ReadonlyArray<{ readonly username?: string }>
}

interface NpmScore {
  readonly detail?: { readonly popularity?: number }
}

interface NpmSearchResponse {
  readonly objects?: ReadonlyArray<{ readonly package?: NpmPackage; readonly score?: NpmScore }>
}

function registryUrl(source?: string): string {
  const preset = PLUGIN_REGISTRIES.find((entry) => entry.id === source)
  return (preset?.url ?? PLUGIN_REGISTRIES.find((entry) => entry.id === DEFAULT_REGISTRY_ID)!.url).replace(/\/$/, '')
}

function authorOf(pkg: NpmPackage): string {
  return pkg.publisher?.username ?? pkg.maintainers?.[0]?.username ?? ''
}

function websiteOf(pkg: NpmPackage): string {
  const links = pkg.links ?? {}
  return links.homepage || links.repository || links.npm || ''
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
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('registry 元数据过大，已拒绝')
  return JSON.parse(text) as T
}

function toItem(pkg: NpmPackage, kind: MarketKind, popularity: number): MarketItem | null {
  const name = (pkg.name ?? '').trim()
  if (!name) return null
  return {
    id: name,
    kind,
    name,
    title: '',
    description: (pkg.description ?? '').trim(),
    version: (pkg.version ?? '').trim(),
    author: authorOf(pkg),
    icon: '',
    websiteUrl: websiteOf(pkg),
    source: 'npm',
    sourceRef: name,
    installed: false,
    score: Number.isFinite(popularity) ? Math.min(Math.max(popularity, 0), 1) : undefined,
  }
}

function makeAdapter(kind: MarketKind): MarketAdapter {
  return {
    source: 'npm',
    kinds: [kind],
    async search(input: MarketSearchInput): Promise<MarketItem[]> {
      const q = (input.q ?? '').trim()
      const limit = Math.min(Math.max(input.limit ?? 24, 1), 50)
      const url = `${registryUrl(input.source)}${SEARCH_PATH}?text=${encodeURIComponent(q)}&size=${limit}`
      // 来源侧错误向上抛：由路由按来源隔离（部分失败仍返回其它来源结果，全挂才回退快照）。
      const body = await fetchJson<NpmSearchResponse>(url)
      const items: MarketItem[] = []
      for (const entry of body.objects ?? []) {
        const popularity = entry.score?.detail?.popularity ?? 0
        const item = toItem(entry.package ?? {}, kind, popularity)
        if (item) items.push(item)
      }
      // 外部源默认按流行度优先；同分保持源侧顺序。
      items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      return items
    },
  }
}

export const npmPluginAdapter: MarketAdapter = makeAdapter('plugin')
export const npmSkillAdapter: MarketAdapter = makeAdapter('skill')
