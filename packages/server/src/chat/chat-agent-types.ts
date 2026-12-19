/**
 * 子 Agent 任务 / 门禁 / 轨迹与回合结果的纯类型定义。
 *
 * 从 routes/chat.ts 上移：这里只放 interface / type，不含任何运行时实现，
 * 供后续外迁的子 Agent 任务解析、验收门禁纯函数簇直接复用，避免新模块回引路由层。
 * 依赖的视图 / 批次 / 协议型均来自既有共享模块。
 */
import type { ChatMessage as LlmMessage } from '../llm.js'
import type { RowStats, SavedBatch } from '../tool/batch-results.js'
import type { AgentToolView } from './chat-tool-views.js'
import type { AgentPlanView } from '../agent/agent-plan.js'
import type { ClarifyRequest } from './chat-clarify.js'
import type { AgentTimelineItem } from './chat-timeline.js'
import type { WorkspaceEditDiff } from '../routes/workspace.js'
import type { AgentArtifactRef, TaskBudget, TaskPhase } from '../agent/agent-protocol.js'
import type { ExecutionStop } from '../runtime/execution-controller.js'
import type { RuntimePolicy } from '../runtime/runtime-policy.js'
import type { KbFreshness, KbHitLayout, KbRetrievalImage } from '../kb/kb-retrieval.js'

/** 本轮一次工具调用的轨迹记录；服务端与界面共享，部分字段仅展示不入模型上下文。 */
export interface AgentToolTrace {
  id: string
  name: string
  toolId: string
  args: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  summary: string
  durationMs: number
  /** 本回合第几轮模型调用；用于把工具挂回它前面的思考段。 */
  round?: number
  /** 从本轮开始到工具启动的毫秒偏移；统一时间线按它排序。 */
  atMs?: number
  /** 工具启动时已经产出的正文长度；为后续正文/动作真实交错保留锚点。 */
  answerOffset?: number
  /** workspace.edit 的展示差异；只给界面，不进入模型上下文。 */
  diff?: WorkspaceEditDiff
  /** 大工具结果落盘后的批次元信息；只给界面展示，正文仍由 batch_read / batch_analyze 读取。 */
  batch?: SavedBatch
  /** 文件读取/搜索的结构化展示信息；只给界面，不把原始 JSON 铺进工具卡。 */
  view?: AgentToolView
  /** 该次工具结果的精确统计；用于把服务端算好的数字注入模型上下文。 */
  rowStats?: RowStats
  /** kb.search 工具命中的知识库资料；只用于最终消息的引用面板，不进入模型上下文。 */
  kbCitations?: KbCitationMeta[]
  /**
   * 这次写入留下的撤回编号。只给「本轮改动」面板的撤回按钮用，不进入模型上下文；
   * 编号就是桌面端变更集目录名，也是工具结果里的 undoId。
   */
  undo?: ToolUndoInfo
}

/** 撤回编号与可撤回标记；不能撤回时带一句话提示。 */
export interface ToolUndoInfo {
  undoId: string
  undoable: boolean
  /** 不能撤回时给用户看的一句话（云空间文件、本地未绑电脑）。 */
  hint?: string
}

/** 知识库 / 空间检索命中的引用资料元信息，供最终消息引用面板展示。 */
export interface KbCitationMeta {
  index: number
  collection: string
  title: string
  excerpt: string
  docId: string | null
  chunkId: string | null
  score: number | null
  source: string
  layout: KbHitLayout | null
  freshness: KbFreshness | null
  docUpdatedAt: number | null
  docVersion: number | null
  images: readonly KbRetrievalImage[]
  /** 云空间（资料库）命中：带文件 id 与行号，前端据此一键打开右侧预览。知识库引用没有这个字段。 */
  space?: { fileId: string | null; path: string; line: number | null }
}

/** 子 Agent 向父 Agent 上报的团队事件；父回合按 action 分发到团队面板。 */
export interface AgentChildEvent {
  type: 'agent'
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
    | 'done'
  /** 父 run；同一回合内稳定 */
  parentRunId: string
  /** 子任务展示键；重试、二次派活时保持不变，保证一个子 Agent 只占一个窗口 */
  childId: string
  /** 团队内的稳定身份；父 Agent 用它继续派活（agent_task） */
  key?: string
  /** 当前尝试对应的真实 run；首次事件可能为空 */
  runId: string
  agentId: string
  index: number
  attempt: number
  title: string
  modelId?: string
  modelName?: string
  modelReason?: string
  /** 岗位与组织归属，供团队面板显示角色徽章和缩进树 */
  role?: string
  parentKey?: string | null
  depth?: number
  acceptance?: string
  pinned?: boolean
  status?: 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'unregistered'
  text?: string
  tool?: { id: string; name: string; toolId: string; args?: Record<string, unknown> }
  summary?: string
  durationMs?: number
  toolCount?: number
  error?: string
  /** 本轮停下来的协议原因：等父 Agent/用户补输入，或等权限授权 */
  pauseReason?: Exclude<TaskPhase, 'none' | 'rejected'>
  promptTokens?: number
  completionTokens?: number
  artifacts?: AgentArtifactRef[]
}

