/**
 * 父任务工作记录里的子 Agent 记录源。
 *
 * 子 Agent 的思考/动作不再收成父任务卡下的独立分组，而是作为一条条记录
 * 汇入父任务同一条时间线。这里保留每个子 Agent 的独立分支和顺序，
 * 前端按时间把各分支记录铺回父任务卡；刷新后仍能按同一顺序回放。
 *
 * 只保存渲染需要的最小字段，并做硬上限；子 Agent 过程再长也不能把消息 meta 撑爆。
 */
import type { AgentTimelineItem } from './chat-timeline.js'

export type ChatSubflowStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'
export type ChatSubflowTraceState = 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'stale'

export interface ChatSubflowAnswerItem {
  kind: 'answer'
  id: string
  seq: number
  round: number
  atMs: number
  answerOffset: number
  text: string
  /** 子 Agent 正文、向父 Agent 提问、父 Agent 回应的短标签；前端时间列直接显示。 */
  label: string
}

/** 真实落库的执行状态记录；“继续处理任务中”也走这里，不再只由前端临时合成。 */
export interface ChatSubflowStatusItem {
  kind: 'status'
  id: string
  seq: number
  round: number
  atMs: number
  answerOffset: 0
  text: string
  state: ChatSubflowTraceState
}

export type ChatSubflowTimelineItem = AgentTimelineItem | ChatSubflowAnswerItem | ChatSubflowStatusItem

export interface ChatSubflowTool {
  id: string
  name: string
  toolId: string
  args: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  summary: string
  durationMs: number
  round?: number
  atMs?: number
  answerOffset?: number
}

export interface ChatSubflowBranch {
  key: string
  childId: string
  title: string
  parentKey: string | null
  status: ChatSubflowStatus
  /** 第几次尝试；同一 key 重试时用于拆分支，0 表示首轮。 */
  attempt: number
  /** 分支第一次收到事件的绝对时刻；子层时间标签相对它计算。 */
  startedAt: number
  updatedAt: number
  timeline: ChatSubflowTimelineItem[]
  tools: ChatSubflowTool[]
}

export interface ChatSubflowEvent {
  action:
    | 'spawn'
    | 'assign'
    | 'reasoning'
    | 'content'
    | 'tool'
    | 'tool_result'
    | 'report'
    | 'question'
    | 'guidance'
    | 'parent_reasoning'
    | 'parent_reply'
    | 'done'
  childId?: string
  key?: string
  title?: string
  text?: string
  parentKey?: string | null
  status?: ChatSubflowStatus | 'unregistered'
  durationMs?: number
  attempt?: number
  tool?: { id: string; name: string; toolId: string; args?: Record<string, unknown> }
  summary?: string
}

const MAX_BRANCHES = 12
const MAX_TIMELINE_ITEMS = 48
const MAX_TOOLS = 24
const MAX_REASONING_CHARS = 6000
const MAX_ANSWER_CHARS = 6000

function attemptOf(event: ChatSubflowEvent): number {
  return Math.max(0, Number(event.attempt) || 0)
}

/** 分支表内部 key：首轮用任务 key，重试追加 attempt，避免同一子 Agent 的多次尝试合并。 */
function branchMapKeyOf(event: ChatSubflowEvent): string {
  const key = String(event.key || event.childId || '').trim()
  if (!key) return ''
  const attempt = attemptOf(event)
  return attempt > 0 ? `${key}#${attempt}` : key
}

function statusOf(event: ChatSubflowEvent): ChatSubflowStatus {
  switch (event.action) {
    case 'question':
      return 'waiting'
    case 'done':
      if (event.status === 'failed') return 'failed'
      if (event.status === 'cancelled') return 'cancelled'
      return 'succeeded'
    case 'report':
      if (event.status === 'failed') return 'failed'
      if (event.status === 'cancelled') return 'cancelled'
      return 'running'
    case 'guidance':
    case 'assign':
    case 'spawn':
      return 'running'
    case 'parent_reasoning':
    case 'parent_reply':
      return 'waiting'
    default:
      return 'running'
  }
}

