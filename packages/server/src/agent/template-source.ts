/**
 * 外部专家模板的"原始来源"解析：把非结构化文本拆成待校验的记录列表。
 *
 * 边界：这里只做格式识别与字段搬运，不判业务契约；名称长度、技能/工具白名单等仍由
 * template-import.ts 的 parseExpertTemplateInput 统一校验。这样 JSON / JSONL / CSV /
 * Markdown / 纯文本五种来源走同一条校验，避免"文本来源绕过校验"。
 *
 * 为什么需要这一层：真实生态里的专家包大多不是 EAB 约定 JSON ——
 * `AGENTS.md`（Markdown + frontmatter）、`prompts.csv`（act,prompt 两列）、
 * `persona.json`（system_prompt / instructions 别名）都拿不到 `name/prompt` 这两个键，
 * 直接按约定 JSON 解析会全军覆没。
 */

/** 支持的来源格式。`text` 表示既不是 JSON 也不是表格/Markdown 的自由文本。 */
export type TemplateSourceFormat = 'json' | 'jsonl' | 'csv' | 'markdown' | 'text'

export interface RawTemplateSource {
  readonly records: Record<string, unknown>[]
  readonly format: TemplateSourceFormat
  /** 文件名去掉扩展名后的默认名称，供记录缺 name 时兜底 */
  readonly fallbackName?: string
}

/** 一次导入最多接受多少条；超出直接拒绝，避免一次请求写爆模板表。 */
export const MAX_IMPORT_BATCH = 50

const EXT_FORMAT: Record<string, TemplateSourceFormat> = {
  json: 'json',
  jsonl: 'jsonl',
  ndjson: 'jsonl',
  csv: 'csv',
  tsv: 'csv',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  txt: 'text',
  text: 'text',
  prompt: 'text',
}

/** 文件名（含路径）里的扩展名 → 格式；空格、大写都归一。 */
export function formatFromFilename(filename?: string): TemplateSourceFormat | undefined {
  if (!filename) return undefined
  const base = filename.split(/[\\/]/).pop() ?? ''
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1).toLowerCase() : ''
  return EXT_FORMAT[ext]
}

/** 去掉路径与扩展名，留下可作为默认名称的文件名。 */
export function nameFromFilename(filename?: string): string | undefined {
  if (!filename) return undefined
  const base = (filename.split(/[\\/]/).pop() ?? '').trim()
  if (!base) return undefined
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base
  const cleaned = stem.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned || undefined
}

function looksLikeJson(text: string): boolean {
  const head = text.trimStart()[0]
  if (head !== '{' && head !== '[') return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** 首行同时含逗号或制表符、且有多行 → 当表格处理。 */
function looksLikeDelimited(text: string, delimiter: string): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim())
  if (lines.length < 1) return false
  return lines[0].includes(delimiter)
}

function looksLikeMarkdown(text: string): boolean {
  return /^---\s*$/m.test(text.split(/\r?\n/).slice(0, 3).join('\n')) || /^#{1,6}\s+\S/m.test(text)
}

/** 格式识别：文件名优先，其次看内容特征；顺序上先排除 JSON，再表格，再 Markdown。 */
export function sniffTemplateFormat(text: string, filename?: string): TemplateSourceFormat {
  const byName = formatFromFilename(filename)
  if (byName) return byName
  const trimmed = text.trim()
  if (!trimmed) return 'text'
  if (looksLikeJson(trimmed)) return 'json'
  if (/^\{.*\}\s*$/m.test(trimmed.split(/\r?\n/)[0] ?? '') && trimmed.split(/\r?\n/).length > 1) return 'jsonl'
  if (looksLikeDelimited(trimmed, '\t')) return 'csv'
  if (looksLikeDelimited(trimmed, ',')) return 'csv'
  if (looksLikeMarkdown(trimmed)) return 'markdown'
  return 'text'
}

