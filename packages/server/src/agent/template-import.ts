/**
 * 外部专家模板的解析与契约校验。
 *
 * 边界：来源可以是约定 JSON，也可以是生态里真实存在的非结构化文件（`AGENTS.md`、
 * `prompts.csv`、`persona.json` 这类只有 `system_prompt`/`instructions` 或纯提示词的来源）。
 * 非结构化解析在 template-source.ts 完成，产出记录后**必须**回到 parseExpertTemplateInput
 * 统一校验——文本来源不能绕过长度、技能/工具白名单等约束。落库复用 saveTemplateCard
 * （公司级 / 个人级双轨）。
 *
 * 来源三种：内联对象、内联文本（`text`）、外部 http/https 链接由服务端代理拉取。链接做
 * 私网 / 本地地址拦截（SSRF 基础防护），仅放行公网域名；DNS 重绑定等深层防护留待私有源白名单阶段。
 */
import { EC, EabError } from '@eab/domain'
import type { AgentCardLimits } from './agent-capability-registry.js'
import type { ExpertTemplate } from './agent-templates.js'
import {
  MAX_IMPORT_BATCH,
  parseTemplateSource,
  type TemplateSourceFormat,
} from './template-source.js'

const MAX_NAME = 64
const MAX_DESCRIPTION = 1_000
const MAX_PROMPT = 4_000
const MAX_SKILLS = 20
const MAX_TOOLS = 30
const MAX_LIST_ITEM = 64
/** 从提示词派生名称时的长度上限；留出余量避免踩 MAX_NAME。 */
const DERIVED_NAME = 40

const LIMIT_DEFAULTS: Required<AgentCardLimits> = { maxRounds: 40, timeoutMs: 300_000, maxTokens: 120_000 }

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 由名称派生稳定 templateKey：小写、去非法字符、连字符归并；纯非 ASCII 名称用码点和生成短标识。 */
export function slugify(name: string): string {
  const raw = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  const trimmed = raw.slice(0, 41).replace(/-+$/, '')
  if (trimmed) {
    return /^[a-z]/.test(trimmed) ? trimmed : `p-${trimmed}`.slice(0, 41)
  }
  let sum = 0
  for (const ch of name) sum = (sum * 31 + (ch.codePointAt(0) ?? 0)) >>> 0
  return `c-${sum.toString(36)}`
}

function cleanList(value: unknown, limit: number, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new EabError(EC.VALIDATION, `${field} 必须是字符串数组`, { details: { field } })
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    const item = asString(entry)
    if (!item || seen.has(item)) continue
    if (item.length > MAX_LIST_ITEM) {
      throw new EabError(EC.VALIDATION, `${field} 单项长度不能超过 ${MAX_LIST_ITEM} 字`, { details: { field, item } })
    }
    seen.add(item)
    out.push(item)
    if (out.length >= limit) {
      throw new EabError(EC.VALIDATION, `${field} 最多 ${limit} 项`, { details: { field } })
    }
  }
  return out
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(max, Math.max(min, num))
}

function parseLimits(value: unknown): AgentCardLimits {
  if (value === undefined || value === null) return { ...LIMIT_DEFAULTS }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new EabError(EC.VALIDATION, 'limits 必须是对象', { details: { field: 'limits' } })
  }
  const obj = value as Record<string, unknown>
  return {
    maxRounds: clampInt(obj.maxRounds, LIMIT_DEFAULTS.maxRounds, 1, 200),
    timeoutMs: clampInt(obj.timeoutMs, LIMIT_DEFAULTS.timeoutMs, 10_000, 3_600_000),
    maxTokens: clampInt(obj.maxTokens, LIMIT_DEFAULTS.maxTokens, 1_000, 2_000_000),
  }
}

/**
 * 字段别名：真实生态的专家包很少用 EAB 的 `name/prompt` 键，常见 `instructions`
 * （OpenAI GPT 风格）、`system_prompt`、`persona`、`act`（prompts.csv）。这里统一归一，
 * 让同一条校验路径覆盖所有来源。
 */
const NAME_KEYS = ['name', 'title', 'displayName', 'display_name', 'expert', 'role', '角色', '名称']
const DESC_KEYS = ['description', 'desc', 'summary', 'bio', '简介', '描述']
const PROMPT_KEYS = [
  'prompt',
  'instructions',
  'instruction',
  'systemPrompt',
  'system_prompt',
  'persona',
  'content',
  'text',
  '提示词',
]
/** 单层包装：Dify / 部分目录把专家信息包在 `app`、`expert`、`agent` 里。 */
const WRAPPER_KEYS = ['app', 'expert', 'agent', 'data', 'template']

function pickText(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = asString(record[key])
    if (value) return value
  }
  return ''
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 只捞我们认识的键，且只接受字符串/数组/对象这类可用值，避免把包装对象摊平后污染字段。 */
function pickInner(inner: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of [...NAME_KEYS, ...DESC_KEYS, ...PROMPT_KEYS, 'skills', 'tools', 'limits', 'templateKey']) {
    const value = inner[key]
    if (value === undefined) continue
    // `persona` 可能本身是对象（{name, tone}），这种不当提示词用。
    if (PROMPT_KEYS.includes(key) && isPlainObject(value)) continue
    out[key] = value
  }
  return out
}

