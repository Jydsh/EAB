/**
 * 资料库（云空间）自动检索。
 *
 * 「资料库」在 EAB 里就是云空间：用户自己的文件树。对话里问「上次那份台账写了什么」
 * 「我们空间里有没有关于闸机的资料」时，知识库检索（kb.search）覆盖不到这些文件，
 * 模型只能先 workspace.list 再逐个 read，慢且经常猜错路径。
 *
 * 这一层只做「把命中片段连同出处一起交给模型」：关键词切分 → 云空间全文/文件名检索 →
 * 按命中数与文件名加权排序 → 取前几条带 path:line 的片段。文件真正的读写仍走既有工具，
 * 这里不做权限之外的任何事：检索根固定为当前用户自己的云空间，不越权看别人目录。
 */

import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ServerDeps } from '../deps.js'
import { userScopeDir } from '../routes/workspace.js'
import { readTextFileRange, searchWorkspaceText } from '../workspace/workspace-text.js'

export interface SpaceDocHit {
  /** 云空间文件 id；库里查不到（例如只是磁盘上存在的文件）时为空，前端就不给「点开」入口。 */
  fileId: string | null
  name: string
  /** 相对云空间根的路径。 */
  path: string
  /** 命中行号；只命中文件名时为 null。 */
  line: number | null
  snippet: string
  score: number
  updatedAt: number | null
}

export interface SpaceRetrievalResult {
  hits: readonly SpaceDocHit[]
  tokens: string[]
  filesScanned: number
  truncated: boolean
}

const EMPTY: SpaceRetrievalResult = { hits: [], tokens: [], filesScanned: 0, truncated: false }

/** 「问的是资料/文件」类信号：命中这些词才值得为自动检索多花几百毫秒。 */
const FILE_INTENT_PATTERN = /(资料|文件|文档|材料|附件|表格|台账|合同|方案|报告|纪要|清单|记录|云空间|资料库|之前那|上次那|上次的|以前那)/

/** 明显是在让模型「写/生成」而不是「找」的问题；除非同时点名了要找的线索，否则不触发检索。 */
const WRITE_TASK_PATTERN = /(帮我写|写一份|写个|起草|生成一份|生成个|做一份|做个|润色|改写|续写|翻译成|按照模板|套用模板)/
const LOOKUP_HINT_PATTERN = /(有没有|在哪|哪份|哪个文件|上次|之前|以前|云空间|资料库|找一下|找找|查一下|查查)/

/** 切词用的停用词/连接词：这些词当检索词只会把整棵树捞出来。 */
const STOP_WORDS = new Set([
  '帮我', '帮忙', '一下', '一个', '一份', '看看', '查查', '查找', '搜索', '找找', '找到', '有没有', '有什么',
  '什么', '怎么', '如何', '哪些', '哪个', '我们', '我的', '你们', '请问', '关于', '相关', '里面', '其中',
  '内容', '资料', '文件', '文档', '材料', '东西', '这个', '那个', '这些', '那些', '可以', '能不能', '是否',
  '告诉', '给我', '整理', '汇总', '总结', '阅读', '打开', '的', '了', '吗', '呢', '吧', '和', '与', '在',
  '份', '那', '这', '个', '些', '里', '上', '写', '放', '打', '看', '问', '说', '想', '做', '用', '有',
  '是', '啥', '哪', '谁', '多少', '几个', '怎样', '为什么', '然后', '还有', '以及', '一份份',
])

const STOP_SPLIT_RE = new RegExp(
  [...STOP_WORDS].sort((a, b) => b.length - a.length).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'gu',
)

/** 边缘虚字：切完再削掉句子首尾这些字，避免拿「里的」「写了」当检索词。 */
const EDGE_CHARS = new Set([...'的了写着放看查找问说想做个份那些这我你他她它把被给帮请也都还就在于是有和与里上下中啥哪谁'])

function trimEdgeChars(value: string): string {
  let text = value
  while (text.length > 2 && EDGE_CHARS.has(text[0])) text = text.slice(1)
  while (text.length > 2 && EDGE_CHARS.has(text[text.length - 1])) text = text.slice(0, -1)
  return text
}

/**
 * 把一句话切成检索词。
 * 中文没有空格，按「标点 → 停用词」两级切：先用标点切段，再用停用词把长段拆成实词块，
 * 最后削掉首尾虚字。中文块保留 ≥2 字，英文数字保留 ≥3 字，去重后最多 6 个。
 */
