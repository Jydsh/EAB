/**
 * 工具结果一行摘要簇。
 *
 * 从 routes/chat.ts 外迁：把各类工具返回的结构化结果投影成界面卡片一行可读文案，
 * 纯 Record 解析与字符串拼接，不碰 DB、模块级 Map 或全局状态；批次工具名复用 batch-results 常量。
 */
import { BATCH_ANALYZE_TOOL_NAME, BATCH_READ_TOOL_NAME } from '../tool/batch-results.js'

/** 联网工具卡的一行摘要；模型仍拿到完整 JSON，界面不再展示大段原始字段。 */
export function summarizeWebToolResult(functionName: string, value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (functionName === 'web_fetch' || functionName === 'web.fetch') {
    const title = String(record.title ?? '').trim()
    const finalUrl = String(record.finalUrl ?? record.url ?? '').trim()
    const text = typeof record.text === 'string' ? record.text : ''
    return ['网页', title || finalUrl, `${text.length} 字`, record.truncated === true ? '已截断' : '']
      .filter(Boolean)
      .join(' · ')
  }
  if (functionName === 'web_search' || functionName === 'web.search') {
    const query = String(record.query ?? '').trim()
    if (record.configured === false) return '联网搜索未配置 · 需要管理员配置搜索服务'
    const results = Array.isArray(record.results) ? record.results : []
    return ['联网搜索', query ? `“${query}”` : '', `${results.length} 条结果`].filter(Boolean).join(' · ')
  }
  return null
}

export function summarizeFsSearchToolResult(functionName: string, value: unknown): string | null {
  if (functionName !== 'fs_search' && functionName !== 'fs.search') return null
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.error) return null
  const matched = Math.max(0, Number(record.matched) || (Array.isArray(record.results) ? record.results.length : 0))
  const scanned = Math.max(0, Number(record.scanned) || 0)
  const seconds = Math.max(0, Number(record.elapsedMs) || 0) / 1000
  const roots = Array.isArray(record.roots) ? record.roots.map((item) => String(item ?? '')).filter(Boolean) : []
  const where = roots.length > 1 ? '全部固定磁盘' : roots[0] ?? '本机'
  const query = String(record.query ?? '').trim()
  const matchedText = matched > 0 ? `找到 ${matched.toLocaleString('en-US')} 个文件` : '没有找到匹配文件'
  return `${matchedText}｜${query ? `“${query}”· ` : ''}${where}` +
    (scanned > 0 ? `，扫描 ${scanned.toLocaleString('en-US')} 个条目` : '') +
    (seconds >= 0.1 ? `，用时 ${seconds.toFixed(1)}s` : '') +
    (record.timeLimitHit === true ? '（到时间预算上限，结果可能不全）' : '') +
    (record.truncated === true ? '（已达到条数上限）' : '')
}