/** 拆掉单层包装对象，把里层字段并到顶层（顶层已填的键优先）。 */
function unwrapRecord(record: Record<string, unknown>): Record<string, unknown> {
  for (const key of WRAPPER_KEYS) {
    const inner = record[key]
    if (!isPlainObject(inner)) continue
    return { ...pickInner(inner), ...record }
  }
  return record
}

/** 从提示词推名称：去掉 “Act as / 你是” 一类开头，取第一句。 */
function deriveNameFromPrompt(prompt: string): string {
  const stripped = prompt
    .replace(/^\s*(i want you to act as|act as|you are an?|你是(一个|一名)?|扮演)\s*/i, '')
    .split(/[。\n.!?；;]/)[0]
    ?.trim() ?? ''
  return stripped.slice(0, DERIVED_NAME)
}

/**
 * 解析并校验一份来源记录，产出可落库的专家模板。
 * 缺失可选字段给默认值；名称缺失时按「显式 → 提示词推导 → 文件名」兜底；
 * 必填（name）仍非法或数组结构错误时抛 VALIDATION。
 */
export function parseExpertTemplateInput(input: Record<string, unknown>): ExpertTemplate {
  const record = unwrapRecord(input)
  const declaredName = pickText(record, NAME_KEYS)
  const prompt = pickText(record, PROMPT_KEYS).slice(0, MAX_PROMPT)
  const fallbackName = asString(record.fallbackName)
  const name = (declaredName || deriveNameFromPrompt(prompt) || fallbackName).trim()
  if (!name) {
    throw new EabError(EC.VALIDATION, '识别不出专家名称：请提供 name，或在内容里写明标题/提示词', {
      details: { field: 'name' },
    })
  }
  if (name.length > MAX_NAME) {
    throw new EabError(EC.VALIDATION, `模板名称不能超过 ${MAX_NAME} 字`, { details: { field: 'name' } })
  }

  const description = pickText(record, DESC_KEYS).slice(0, MAX_DESCRIPTION)
  const skills = cleanList(record.skills, MAX_SKILLS, 'skills')
  const tools = cleanList(record.tools, MAX_TOOLS, 'tools')
  const limits = parseLimits(record.limits)

  const key = asString(record.templateKey) || slugify(name)
  if (!key) throw new EabError(EC.VALIDATION, '模板标识无法生成，请检查名称', { details: { field: 'templateKey' } })

  return { templateKey: key, name, description, prompt, skills, tools, limits }
}

const FETCH_TIMEOUT_MS = 15_000
const FETCH_MAX_BYTES = 1_000_000

/** 判断 IPv4 是否属于回环 / 私网 / 链路本地段。 */
function isPrivateIpv4(host: string): boolean {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!match) return false
  const octets = match.slice(1).map(Number)
  if (octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true
  const [a, b] = octets
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
}

/** 判断 IPv6 是否属于回环 / 本地链路 / 唯一本地段。 */
function isPrivateIpv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '')
  if (h === '::1' || h === '::') return true
  if (/^(fc|fd)/.test(h)) return true // fc00::/7 唯一本地地址
  if (/^fe(8[0-9]|9[0-9]|a[0-9]|b[0-9])/.test(h)) return true // fe80::/10 链路本地
  return false
}

/** 拦截本地域名与私网 / 回环 / 链路本地地址，避免被利用探测内网。 */
function assertPublicHostname(host: string): void {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '')
  const isLocalHost =
    h === 'localhost' ||
    h === 'localhost.' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.lan')
  if (isLocalHost || isPrivateIpv4(h) || isPrivateIpv6(h)) {
    throw new EabError(EC.VALIDATION, '链接指向内网或本地地址，已拒绝', { details: { host } })
  }
}

/** 解析并校验外部链接：仅 http/https，且主机为公网地址。 */
function assertPublicUrl(raw: string): URL {
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new EabError(EC.VALIDATION, '链接格式不正确', { details: { url: trimmed } })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EabError(EC.VALIDATION, '仅支持 http/https 链接', { details: { protocol: url.protocol } })
  }
  assertPublicHostname(url.hostname)
  return url
}

export interface TemplateFetchOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
}

/**
 * 从外部链接拉取原始文本；网络 / 上游错误转 UPSTREAM。
 * 不再要求 JSON：`AGENTS.md`、`prompts.csv` 这类纯文本源同样可导入，格式由 template-source 识别。
 */
async function fetchTextFromUrl(url: URL, opts: TemplateFetchOptions = {}): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(url.toString(), {
      headers: { accept: 'application/json, text/markdown, text/plain, text/csv, */*', 'user-agent': 'EAB-marketplace' },
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS),
    })
  } catch (err) {
    throw new EabError(EC.UPSTREAM, '无法访问该链接', { details: { reason: (err as Error).message } })
  }
  if (!response.ok) {
    throw new EabError(EC.UPSTREAM, `链接返回 ${response.status}`, { details: { status: response.status } })
  }
  const text = await response.text()
  if (text.length > (opts.maxBytes ?? FETCH_MAX_BYTES)) {
    throw new EabError(EC.UPSTREAM, '模板内容过大，已拒绝', { details: { bytes: text.length } })
  }
  return text
}

