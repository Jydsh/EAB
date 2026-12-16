/**
 * 上下文窗口预算与压缩。
 *
 * 不依赖具体 tokenizer：按“中日韩字符约 1 token、其他字符约 3.5 字符/token”估算，
 * 估算值偏保守，用来决定保留多少历史。压缩不额外调用模型，避免把一次对话变成
 * 「先摘要再回答」两次调用；较早历史被压成一条 system 摘要，最近消息保持原文。
 */
import type { ChatMessage, LlmContent } from '../llm.js'

const CJK_START = 0x2e80
const CJK_END = 0x9fff
const CJK_EXT_START = 0xac00
const CJK_EXT_END = 0xd7af

function isCjk(code: number): boolean {
  return (code >= CJK_START && code <= CJK_END) || (code >= CJK_EXT_START && code <= CJK_EXT_END)
}

export function contentText(content: LlmContent): string {
  if (typeof content === 'string') return content
  return content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (isCjk(code)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk + other / 3.5)
}

export function messageTokens(message: ChatMessage): number {
  const text = contentText(message.content)
  const toolCalls = message.tool_calls ? JSON.stringify(message.tool_calls) : ''
  return estimateTokens(text) + (toolCalls ? estimateTokens(toolCalls) : 0)
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function roleLabel(role: ChatMessage['role']): string {
  if (role === 'user') return '用户'
  if (role === 'assistant') return '助手'
  if (role === 'tool') return '工具'
  return '系统'
}

function truncated(message: ChatMessage, maxChars: number): ChatMessage {
  const text = contentText(message.content)
  if (text.length <= maxChars) return message
  return { ...message, content: `${text.slice(0, Math.max(40, maxChars))}…` }
}

/**
 * 工具结果进入模型上下文前的硬保护。
 *
 * 插件接口可能一次返回上千行数据（例如“目标与计划”一次 6419 行、约 2MB），
 * 完整塞进 messages 会直接把上游上下文打爆，而且压缩历史、压工具 Schema 都救不回来。
 * 这里按字符预算保留首尾片段并显式告知模型结果被截断，避免它误以为已经看到全量数据。
 */
export function capToolResultText(
  text: string,
  maxChars: number,
  totalRows?: number | null,
  batchId?: string | null,
  totalChars?: number | null,
): { text: string; truncated: boolean; originalChars: number } {
  const originalChars = text.length
  const budget = Math.max(1_000, Math.floor(maxChars))
  if (originalChars <= budget) return { text, truncated: false, originalChars }
  const headChars = Math.max(400, Math.floor(budget * 0.8))
  const tailChars = Math.max(200, budget - headChars)
  const head = text.slice(0, headChars)
  const tail = text.slice(-tailChars)
  const hasRows = typeof totalRows === 'number' && Number.isFinite(totalRows) && totalRows > 0
  const noun = hasRows ? '记录' : '内容'
  const rowLabel = hasRows ? `（共 ${totalRows} 条记录）` : ''
  const charLabel = typeof totalChars === 'number' && Number.isFinite(totalChars) && totalChars > 0
    ? `，完整内容共 ${totalChars} 字符`
    : ''
  const batchNote = batchId?.trim()
    ? `完整${noun}已保存为批次 ${batchId.trim()}；需要基于全量数据分析时调用 batch_analyze（传 batchId 和用户问题），只看明细可用 batch_read 分页读取。`
    : ''
  const note =
    `\n\n【工具结果已截断】原始结果 ${originalChars} 字符${rowLabel}${charLabel}，超过单次注入上限 ${budget} 字符；` +
    `以下是开头 ${headChars} 字符与结尾 ${tailChars} 字符，中间内容未发送。` +
    `你只看到了部分${noun}，回答时必须先说明“数据量过大，只展示了部分${noun}”，不得声称这是全部${noun}。` +
    batchNote +
    `需要完整或精确数据时，请缩小查询范围、分批查询，或改用带筛选参数的工具。\n\n`
  return {
    text: `${head}${note}${tail}`,
    truncated: true,
    originalChars,
  }
}

export interface CompressionOptions {
  readonly maxContext: number
  readonly maxOutputTokens: number
  /** 工具 schema 也占用上下文；由调用方按实际 tools 估算后传入 */
  readonly toolTokens?: number
  /** 预留的协议/模板开销 */
  readonly reserveTokens?: number
  /** 至少保留几条最近历史；预算实在不够时可以少于这个值 */
  readonly minRecentMessages?: number
}

export interface CompressionResult {
  readonly messages: ChatMessage[]
  readonly compressed: boolean
  readonly beforeTokens: number
  readonly afterTokens: number
  readonly removedMessages: number
}

/**
 * 把消息数组压到 maxContext 以内：
 * - 保留所有 system 消息和最后一条 user 及其之后的尾部；
 * - 历史里最近的消息保留原文；
 * - 更早的消息压成一条 system 摘要（每条最多约 240 字符）；
 * - 单条超长最近消息会被截断。
 */
export function compressMessagesForContext(
  messages: readonly ChatMessage[],
  options: CompressionOptions,
): CompressionResult {
  const reserveTokens = options.reserveTokens ?? 256
  const toolTokens = options.toolTokens ?? 0
  const minRecentMessages = options.minRecentMessages ?? 2
  const systemMessages = messages.filter((message) => message.role === 'system')
  let lastUserIndex = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      lastUserIndex = index
      break
    }
  }
  const tailStart = lastUserIndex >= 0 ? lastUserIndex : messages.length
  const history = messages.slice(0, tailStart).filter((message) => message.role !== 'system')
  const tail = messages.slice(tailStart)
  const fixedTokens =
    [...systemMessages, ...tail].reduce((sum, message) => sum + messageTokens(message), 0) +
    toolTokens +
    reserveTokens
  const available = Math.max(0, options.maxContext - options.maxOutputTokens - fixedTokens)
  const beforeTokens = history.reduce((sum, message) => sum + messageTokens(message), 0)

  if (beforeTokens <= available) {
    return { messages: [...messages], compressed: false, beforeTokens, afterTokens: beforeTokens, removedMessages: 0 }
  }

  // 输入预算已经被 system/当前问题占满，历史只能全部丢弃。
  if (available <= 0) {
    return {
      messages: [...systemMessages, ...tail],
      compressed: history.length > 0,
      beforeTokens,
      afterTokens: 0,
      removedMessages: history.length,
    }
  }

  const recentBudget = Math.floor(available * 0.7)
  const recent: ChatMessage[] = []
  let recentTokens = 0
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]
    const tokens = messageTokens(message)
    if (recent.length === 0 && tokens > recentBudget) {
      const maxChars = Math.max(200, Math.floor(recentBudget * 1.8))
      const clipped = truncated(message, maxChars)
      recent.unshift(clipped)
      recentTokens = messageTokens(clipped)
      break
    }
    if (recentTokens + tokens > recentBudget && recent.length >= minRecentMessages) break
    recent.unshift(message)
    recentTokens += tokens
  }

  const older = history.slice(0, Math.max(0, history.length - recent.length))
  const digestBudget = Math.max(0, available - recentTokens)
  const prefix = '【较早对话压缩摘要（原文已省略）】'
  const prefixTokens = estimateTokens(prefix)
  let digestTokens = prefixTokens
  const digestLines: string[] = []
  for (let index = older.length - 1; index >= 0; index -= 1) {
    const message = older[index]
    const text = oneLine(contentText(message.content))
    if (!text) continue
    const line = `- ${roleLabel(message.role)}：${text.length > 240 ? `${text.slice(0, 240)}…` : text}`
    const lineTokens = estimateTokens(line)
    if (digestTokens + lineTokens > digestBudget) continue
    digestLines.unshift(line)
    digestTokens += lineTokens
  }
  const omitted = older.length - digestLines.length
  const note =
    digestLines.length > 0
      ? `${prefix}${omitted > 0 ? `（更早的 ${omitted} 条已省略）` : ''}\n${digestLines.join('\n')}`
      : ''
  const resultMessages = [...systemMessages, ...(note ? [{ role: 'system' as const, content: note }] : []), ...recent, ...tail]
  return {
    messages: resultMessages,
    compressed: true,
    beforeTokens,
    afterTokens: resultMessages.reduce((sum, message) => sum + messageTokens(message), 0),
    removedMessages: history.length - recent.length,
  }
}