export function spaceRetrievalTokens(question: string): string[] {
  const tokens: string[] = []
  const seen = new Set<string>()
  const push = (raw: string) => {
    const token = trimEdgeChars(raw.trim())
    if (!token || STOP_WORDS.has(token)) return
    const cjk = /[\u3400-\u9fff]/.test(token)
    if (token.length < (cjk ? 2 : 3)) return
    const key = token.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    tokens.push(token)
  }
  for (const segment of String(question ?? '').split(/[^\p{L}\p{N}]+/u)) {
    if (!segment) continue
    if (!/[\u3400-\u9fff]/.test(segment)) {
      push(segment)
      continue
    }
    for (const chunk of segment.split(STOP_SPLIT_RE)) push(chunk)
    if (tokens.length >= 6) break
  }
  return tokens.slice(0, 6)
}

/** 只有问题本身在找资料时才自动检索；纯闲聊、写作、代码任务不扫盘。 */
export function shouldRetrieveSpace(question: string): boolean {
  const text = String(question ?? '').trim()
  if (text.length < 4) return false
  if (!FILE_INTENT_PATTERN.test(text)) return false
  if (WRITE_TASK_PATTERN.test(text) && !LOOKUP_HINT_PATTERN.test(text)) return false
  const tokens = spaceRetrievalTokens(text)
  if (tokens.length === 0) return false
  // 只有一个很短的词（如「合同」）时多半是在说概念，不是在点名那份资料。
  return tokens.length >= 2 || tokens.some((token) => token.length >= 4)
}

