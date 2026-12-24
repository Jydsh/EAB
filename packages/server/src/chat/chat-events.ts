/**
 * 对话消息的进程内事件总线。
 *
 * 网页工作台和钉钉私聊共用同一份 chat_messages；网页自己发消息时由本地流式渲染，
 * 但钉钉侧生成中的增量和落库后的消息不会经过网页请求，所以需要在这里广播给
 * 已经打开网页的同一员工，避免必须刷新页面才能看到新消息。
 *
 * 配了 Redis 时，这里的事件还会经 Pub/Sub 发到其它实例，「员工连到哪台机器都能
 * 看到增量」；没配就是纯进程内广播，行为与升级前一致。
 */
import type { PubSubBackend } from '../backends/pubsub.js'
import {
  adjustSharedCounter,
  coordinationShared,
  readSharedCounter,
  refreshSharedCounter,
} from '../backends/coordination.js'
import type { AgentPlanView } from '../agent/agent-plan.js'
import type { ChatSubflowBranch } from './chat-subflows.js'
export interface ChatLiveMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  modelId?: string | null
  modelName?: string | null
  meta?: unknown
  createdAt: string
}

export interface ChatLiveEvent {
  type: 'message'
  companyId: string
  userId: string
  sessionId: string
  message: ChatLiveMessage
}

/** 钉钉侧模型还在生成时，把增量正文/思考过程推给已经打开网页的同一员工。 */
export interface ChatLiveDeltaEvent {
  type: 'delta'
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  kind: 'reasoning' | 'content'
  text: string
  modelId?: string | null
  modelName?: string | null
}

export type ChatLiveToolEventPayload =
  | { type: 'tool'; id: string; name: string; toolId?: string | null; args?: unknown }
  | { type: 'tool_result'; id: string; status: 'done' | 'error'; summary: string; durationMs: number }

/** 工具开始/结束，让网页在钉钉侧调用工具时也能实时看到工具卡片。 */
export interface ChatLiveToolEvent {
  type: 'tool'
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  tool: ChatLiveToolEventPayload
}

/** 任务计划版本变化：网页任务卡据此实时更新阶段和步骤，不必等整轮回答结束。 */
export interface ChatLivePlanEvent {
  type: 'plan'
  companyId: string
  userId: string
  sessionId: string
  messageId?: string
  plan: AgentPlanView
}

/** 后台子 Agent 的进度事件：父回合可能已经结束，仍要让已打开页面的团队面板持续更新。 */
export interface ChatLiveSubAgentEvent {
  type: 'subagent'
  companyId: string
  userId: string
  sessionId: string
  data: unknown
}

/** 后台父汇总轮的正文增量：只更新原父气泡正文，不重绘任务卡和子 Agent 侧枝。 */
export interface ChatLiveTeamStreamEvent {
  type: 'team_stream'
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  text: string
}

/**
 * 后台父汇总轮的实时思考：等待节点不能只显示“正在处理子 Agent 结果”的通用话术，
 * 要让用户看到本轮真实拿到的 reasoning。reset 用于模型换备或本段结束时清空旧内容。
 */
export interface ChatLiveTeamReasoningEvent {
  type: 'team_reasoning'
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  text: string
  reset?: boolean
}

/**
 * 后台唤醒轮的工具动作：父回合已经结束，派发/工具节点仍要实时进入原父气泡。
 * item 与持久化 timeline 的 kind/id 同构，tool 用于渲染动作并按 tasks.key 挂子分支。
 */
export interface ChatLiveTeamToolEvent {
  type: 'team_tool'
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  wakeStartedAt: number
  waitStartedAt?: number
  waitingCount?: number
  item?: {
    kind: 'tool'
    id: string
    name: string
    toolId: string
    atMs: number
    seq?: number
  }
  tool?: {
    id: string
    name: string
    toolId: string
    args: Record<string, unknown>
    status: 'running' | 'done' | 'error'
    summary: string
    durationMs: number
    round?: number
    atMs?: number
  }
}

/** 父任务卡里的子 Agent 分支：历史和实时共用同一份结构，按父 run 定位实时气泡。 */
export interface ChatLiveSubflowEvent {
  type: 'subflow'
  companyId: string
  userId: string
  sessionId: string
  runId: string
  messageId?: string
  subflows: ChatSubflowBranch[]
}

/**
 * 父任务卡头部的团队计数快照。和 subflow 一样按父 run 定位当前气泡；
 * 即使子 Agent 单条事件丢失或早到，页面的“团队 N/N”也能从这条事件对账。
 */
export interface ChatLiveTeamProgressEvent {
  type: 'team_progress'
  companyId: string
  userId: string
  sessionId: string
  runId: string
  messageId?: string
  progress: {
    total: number
    completed: number
    failed: number
    active: number
    waiting: number
    remaining: number
    done: number
    state?: string
    note?: string
    parentRunId?: string
    updatedAt?: number
  }
  subflows?: ChatSubflowBranch[]
}