export function summarizeFsBrowseToolResult(functionName: string, value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.error) return null
  if (functionName === 'fs_list' || functionName === 'fs.list') {
    const path = String(record.path ?? '').trim()
    if (!path) return null
    const entries = Array.isArray(record.entries) ? record.entries : []
    const dirs = entries.filter((item) => (item as { type?: unknown })?.type === 'dir').length
    const files = entries.length - dirs
    const total = Math.max(0, Number(record.total) || entries.length)
    const parts = [`列出 ${path}`, `${files} 个文件${dirs ? ` · ${dirs} 个文件夹` : ''}`]
    if (total > entries.length) parts.push(`共 ${total.toLocaleString('en-US')} 项，只展示了前 ${entries.length} 项`)
    const hidden = Math.max(0, Number(record.hiddenSensitive) || 0)
    if (hidden > 0) parts.push(`另有 ${hidden} 个敏感文件未列出`)
    return parts.join('｜')
  }
  if (functionName === 'fs_read' || functionName === 'fs.read') {
    const path = String(record.path ?? '').trim()
    if (!path) return null
    const size = Math.max(0, Number(record.size) || 0)
    const readBytes = Math.max(0, Number(record.readBytes) || 0)
    const encoding = String(record.encoding ?? '').trim()
    const kb = (bytes: number) => (bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`)
    const parts = [`读取 ${path}`, `${kb(size)}${readBytes < size ? `（本次 ${kb(readBytes)}）` : ''}`]
    if (encoding && encoding !== 'utf-8') parts.push(encoding.toUpperCase())
    if (record.truncated === true) parts.push('还有后续，可接着读')
    return parts.join('｜')
  }
  if (functionName === 'fs_archive' || functionName === 'fs.archive') {
    const path = String(record.path ?? '').trim()
    if (!path) return null
    const size = Math.max(0, Number(record.size) || 0)
    const source = String(record.source ?? '').trim()
    const total = Math.max(0, Number(record.totalBytes) || 0)
    const ratio = total > 0 && size > 0 ? Math.round((size / total) * 100) : 0
    const parts = [`打包 ${source || path}`, `→ ${path}`, `${size.toLocaleString('en-US')} B`]
    if (ratio > 0) parts.push(`${ratio}%`)
    if (record.undoable === false) parts.push('未留撤回记录')
    return parts.join('｜')
  }
  if (functionName === 'fs_unpack' || functionName === 'fs.unpack') {
    const path = String(record.path ?? '').trim()
    if (!path) return null
    const files = Math.max(0, Number(record.files) || 0)
    const entries = Math.max(0, Number(record.entries) || 0)
    const parts = [`解压 ${path}`, `${files} 个文件`]
    if (entries > files) parts.push(`共 ${entries} 个条目`)
    if (record.undoable === false) parts.push('条目过多，未留撤回记录')
    return parts.join('｜')
  }
  return null
}

export function summarizeWorkspaceReadToolResult(functionName: string, value: unknown): string | null {
  if (
    functionName !== 'workspace_read' &&
    functionName !== 'workspace.read' &&
    functionName !== 'project.read' &&
    functionName !== 'project_read'
  ) return null
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.error) return null
  const path = String(record.path ?? '').trim()
  if (!path) return null
  const mode = String(record.mode ?? '').trim()
  if (mode === 'analyze' || mode === 'overview') {
    const totalChars = Math.max(0, Number(record.totalChars) || 0)
    const totalLines = Math.max(0, Number(record.totalLines) || 0)
    const chunks = Math.max(0, Number(record.chunks) || 0)
    const failedChunks = Math.max(0, Number(record.failedChunks) || 0)
    const coverage = String(record.coverage ?? '').trim()
    const totalRows = Math.max(0, Number(record.totalRows) || 0)
    return `分析 ${path}｜全文 ${totalChars.toLocaleString('en-US')} 字符 / ${totalLines.toLocaleString('en-US')} 行` +
      (totalRows > 0 ? ` / ${totalRows.toLocaleString('en-US')} 条记录` : '') +
      (chunks > 0 ? ` / ${chunks} 段` : '') +
      (failedChunks > 0 ? `，${failedChunks} 段失败` : '') +
      (coverage ? `｜${coverage}` : '')
  }
  const totalLines = Math.max(0, Number(record.totalLines) || 0)
  const startLine = Math.max(1, Number(record.startLine) || 1)
  const endLine = Math.max(0, Number(record.endLine) || 0)
  const truncatedByBytes = record.truncatedByBytes === true
  const longLines = Math.max(0, Number(record.longLines) || 0)
  const nextOffset = record.nextOffset === null || record.nextOffset === undefined
    ? null
    : Math.max(1, Number(record.nextOffset) || 1)
  if (totalLines === 0) return `读取 ${path}｜空文件`
  const full = startLine === 1 && endLine >= totalLines && !truncatedByBytes
  const notes = [
    endLine < totalLines ? `剩余 ${totalLines - endLine} 行` : '',
    truncatedByBytes ? '达到 50 KB 输出上限' : '',
    longLines > 0 ? `${longLines} 行超长已截断` : '',
  ].filter(Boolean)
  const noteText = notes.length > 0 ? `（${notes.join('，')}）` : ''
  const range = full ? `全文 ${totalLines} 行` : `第 ${startLine}–${endLine} 行 / 共 ${totalLines} 行`
  const next = nextOffset ? `｜继续 offset=${nextOffset}` : ''
  return `读取 ${path}｜${range}${noteText}${next}`
}

/**
 * 批次工具的结果对用户只展示“对象 + 范围 + 覆盖”，不把一整段 JSON 塞进工具卡。
 * 这样消息里一行就能看出读了哪一段、全量分析了几批、有没有失败。
 */
export function summarizeBatchToolResult(functionName: string, value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const kind = record.kind === 'text' ? 'text' : 'rows'

  if (functionName === BATCH_READ_TOOL_NAME) {
    const batchId = String(record.batchId ?? '').trim()
    const offset = Math.max(0, Number(record.offset) || 0)
    const remaining = Math.max(0, Number(record.remaining) || 0)
    const prefix = batchId ? `批次 ${batchId}｜` : ''
    if (kind === 'text') {
      const totalChars = Math.max(0, Number(record.totalChars) || 0)
      const text = typeof record.text === 'string' ? record.text : ''
      const start = text ? offset + 1 : offset
      const end = offset + text.length
      return `${prefix}文本第 ${start}–${end} 字符 / 共 ${totalChars} 字符（剩余 ${remaining}）`
    }
    const totalRows = Math.max(0, Number(record.totalRows) || 0)
    const rows = Array.isArray(record.rows) ? record.rows.length : 0
    const start = rows > 0 ? offset + 1 : offset
    const end = offset + rows
    return `${prefix}记录第 ${start}–${end} 条 / 共 ${totalRows} 条（剩余 ${remaining}）`
  }

  if (functionName === BATCH_ANALYZE_TOOL_NAME) {
    const chunks = Math.max(0, Number(record.chunks) || 0)
    const failed = Math.max(0, Number(record.failedChunks) || 0)
    const total =
      kind === 'text'
        ? `${Math.max(0, Number(record.totalChars) || 0)} 字符`
        : `${Math.max(0, Number(record.totalRows) || 0)} 行`
    const head = `全量分批分析｜${chunks} ${kind === 'text' ? '段' : '批'} / 失败 ${failed}｜${total}｜覆盖 ${chunks}/${chunks}`
    const answer = typeof record.answer === 'string' ? record.answer.trim() : ''
    if (!answer) return head
    return `${head}\n${answer.length > 300 ? `${answer.slice(0, 300)}…` : answer}`
  }

  return null
}

/**
 * 文件搜索工具只占一行：命中数、扫描文件数和首个 path:line。
 * 读取的摘要由 summarizeWorkspaceReadToolResult 生成，界面卡片另用 trace.view 的结构化范围。
 */
export function summarizeWorkspaceFileToolResult(functionName: string, value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (functionName === 'project.list' || functionName === 'project_list') {
    if (record.error) return null
    const entries = Array.isArray(record.entries) ? record.entries : []
    const dirs = entries.filter((item) => (item as Record<string, unknown>)?.type === 'dir').length
    const files = entries.length - dirs
    const total = Math.max(0, Number(record.total) || entries.length)
    const scope = String(record.path ?? '').trim() || '项目根'
    const truncated = record.truncated === true || total > entries.length
    return `列出 ${scope}｜${files} 个文件${dirs > 0 ? `、${dirs} 个目录` : ''}` +
      (truncated ? `（显示 ${entries.length} / 共 ${total} 项）` : '')
  }
  if (
    functionName === 'workspace_search' ||
    functionName === 'workspace.search' ||
    functionName === 'project.search' ||
    functionName === 'project_search'
  ) {
    const query = String(record.query ?? '').trim()
    if (!query || record.error) return null
    const count = Math.max(0, Number(record.count) || 0)
    const total = Math.max(0, Number(record.total) || count)
    const files = Math.max(0, Number(record.filesScanned) || 0)
    const scope = String(record.path ?? '').trim()
    const matches = Array.isArray(record.matches) ? record.matches : []
    const first = matches[0] as Record<string, unknown> | undefined
    const firstHit =
      first && typeof first.path === 'string'
        ? `｜首个 ${first.path}:${Math.max(1, Number(first.line) || 1)}`
        : ''
    const hitText =
      total > count
        ? `显示 ${count} 条 / 共 ${total} 处命中（已截断）`
        : `${total} 处命中`
    const mode = record.regex === true ? '正则' : '关键词'
    const nameMatches = (Array.isArray(record.nameMatches) ? record.nameMatches : [])
      .map((item) => String((item as Record<string, unknown>)?.path ?? ''))
      .filter(Boolean)
    const nameHit = nameMatches.length > 0
      ? `｜文件名命中 ${nameMatches.length} 个${nameMatches[0] ? `：${nameMatches[0]}` : ''}`
      : ''
    const budget = record.timeLimitHit === true ? '｜达到 30 秒搜索预算' : ''
    return `搜索“${query}”${mode === '正则' ? '（正则）' : ''}｜${hitText}${nameHit}｜扫描 ${files} 个文件${scope ? `｜范围 ${scope}` : ''}${firstHit}${budget}`
  }
  return null
}
