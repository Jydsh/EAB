/**
 * 一次任务运行的统一「时序思维链」（Temporal Chain of Thought，TCT）。
 *
 * 思考、过程说明、工具调用共用同一组事件：`atMs` 是从本轮开始计算的毫秒偏移，
 * `seq` 是排序后的稳定序号。历史回放只读这份时间线，不再把正文按字符偏移
 * 切回过程；最终回答只存 chat_messages.text，过程话只走 timeline。
 *
 * 所有 Agent（主 Agent、前台/后台子 Agent、后续新增执行路径）都必须复用这份协议：
 * 过程话进 progress，结论进最终回答，不能把过程前缀拼进 chat_messages.text。
 */
export interface AgentTimelineReasoningItem {
  kind: 'reasoning'
  id: string
  seq: number
  round: number
  atMs: number
  answerOffset: number
  text: string
}

/** 工具前的过程说明：模型在决定调用工具前写给用户看的短句，不是最终回答。 */
export interface AgentTimelineProgressItem {
  kind: 'progress'
  id: string
  seq: number
  round: number
  atMs: number
  answerOffset: number
  text: string
  /** 过程说明的短标签；历史回放时间列直接用「说明」。 */
  label?: string
}

export interface AgentTimelineToolItem {
  kind: 'tool'
  id: string
  seq: number
  round: number
  atMs: number
  answerOffset: number
  toolId: string
  name: string
}

/**
 * 引导式澄清节点：提问不是一段正文，也不是独立消息，而是本回合时序里的一个
 * “等待用户作答”的动作。选项卡片挂在该节点下，用户提交后节点状态改为 answered。
 */
export interface AgentTimelineClarifyItem {
  kind: 'clarify'
  id: string
  seq: number
  round: number
  atMs: number
  answerOffset: number
  text: string
  label?: string
  /** pending=等用户作答；answered=已提交；cancelled=用户退出或回合中断。 */
  state: 'pending' | 'answered' | 'cancelled'
  /** 多题卡中的题号；单题缺省为 1。 */
  step?: number
  /** 本次题组总题数；单题为 1。 */
  total?: number
  /** guide=引导分步向导；quiz=测验/题组。 */
  mode?: 'guide' | 'quiz'
}

export type AgentTimelineItem =
  | AgentTimelineReasoningItem
  | AgentTimelineProgressItem
  | AgentTimelineToolItem
  | AgentTimelineClarifyItem

export interface AgentTimelineReasoningInput {
  /** 未标注时默认 reasoning；工具前的过程话传 progress。 */
  kind?: 'reasoning' | 'progress'
  round: number
  atMs: number
  answerOffset: number
  text: string
}

export interface AgentTimelineTextInput extends AgentTimelineReasoningInput {
  kind: 'reasoning' | 'progress'
}

export interface AgentTimelineToolInput {
  id: string
  name?: string
  toolId?: string
  round?: number
  atMs?: number
  answerOffset?: number
}

type OrderedTimelineItem = AgentTimelineItem & { order: number }

function finiteNumber(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/**
 * 思考段和过程说明的总长度仍要设上限：历史回放会把每一段都展开给用户，
 * 单轮 1.1 万字思考若原样复制进 timeline，会把消息元数据再放大一倍。
 */
function capTimelineText(items: OrderedTimelineItem[], maxChars: number): OrderedTimelineItem[] {
  let used = 0
  return items.filter((item) => {
    if (item.kind === 'tool') return true
    if (used >= maxChars) return false
    const clean = item.text.trim()
    if (!clean) return false
    const remaining = maxChars - used
    item.text = clean.length > remaining ? `${clean.slice(0, Math.max(0, remaining - 1))}…` : clean
    used += item.text.length
    return Boolean(item.text)
  })
}

function timelineKindRank(item: OrderedTimelineItem): number {
  if (item.kind === 'reasoning') return 0
  if (item.kind === 'progress') return 1
  return 2
}

/**
 * 按真实发生时刻排序，同一毫秒内思考先于过程说明、过程说明先于工具；
 * 工具之间的先后由原 trace 顺序兜底。
 */
export function buildAgentTimeline(
  reasoningSegments: readonly AgentTimelineReasoningInput[],
  tools: readonly AgentTimelineToolInput[],
  options: { maxReasoningChars?: number } = {},
): AgentTimelineItem[] {
  const rows: OrderedTimelineItem[] = []
  let order = 0
  for (let index = 0; index < reasoningSegments.length; index += 1) {
    const segment = reasoningSegments[index]
    const atMs = Math.max(0, finiteNumber(segment.atMs))
    const text = String(segment.text || '')
    if (!text.trim()) continue
    const kind = segment.kind === 'progress' ? 'progress' : 'reasoning'
    rows.push({
      kind,
      id: `${kind === 'progress' ? 'progress' : 'reason'}-${index + 1}`,
      seq: 0,
      round: Math.max(1, finiteNumber(segment.round, 1)),
      atMs,
      answerOffset: Math.max(0, finiteNumber(segment.answerOffset)),
      text,
      order: order++,
    })
  }
  for (const tool of tools) {
    const id = String(tool.id || '').trim()
    if (!id) continue
    rows.push({
      kind: 'tool',
      id,
      seq: 0,
      round: Math.max(0, finiteNumber(tool.round)),
      atMs: Math.max(0, finiteNumber(tool.atMs)),
      answerOffset: Math.max(0, finiteNumber(tool.answerOffset)),
      toolId: String(tool.toolId || ''),
      name: String(tool.name || '工具调用'),
      order: order++,
    })
  }
  rows.sort((left, right) => (
    left.atMs - right.atMs ||
    timelineKindRank(left) - timelineKindRank(right) ||
    left.order - right.order
  ))
  const capped = capTimelineText(rows, Math.max(1_000, finiteNumber(options.maxReasoningChars, 8_000)))
  return capped.map((item, index) => {
    const { order: _order, ...rest } = item
    return { ...rest, seq: index + 1 } as AgentTimelineItem
  })
}