/**
 * 极简 CSV/TSV 解析：支持双引号包字段、`""` 转义、字段内含分隔符与换行。
 * 不追求兼容全部方言（如分隔符自定义、BOM 之外的编码），够读 prompts.csv 一类文件。
 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  const n = text.length
  let row: string[] = []
  let i = 0
  while (i < n) {
    // 字段起始：先跳过前导空白，只有字段开头处的 " 才当引号（与逐字符口径一致）。
    let k = i
    while (k < n && (text[k] === ' ' || text[k] === '\t')) k += 1
    let field: string
    if (text[k] === '"') {
      // 引号字段：按片段切片拼接，只在遇到 "" 转义时另起一段。
      // 不逐字符累加，是因为 10MB 级索引（prompts.csv 约 20 万行）逐字符拼会留下上百 MB 临时对象。
      let seg = k + 1
      let cursor = seg
      let closed = false
      let out = ''
      while (cursor < n) {
        if (text[cursor] === '"') {
          if (text[cursor + 1] === '"') {
            out += `${text.slice(seg, cursor)}"`
            cursor += 2
            seg = cursor
            continue
          }
          out += text.slice(seg, cursor)
          cursor += 1
          closed = true
          break
        }
        cursor += 1
      }
      if (!closed) {
        // 引号没闭合：剩余内容整段算该字段（与原实现一致，不抛错）
        out += text.slice(seg, cursor)
        cursor = n
      }
      const tailStart = cursor
      while (cursor < n && text[cursor] !== delimiter && text[cursor] !== '\n') cursor += 1
      const tail = text.slice(tailStart, cursor)
      field = out + (tail.includes('\r') ? tail.replace(/\r/g, '') : tail)
      i = cursor
    } else {
      const start = i
      while (i < n && text[i] !== delimiter && text[i] !== '\n') i += 1
      const raw = text.slice(start, i)
      field = raw.includes('\r') ? raw.replace(/\r/g, '') : raw
    }
    if (i < n && text[i] === delimiter) {
      row.push(field)
      i += 1
      // 文本以分隔符收尾：补一个空字段，与原实现的收尾分支对齐
      if (i === n) {
        row.push('')
        rows.push(row)
        row = []
      }
      continue
    }
    row.push(field)
    rows.push(row)
    row = []
    if (i < n) i += 1
  }
  return rows.map((cells) => cells.map((cell) => cell.trim())).filter((cells) => cells.some((cell) => cell))
}

/** 表头 → 记录键。缺表头时按列位置兜底（单列 = 提示词）。 */
const HEADER_ALIASES: Record<string, string> = {
  name: 'name',
  title: 'name',
  act: 'name',
  expert: 'name',
  role: 'name',
  '角色': 'name',
  '名称': 'name',
  description: 'description',
  desc: 'description',
  summary: 'description',
  '简介': 'description',
  '描述': 'description',
  prompt: 'prompt',
  prompts: 'prompt',
  instructions: 'prompt',
  instruction: 'prompt',
  system_prompt: 'prompt',
  systemprompt: 'prompt',
  persona: 'prompt',
  content: 'prompt',
  text: 'prompt',
  '提示词': 'prompt',
  skills: 'skills',
  tools: 'tools',
}

