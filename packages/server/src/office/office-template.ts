/**
 * 内置办公模板库（G10 的配套：模板产出的文件天生带页码 / 目录 / 合法表头，
 * 生成之后 office.check 直接是 ok，不用用户自己发现「打印出来没页码」）。
 *
 * 只放「结构稳定、谁都能改」的常见文书，不追求排版花活：
 * - 模板内容就是 Markdown / 二维表，改内容不用碰 OOXML；
 * - 变量用 `{{key}}`，没传就用默认值，绝不留 `{{...}}` 在成品里；
 * - 不认识的模板 id 返回 null，由调用方报错并列出可用模板。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tablesFromMarkdown } from '../docx-create.js'

export interface OfficeTemplateInfo {
  readonly id: string
  readonly name: string
  readonly kind: 'docx' | 'xlsx'
  readonly summary: string
  /** 模型/用户口头叫法，用来做模糊匹配（「周报」「会议纪要」）。 */
  readonly keywords: readonly string[]
  /** 支持的可替换变量，按出现顺序。 */
  readonly variables: readonly string[]
}

export interface OfficeTemplateTextInput {
  readonly kind: 'docx'
  readonly markdown: string
  readonly title: string
  readonly toc: boolean
  readonly pageNumbers: boolean
}

export interface OfficeTemplateSheetInput {
  readonly kind: 'xlsx'
  readonly sheets: Array<{ name: string; rows: Array<Array<string | number | null | undefined>> }>
}

export type OfficeTemplateOutput = OfficeTemplateTextInput | OfficeTemplateSheetInput

const WEEKLY = `# {{title}}

{{period}} · {{author}}

## 一、本周完成

1. 
2. 

## 二、问题与风险

| 事项 | 影响 | 当前处理 |
| --- | --- | --- |
|  |  |  |

## 三、下周计划

1. 
2. 
`

const MINUTES = `# {{title}}

时间：{{date}}　地点：{{place}}
主持：{{host}}　记录：{{author}}
参会：{{attendees}}

## 一、议题

1. 

## 二、讨论与结论

## 三、待办事项

| 事项 | 负责人 | 截止时间 |
| --- | --- | --- |
|  |  |  |
`

const REPORT = `# {{title}}

{{author}} · {{date}}

## 一、总体情况

## 二、主要进展

1. 
2. 

## 三、关键数据

| 指标 | 目标 | 实际 | 差异 |
| --- | --- | --- | --- |
|  |  |  |  |

## 四、问题与风险

## 五、下一步安排

`

const LEDGER_ROWS: Array<Array<string | number | null | undefined>> = [
  ['序号', '发现日期', '位置', '问题描述', '等级', '责任人', '整改期限', '状态'],
  [1, '', '', '', '一般', '', '', '待整改'],
]

const CHECKLIST_ROWS: Array<Array<string | number | null | undefined>> = [
  ['序号', '任务', '负责人', '开始时间', '截止时间', '状态', '备注'],
  [1, '', '', '', '', '未开始', ''],
]

interface TemplateDefinition extends OfficeTemplateInfo {
  build(vars: Record<string, string>): OfficeTemplateOutput
}