function ensureBranch(
  branches: Map<string, ChatSubflowBranch>,
  event: ChatSubflowEvent,
  now: number,
): ChatSubflowBranch | null {
  const mapKey = branchMapKeyOf(event)
  if (!mapKey) return null
  const key = String(event.key || event.childId || '').trim()
  const attempt = attemptOf(event)
  let branch = branches.get(mapKey)
  if (!branch) {
    branch = {
      key,
      childId: String(event.childId || key),
      title: String(event.title || key),
      parentKey: event.parentKey ?? null,
      status: 'running',
      attempt,
      startedAt: now,
      updatedAt: now,
      timeline: [],
      tools: [],
    }
    branches.set(mapKey, branch)
  } else {
    if (event.childId) branch.childId = String(event.childId)
    if (event.title) branch.title = String(event.title)
    if (event.parentKey !== undefined) branch.parentKey = event.parentKey ?? null
  }
  branch.status = statusOf(event)
  branch.updatedAt = now
  return branch
}

function trimTimeline(branch: ChatSubflowBranch): void {
  if (branch.timeline.length > MAX_TIMELINE_ITEMS) {
    branch.timeline = branch.timeline.slice(-MAX_TIMELINE_ITEMS)
  }
}

function appendAnswer(
  branch: ChatSubflowBranch,
  event: ChatSubflowEvent,
  atMs: number,
  label: string,
  mergeWithPrevious: boolean,
  kind: 'answer' | 'progress' = 'answer',
): void {
  const text = String(event.text || '')
  if (!text) return
  const last = branch.timeline[branch.timeline.length - 1]
  const mergeable = Boolean(
    mergeWithPrevious
    && last
    && last.kind === kind
    && (kind === 'progress' || (last.kind === 'answer' && last.label === label)),
  )
  if (mergeable && last && (last.kind === 'answer' || last.kind === 'progress')) {
    last.text = `${last.text}${text}`.slice(0, MAX_ANSWER_CHARS)
    return
  }
  branch.timeline.push({
    kind,
    id: `sub-${branch.key}-${kind}-${branch.timeline.length + 1}`,
    seq: branch.timeline.length + 1,
    round: 0,
    atMs,
    answerOffset: 0,
    text: text.slice(0, MAX_ANSWER_CHARS),
    label,
  })
  trimTimeline(branch)
}

/** 状态也是一条记录：每个工具开始、等待答复、收口都单独落一行，不合并成组摘要。 */
function appendStatus(
  branch: ChatSubflowBranch,
  text: string,
  atMs: number,
  state: ChatSubflowTraceState,
): void {
  const value = String(text || '').trim()
  if (!value) return
  branch.timeline.push({
    kind: 'status',
    id: `sub-${branch.key}-status-${branch.timeline.length + 1}`,
    seq: branch.timeline.length + 1,
    round: 0,
    atMs: Math.max(0, atMs),
    answerOffset: 0,
    text: value,
    state,
  })
  trimTimeline(branch)
}

/**
 * 一个子 Agent 事件应用到分支表。就地更新，因为事件流本身是有序的；
 * 只有序列化时才复制并裁剪，避免每次事件都重建整棵树。
 */