function splitList(value: string): string[] {
  if (!value) return []
  const trimmed = value.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) return parsed.map((item) => String(item))
    } catch {
      // 落回逗号切分
    }
  }
  return trimmed
    .split(/[,，;；|]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseCsvRecords(text: string, delimiter: string): Record<string, unknown>[] {
  const rows = parseDelimited(text, delimiter)
  if (rows.length === 0) return []
  const header = rows[0].map((cell) => HEADER_ALIASES[cell.trim().toLowerCase()] ?? '')
  const hasHeader = header.some(Boolean)
  const dataRows = hasHeader ? rows.slice(1) : rows
  if (dataRows.length === 0) {
    throw new Error('表格只有表头，没有专家数据')
  }
  if (!hasHeader) {
    // 无表头：单列当提示词；两列及以上按「名称, 提示词」的老办法读。
    return dataRows.map((cells) =>
      cells.length === 1 ? { prompt: cells[0] } : { name: cells[0], prompt: cells.slice(1).join(' ') },
    )
  }
  return dataRows.map((cells) => {
    const record: Record<string, unknown> = {}
    header.forEach((key, index) => {
      if (!key) return
      const value = cells[index] ?? ''
      if (!value) return
      if (key === 'skills' || key === 'tools') record[key] = splitList(value)
      else record[key] = value
    })
    return record
  })
}

/** 顶层 `---` 包住的 frontmatter：只支持 `key: value` 与折行数组，够读 AGENTS.md。 */
export function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const match = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { data: {}, body: text }
  const data: Record<string, string> = {}
  let lastKey = ''
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (pair) {
      lastKey = pair[1].toLowerCase()
      data[lastKey] = pair[2].trim().replace(/^["']|["']$/g, '')
      continue
    }
    const item = line.match(/^\s*-\s*(.+)$/)
    if (item && lastKey) {
      data[lastKey] = data[lastKey] ? `${data[lastKey]}, ${item[1].replace(/^["']|["']$/g, '')}` : item[1]
    }
  }
  return { data, body: text.slice(match[0].length) }
}

function firstParagraph(body: string): string {
  const lines = body.split(/\r?\n/)
  const paragraph: string[] = []
  let started = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!started) {
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('---')) continue
      started = true
      paragraph.push(trimmed)
      continue
    }
    if (!trimmed) break
    paragraph.push(trimmed)
  }
  return paragraph.join(' ')
}

function parseMarkdownRecord(text: string): Record<string, unknown> {
  const { data, body } = parseFrontmatter(text)
  const heading = body.match(/^#{1,2}\s+(.+)$/m)?.[1]?.trim() ?? ''
  const record: Record<string, unknown> = {
    name: data.name || data.title || heading,
    description: data.description || firstParagraph(body),
    prompt: body.trim(),
  }
  if (data.skills) record.skills = splitList(data.skills)
  if (data.tools) record.tools = splitList(data.tools)
  const limits: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (['maxrounds', 'timeoutms', 'maxtokens'].includes(key)) {
      const num = Number(value)
      if (Number.isFinite(num)) limits[key] = num
    }
  }
  if (Object.keys(limits).length > 0) {
    record.limits = {
      ...(limits.maxrounds !== undefined ? { maxRounds: limits.maxrounds } : {}),
      ...(limits.timeoutms !== undefined ? { timeoutMs: limits.timeoutms } : {}),
      ...(limits.maxtokens !== undefined ? { maxTokens: limits.maxtokens } : {}),
    }
  }
  return record
}

function parseJsonlRecords(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('//')) continue
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>)
      }
    } catch {
      throw new Error('JSONL 有一行不是合法 JSON')
    }
  }
  return out
}

/**
 * 把原始文本拆成记录列表。格式由文件名或内容特征决定，解析不出记录时抛出可读错误
 * （由调用方转成 VALIDATION）。
 */
export function parseTemplateSource(text: string, filename?: string): RawTemplateSource {
  const format = sniffTemplateFormat(text, filename)
  const fallbackName = nameFromFilename(filename)
  const trimmed = text.trim()
  if (!trimmed) throw new Error('内容为空')

  if (format === 'json') {
    const parsed = JSON.parse(trimmed) as unknown
    const records = Array.isArray(parsed)
      ? parsed.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      : parsed && typeof parsed === 'object'
        ? [parsed as Record<string, unknown>]
        : []
    if (records.length === 0) throw new Error('JSON 里没有对象')
    return { records, format, fallbackName }
  }
  if (format === 'jsonl') {
    const records = parseJsonlRecords(trimmed)
    if (records.length === 0) throw new Error('JSONL 里没有对象')
    return { records, format, fallbackName }
  }
  if (format === 'csv') {
    const delimiter = looksLikeDelimited(trimmed, '\t') ? '\t' : ','
    return { records: parseCsvRecords(trimmed, delimiter), format, fallbackName }
  }
  if (format === 'markdown') {
    return { records: [parseMarkdownRecord(trimmed)], format, fallbackName }
  }
  // 纯文本：整段当提示词，名称从首行推。
  return {
    records: [{ name: trimmed.split(/\r?\n/)[0]?.slice(0, 40) ?? '', prompt: trimmed }],
    format: 'text',
    fallbackName,
  }
}