function rowFileId(deps: ServerDeps, companyId: string, userId: string, relPath: string): { id: string; updatedAt: number } | null {
  const row = deps.db
    .prepare(
      `SELECT id, updated_at FROM workspace_files
        WHERE company_id = ? AND scope_type = 'user' AND scope_id = ? AND rel_path = ? AND deleted_at IS NULL
        ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(companyId, userId, relPath) as { id: string; updated_at: number } | undefined
  return row ? { id: row.id, updatedAt: row.updated_at } : null
}

/**
 * 在用户自己的云空间里检索与问题相关的文件片段。
 *
 * 每个检索词单独跑一遍 `searchWorkspaceText`（自带 30 秒/2000 文件预算，这里再压到 3 秒），
 * 按文件累加得分：正文命中 1 分/次、文件名命中额外 2 分，命中词越长权重略高。
 * 只回前 4 个文件，够模型判断「有没有这份资料」，再多就是噪音。
 */
export function retrieveSpaceDocs(
  deps: ServerDeps,
  actor: { subject: { companyId: string; userId: string } },
  question: string,
  options: { maxDocs?: number; perToken?: number } = {},
): SpaceRetrievalResult {
  const tokens = spaceRetrievalTokens(question)
  if (tokens.length === 0) return { ...EMPTY, tokens }
  let root = ''
  try {
    root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
  } catch {
    return { ...EMPTY, tokens }
  }
  if (!existsSync(root)) return { ...EMPTY, tokens }

  const maxDocs = options.maxDocs ?? 4
  const perToken = options.perToken ?? 6
  const scoreByPath = new Map<string, number>()
  const tokensByPath = new Map<string, Set<string>>()
  const nameHitPaths = new Set<string>()
  const bestByPath = new Map<string, { line: number | null; snippet: string; nameHit: boolean }>()
  let filesScanned = 0
  let truncated = false

  const touch = (path: string, token: string) => {
    const set = tokensByPath.get(path) ?? new Set<string>()
    set.add(token)
    tokensByPath.set(path, set)
  }

  for (const token of tokens) {
    let result
    try {
      result = searchWorkspaceText(root, root, {
        query: token,
        maxResults: perToken,
        timeLimitMs: 3000,
        maxScanMatches: 60,
        // 版本快照与内部目录不算「资料」：同名旧版本进来只会把正文重复一遍。
        skipPath: (relPath) => /^(_versions|\.eab|trash)(\/|\\)/.test(relPath) || /\/_versions\//.test(relPath),
      })
    } catch {
      continue
    }
    filesScanned = Math.max(filesScanned, result.filesScanned)
    if (result.truncated || result.timeLimitHit) truncated = true
    const weight = token.length >= 4 ? 1.5 : 1
    for (const nameHit of result.nameMatches.slice(0, perToken)) {
      scoreByPath.set(nameHit.path, (scoreByPath.get(nameHit.path) ?? 0) + 2 * weight)
      nameHitPaths.add(nameHit.path)
      touch(nameHit.path, token)
      if (!bestByPath.has(nameHit.path)) {
        bestByPath.set(nameHit.path, { line: null, snippet: nameHit.name, nameHit: true })
      }
    }
    for (const match of result.matches) {
      scoreByPath.set(match.path, (scoreByPath.get(match.path) ?? 0) + weight)
      touch(match.path, token)
      const current = bestByPath.get(match.path)
      // 摘要优先挑「正文行」而不是 # 标题/空行：标题几乎不含信息，模型看了等于没看。
      const text = String(match.text ?? '').trim()
      const isHeading = /^[#>*\-+|]+\s*/.test(text) || text.length < 4
      const currentIsHeading = current ? (/^[#>*\-+|]+\s*/.test(current.snippet) || current.snippet.length < 4) : true
      if (!current || current.nameHit || (currentIsHeading && !isHeading) || (currentIsHeading === isHeading && text.length > current.snippet.length)) {
        bestByPath.set(match.path, { line: match.line, snippet: text, nameHit: false })
      }
    }
  }

  const hits: SpaceDocHit[] = []
  for (const [path, score] of scoreByPath) {
    const best = bestByPath.get(path)
    if (!best) continue
    /* 只被一个很短的通用词命中（如「出处」「数字」）的文件不进结果：
     * 这类命中只能把无关文档塞进上下文，而真正点名的那份资料通常有文件名命中或多个词命中。 */
    const hitTokens = tokensByPath.get(path) ?? new Set<string>()
    const strong = nameHitPaths.has(path) || hitTokens.size >= 2 || [...hitTokens].some((token) => token.length >= 4)
    if (!strong) continue
    const file = rowFileId(deps, actor.subject.companyId, actor.subject.userId, path)
    const picked = expandSnippet(root, path, best.line, best.snippet)
    hits.push({
      fileId: file?.id ?? null,
      name: basename(path),
      path,
      line: picked.line,
      snippet: String(picked.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
      score,
      updatedAt: file?.updatedAt ?? null,
    })
  }
  hits.sort((a, b) => (b.score - a.score) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || a.path.localeCompare(b.path))
  return { hits: hits.slice(0, maxDocs), tokens, filesScanned, truncated }
}

/**
 * 命中行如果只是 `#` 标题或空行，往后顺延到第一条真正的正文行。
 * 片段是模型唯一能看到的内容，标题对它几乎没有信息量。
 */
function expandSnippet(
  root: string,
  relPath: string,
  line: number | null,
  snippet: string,
): { line: number | null; snippet: string } {
  const headingOnly = !snippet || line == null || /^[#>*\-+|]+\s*/.test(snippet) || snippet.replace(/[#>*\-+|]/g, '').trim().length < 4
  if (!headingOnly) return { line, snippet }
  if (line == null) return { line, snippet }
  try {
    const range = readTextFileRange(join(root, relPath), { offset: line + 1, limit: 4 })
    const rows = range.text.split(/\r?\n/)
    const index = rows.findIndex((row) => row.replace(/[#>*\-+|]/g, '').trim().length >= 4)
    if (index >= 0) return { line: range.startLine + index, snippet: rows[index].trim() }
  } catch {
    // 读不到就维持原片段，不影响检索结果本身。
  }
  return { line, snippet }
}

/** 注入提示词用的片段块；没有命中返回空串，不占位。 */
export function spaceDocsBlock(result: SpaceRetrievalResult): string {
  if (result.hits.length === 0) return ''
  const lines = result.hits.map((hit, index) =>
    `${index + 1}. ${hit.path}${hit.line ? ` 第 ${hit.line} 行` : ''}：${hit.snippet}`,
  )
  return [
    '【资料库命中｜本轮自动从用户云空间检索到的文件片段，仅供参考】',
    ...lines,
    '用法：正文里引用这些资料时用 [资料1] 这样的编号标注；片段不足以回答就直说“这份资料里没写”，需要更多内容时再用 workspace.read 按上面路径读，不要凭文件名猜内容。',
  ].join('\n')
}
