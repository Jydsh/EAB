/**
 * 网页对话的后台运行登记表。
 *
 * 模型回合不跟随某一条 HTTP/SSE 连接存活：页面切走、刷新或重新登录时，
 * 只要用户没有显式停止，Agent 仍在这里继续跑。页面重新连上后先从这里取
 * 已生成的正文/工具轨迹，再接 EventSource 的增量事件。
 */
import { publishChatEvent } from './chat-events.js'
import type { AgentTimelineItem } from './chat-timeline.js'
import type { ChatSubflowBranch } from './chat-subflows.js'

export interface ChatRunToolTrace {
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

export interface ChatRunSnapshot {
  runId: string
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  modelId: string
  modelName: string
  autoSelected: boolean
  startedAt: number
  status: 'running' | 'stopped' | 'error'
  reasoning: string
  text: string
  /** 实时恢复用的事件顺序：思考/过程说明/工具起点，工具结果仍落在 toolCalls。 */
  timeline: AgentTimelineItem[]
  /** 父时间线里 `agent_spawn` 动作下挂的子 Agent 分支；刷新后仍能看到子层过程。 */
  subflows: ChatSubflowBranch[]
  toolCalls: ChatRunToolTrace[]
  error: string | null
}

interface ActiveChatRun {
  snapshot: ChatRunSnapshot
  controller: AbortController
}

const activeRuns = new Map<string, ActiveChatRun>()

export function beginChatRun(input: {
  runId: string
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  modelId: string
  modelName: string
  autoSelected: boolean
  controller: AbortController
}): ChatRunSnapshot {
  const { controller, ...fields } = input
  const snapshot: ChatRunSnapshot = {
    ...fields,
    startedAt: Date.now(),
    status: 'running',
    reasoning: '',
    text: '',
    timeline: [],
    subflows: [],
    toolCalls: [],
    error: null,
  }
  activeRuns.set(input.runId, { snapshot, controller })
  return snapshot
}

function runOf(runId: string): ActiveChatRun | undefined {
  return activeRuns.get(runId)
}

/** 把正文或思考增量同时记进快照并广播给同一员工的所有页面。 */
export function noteChatRunDelta(
  runId: string,
  kind: 'reasoning' | 'content',
  text: string,
): void {
  const run = runOf(runId)
  if (!run || !text) return
  if (kind === 'reasoning') {
    run.snapshot.reasoning += text
    const last = run.snapshot.timeline[run.snapshot.timeline.length - 1]
    if (last?.kind === 'reasoning') {
      last.text += text
    } else {
      run.snapshot.timeline.push({
        kind: 'reasoning',
        id: `live-reason-${run.snapshot.timeline.length + 1}`,
        seq: run.snapshot.timeline.length + 1,
        round: 0,
        atMs: Math.max(0, Date.now() - run.snapshot.startedAt),
        answerOffset: run.snapshot.text.length,
        text,
      })
    }
  } else {
    run.snapshot.text += text
  }
  publishChatEvent({
    type: 'delta',
    companyId: run.snapshot.companyId,
    userId: run.snapshot.userId,
    sessionId: run.snapshot.sessionId,
    messageId: run.snapshot.messageId,
    kind,
    text,
    modelId: run.snapshot.modelId,
    modelName: run.snapshot.modelName,
  })
}

export function noteChatRunTool(
  runId: string,
  event: { id: string; name: string; toolId: string; args: Record<string, unknown> },
): void {
  const run = runOf(runId)
  if (!run) return
  // 工具一旦开始，工具前已经流出的正文就只是过程说明。把它从最终回答里移出，
  // 落成时序思维链的 progress 项，避免实时快照也把“我再查一次”当成答案。
  const progressText = run.snapshot.text.trim()
  if (progressText) {
    run.snapshot.timeline.push({
      kind: 'progress',
      id: `live-progress-${run.snapshot.timeline.length + 1}`,
      seq: run.snapshot.timeline.length + 1,
      round: 0,
      atMs: Math.max(0, Date.now() - run.snapshot.startedAt),
      answerOffset: 0,
      text: progressText,
      label: '说明',
    })
    run.snapshot.text = ''
  }
  run.snapshot.toolCalls.push({ ...event, status: 'running', summary: '', durationMs: 0 })
  run.snapshot.timeline.push({
    kind: 'tool',
    id: event.id,
    seq: run.snapshot.timeline.length + 1,
    round: 0,
    atMs: Math.max(0, Date.now() - run.snapshot.startedAt),
    answerOffset: run.snapshot.text.length,
    toolId: event.toolId,
    name: event.name,
  })
  publishChatEvent({
    type: 'tool',
    companyId: run.snapshot.companyId,
    userId: run.snapshot.userId,
    sessionId: run.snapshot.sessionId,
    messageId: run.snapshot.messageId,
    tool: { type: 'tool', ...event },
  })
}

export function noteChatRunToolResult(
  runId: string,
  event: { id: string; status: 'done' | 'error'; summary: string; durationMs: number },
): void {
  const run = runOf(runId)
  if (!run) return
  const trace = run.snapshot.toolCalls.find((item) => item.id === event.id)
  if (trace) {
    trace.status = event.status
    trace.summary = event.summary
    trace.durationMs = event.durationMs
  }
  publishChatEvent({
    type: 'tool',
    companyId: run.snapshot.companyId,
    userId: run.snapshot.userId,
    sessionId: run.snapshot.sessionId,
    messageId: run.snapshot.messageId,
    tool: { type: 'tool_result', ...event },
  })
}

/** 子 Agent 分支更新：只刷新快照，SSE 由 subflow 事件单独广播。 */
export function noteChatRunSubflows(runId: string, subflows: ChatSubflowBranch[]): void {
  const run = runOf(runId)
  if (!run || !Array.isArray(subflows)) return
  run.snapshot.subflows = subflows
}

/** 运行结束（成功/失败/主动停止）后从可恢复列表移除；最终消息由调用方落库广播。 */
export function completeChatRun(runId: string): void {
  activeRuns.delete(runId)
}

export function finishChatRun(
  runId: string,
  status: 'stopped' | 'error',
  error: string | null = null,
): void {
  const run = runOf(runId)
  if (!run) return
  run.snapshot.status = status
  run.snapshot.error = error
  activeRuns.delete(runId)
}

export function cancelChatRun(
  runId: string,
  owner: { companyId: string; userId: string } | null = null,
): boolean {
  const run = runOf(runId)
  if (!run) return false
  if (
    owner &&
    (run.snapshot.companyId !== owner.companyId || run.snapshot.userId !== owner.userId)
  ) {
    return false
  }
  run.snapshot.status = 'stopped'
  run.snapshot.error = '用户停止了本轮回复'
  run.controller.abort()
  return true
}

/**
 * 该员工在网页/桌面还在跑的所有回合一起停掉（IM 里说「停止」时用）。
 * 与 cancelChatRun 一致：只把快照标成 stopped 并 abort，删除交给回合自己的收尾逻辑。
 */
export function cancelChatRunsForUser(
  companyId: string,
  userId: string,
): { cancelled: number; sessionIds: string[] } {
  const sessionIds: string[] = []
  for (const run of activeRuns.values()) {
    if (run.snapshot.companyId !== companyId || run.snapshot.userId !== userId) continue
    if (run.snapshot.status !== 'running') continue
    run.snapshot.status = 'stopped'
    run.snapshot.error = '用户从 IM 停止了本轮回复'
    run.controller.abort()
    if (!sessionIds.includes(run.snapshot.sessionId)) sessionIds.push(run.snapshot.sessionId)
  }
  return { cancelled: sessionIds.length, sessionIds }
}

/** 页面刷新/重新登录时读取仍在运行的回合，避免半截输出丢失。 */
export function activeChatRuns(companyId: string, userId: string): ChatRunSnapshot[] {
  return [...activeRuns.values()]
    .map((item) => item.snapshot)
    .filter(
      (snapshot) =>
        snapshot.status === 'running' &&
        snapshot.companyId === companyId &&
        snapshot.userId === userId,
    )
    .sort((a, b) => a.startedAt - b.startedAt)
}
