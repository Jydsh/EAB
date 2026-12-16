/**
 * 从检查点状态重建续跑消息的纯函数。
 *
 * 从 routes/chat.ts 外迁：只做结构校验与消息投影，不碰 DB、模块级 Map 或全局状态。
 */
import type { ChatMessage as LlmMessage } from '../llm.js'

export function resumeMessagesFromCheckpoint(state: Record<string, unknown>): LlmMessage[] {
  const raw = Array.isArray(state.messages) ? state.messages : []
  const messages: LlmMessage[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const role = String(record.role ?? '')
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') continue
    const toolCalls = Array.isArray(record.tool_calls)
      ? record.tool_calls.flatMap((call) => {
          if (!call || typeof call !== 'object') return []
          const rawCall = call as Record<string, unknown>
          const fn = rawCall.function && typeof rawCall.function === 'object'
            ? rawCall.function as Record<string, unknown>
            : {}
          const id = String(rawCall.id ?? '')
          const name = String(fn.name ?? '')
          if (!id || !name) return []
          const argsText = String(fn.arguments ?? '{}')
          let safeArgs = argsText
          try {
            const parsed = JSON.parse(argsText)
            safeArgs = JSON.stringify(parsed)
          } catch {
            // 检查点只存 1000 字，长参数可能被截断；保留调用名，参数用空对象占位，
            // 已有工具结果仍在历史里，模型只需要继续下一步，不会拿截断的 JSON 去执行。
            safeArgs = '{}'
          }
          return [{
            id,
            type: 'function' as const,
            function: { name, arguments: safeArgs },
          }]
        })
      : undefined
    messages.push({
      role: role as LlmMessage['role'],
      content: String(record.content ?? ''),
      tool_call_id: record.tool_call_id ? String(record.tool_call_id) : undefined,
      tool_calls: toolCalls?.length ? toolCalls : undefined,
    })
  }
  // 最后一个 assistant 只写了工具调用、还没拿到结果时，不能原样回放，
  // 否则模型会看到一条没有 tool 响应的 tool_calls。丢弃它，让模型重新决定这一步。
  const last = messages[messages.length - 1]
  if (last?.role === 'assistant' && last.tool_calls?.length) messages.pop()
  messages.push({
    role: 'user',
    content: '上一轮在服务重启时中断。请从检查点继续完成原任务；已经成功的步骤不要重复执行，写操作前先确认当前状态。',
  })
  return messages
}