/** 一回合流式推送给前端的事件联合类型。 */
export type AgentEvent =
  | { type: 'reasoning'; text: string }
  | { type: 'content'; text: string }
  /** 模型/工具之间的短暂阶段提示：不写入最终时间线，只让界面知道“下一件事正在发生”。 */
  | { type: 'phase'; phase: 'model_call' | 'tool_done' | 'finalize' | 'waiting'; text: string }
  /** R1：模型/工具长时间没有进展时的显式状态；只用于界面提示，不写最终时间线。 */
  | { type: 'status'; state: 'waiting_model' | 'waiting_tool' | 'recovering' | 'queued'; text: string }
  | { type: 'tool_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'tool'; id: string; name: string; toolId: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; status: 'done' | 'error'; summary: string; durationMs: number; diff?: WorkspaceEditDiff; batch?: SavedBatch; view?: AgentToolView; undo?: ToolUndoInfo }
  | { type: 'plan'; plan: AgentPlanView }
  | { type: 'clarify'; clarify: ClarifyRequest }
  | AgentChildEvent

/** 一回合执行结束后回传给调用方的汇总结果。 */
export interface AgentTurnResult {
  runId: string
  text: string
  reasoning: string
  /** 本轮真实发生顺序：思考段与工具调用合在同一条时间线，历史回放据此交错渲染。 */
  timeline?: AgentTimelineItem[]
  toolCalls: AgentToolTrace[]
  rounds: number
  promptTokens: number
  completionTokens: number
  /** 本回合累计模型成本（微元）；未配置模型单价时为 0 */
  costMicros?: number
  /** 本回合实际计价使用的价格版本，便于控制台追溯 */
  priceVersion?: string | null
  /** 本轮以澄清问题结束时存在；用户回答后作为下一条消息继续。 */
  clarify?: ClarifyRequest
  /** 本轮结束时子 Agent 向父 Agent 提出的问题；父 Agent 回答后用 agent_task 继续。 */
  question?: string
  /** 实际完成本轮回答的模型；发生故障转移时可能与请求模型不同 */
  usedModelId?: string
  usedModelName?: string
  /** 发生故障转移时的原模型 ID；未转移为 null */
  fallbackFromModelId?: string | null
  /** 子 Agent 触及 token / 时长 / 轮次硬预算时存在；派活层据此把任务判 failed */
  budgetStop?: ExecutionStop
  /** 本轮没有生成最终结论，只保留了过程记录；界面显示“未完成”而不是“已完成”。 */
  partial?: boolean
  /** partial 的原因：轮次用满、预算停止或收尾模型没有给出正文。 */
  stopReason?: string
  /** 本轮实际使用的预算策略；写进 turn.meta，便于解释“为什么在这里停”。 */
  runtimePolicy?: RuntimePolicy
}

/** 派给子 Agent 的一个任务描述。 */
export interface SubAgentTask {
  title?: string
  prompt: string
  modelId?: string
  retries?: number
  /** 团队内稳定身份；同一 key 再次派活会复用同一个窗口与会话 */
  key?: string
  /** 团队内固定展示序号；复用 worker 时沿用旧序号 */
  index?: number
  /** 岗位：producer / critic / researcher / builder / worker */
  role?: string
  /** 组织归属；null 表示主 Agent 直属。评审关系仍由任务链表达，不走这里。 */
  parentKey?: string | null
  /** 派活时前置的验收标准，供 critic 和父 Agent 对齐 */
  acceptance?: string
  /** 可选的任务级硬预算；不填时按岗位卡默认预算执行 */
  budget?: TaskBudget
  /** true 表示固定岗位，空闲清理不会自动注销 */
  pinned?: boolean
  /** 已落库的任务行 id；子 Agent 的产物登记和用量都记到这一行 */
  taskId?: string
  /** 从被中断任务的检查点继续；只由 agent_resume 在服务端填充，不暴露给模型参数 */
  resume?: {
    messages: LlmMessage[]
    turnId?: string
    fromTaskId?: string
  }
}

/** 子 Agent 任务执行完成后回传给父 Agent 的结果。 */
export interface SubAgentResult {
  runId: string
  /** 团队身份：父 Agent 后续用 agent_task 继续派活时传它 */
  key: string
  index: number
  title: string
  modelId: string
  status: 'succeeded' | 'failed' | 'cancelled' | 'waiting'
  durationMs: number
  attempts: number
  text?: string
  error?: string
  /** status=waiting 时，子 Agent 要父 Agent 回答的问题 */
  question?: string
  /** 为什么停下：补输入还是等授权；成功后应为空 */
  pauseReason?: Exclude<TaskPhase, 'none' | 'rejected'>
  promptTokens?: number
  completionTokens?: number
  /** 子 Agent 实际模型成本（微元） */
  costMicros?: number
  artifacts?: AgentArtifactRef[]
  toolCount: number
}

/** 子 Agent 模型选型候选与理由。 */
export interface SubAgentModelChoice {
  modelId: string
  modelName?: string
  reason: string
}

/** 被中断任务的续跑检查点；从 child run 读取，用于 resume。 */
export interface AgentResumeCheckpoint {
  messages: LlmMessage[]
  turnId?: string
  prompt: string
}

/** 团队进度计数器；派活层汇总各子任务状态后回传团队面板。 */
export interface TeamProgressCounter {
  total: number
  completed: number
  failed: number
  active: number
  waiting: number
  remaining: number
  done: number
}
