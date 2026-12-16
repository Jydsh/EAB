/**
 * 工具调用完成后、模型返回空正文时的事实化回退文案簇。
 *
 * 从 routes/chat.ts 外迁：纯 JSON 解析与字符串投影，不碰 DB、模块级 Map 或全局状态。
 */

export interface CompletedToolCallForText {
  name: string
  toolId?: string
  summary?: string
}

function clipText(value: unknown, max = 48): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 模型在工具成功后偶发返回空正文。这里把已知的结构化结果压缩成可读事实，
 * 不再把“请再发一次”丢给用户，也不编造工具没有返回的格式保证。
 */
export function describeCompletedToolCall(call: CompletedToolCallForText): string | null {
  const summary = String(call.summary ?? '').trim()
  if (!summary) return null
  if (!summary.startsWith('{') && !summary.startsWith('[')) {
    return `已完成：${clipText(summary, 160)}`
  }
  try {
    const data = JSON.parse(summary) as Record<string, unknown>
    if (call.toolId === 'office.replace' && typeof data.nextText === 'string') {
      const element = String(data.elementId ?? '目标元素')
      const previous = clipText(data.previousText)
      const next = clipText(data.nextText)
      const count = Number(data.replacements)
      const scope = Number.isFinite(count) && count > 1 ? `，共替换 ${count} 处` : ''
      const saved = data.saved === true ? '，文件已保存' : ''
      return `已完成替换：${element} 从「${previous}」改为「${next}」${scope}${saved}。`
    }
    if (data.wrote === true) {
      const target = clipText(data.name ?? data.relPath ?? data.elementId ?? data.path, 60)
      return `已完成「${call.name}」${target ? `：${target}` : ''}，文件已写入并保存。`
    }
    if (call.toolId === 'office.find' && Array.isArray(data.matches)) {
      const matches = data.matches as Array<Record<string, unknown>>
      const first = matches[0]
      const element = first ? String(first.elementId ?? '') : ''
      return `已找到 ${matches.length} 处${element ? `，首个位置为 ${element}` : ''}。`
    }
  } catch {
    return null
  }
  return null
}