export interface ResolvedExpertTemplate {
  template: ExpertTemplate
  source: 'inline' | 'url' | 'text'
  sourceHost?: string
  /** 实际识别到的来源格式，前端据此提示“按 Markdown / CSV 解析” */
  format: TemplateSourceFormat
  /** 本次解析出几条模板（批量导入时 > 1） */
  count: number
}

export interface ResolvedExpertTemplates {
  templates: ExpertTemplate[]
  source: 'inline' | 'url' | 'text'
  sourceHost?: string
  format: TemplateSourceFormat
}

/** 同一批导入里模板 key 撞车时补序号，避免后一条覆盖前一条。 */
function dedupeKeys(templates: ExpertTemplate[]): ExpertTemplate[] {
  const seen = new Map<string, number>()
  return templates.map((template) => {
    const used = seen.get(template.templateKey) ?? 0
    seen.set(template.templateKey, used + 1)
    if (used === 0) return template
    return { ...template, templateKey: `${template.templateKey}-${used + 1}`.slice(0, 41) }
  })
}

/** 把一批来源记录校验成模板；单条失败整批拒绝，避免“导入一半”的中间态。 */
function toTemplates(records: Record<string, unknown>[], fallbackName?: string): ExpertTemplate[] {
  if (records.length === 0) {
    throw new EabError(EC.VALIDATION, '没有可导入的专家内容', { details: { field: 'records' } })
  }
  if (records.length > MAX_IMPORT_BATCH) {
    throw new EabError(EC.VALIDATION, `一次最多导入 ${MAX_IMPORT_BATCH} 位专家，请拆分文件`, {
      details: { count: records.length, limit: MAX_IMPORT_BATCH },
    })
  }
  const templates = records.map((record) =>
    parseExpertTemplateInput(fallbackName ? { fallbackName, ...record } : record),
  )
  return dedupeKeys(templates)
}

/** 从原始文本解析出模板列表；格式识别失败或内容为空时转 VALIDATION。 */
function templatesFromText(text: string, filename?: string): { templates: ExpertTemplate[]; format: TemplateSourceFormat } {
  let parsed
  try {
    parsed = parseTemplateSource(text, filename)
  } catch (err) {
    throw new EabError(EC.VALIDATION, `内容解析失败：${(err as Error).message}`, {
      details: { filename: filename ?? null },
    })
  }
  return { templates: toTemplates(parsed.records, parsed.fallbackName), format: parsed.format }
}

/**
 * 统一解析导入请求，支持四种来源：
 * - `url`：服务端代理拉取（JSON / Markdown / CSV / 纯文本都按内容识别）；
 * - `text`：请求体直接带原始文本（网页/桌面端把编辑器内容原样提交）；
 * - `templates` / `experts` / `agents`：内联数组，一次导入多位；
 * - 其他：把整个 body 当一个内联模板对象。
 */
export async function resolveExpertTemplates(
  body: Record<string, unknown>,
  opts: TemplateFetchOptions = {},
): Promise<ResolvedExpertTemplates> {
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : ''
  if (rawUrl) {
    const url = assertPublicUrl(rawUrl)
    const text = await fetchTextFromUrl(url, opts)
    const filename = typeof body.filename === 'string' ? body.filename : url.pathname
    const { templates, format } = templatesFromText(text, filename)
    return { templates, source: 'url', sourceHost: url.hostname, format }
  }
  const rawText = typeof body.text === 'string' ? body.text : ''
  if (rawText.trim()) {
    const filename = typeof body.filename === 'string' ? body.filename : undefined
    const { templates, format } = templatesFromText(rawText, filename)
    return { templates, source: 'text', format }
  }
  for (const key of ['templates', 'experts', 'agents'] as const) {
    const list = body[key]
    if (!Array.isArray(list)) continue
    const records = list.filter(isPlainObject)
    return { templates: toTemplates(records), source: 'inline', format: 'json' }
  }
  return { templates: toTemplates([body]), source: 'inline', format: 'json' }
}

/**
 * 单条解析入口：保留给只关心一条模板的调用方（导入路由已改用批量版）。
 * 批量来源里取第一条，其余由 resolveExpertTemplates 的 count 提示。
 */
export async function resolveExpertTemplate(
  body: Record<string, unknown>,
  opts: TemplateFetchOptions = {},
): Promise<ResolvedExpertTemplate> {
  const resolved = await resolveExpertTemplates(body, opts)
  return {
    template: resolved.templates[0] as ExpertTemplate,
    source: resolved.source,
    ...(resolved.sourceHost ? { sourceHost: resolved.sourceHost } : {}),
    format: resolved.format,
    count: resolved.templates.length,
  }
}