/** 工具审批：网页聊天里直接弹「允许一次 / 拒绝」，不用切到控制台。 */
export interface ChatLiveApprovalEvent {
  type: 'approval'
  companyId: string
  userId: string
  sessionId: string
  messageId: string
  approval: {
    id: string
    toolId: string
    toolName: string
    risk: 'read' | 'write' | 'exec' | 'irreversible'
    argsSummary: string
    expiresAt: number
    /** 建卡时间与「到点自动允许」的时刻；不可逆动作没有自动允许，autoAllowAt 为 null */
    createdAt?: number | null
    autoAllowAt?: number | null
    status: 'pending' | 'approved' | 'rejected' | 'expired'
    reason?: string | null
    scope?: 'once' | 'session' | null
    grantId?: string | null
  }
}

/**
 * 题卡（ask_user / clarify）生命周期。
 *
 * 同一个员工可能在手机钉钉上答完一道题，桌面端却还挂着一张同样的题卡：
 * 答题本身只是一条隐藏的续跑用户消息，网页端不一定能收到、也不一定能认出它属于哪张卡。
 * 这里显式广播“这张卡已经在某个端作答了”，客户端按 flowId / rootMessageId / messageId
 * 三重身份认领后立刻收起，不必等刷新。
 *
 * 与 approval 事件同构：只带身份和一句摘要，不携带选项正文，也不参与上下文。
 */
export type ChatClarifyAction = 'answered' | 'cancelled'

export interface ChatClarifyEvent {
  type: 'clarify'
  companyId: string
  userId: string
  sessionId: string
  action: ChatClarifyAction
  /** 引导流 id（cf_*）；老数据可能缺省。 */
  flowId?: string
  /** 承载这张题卡的 assistant 消息 id。 */
  messageId?: string
  /** 引导流根气泡 id；续跑时可能与承载消息不同。 */
  rootMessageId?: string
  /** 哪个端答的：网页/桌面共用 web，钉钉为 dingtalk。 */
  channel: 'web' | 'dingtalk'
  /** 已答内容的简短摘要，只用于一句状态文案。 */
  answerSummary?: string
  occurredAt: number
}

/** 管理后台修改助手身份：通知同一公司已打开的网页热更新名字、头像和语音唤醒词。 */
export interface ChatAssistantChangedEvent {
  type: 'assistant'
  companyId: string
  name: string
  avatarUrl: string
  revision: number
}

/** 云空间文件变化原因；只带原因和 ID，不带文件名/路径/正文。 */
export type WorkspaceChangeReason = 'created' | 'updated' | 'deleted' | 'renamed' | 'restored'

/** 个人云空间文件变化：通知同一员工的已打开网页刷新列表、更新消息卡片。 */
export interface ChatWorkspaceFilesEvent {
  type: 'workspace'
  companyId: string
  userId: string
  reason: WorkspaceChangeReason
  fileIds: string[]
}

export type ChatLiveEventPayload =
  | ChatLiveEvent
  | ChatLiveDeltaEvent
  | ChatLiveToolEvent
  | ChatLivePlanEvent
  | ChatLiveSubAgentEvent
  | ChatLiveSubflowEvent
  | ChatLiveTeamProgressEvent
  | ChatLiveTeamStreamEvent
  | ChatLiveTeamReasoningEvent
  | ChatLiveTeamToolEvent
  | ChatLiveApprovalEvent
  | ChatClarifyEvent
  | ChatModelsChangedEvent
  | ChatAssistantChangedEvent
  | ChatWorkspaceFilesEvent
  | ChatSessionEvent
  | ChatProjectEvent

/** 管理后台模型目录发生变化：通知同一公司已打开的网页重新拉取目录。 */
export interface ChatModelsChangedEvent {
  type: 'models'
  companyId: string
  revision: number
}

/**
 * 会话列表生命周期变化：同一员工在桌面端/网页端/多个标签页之间同步。
 * 事件只表示“列表已失效”，客户端收到后重拉服务端权威快照；
 * 删除额外附带动作，供客户端先本地摘除，避免等待网络。
 */
export type ChatSessionEventAction = 'created' | 'updated' | 'deleted' | 'read'

export interface ChatSessionEvent {
  type: 'session'
  companyId: string
  userId: string
  sessionId: string
  action: ChatSessionEventAction
  occurredAt: number
}

/**
 * 项目（本地项目 / 云项目）生命周期变化：桌面端删了项目，网页端不该等到刷新才消失。
 * 与 session 事件同构——只发“失效通知”，客户端重拉 `/api/local-projects` 权威快照。
 */
export type ChatProjectEventAction = 'created' | 'updated' | 'deleted'

export interface ChatProjectEvent {
  type: 'project'
  companyId: string
  userId: string
  projectId: string
  origin: 'local' | 'cloud'
  action: ChatProjectEventAction
  occurredAt: number
}

type ChatEventListener = (event: ChatLiveEventPayload) => void
const listeners = new Set<ChatEventListener>()

/**
 * 当前有网页 SSE 在线的员工。后台任务完成时用它决定是只写网页，
 * 还是同时走钉钉主动推送。多个标签页用计数，关闭一个不会误判离线。
 */
