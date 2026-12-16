/**
 * 子 Agent 工具搜索结果清洗纯函数簇。
 *
 * 从 routes/chat.ts 外迁：纯对象 / 数组解析与过滤，不碰 DB、模块级 Map 或全局状态。
 */
export function toolSearchLoadedNames(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return []
  const tools = (payload as { tools?: unknown }).tools
  if (!Array.isArray(tools)) return []
  return tools.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const name = (item as { functionName?: unknown }).functionName
    return typeof name === 'string' && name.trim() ? [name.trim()] : []
  })
}

/** 子 Agent 的 tool_search 结果里不能出现编队工具，否则模型会尝试派下一层。 */
export function sanitizeSubAgentToolSearchPayload(payload: unknown, depth: number): unknown {
  if (depth <= 0 || !payload || typeof payload !== 'object') return payload
  const searchPayload = payload as {
    tools?: Array<{ functionName?: string }>
    total?: number
    hint?: string
  }
  if (!Array.isArray(searchPayload.tools)) return payload
  const denied = new Set(['agent_spawn', 'agent_task', 'agent_retire', 'agent.task', 'agent.retire', 'a2a_delegate', 'a2a_cancel'])
  const visible = searchPayload.tools.filter((item) => !denied.has(String(item.functionName ?? '')))
  return {
    ...searchPayload,
    total: visible.length,
    tools: visible,
    hint: '子 Agent 只执行当前分到的任务，不能再派子 Agent，也不能用 a2a_delegate 把任务转给远端 Agent；直接用自己的工具完成。',
  }
}