function todayLabel(): string {
  const now = new Date()
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`
}

function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([\w-]+)\}\}/g, (_match, key: string) => vars[key] ?? '')
}

function textVars(input: Record<string, string>, info: { name: string }): Record<string, string> {
  const vars: Record<string, string> = {
    date: todayLabel(),
    period: `统计周期：${todayLabel()}`,
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' && value.trim()) vars[key] = value.trim()
  }
  if (!vars.title) vars.title = info.name
  return vars
}

const DEFINITIONS: readonly TemplateDefinition[] = [
  {
    id: 'weekly',
    name: '周报',
    kind: 'docx',
    summary: '本周完成 / 问题与风险 / 下周计划，带目录与页码',
    keywords: ['周报', '工作周报', '周总结', 'weekly'],
    variables: ['title', 'period', 'author'],
    build: (input) => {
      const vars = textVars(input, { name: '周报' })
      return { kind: 'docx', markdown: fill(WEEKLY, vars), title: vars.title, toc: true, pageNumbers: true }
    },
  },
  {
    id: 'minutes',
    name: '会议纪要',
    kind: 'docx',
    summary: '时间地点、参会人、议题、结论、待办表格',
    keywords: ['会议纪要', '纪要', '会议记录', 'minutes'],
    variables: ['title', 'date', 'place', 'host', 'author', 'attendees'],
    build: (input) => {
      const vars = textVars(input, { name: '会议纪要' })
      return { kind: 'docx', markdown: fill(MINUTES, vars), title: vars.title, toc: false, pageNumbers: true }
    },
  },
  {
    id: 'report',
    name: '工作汇报',
    kind: 'docx',
    summary: '总体情况 / 进展 / 关键数据 / 问题 / 下一步',
    keywords: ['工作汇报', '汇报', '工作报告', '总结报告', 'report'],
    variables: ['title', 'author', 'date'],
    build: (input) => {
      const vars = textVars(input, { name: '工作汇报' })
      return { kind: 'docx', markdown: fill(REPORT, vars), title: vars.title, toc: true, pageNumbers: true }
    },
  },
  {
    id: 'ledger',
    name: '隐患台账',
    kind: 'xlsx',
    summary: '隐患记录八列：发现日期 / 位置 / 描述 / 等级 / 责任人 / 期限 / 状态',
    keywords: ['隐患台账', '台账', '隐患清单', '问题台账', 'ledger'],
    variables: [],
    build: () => ({
      kind: 'xlsx',
      sheets: [{ name: '隐患台账', rows: LEDGER_ROWS.map((row) => [...row]) }],
    }),
  },
  {
    id: 'checklist',
    name: '任务清单',
    kind: 'xlsx',
    summary: '任务排期七列：任务 / 负责人 / 起止 / 状态 / 备注',
    keywords: ['任务清单', '待办', '排期', 'checklist', '任务表'],
    variables: [],
    build: () => ({
      kind: 'xlsx',
      sheets: [{ name: '任务清单', rows: CHECKLIST_ROWS.map((row) => [...row]) }],
    }),
  },
]

export function listOfficeTemplates(): OfficeTemplateInfo[] {
  return [...DEFINITIONS.map(({ build: _build, ...info }) => ({ ...info })), ...customTemplates().map(customInfo)]
}

/** 按 id / 名称 / 关键词找一个模板；`模板` 这类泛称匹配不到，返回 null。 */
export function findOfficeTemplate(query: string): OfficeTemplateInfo | null {
  const needle = query.trim().toLowerCase()
  if (!needle) return null
  const custom = customTemplates().find((item) => matchesCustom(item, needle))
  if (custom) return customInfo(custom)
  const exact = DEFINITIONS.find((item) => item.id.toLowerCase() === needle || item.name.toLowerCase() === needle)
  if (exact) return stripBuild(exact)
  const fuzzy = DEFINITIONS.find(
    (item) =>
      item.keywords.some((keyword) => keyword.toLowerCase() === needle) ||
      item.keywords.some((keyword) => keyword.length >= 2 && (needle.includes(keyword.toLowerCase()) || keyword.toLowerCase().includes(needle))) ||
      item.name.toLowerCase().includes(needle) ||
      needle.includes(item.name.toLowerCase()),
  )
  return fuzzy ? stripBuild(fuzzy) : null
}

function stripBuild(definition: TemplateDefinition): OfficeTemplateInfo {
  const { build: _build, ...info } = definition
  return { ...info }
}

/**
 * 用户自定义模板目录。
 *
 * 模板就是一份带头部的 Markdown，丢进目录即可用，不改代码、不重启服务端：
 *
 *   ---
 *   id: monthly
 *   name: 月报
 *   kind: docx          // docx（默认）/ xlsx
 *   keywords: 月报, 月度总结
 *   toc: false          // docx 是否插目录域
 *   sheet: 月报          // xlsx 工作表名，默认用 name
 *   ---
 *   # {{title}}
 *   ...
 *
 * 头部只认 `key: value`，不引 yaml 库；xlsx 模板正文必须是 Markdown 表格，
 * 否则整份模板不加载（宁可不出现，也不生成一张空表）。
 * 目录优先级：EAB_TEMPLATE_DIR > EAB_HOME/templates > 仓库 .eab-dev/templates。
 */
export function officeTemplatesDir(): string {
  const explicit = (process.env.EAB_TEMPLATE_DIR ?? '').trim()
  if (explicit) return resolve(explicit)
  const home = (process.env.EAB_HOME ?? '').trim()
  if (home) return join(resolve(home), 'templates')
  return join(fileURLToPath(new URL('../../../../.eab-dev', import.meta.url)), 'templates')
}

interface CustomTemplateDefinition extends OfficeTemplateInfo {
  readonly body: string
  readonly toc: boolean
  readonly sheetName: string | null
  readonly file: string
}

/** 解析一份自定义模板；结构不合法（缺正文、xlsx 没有表格）返回 null。 */
function parseCustomTemplate(file: string, raw: string): CustomTemplateDefinition | null {
  const text = raw.replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  const meta: Record<string, string> = {}
  let bodyStart = 0
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const matched = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim())
        if (matched) meta[matched[1].toLowerCase()] = matched[2].trim()
      }
      bodyStart = end + 1
    }
  }
  const body = lines.slice(bodyStart).join('\n').trim()
  if (!body) return null
  const fallbackId = basename(file, extname(file)).trim() || 'custom'
  const id = (meta.id || fallbackId).replace(/\s+/g, '-')
  const name = meta.name || id
  const kind = meta.kind?.toLowerCase() === 'xlsx' ? 'xlsx' : 'docx'
  const sheetName = kind === 'xlsx' ? meta.sheet || name : null
  if (kind === 'xlsx' && !tablesFromMarkdown(body, sheetName ?? name)) return null
  const splitList = (value: string | undefined): string[] =>
    (value ?? '')
      .split(/[,，、]/)
      .map((item) => item.trim())
      .filter(Boolean)
  const keywords = splitList(meta.keywords)
  const variables = splitList(meta.variables).length > 0
    ? splitList(meta.variables)
    : [...new Set([...body.matchAll(/\{\{([\w-]+)\}\}/g)].map((matched) => matched[1]))]
  const firstLine = body.split('\n').find((line) => line.trim()) ?? ''
  const summary = meta.summary || firstLine.replace(/^#+\s*/, '').replace(/\{\{.*?\}\}/g, '').trim() || name
  return {
    id,
    name,
    kind,
    summary,
    keywords: keywords.length > 0 ? keywords : [name, id],
    variables,
    body,
    toc: meta.toc === 'true',
    sheetName,
    file,
  }
}

let customCache: { key: string; items: CustomTemplateDefinition[] } | null = null

/** 扫目录读自定义模板；按「文件名 + mtime + 目录」做缓存，改文件即刻生效。 */
function customTemplates(): CustomTemplateDefinition[] {
  const dir = officeTemplatesDir()
  let names: string[] = []
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
  const files = names.map((name) => join(dir, name))
  let key = dir
  for (const file of files) {
    let mtime = 0
    try {
      mtime = statSync(file).mtimeMs
    } catch {
      mtime = -1
    }
    key += `|${file}:${mtime}`
  }
  if (customCache?.key === key) return customCache.items
  const builtinIds = new Set(DEFINITIONS.map((item) => item.id.toLowerCase()))
  const items: CustomTemplateDefinition[] = []
  for (const file of files) {
    let raw = ''
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const parsed = parseCustomTemplate(file, raw)
    if (!parsed) continue
    const lower = parsed.id.toLowerCase()
    // 内置模板优先：同 id 的自定义模板忽略，避免用户改坏「周报」这种常用入口
    if (builtinIds.has(lower) || items.some((item) => item.id.toLowerCase() === lower)) continue
    items.push(parsed)
  }
  customCache = { key, items }
  return items
}

function customInfo(definition: CustomTemplateDefinition): OfficeTemplateInfo {
  return {
    id: definition.id,
    name: definition.name,
    kind: definition.kind,
    summary: definition.summary,
    keywords: definition.keywords,
    variables: definition.variables,
  }
}

function matchesCustom(definition: CustomTemplateDefinition, needle: string): boolean {
  const id = definition.id.toLowerCase()
  const name = definition.name.toLowerCase()
  if (id === needle || name === needle) return true
  if (definition.keywords.some((keyword) => keyword.toLowerCase() === needle)) return true
  if (name.includes(needle) || needle.includes(name)) return true
  return definition.keywords.some(
    (keyword) => keyword.length >= 2 && (needle.includes(keyword.toLowerCase()) || keyword.toLowerCase().includes(needle)),
  )
}

/** 渲染模板；模板不存在返回 null。 */
export function renderOfficeTemplate(templateId: string, variables: Record<string, string> = {}): OfficeTemplateOutput | null {
  const needle = templateId.trim().toLowerCase()
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(variables)) {
    if (value !== undefined && value !== null) clean[key] = String(value)
  }
  const custom = customTemplates().find((item) => matchesCustom(item, needle))
  if (custom) {
    const vars = textVars(clean, { name: custom.name })
    const markdown = fill(custom.body, vars)
    if (custom.kind === 'xlsx') {
      const sheets = tablesFromMarkdown(markdown, custom.sheetName ?? custom.name)
      if (!sheets) return null
      return { kind: 'xlsx', sheets: sheets.map((sheet) => ({ name: sheet.name, rows: [...sheet.rows] })) }
    }
    return { kind: 'docx', markdown, title: vars.title, toc: custom.toc, pageNumbers: true }
  }
  const definition =
    DEFINITIONS.find((item) => item.id.toLowerCase() === needle || item.name.toLowerCase() === needle) ??
    DEFINITIONS.find((item) => item.keywords.some((keyword) => keyword.toLowerCase() === needle))
  if (!definition) return null
  return definition.build(clean)
}

/** 给工具描述用的一行清单：`周报(weekly, docx)`；自定义模板追加在后面并标 `自定义`。 */
export function describeOfficeTemplates(): string {
  const builtin = DEFINITIONS.map((item) => `${item.name}(${item.id}, ${item.kind})`)
  const custom = customTemplates().map((item) => `${item.name}(${item.id}, ${item.kind}, 自定义)`)
  return [...builtin, ...custom].join('、')
}
