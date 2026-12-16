/**
 * 会话导出（D19）：把一条会话的消息、思考、工具调用、附件、引用、用量一起落成可读的 Markdown
 * 或结构化 JSON。
 *
 * 为什么单独成文件：`routes/chat.ts` 已经 700KB，导出只是纯数据变换（不碰 db、不碰 fastify），
 * 放在这里可以被单测直接调用，也方便以后加 HTML / DOCX 目标格式。
 */

import { sanitizeToolLeak } from '@eab/domain'

export type ExportMessageRow = {
  id: string
  role: string
  text: string
  model_id?: string | null
  model_name?: string | null
  meta_json?: string | null
  created_at: number
}

export type ExportSessionRow = {
  id: string
  title: string
  source?: string | null
  space_kind?: string | null
  project_mode?: string | null
  environment?: string | null
  model_id?: string | null
  created_at?: number | null
  last_message_at?: number | null
}

/** 工具参数/结果在导出里只保留可读摘要，超出部分截断，避免单条消息撑出几 MB。 */
const ARG_LIMIT = 600
const REASONING_LIMIT = 20000

/**
 * 导出正文同样要清「工具调用协议被当正文写出来」的脏文本 —— 导出件会被转发、存档，
 * 里面留着 `<tool_call>` 比界面上露出来更糟。清的是 assistant 角色，用户原话不动。
 */
function bodyOf(row: ExportMessageRow): string {
  const raw = String(row.text ?? '')
  return row.role === 'assistant' ? sanitizeToolLeak(raw) : raw
}

function pad2(value: number) {
  return String(value).padStart(2, '0')
}

/** 服务端本地时区，格式 `2026-12-05 16:20`。 */
export function formatStamp(ms: number | null | undefined) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value <= 0) return ''
  const date = new Date(value)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function formatDuration(ms: number | null | undefined) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return ''
  if (value < 1000) return `${Math.round(value)}ms`
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`
  const minutes = Math.floor(value / 60_000)
  const seconds = Math.round((value % 60_000) / 1000)
  return `${minutes}m${pad2(seconds)}s`
}

function clip(text: unknown, limit: number) {
  const value = typeof text === 'string' ? text : text == null ? '' : JSON.stringify(text)
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…（已截断，共 ${value.length} 字符）`
}

function parseMeta(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

type ToolCallView = {
  name: string
  toolId: string
  status: string
  summary: string
  durationMs: number | null
  args: string
}

function toolCallsOf(meta: Record<string, unknown> | null): ToolCallView[] {
  const raw = meta?.toolCalls
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      name: String(item.name ?? item.toolId ?? '工具'),
      toolId: String(item.toolId ?? ''),
      status: String(item.status ?? ''),
      summary: clip(item.summary ?? '', 200),
      durationMs: Number.isFinite(Number(item.durationMs)) ? Number(item.durationMs) : null,
      args: clip(item.args ?? '', ARG_LIMIT),
    }))
}

type AttachmentView = { name: string; size: number | null; type: string }

function attachmentsOf(meta: Record<string, unknown> | null): AttachmentView[] {
  const raw = meta?.attachments
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      name: String(item.name ?? '附件'),
      size: Number.isFinite(Number(item.size)) ? Number(item.size) : null,
      type: String(item.type ?? item.kind ?? ''),
    }))
}

type CitationView = { index: number; title: string; url: string }

function citationsOf(meta: Record<string, unknown> | null): CitationView[] {
  const raw = meta?.citations
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const list: CitationView[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const url = String(record.url ?? '').trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    list.push({ index: list.length + 1, title: String(record.title ?? url).trim() || url, url })
  }
  return list
}

