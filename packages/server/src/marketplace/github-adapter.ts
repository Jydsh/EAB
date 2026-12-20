/**
 * GitHub 仓库搜索适配器（插件 / 技能共用）。
 *
 * 只做发现与字段映射；安装走既有 GitHub 仓库链路（需已构建 dist，见总体架构方案 §9.4）。
 * 未认证请求受 GitHub 搜索 API 速率限制，单来源失败降级为空，不阻断其他来源。
 */
import type { MarketAdapter, MarketItem, MarketKind, MarketSearchInput } from './types.js'

const SEARCH_URL = 'https://api.github.com/search/repositories'
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

interface GithubRepo {
  readonly full_name?: string
  readonly description?: string | null
  readonly html_url?: string
  readonly default_branch?: string
  readonly owner?: { readonly login?: string }
  readonly topics?: readonly string[]
}

interface GithubSearchResponse {
  readonly items?: ReadonlyArray<GithubRepo>
}

async function fetchJson<T>(url: string, timeoutMs = 20_000): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'EAB-marketplace',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new Error(`请求 ${url} 失败：${(err as Error).message}`)
  }
  if (!response.ok) throw new Error(`请求 ${url} 返回 ${response.status}`)
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('GitHub 返回数据过大，已拒绝')
  return JSON.parse(text) as T
}

function toItem(repo: GithubRepo, kind: MarketKind): MarketItem | null {
  const fullName = (repo.full_name ?? '').trim()
  if (!fullName) return null
  return {
    id: fullName,
    kind,
    name: fullName.split('/').pop() ?? fullName,
    title: '',
    description: (repo.description ?? '').trim(),
    version: (repo.default_branch ?? '').trim(),
    author: repo.owner?.login ?? '',
    icon: '',
    websiteUrl: repo.html_url ?? '',
    source: 'github',
    sourceRef: fullName,
    installed: false,
  }
}

function makeAdapter(kind: MarketKind): MarketAdapter {
  return {
    source: 'github',
    kinds: [kind],
    async search(input: MarketSearchInput): Promise<MarketItem[]> {
      const q = (input.q ?? '').trim()
      if (!q) return []
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
      const url = `${SEARCH_URL}?q=${encodeURIComponent(q)}&per_page=${limit}`
      let body: GithubSearchResponse
      try {
        body = await fetchJson<GithubSearchResponse>(url)
      } catch {
        return []
      }
      const items: MarketItem[] = []
      for (const repo of body.items ?? []) {
        const item = toItem(repo, kind)
        if (item) items.push(item)
      }
      return items
    },
  }
}

export const githubPluginAdapter: MarketAdapter = makeAdapter('plugin')
export const githubSkillAdapter: MarketAdapter = makeAdapter('skill')