interface ToolCallGroup {
  readonly start: number
  readonly end: number
}

/** 找出连续的「assistant(tool_calls) + tool 结果」组，用于压缩工具循环里的旧轮次。 */
function toolCallGroups(messages: readonly ChatMessage[]): ToolCallGroup[] {
  const groups: ToolCallGroup[] = []
  let index = 0
  while (index < messages.length) {
    const message = messages[index]
    if (message.role === 'assistant' && message.tool_calls && message.tool_calls.length > 0) {
      let end = index + 1
      while (end < messages.length && messages[end].role === 'tool') end += 1
      groups.push({ start: index, end })
      index = end
    } else {
      index += 1
    }
  }
  return groups
}

function totalMessageTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0)
}

/** 把旧工具轮次压成一条 system 摘要；保留最近一组工具结果，避免破坏 tool_call_id 配对。 */
function oldToolGroupDigest(
  messages: readonly ChatMessage[],
  groups: readonly ToolCallGroup[],
  budgetTokens: number,
): string {
  const prefix = '【较早工具调用压缩摘要（原文已省略）】'
  const lines: string[] = []
  let used = estimateTokens(prefix)
  for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
    const group = groups[groupIndex]
    const groupLines: string[] = []
    for (let index = group.start; index < group.end; index += 1) {
      const message = messages[index]
      if (message.role === 'assistant') {
        for (const call of message.tool_calls ?? []) {
          const args = oneLine(call.function.arguments)
          groupLines.push(
            `- 助手调用 ${call.function.name}：${args.length > 140 ? `${args.slice(0, 140)}…` : args}`,
          )
        }
      } else {
        const result = oneLine(contentText(message.content))
        if (result) {
          groupLines.push(`- 工具结果：${result.length > 180 ? `${result.slice(0, 180)}…` : result}`)
        }
      }
    }
    for (const line of groupLines) {
      const lineTokens = estimateTokens(line)
      if (used + lineTokens > budgetTokens) continue
      lines.unshift(line)
      used += lineTokens
    }
  }
  return lines.length > 0 ? `${prefix}\n${lines.join('\n')}` : ''
}