export function applySubflowEvent(
  branches: Map<string, ChatSubflowBranch>,
  event: ChatSubflowEvent,
  now = Date.now(),
): ChatSubflowBranch | null {
  const branchExisted = branches.has(branchMapKeyOf(event))
  const branch = ensureBranch(branches, event, now)
  if (!branch) return null
  const atMs = Math.max(0, now - branch.startedAt)
  if (!branchExisted) appendStatus(branch, '继续处理任务中', 0, 'running')

  if (event.action === 'reasoning' && event.text) {
    const last = branch.timeline[branch.timeline.length - 1]
    if (last?.kind === 'reasoning') {
      last.text = `${last.text}${event.text}`.slice(0, MAX_REASONING_CHARS)
    } else {
      branch.timeline.push({
        kind: 'reasoning',
        id: `sub-${branch.key}-reason-${branch.timeline.length + 1}`,
        seq: branch.timeline.length + 1,
        round: 0,
        atMs,
        answerOffset: 0,
        text: event.text.slice(0, MAX_REASONING_CHARS),
      })
    }
    trimTimeline(branch)
    return branch
  }

  if (event.action === 'tool' && event.tool?.id) {
    const id = String(event.tool.id)
    if (!branch.tools.some((tool) => tool.id === id)) {
      if (branchExisted) appendStatus(branch, '继续处理任务中', atMs, 'running')
      const tool: ChatSubflowTool = {
        id,
        name: String(event.tool.name || event.tool.toolId || '工具调用'),
        toolId: String(event.tool.toolId || ''),
        args: event.tool.args && typeof event.tool.args === 'object' ? event.tool.args : {},
        status: 'running',
        summary: '',
        durationMs: 0,
        round: 0,
        atMs,
        answerOffset: 0,
      }
      branch.tools.push(tool)
      branch.timeline.push({
        kind: 'tool',
        id,
        seq: branch.timeline.length + 1,
        round: 0,
        atMs,
        answerOffset: 0,
        toolId: tool.toolId,
        name: tool.name,
      })
      if (branch.tools.length > MAX_TOOLS) branch.tools = branch.tools.slice(-MAX_TOOLS)
      trimTimeline(branch)
    }
    return branch
  }

  if (event.action === 'tool_result' && event.tool?.id) {
    const tool = branch.tools.find((item) => item.id === String(event.tool!.id))
    if (tool) {
      tool.status = event.status === 'failed' || event.status === 'cancelled' ? 'error' : 'done'
      tool.summary = String(event.summary || '').slice(0, 1200)
      tool.durationMs = Math.max(0, Number(event.durationMs) || 0)
    }
    return branch
  }

  if (event.action === 'content') {
    // 子 Agent 的流式过程话和主 Agent 同一口径：它是「说明」，不是最终汇报。
    appendAnswer(branch, event, atMs, '说明', true, 'progress')
    return branch
  }
  if (event.action === 'question') {
    appendAnswer(branch, event, atMs, '提问', false)
    appendStatus(branch, '等待任务答复', atMs, 'waiting')
    return branch
  }
  if (event.action === 'guidance') {
    appendAnswer(branch, event, atMs, '回应', false)
    appendStatus(branch, '继续处理任务中', atMs, 'running')
    return branch
  }
  // 父子对话是双向的：子 Agent 提问后，父 Agent 的思考与答复也要留在
  // 这个分支里，而不是只存在于一次内部唤醒轮或 agent_task 的 prompt 中。
  if (event.action === 'parent_reasoning') {
    appendAnswer(branch, event, atMs, '父思考', true)
    return branch
  }
  if (event.action === 'parent_reply') {
    appendAnswer(branch, event, atMs, '父回答', false)
    return branch
  }
  if (event.action === 'report') {
    appendAnswer(branch, event, atMs, '汇报', false)
    return branch
  }
  if (event.action === 'done') {
    const failed = event.status === 'failed'
    const cancelled = event.status === 'cancelled'
    appendStatus(
      branch,
      cancelled ? '已取消' : failed ? '执行失败' : '已完成',
      atMs,
      cancelled ? 'cancelled' : failed ? 'failed' : 'done',
    )
    return branch
  }

  return branch
}

/**
 * 父回合已经落库、不会再有子 Agent 事件时调用：还没有收到 done 的分支
 * 不能永久停在 waiting/running，否则刷新到另一台客户端会看到过期状态。
 * 这里只做状态收口，不改写事件顺序和已记录内容。
 */
export function settleSubflows(
  branches: ChatSubflowBranch[],
  now = Date.now(),
): ChatSubflowBranch[] {
  for (const branch of branches) {
    if (branch.status !== 'running' && branch.status !== 'waiting') continue
    branch.status = 'failed'
    branch.updatedAt = Math.max(Number(branch.updatedAt) || 0, now)
    appendStatus(branch, '未完成', Math.max(0, now - branch.startedAt), 'stale')
  }
  return branches
}

export function serializeSubflows(
  branches: Map<string, ChatSubflowBranch>,
): ChatSubflowBranch[] {
  return [...branches.values()]
    .sort((left, right) => left.startedAt - right.startedAt || left.key.localeCompare(right.key) || left.attempt - right.attempt)
    .slice(0, MAX_BRANCHES)
    .map((branch) => ({
      key: branch.key,
      childId: branch.childId,
      title: branch.title,
      parentKey: branch.parentKey,
      status: branch.status,
      attempt: branch.attempt,
      startedAt: branch.startedAt,
      updatedAt: branch.updatedAt,
      timeline: branch.timeline.slice(-MAX_TIMELINE_ITEMS).map((item) => ({ ...item })),
      tools: branch.tools.slice(-MAX_TOOLS).map((tool) => ({ ...tool })),
    }))
}