function planOf(meta: Record<string, unknown> | null) {
  const plan = meta?.plan
  if (!plan || typeof plan !== 'object') return null
  const record = plan as Record<string, unknown>
  const steps = Array.isArray(record.steps) ? record.steps : []
  return {
    title: String(record.title ?? '').trim(),
    status: String(record.status ?? '').trim(),
    steps: steps
      .filter((step): step is Record<string, unknown> => Boolean(step) && typeof step === 'object')
      .map((step) => ({
        seq: Number(step.seq ?? 0),
        title: String(step.title ?? ''),
        status: String(step.status ?? ''),
        detail: clip(step.detail ?? '', 300),
      })),
  }
}

function tokensOf(meta: Record<string, unknown> | null) {
  const tokens = meta?.tokens
  if (!tokens || typeof tokens !== 'object') return null
  const record = tokens as Record<string, unknown>
  const prompt = Number(record.prompt)
  const completion = Number(record.completion)
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null
  return {
    prompt: Number.isFinite(prompt) ? prompt : 0,
    completion: Number.isFinite(completion) ? completion : 0,
  }
}

function timingOf(meta: Record<string, unknown> | null) {
  const timing = meta?.timing
  if (!timing || typeof timing !== 'object') return null
  const record = timing as Record<string, unknown>
  const wall = Number(record.wallMs)
  const ttft = Number(record.ttftMs)
  return {
    wallMs: Number.isFinite(wall) ? wall : null,
    ttftMs: Number.isFinite(ttft) ? ttft : null,
  }
}

function reasoningOf(meta: Record<string, unknown> | null) {
  const reasoning = meta?.reasoning
  if (typeof reasoning !== 'string') return ''
  return clip(reasoning.trim(), REASONING_LIMIT)
}

function roleLabel(role: string) {
  if (role === 'user') return '用户'
  if (role === 'assistant') return '助手'
  if (role === 'system') return '系统'
  if (role === 'tool') return '工具'
  return role || '消息'
}

function spaceLabel(session: ExportSessionRow) {
  const kind = String(session.space_kind ?? '')
  const environment = String(session.environment ?? '')
  const base = kind === 'local' ? '本地空间' : kind === 'none' ? '无空间' : '云空间'
  const where = environment === 'local' ? '本地电脑' : environment === 'cloud' ? '云电脑' : ''
  return where ? `${base} · ${where}` : base
}

export function exportFileName(session: ExportSessionRow, ext: 'md' | 'json') {
  const raw = String(session.title ?? '').replace(/[\r\n\t]+/g, ' ').trim() || session.id
  const safe = raw
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
  return `${safe || session.id}.${ext}`
}

/** RFC 5987 的 `filename*`，标题里有中文时不至于被浏览器拼成乱码。 */
export function contentDisposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]+/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