const onlineCounts = new Map<string, number>()
const PRESENCE_TTL_SEC = 90

function presenceKey(companyId: string, userId: string): string {
  return `${companyId}\u0000${userId}`
}

function sharedPresenceKey(companyId: string, userId: string): string {
  return `presence:${companyId}:${userId}`
}

export function registerChatPresence(companyId: string, userId: string): () => void {
  const key = presenceKey(companyId, userId)
  onlineCounts.set(key, (onlineCounts.get(key) ?? 0) + 1)
  void adjustSharedCounter(sharedPresenceKey(companyId, userId), 1, PRESENCE_TTL_SEC)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (onlineCounts.get(key) ?? 1) - 1
    if (next > 0) onlineCounts.set(key, next)
    else onlineCounts.delete(key)
    void adjustSharedCounter(sharedPresenceKey(companyId, userId), -1, PRESENCE_TTL_SEC)
  }
}

/** SSE 心跳时续期共享在线计数，避免长连接被 90 秒 TTL 误判离线。 */
export function touchChatPresence(companyId: string, userId: string): void {
  // 本进程已经释放完这条连接时不再续期，避免关闭瞬间的心跳把共享计数写回来。
  if (!isChatUserOnline(companyId, userId)) return
  if (!coordinationShared()) return
  void refreshSharedCounter(sharedPresenceKey(companyId, userId), PRESENCE_TTL_SEC)
}

export function isChatUserOnline(companyId: string, userId: string): boolean {
  return (onlineCounts.get(presenceKey(companyId, userId)) ?? 0) > 0
}

/**
 * 跨实例在线判断：Redis 共享计数优先，读不到再落回本进程计数。
 * 异步调用方用它；同步路径继续用 isChatUserOnline 保持现有行为。
 */
export async function isChatUserOnlineAsync(companyId: string, userId: string): Promise<boolean> {
  const shared = await readSharedCounter(sharedPresenceKey(companyId, userId))
  if (shared !== null) return shared > 0
  return isChatUserOnline(companyId, userId)
}

/** 测试用：只清进程内计数，不动共享计数。 */
export function resetChatPresenceForTest(): void {
  onlineCounts.clear()
}

/** 跨实例广播通道；没有 Redis 时保持 null，行为与升级前一致。 */
let bridge: PubSubBackend | null = null
let bridgeUnsubscribe: (() => void) | null = null
const BRIDGE_CHANNEL = 'chat'

function deliverLocal(event: ChatLiveEventPayload): void {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // 单个订阅者断开或写失败不能影响其它订阅者，也不能影响消息落库。
    }
  }
}

/**
 * 接上跨实例广播：本实例产生的事件会同时发到 Redis，其它实例订阅后转给各自的
 * 本地订阅者（同一个员工连到哪台机器都能收到增量）。自己的回环消息由 PubSub 层丢弃。
 *
 * 没有 Redis（bridge = null）时退化为纯进程内广播。
 */
export function initChatEventBridge(pubsub: PubSubBackend | null): void {
  if (bridge === pubsub) return
  bridgeUnsubscribe?.()
  bridgeUnsubscribe = null
  bridge = pubsub
  if (!pubsub) return
  void pubsub
    .subscribe(BRIDGE_CHANNEL, (payload) => {
      try {
        const event = JSON.parse(payload) as ChatLiveEventPayload
        if (
          event &&
          (event.type === 'message' ||
            event.type === 'delta' ||
            event.type === 'tool' ||
            event.type === 'plan' ||
            event.type === 'subagent' ||
            event.type === 'subflow' ||
            event.type === 'team_progress' ||
            event.type === 'team_stream' ||
            event.type === 'team_reasoning' ||
            event.type === 'team_tool' ||
            event.type === 'approval' ||
            event.type === 'clarify' ||
            event.type === 'models' ||
            event.type === 'assistant' ||
            event.type === 'workspace' ||
            event.type === 'session' ||
            event.type === 'project')
        ) {
          deliverLocal(event)
        }
      } catch {
        // 非法载荷直接丢弃
      }
    })
    .then((unsubscribe) => {
      bridgeUnsubscribe = unsubscribe
    })
    .catch(() => {
      // 订阅失败只影响跨实例实时性，本地仍可用
    })
}

export function subscribeChatEvents(listener: ChatEventListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function publishChatEvent(event: ChatLiveEventPayload): void {
  deliverLocal(event)
  if (bridge) {
    void bridge.publish(BRIDGE_CHANNEL, JSON.stringify(event)).catch(() => undefined)
  }
}

/**
 * 工作任务状态变了：只发一条「会话列表已失效」，让同账号的各端重拉摘要。
 * 事件里不带任务标题、步数与产物——个人数据不进广播，和会话事件同一口径。
 */
export function publishWorkTaskSessionInvalidated(
  companyId: string,
  userId: string,
  sessionId: string,
): void {
  if (!companyId || !userId || !sessionId) return
  publishChatEvent({
    type: 'session',
    companyId,
    userId,
    sessionId,
    action: 'updated',
    occurredAt: Date.now(),
  })
}
