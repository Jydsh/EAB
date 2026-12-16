/**
 * 服务端出站答案文本清洗纯函数。
 *
 * 从 routes/chat.ts 外迁：围栏感知清洗复用 @eab/domain 正本，本层只补“清完什么都不剩”的兜底话术；不碰 DB、模块级 Map 或全局状态。
 */
import { sanitizeToolLeak, hasToolLeak } from '@eab/domain'

export function sanitizeModelAnswerText(text: string): string {
  const raw = String(text ?? '').trim()
  // 围栏感知的清洗统一走 domain 正本（三端同一份规则），这里只补「清完什么都不剩」的兜底话术。
  const visible = sanitizeToolLeak(raw)
  if (visible) return visible
  if (!hasToolLeak(raw)) return raw
  return '模型没有生成可读的最终汇总，只返回了工具调用文本；可展开上方执行过程查看子 Agent 的汇报，或直接追问具体结论。'
}