export function buildSessionMarkdown(
  session: ExportSessionRow,
  rows: ExportMessageRow[],
  options: { exportedAt?: number } = {},
) {
  const lines: string[] = []
  const exportedAt = options.exportedAt ?? Date.now()
  lines.push(`# ${String(session.title ?? '').trim() || '未命名对话'}`, '')
  const meta: string[] = [`导出时间 ${formatStamp(exportedAt)}`, `共 ${rows.length} 条消息`, spaceLabel(session)]
  if (session.model_id) meta.push(`模型 ${session.model_id}`)
  if (session.created_at) meta.push(`创建于 ${formatStamp(Number(session.created_at))}`)
  lines.push(`> ${meta.join(' · ')}`, '')
  lines.push(`> 会话 ID \`${session.id}\``, '', '---', '')

  rows.forEach((row, index) => {
    const parsed = parseMeta(row.meta_json)
    const stamp = formatStamp(row.created_at)
    const head: string[] = [`${index + 1}. ${roleLabel(row.role)}`]
    if (stamp) head.push(stamp)
    if (row.role === 'assistant') {
      if (row.model_name) head.push(row.model_name)
      const timing = timingOf(parsed)
      if (timing?.wallMs) head.push(`耗时 ${formatDuration(timing.wallMs)}`)
      const tokens = tokensOf(parsed)
      if (tokens) head.push(`tokens ${tokens.prompt}→${tokens.completion}`)
    }
    lines.push(`## ${head.join(' · ')}`, '')

    const attachments = attachmentsOf(parsed)
    if (attachments.length) {
      lines.push('**附件**', '')
      for (const item of attachments) {
        const size = item.size ? `（${(item.size / 1024).toFixed(1)} KB）` : ''
        lines.push(`- \`${item.name}\`${size}${item.type ? ` · ${item.type}` : ''}`)
      }
      lines.push('')
    }

    const body = bodyOf(row).trim()
    if (body) lines.push(body, '')

    const reasoning = reasoningOf(parsed)
    if (reasoning) {
      lines.push('**思考**', '')
      for (const line of reasoning.split('\n')) lines.push(line.trim() ? `> ${line}` : '>')
      lines.push('')
    }

    const toolCalls = toolCallsOf(parsed)
    if (toolCalls.length) {
      lines.push(`**工具调用（${toolCalls.length}）**`, '')
      toolCalls.forEach((call, callIndex) => {
        const status = call.status === 'done' ? 'ok' : call.status || 'unknown'
        const parts = [`${callIndex + 1}. \`${call.toolId || call.name}\` ${status}`]
        if (call.durationMs != null) parts.push(formatDuration(call.durationMs))
        if (call.summary) parts.push(call.summary)
        lines.push(parts.join(' · '))
        if (call.args && call.args !== '{}') lines.push(`   - 参数：\`${call.args.replace(/`/g, "'")}\``)
      })
      lines.push('')
    }

    const plan = planOf(parsed)
    if (plan?.steps?.length) {
      lines.push(`**计划：${plan.title || '未命名'}（${plan.status || '—'}）**`, '')
      for (const step of plan.steps) {
        const mark = step.status === 'done' ? 'x' : ' '
        lines.push(`- [${mark}] ${step.seq}. ${step.title}`)
      }
      lines.push('')
    }

    const citations = citationsOf(parsed)
    if (citations.length) {
      lines.push('**引用**', '')
      for (const item of citations) lines.push(`- [${item.index}] ${item.title} — ${item.url}`)
      lines.push('')
    }
    lines.push('---', '')
  })

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}

export function buildSessionJson(
  session: ExportSessionRow,
  rows: ExportMessageRow[],
  options: { exportedAt?: number } = {},
) {
  const exportedAt = options.exportedAt ?? Date.now()
  return {
    format: 'eab.chat.session',
    version: 1,
    exportedAt: new Date(exportedAt).toISOString(),
    session: {
      id: session.id,
      title: String(session.title ?? '').trim(),
      source: session.source ?? null,
      space: session.space_kind ?? null,
      projectMode: session.project_mode ?? null,
      environment: session.environment ?? null,
      modelId: session.model_id ?? null,
      createdAt: session.created_at ? new Date(Number(session.created_at)).toISOString() : null,
      lastMessageAt: session.last_message_at ? new Date(Number(session.last_message_at)).toISOString() : null,
      messageCount: rows.length,
    },
    messages: rows.map((row) => {
      const parsed = parseMeta(row.meta_json)
      return {
        id: row.id,
        role: row.role,
        at: new Date(Number(row.created_at)).toISOString(),
        model: row.model_name ?? null,
        text: bodyOf(row),
        reasoning: reasoningOf(parsed) || null,
        attachments: attachmentsOf(parsed),
        toolCalls: toolCallsOf(parsed).map((call) => ({
          toolId: call.toolId,
          name: call.name,
          status: call.status,
          durationMs: call.durationMs,
          summary: call.summary,
          args: call.args,
        })),
        plan: planOf(parsed),
        citations: citationsOf(parsed),
        tokens: tokensOf(parsed),
        timing: timingOf(parsed),
        rounds: Number.isFinite(Number(parsed?.rounds)) ? Number(parsed?.rounds) : null,
        stopReason: typeof parsed?.stopReason === 'string' ? parsed?.stopReason : null,
      }
    }),
  }
}
