/**
 * 引导续跑（答题卡/模型点选）写回同一条 AI 消息时，把两轮的过程接成一条链。
 *
 * 背景：一次 ask_user 作答之后，续跑回合复用同一个 message id 原地 UPDATE。
 * 如果只写本轮 meta，上一轮的思考、工具和时序链会被整条覆盖，用户看到的就是
 * “答完题，消息像被撤回重发，思考没了”。这里统一做合并：
 * - timeline 按发生顺序接在后面（时间轴按上一轮实际耗时偏移，避免排序错位）
 * - reasoning / toolCalls 累加，不覆盖
 * - 用时只累加模型实际工作时间，答题等待的间隔不计入
 */

export interface ContinuationRunInput {
  reasoning?: string
  timeline?: readonly unknown[]
  toolCalls?: readonly unknown[]
  timing?: Record<string, unknown> | null
  rounds?: number
}

export interface ContinuationRunResult {
  reasoning: string
  timeline: Array<Record<string, unknown>>
  toolCalls: Array<Record<string, unknown>>
  timing: Record<string, unknown>
  rounds: number
  runStartedAt: number
  runFinishedAt: number
  /** 拼接后的思考里，本轮新增部分从哪个字符开始，便于调试。 */
  appendedReasoningChars: number
}

const MAX_REASONING_CHARS = 6_000
const MAX_TOOL_CALLS = 120

function asRecords(items: readonly unknown[] | undefined): Array<Record<string, unknown>> {
  if (!Array.isArray(items)) return []
  return items
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ ...(item as Record<string, unknown>) }))
}

function numeric(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** 取上一轮的工作耗时：优先 timing.wallMs，其次首字+生成，最后退回时序链最大时间点。 */
function previousWallMs(
  previous: Record<string, unknown> | null | undefined,
  timeline: Array<Record<string, unknown>>,
): number {
  const timing = previous?.timing && typeof previous.timing === 'object'
    ? previous.timing as Record<string, unknown>
    : {}
  const wall = numeric(timing.wallMs)
  if (wall > 0) return wall
  const sum = numeric(timing.ttftMs) + numeric(timing.genMs)
  if (sum > 0) return sum
  const finished = numeric(previous?.runFinishedAt)
  const started = numeric(previous?.runStartedAt)
  if (finished > 0 && started > 0 && finished > started) return finished - started
  // 老消息没有耗时字段时，退到“最后一个动作的时间点 + 一拍”，保证新一轮排在后面。
  const last = timeline.reduce((max, item) => Math.max(max, numeric(item.atMs)), 0)
  return last > 0 ? last + 200 : 0
}

export function mergeContinuationRun(
  previous: Record<string, unknown> | null | undefined,
  next: ContinuationRunInput,
  now = Date.now(),
): ContinuationRunResult {
  const previousMeta = previous && typeof previous === 'object' ? previous : null
  const prevTimeline = asRecords(previousMeta?.timeline as unknown[] | undefined).map((item) => (
    // 能走到续跑，说明上一轮停在的那个提问已经被作答了：历史里不能还写“正在询问用户”。
    item.kind === 'clarify' && (item.state === undefined || item.state === null || item.state === 'pending')
      ? { ...item, state: 'answered' }
      : item
  ))
  const prevTools = asRecords(previousMeta?.toolCalls as unknown[] | undefined)
  const prevReasoning = String(previousMeta?.reasoning ?? '').trim()
  const prevRounds = Math.max(0, Math.trunc(numeric(previousMeta?.rounds)))
  const roundNo = Math.max(1, prevRounds + 1)
  const prefix = `r${roundNo}-`
  const offset = previousWallMs(previousMeta, prevTimeline)

  const usedTimelineIds = new Set(prevTimeline.map((item) => String(item.id ?? '')))
  const prevSeq = prevTimeline.reduce((max, item) => Math.max(max, numeric(item.seq)), prevTimeline.length)
  const nextTimeline = asRecords(next.timeline).map((item, index) => {
    const id = String(item.id ?? '')
    const mapped = id ? `${prefix}${id}` : `${prefix}event-${index + 1}`
    const unique = usedTimelineIds.has(mapped) ? `${mapped}-${index + 1}` : mapped
    usedTimelineIds.add(unique)
    return {
      ...item,
      ...(id || unique ? { id: unique } : {}),
      seq: prevSeq + index + 1,
      atMs: Math.max(0, numeric(item.atMs)) + offset,
      // 老前端按 seq 排序，新前端按 atMs；两处都保证接在上一轮之后。
      round: roundNo,
    }
  })
  const timeline = [...prevTimeline, ...nextTimeline].map((item, index) => ({
    ...item,
    seq: index + 1,
  }))

  const usedToolIds = new Set(prevTools.map((item) => String(item.id ?? '')))
  const nextTools = asRecords(next.toolCalls).map((item, index) => {
    const id = String(item.id ?? '')
    const mapped = id ? `${prefix}${id}` : `${prefix}tool-${index + 1}`
    const unique = usedToolIds.has(mapped) ? `${mapped}-${index + 1}` : mapped
    usedToolIds.add(unique)
    return { ...item, ...(id || unique ? { id: unique } : {}) }
  })
  const toolCalls = [...prevTools, ...nextTools].slice(-MAX_TOOL_CALLS)

  const nextReasoning = String(next.reasoning ?? '').trim()
  const mergedReasoning = [prevReasoning, nextReasoning].filter(Boolean).join('\n\n')
  const reasoning = mergedReasoning.length > MAX_REASONING_CHARS
    ? `${mergedReasoning.slice(0, MAX_REASONING_CHARS).trimEnd()}…`
    : mergedReasoning

  const prevTiming = previousMeta?.timing && typeof previousMeta.timing === 'object'
    ? previousMeta.timing as Record<string, unknown>
    : {}
  const nextTiming = next.timing && typeof next.timing === 'object' ? next.timing : {}
  const nextWall = numeric(nextTiming.wallMs)
    || numeric(nextTiming.ttftMs) + numeric(nextTiming.genMs)
  const timing = {
    ...prevTiming,
    ...nextTiming,
    // 任务头只回答“这一轮工作用了多久”：累加模型实际工作时间，不含等待作答。
    wallMs: offset + nextWall,
  }

  const started = numeric(previousMeta?.runStartedAt) || now
  const runStartedAt = started
  const runFinishedAt = started + (offset + nextWall)

  return {
    reasoning,
    timeline,
    toolCalls,
    timing,
    rounds: prevRounds + Math.max(0, Math.trunc(num(next.rounds ?? 1))),
    runStartedAt,
    runFinishedAt,
    appendedReasoningChars: prevReasoning.length,
  }
}

function num(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}