/**
 * 对话循环每轮调用模型前的上下文预算。
 *
 * `compressMessagesForContext` 只处理「最后一条 user 之前」的历史；工具循环里最后一条
 * user 之后会不断追加 assistant(tool_calls) / tool 结果，单靠它压不掉。这里在基础压缩
 * 之后再把旧工具轮次收成一条 system 摘要，只保留最近一组工具结果；如果最近一组本身
 * 仍然超预算，再截断其中的工具结果。每次调用都从完整 messages 生成副本，不破坏后续
 * 轮次仍可用的原始工具结果。
 */
export function compactMessagesForModelCall(
  messages: readonly ChatMessage[],
  options: CompressionOptions,
): CompressionResult {
  const base = compressMessagesForContext(messages, options)
  const reserveTokens = options.reserveTokens ?? 256
  const toolTokens = options.toolTokens ?? 0
  const budget = Math.max(0, options.maxContext - options.maxOutputTokens - toolTokens - reserveTokens)
  let next = base.messages
  let removedMessages = base.removedMessages
  let changed = base.compressed
  let total = totalMessageTokens(next)
  if (total <= budget) {
    return { ...base, messages: next, afterTokens: total }
  }

  const groups = toolCallGroups(next)
  if (groups.length > 1) {
    const oldGroups = groups.slice(0, -1)
    const removedIndices = new Set<number>()
    for (const group of oldGroups) {
      for (let index = group.start; index < group.end; index += 1) removedIndices.add(index)
    }
    const systemMessages = next.filter((message) => message.role === 'system')
    const rest = next.filter((message, index) => message.role !== 'system' && !removedIndices.has(index))
    const digest = oldToolGroupDigest(next, oldGroups, Math.max(60, Math.floor(budget * 0.25)))
    next = [
      ...systemMessages,
      ...(digest ? [{ role: 'system' as const, content: digest }] : []),
      ...rest,
    ]
    removedMessages += removedIndices.size
    changed = true
    total = totalMessageTokens(next)
  }

  if (total > budget) {
    const latestGroup = toolCallGroups(next).at(-1)
    if (latestGroup) {
      const toolMessages = next.slice(latestGroup.start, latestGroup.end).filter((message) => message.role === 'tool')
      const nonToolTokens = total - toolMessages.reduce((sum, message) => sum + messageTokens(message), 0)
      const allowed = Math.max(0, budget - nonToolTokens)
      const perToolChars = Math.max(400, Math.floor((allowed / Math.max(1, toolMessages.length)) * 2.5))
      next = next.map((message, index) => {
        if (index < latestGroup.start || index >= latestGroup.end || message.role !== 'tool') return message
        const clipped = truncated(message, perToolChars)
        if (clipped !== message) changed = true
        return clipped
      })
      total = totalMessageTokens(next)
    }
  }

  return {
    messages: next,
    compressed: changed,
    beforeTokens: base.beforeTokens,
    afterTokens: total,
    removedMessages,
  }
}
