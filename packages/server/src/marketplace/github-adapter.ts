/**
 * GitHub 仓库搜索适配器（插件 / 技能共用）。
 *
 * 只做发现与字段映射；安装走既有 GitHub 仓库链路（需已构建 dist，见总体架构方案 §9.4）。
 * 未认证请求受 GitHub 搜索 API 速率限制，配置 `EAB_GITHUB_TOKEN` 可走认证配额。
 * 单来源失败向上抛出，由路由按来源隔离并回退最近快照，不阻断其他来源。
 * 空关键词按星标降序取一批；有词按关键词检索，结果仍按星标排序。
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
  readonly stargazers_count?: number
}

interface GithubSearchResponse {
  readonly items?: ReadonlyArray<GithubRepo>
}

async function fetchJson<T>(url: string, timeoutMs = 20_000): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'EAB-marketplace',
  }
  // 匿名搜索配额极低（每分钟个位数），配了令牌就走认证配额；与更新自检共用同一个环境变量。
  const token = (process.env.EAB_GITHUB_TOKEN ?? '').trim()
  if (token) headers.authorization = `Bearer ${token}`
  let response: Response
  try {
    response = await fetch(url, {
      headers,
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

function starsOf(repo: GithubRepo): number {
  return Number.isFinite(repo.stargazers_count) ? Math.max(0, Math.floor(repo.stargazers_count!)) : 0
}

/** 星标对数压缩到 0~1，仅用于排序；真实星标数另存 stars 字段。 */
function scoreOf(stars: number): number {
  if (stars <= 0) return 0
  return Math.min(1, Math.log10(stars + 1) / 4)
}

function toItem(repo: GithubRepo, kind: MarketKind): MarketItem | null {
  const fullName = (repo.full_name ?? '').trim()
  if (!fullName) return null
  const stars = starsOf(repo)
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
    score: scoreOf(stars),
    stars,
  }
}

function makeAdapter(kind: MarketKind): MarketAdapter {
  return {
    source: 'github',
    kinds: [kind],
    async search(input: MarketSearchInput): Promise<MarketItem[]> {
      const q = (input.q ?? '').trim()
      const limit = Math.min(Math.max(input.limit ?? 24, 1), 50)
      const query = q || 'stars:>0'
      const url = `${SEARCH_URL}?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${limit}`
      // 来源侧错误向上抛：由路由按来源隔离（部分失败仍返回其它来源结果，全挂才回退快照）。
      const body = await fetchJson<GithubSearchResponse>(url)
      const items: MarketItem[] = []
      for (const repo of body.items ?? []) {
        const item = toItem(repo, kind)
        if (item) items.push(item)
      }
      items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      return items
    },
  }
}

export const githubPluginAdapter: MarketAdapter = makeAdapter('plugin')
export const githubSkillAdapter: MarketAdapter = makeAdapter('skill')
