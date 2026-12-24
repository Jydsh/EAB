import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, ComponentProps, CSSProperties, KeyboardEvent, ReactNode, UIEvent } from 'react'
import {
  ApiError,
  createClient,
  type ActiveRun,
  type AgentPlanView,
  type ChatAttachmentInput,
  type ChatMessage,
  type ChatMessageAttachment,
  type ChatMessageMeta,
  type ChatModel,
  type ChatSessionView,
  type ChatTimelineItem,
  type ChatToolCall,
  type EabClient,
  type LocalProjectView,
  type ModelCatalog,
  type PersonView,
  type RuntimeTarget,
  type SessionEnvironment,
  type SessionProjectMode,
  type SessionSpaceKind,
  type SessionSummary,
  type SkillCatalogItem,
  type SpeechClip,
  type TerminalApprovalMode,
  type VoiceSettings,
  type WorkTask,
  type WorkTaskArtifact,
  type WorkTaskChange,
  type WorkTaskDetail,
  type WorkTaskFileEntry,
  type WorkTaskFilesResult,
} from './api'
import { deriveClientVerifier } from './auth'
import { applyAgentEvent, type AgentRun } from './agentTeam'
import { desktopBridge, type DesktopUpdateState, type ServerInfo, type WindowChromeState } from './desktop'
import { Icon } from './Icons'
import { MessageCard } from './MessageCard'
import type { ImagePreviewTarget } from './MessageAttachments'
import { DEFAULT_PREBUFFER_SEC as SPEECH_PREBUFFER, pcmStreamFromSamples, playPcmStream } from './pcm-player'
import { speechCacheKey } from './speech-cache-key'
import { createVoiceConversation, MAX_SEGMENT_CHARS as SPEECH_SEGMENT_SHORT, SEGMENT_CHARS_OPENER as SPEECH_SEGMENT_OPENER, SEGMENT_CHARS_SENTENCE as SPEECH_SEGMENT_SENTENCE, SEGMENT_CHARS_STREAM as SPEECH_SEGMENT_STREAM, type VoiceConvSnapshot, type VoiceConversation } from './voice-conversation'
import { ProjectPage } from './ProjectPage'
import { RightRail } from './RightRail'
import { SettingsPanel } from './SettingsPanel'
import { Sidebar } from './Sidebar'
import { SplitResizer } from './SplitResizer'
import { WorkspacePage } from './WorkspacePage'
import { WorkbenchPage } from './WorkbenchPage'
import { TaskDock } from './TaskWorkspace'
import { SchedulesPage } from './SchedulesPage'
import { LibraryPage } from './LibraryPage'
import { CloudPage } from './CloudPage'
import { ApprovalsPage } from './ApprovalsPage'
import { ConfirmLayer } from './ConfirmLayer'
import { ProjectDialog, type ProjectDraftOrigin, type ProjectDraftValue } from './ProjectDialog'
import { ProjectRenameDialog } from './ProjectRenameDialog'
import { SessionRenameDialog } from './SessionRenameDialog'
import { BootSkeleton, ConversationSkeleton, useDelayedLoading } from './Skeleton'
import LoginPage from './LoginPage'
import { NativeTabSessionSync } from './NativeTabs'
import { captureOverlayTrigger, closeOverlayOnEscape, restoreOverlayTrigger, trapOverlayTab } from './overlayTrap'

type Phase = 'loading' | 'no-server' | 'login' | 'ready' | 'fatal'
type Theme = 'light' | 'dark'

const SIDEBAR_WIDTH_KEY = 'eab.desktop.sidebar-width'
const RAIL_WIDTH_KEY = 'eab.desktop.rail-width'
/** 用户对「右栏只剩对话摘要」时的收起偏好，对应网页版 eab.chat.workbenchCollapsed.v2。 */
const RAIL_SUMMARY_COLLAPSED_KEY = 'eab.desktop.railSummaryCollapsed'
/** 语音播报总开关：跟手机端顶栏那颗喇叭同一个键、同一套值（'1' 开 / 其他算关）。 */
const AUTO_SPEAK_KEY = 'eab.speech.auto'

function autoSpeakOn() {
  try { return localStorage.getItem(AUTO_SPEAK_KEY) === '1' } catch { return false }
}

function storedWidth(key: string, fallback: number, min: number, max: number) {
  const value = Number(localStorage.getItem(key) || '')
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.round(Math.min(max, Math.max(min, value)))
}

interface UiMessage extends ChatMessage {
  pending?: boolean
  statusText?: string
}

/** done 事件已带完整回合 meta，先就地合并，避免重取消息前过程信息断档。 */
function mergeDoneMeta(meta: ChatMessageMeta | null | undefined, data: Record<string, unknown>): ChatMessageMeta {
  const next: ChatMessageMeta = { ...(meta || {}) }
  if (typeof data.reasoning === 'string') next.reasoning = data.reasoning
  if (Array.isArray(data.timeline)) next.timeline = data.timeline as ChatTimelineItem[]
  if (Array.isArray(data.toolCalls)) next.toolCalls = data.toolCalls as ChatToolCall[]
  if (data.plan === null || (data.plan && typeof data.plan === 'object')) next.plan = data.plan as AgentPlanView | null
  if (data.clarify === null || (data.clarify && typeof data.clarify === 'object')) {
    next.clarify = data.clarify as Record<string, unknown> | null
  }
  if (Array.isArray(data.citations)) next.citations = data.citations as Array<Record<string, unknown>>
  if (data.tokens && typeof data.tokens === 'object') next.tokens = data.tokens as ChatMessageMeta['tokens']
  // 整轮计时：网页版消息头「已完成，用时 X」读 data.timing.wallMs，桌面端同一口径。
  if (data.timing && typeof data.timing === 'object') next.timing = data.timing as ChatMessageMeta['timing']
  return next
}

/**
 * 澄清的作答行（user 带 clarifyFlowId）只喂 Agent 上下文，不画成用户气泡：
 * 答案会作为 answered 记录回到根 assistant 的时序里。
 * 反过来，带 clarify 的 assistant 行必须保留——桌面端没有网页那样的实时浮层，
 * 澄清卡片就长在这一行的 meta.clarify 上，过滤掉就整张卡消失。
 */
function isHiddenClarifyStep(message: ChatMessage) {
  return message.role === 'user' && Boolean(message.meta?.clarifyFlowId)
}

/**
 * 后台唤醒的子 Agent 进度会单独落一条 assistant 记录，服务端只把它合并进
 * 派活父消息，不单独显示。桌面端直接读消息列表时按同一口径过滤，保证
 * 一次提问只出现一条回答；有独立正文的最终汇总不会被误删。
 */
function isStandaloneTeamProgress(message: ChatMessage) {
  if (message.role !== 'assistant') return false
  const meta = message.meta
  if (!meta?.teamProgress || typeof meta.teamProgress !== 'object') return false
  if (meta.backgroundWake !== true || meta.progress !== true) return false
  const text = String(message.text || '').trim()
  const note = String((meta.teamProgress as { note?: unknown }).note || '').trim()
  return !text || text === note
}

/** 读出服务端消息时对齐网页版的消息流，不把内部进度、澄清中间轮画成独立气泡。 */
function visibleChatMessages(messages: ChatMessage[]): ChatMessage[] {
  let pendingTeamProgress: Record<string, unknown> | null = null
  const out: ChatMessage[] = []
  for (const message of messages) {
    if (isHiddenClarifyStep(message)) continue
    if (isStandaloneTeamProgress(message)) {
      pendingTeamProgress = (message.meta?.teamProgress as Record<string, unknown>) || null
      continue
    }
    let next = message
    if (pendingTeamProgress) {
      const merged = pendingTeamProgress
      pendingTeamProgress = null
      if (message.role === 'assistant' && message.meta?.toolCalls?.length) {
        next = {
          ...message,
          meta: {
            ...(message.meta || {}),
            teamProgress: message.meta?.teamProgress || merged,
          },
        }
      }
    }
    out.push(next)
  }
  return out
}

type UploadState = 'uploading' | 'ready' | 'failed'

interface LocalAttachment extends ChatAttachmentInput {
  localId: string
  uploadState: UploadState
  file?: File
  previewUrl?: string
  uploadError?: string
}

interface ConversationRef {
  id: string
  title: string
}

interface DocEditorState {
  fileId: string
  relPath: string
  title: string
  content: string
  saved: string
  busy: boolean
  error: string
}

interface SessionRuntimeSettings {
  environment: SessionEnvironment
  projectMode: SessionProjectMode
  deviceId: string | null
  spaceKind: SessionSpaceKind
  spaceId: string | null
  terminalApprovalMode: TerminalApprovalMode
  projectName: string | null
  projectOrigin: 'local' | 'cloud' | null
  projectDeviceId: string | null
}

const TERMINAL_APPROVAL_META: Record<TerminalApprovalMode, { label: string; desc: string; icon: string }> = {
  always: { label: '始终询问', desc: '执行每条命令前都先问你', icon: 'alert' },
  smart: { label: '按需确认', desc: '由助手自己判断：拿不准、或有不可逆影响的操作前问你，其余直接执行', icon: 'check' },
  allow: { label: '完全访问', desc: '本机文件读写、命令行、应用控制、截屏与联网全部直接执行，不再问你', icon: 'alert' },
}

/** 模型名/口令比对口径照搬网页版：去掉空格与常见分隔符后小写比较。 */
function compactModelText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\u3000·_.\-/／（）()]+/g, '')
}

/** 先精确命中模型名或 id，再退回子串包含，规则和网页版 handleModelCommand 一致。 */
function modelMatches(models: ChatModel[], query: string): ChatModel[] {
  const q = compactModelText(query).replace(/模型$/g, '')
  if (!q) return []
  const exact = models.filter((model) => compactModelText(model.name) === q || compactModelText(model.id) === q)
  if (exact.length > 0) return exact
  return models.filter((model) => {
    const name = compactModelText(model.name)
    const id = compactModelText(model.id)
    return name.includes(q) || id.includes(q) || (name.length >= 2 && q.includes(name))
  })
}

function runtimeTargetFrom(environment: SessionEnvironment | null | undefined, projectMode: SessionProjectMode | null | undefined, deviceId: string | null | undefined): RuntimeTarget {
  if (environment === 'local' && String(deviceId || '').trim()) return 'local'
  if (projectMode !== 'task') return 'chat'
  return environment === 'local' ? 'local' : 'cloud'
}

function settingsFromSession(session: ChatSessionView | SessionSummary): SessionRuntimeSettings {
  const project = 'project' in session ? session.project : null
  const spaceKind: SessionSpaceKind = session.spaceKind === 'local' || session.spaceKind === 'cloud' || session.spaceKind === 'none'
    ? session.spaceKind
    : 'none'
  return {
    environment: session.environment === 'local' || session.environment === 'cloud' ? session.environment : 'none',
    projectMode: session.projectMode === 'task' ? 'task' : 'chat',
    deviceId: session.deviceId || null,
    spaceKind,
    spaceId: session.spaceId || null,
    terminalApprovalMode: 'terminalApprovalMode' in session && (session.terminalApprovalMode === 'always' || session.terminalApprovalMode === 'allow')
      ? session.terminalApprovalMode
      : 'smart',
    projectName: project?.name || ('projectName' in session ? session.projectName || null : null),
    projectOrigin: project?.origin || null,
    projectDeviceId: project?.deviceId || null,
  }
}

/** 执行位置和项目来源必须同源：云电脑只认云项目，本地电脑只认本机项目；纯对话保留归属。 */
function projectFitsRuntime(
  target: RuntimeTarget,
  project: { origin: 'local' | 'cloud'; deviceId?: string | null } | null | undefined,
  deviceId?: string | null,
): boolean {
  if (!project) return false
  if (target === 'chat') return true
  if (target === 'cloud') return project.origin === 'cloud'
  if (target !== 'local' || project.origin === 'cloud') return false
  if (deviceId && project.deviceId && project.deviceId !== deviceId) return false
  return true
}

const SUGGESTIONS = [
  { title: '总结今天的工作重点', prompt: '帮我总结今天的工作重点' },
  { title: '把需求拆成可执行任务', prompt: '把这份需求拆成可执行的任务' },
  { title: '检查项目未完成事项', prompt: '检查项目里还有哪些没做完的事' },
]

// 和网页版同一条沉淀提示：先建骨架，再读 SKILL.md 改写，最后热安装。
const SAVE_SKILL_PROMPT = '请把本轮对话里已经跑通的这套流程沉淀成我的个人技能：先用 skill_dev action=create 生成骨架（skillId 小写字母开头、仅 a-z 0-9 -；标题和描述按本轮任务归纳，触发词覆盖常见说法）；再用 workspace_read 读生成的 SKILL.md，用 workspace_edit 把适用场景、操作步骤和注意事项改写清楚；最后 skill_dev action=install 热安装。完成后把技能预览链接和启用状态回给我；若公司策略要求个人安装审批，明确提示我审批通过后再安装。骨架是纯提示词技能，不要塞脚本或可执行文件。'

export default function App() {
  const bridgeRef = useRef(desktopBridge())
  const clientRef = useRef<EabClient | null>(null)
  const streamSessionRef = useRef('')
  const streamAbortRef = useRef<AbortController | null>(null)
  const loadSeqRef = useRef(0)
  const skipLoadRef = useRef('')
  const activeIdRef = useRef('')
  const streamingRef = useRef(false)
  const remoteRunRef = useRef<ActiveRun | null>(null)
  const sessionSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const messageSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const runProbeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const conversationScrollRef = useRef<HTMLElement | null>(null)
  const stickToBottomRef = useRef(true)
  const forceBottomRef = useRef(true)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const previewTriggerRef = useRef<HTMLElement | null>(null)
  const attachmentPreviewUrlsRef = useRef<string[]>([])
  const headerMenuRef = useRef<HTMLDivElement | null>(null)
  const modelMenuRef = useRef<HTMLDivElement | null>(null)
  const thinkingMenuRef = useRef<HTMLDivElement | null>(null)
  const runtimeMenuRef = useRef<HTMLDivElement | null>(null)
  const approvalMenuRef = useRef<HTMLDivElement | null>(null)
  const projectMenuRef = useRef<HTMLDivElement | null>(null)
  const modeMenuRef = useRef<HTMLDivElement | null>(null)
  const modeChipRef = useRef<HTMLButtonElement | null>(null)
  const attachMenuRef = useRef<HTMLDivElement | null>(null)
  const attachButtonRef = useRef<HTMLButtonElement | null>(null)
  const runtimeChipRef = useRef<HTMLButtonElement | null>(null)
  const approvalChipRef = useRef<HTMLButtonElement | null>(null)
  const projectChipRef = useRef<HTMLButtonElement | null>(null)
  const settingsWriteRef = useRef(false)
  const approvalRegisteredRef = useRef<Set<string>>(new Set())
  const focusComposerAfterBusyRef = useRef(false)
  const historyRef = useRef<string[]>([])
  const historyIndexRef = useRef(-1)

  const [phase, setPhase] = useState<Phase>('loading')
  const [server, setServer] = useState<ServerInfo | null>(null)
  const [chrome, setChrome] = useState<WindowChromeState>({ maximized: false, focused: true, fullscreen: false })
  const [deviceName, setDeviceName] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [sessionSettings, setSessionSettings] = useState<Record<string, SessionRuntimeSettings>>({})
  const [pendingRuntime, setPendingRuntime] = useState<RuntimeTarget>('chat')
  const [pendingApproval, setPendingApproval] = useState<TerminalApprovalMode>('smart')
  const [pendingProject, setPendingProject] = useState<LocalProjectView | null>(null)
  const [projectPage, setProjectPage] = useState<LocalProjectView | null>(null)
  const [projects, setProjects] = useState<LocalProjectView[]>([])
  const [navProjects, setNavProjects] = useState<LocalProjectView[]>([])
  const [projectsLoading, setProjectsLoading] = useState(false)
  const [projectLoadError, setProjectLoadError] = useState('')
  const [projectDialogOrigin, setProjectDialogOrigin] = useState<ProjectDraftOrigin | null>(null)
  const [projectCreateBusy, setProjectCreateBusy] = useState(false)
  const [projectCreateError, setProjectCreateError] = useState('')
  const [projectRenameTarget, setProjectRenameTarget] = useState<LocalProjectView | null>(null)
  const [projectRenameBusy, setProjectRenameBusy] = useState(false)
  const [projectRenameError, setProjectRenameError] = useState('')
  /** 对话头标题旁那颗铅笔打开的「编辑对话名称」卡片。 */
  const [sessionRenameOpen, setSessionRenameOpen] = useState(false)
  const [sessionRenameBusy, setSessionRenameBusy] = useState(false)
  const [sessionRenameError, setSessionRenameError] = useState('')
  const sessionRenameTriggerRef = useRef<HTMLElement | null>(null)
  const [projectDeleteTarget, setProjectDeleteTarget] = useState<LocalProjectView | null>(null)
  const [projectDeleting, setProjectDeleting] = useState(false)
  const [settingsSaving, setSettingsSaving] = useState(false)
  const [person, setPerson] = useState<PersonView | null>(null)
  const [personAvatarUrl, setPersonAvatarUrl] = useState('')
  const personAvatarObjectRef = useRef('')
  // 助手身份（名字 + 头像）来自 /api/me 的 assistant，跟管理后台「企业身份」保持一致。
  const [assistantIdentity, setAssistantIdentity] = useState<{ name: string; avatarUrl: string }>({ name: '', avatarUrl: '' })
  const [assistantAvatarUrl, setAssistantAvatarUrl] = useState('')
  const assistantAvatarObjectRef = useRef('')
  const [roles, setRoles] = useState<string[]>([])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [activeId, setActiveId] = useState('')
  const [messages, setMessages] = useState<UiMessage[]>([])
  // deliver 里要判断「当前是否挂着一张待答澄清卡」，用 ref 读最新一版消息。
  const messagesRef = useRef<UiMessage[]>([])
  useEffect(() => { messagesRef.current = messages }, [messages])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const conversationSkeleton = useDelayedLoading(messagesLoading, 180)
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<LocalAttachment[]>([])
  const [previewImage, setPreviewImage] = useState<ImagePreviewTarget | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [remoteRun, setRemoteRun] = useState<ActiveRun | null>(null)
  // 回复中再发消息：服务端 users.chat_send_mode 决定排队还是打断，与网页、手机一致。
  const [sendMode, setSendMode] = useState<'queue' | 'interrupt'>('queue')
  const [queuedTurn, setQueuedTurn] = useState<{ text: string; files: ChatAttachmentInput[]; sessionId: string } | null>(null)
  const sendModeRef = useRef<'queue' | 'interrupt'>('queue')
  const queuedTurnRef = useRef<{ text: string; files: ChatAttachmentInput[]; sessionId: string } | null>(null)
  const [runProbe, setRunProbe] = useState(0)
  const [statusText, setStatusText] = useState('')
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null)
  const [modelBySession, setModelBySession] = useState<Record<string, string | null>>({})
  const [reasoningBySession, setReasoningBySession] = useState<Record<string, string>>({})
  const [pendingModelId, setPendingModelId] = useState('')
  const [pendingReasoningEffort, setPendingReasoningEffort] = useState('')
  // 网页版（8787 /chat）右栏在会话态默认展开、摘要就是首页视图；桌面端原来默认收起，
  // 用户要的「对齐网页版」首先就是这一条：进入对话即可看到右栏，收起由用户自己按。
  const [railOpen, setRailOpen] = useState(true)
  const [newTabSignal, setNewTabSignal] = useState(0)
  /** 顶栏把右栏顶开时指定的落地视图：右栏是按需挂载的，初始视图由打开方给。 */
  const [railInitialView, setRailInitialView] = useState('')
  /** 侧栏「更多」推给右栏的面板请求（云空间 / 审批），seq 自增用于重复点同一项。 */
  const [railPaneRequest, setRailPaneRequest] = useState<{ kind: string; seq: number } | null>(null)
  const [railTabKind, setRailTabKind] = useState('summary')
  const [summarySignal, setSummarySignal] = useState(0)
  /** 右栏辅助标签数：为零时右栏只剩摘要，是否收起按下面的偏好决定。 */
  const [railAuxCount, setRailAuxCount] = useState(0)
  /** 右栏里的浏览器页签数：顶栏那颗键按网页版口径改名（有页签叫「打开标签页」）。 */
  const [railNativeTabCount, setRailNativeTabCount] = useState(0)
  const [railSummaryCollapsedPref, setRailSummaryCollapsedPref] = useState(() => {
    try {
      return localStorage.getItem(RAIL_SUMMARY_COLLAPSED_KEY) === '1'
    } catch {
      return false
    }
  })
  /** 「管理后台」入口按服务端权限露出：和网页版同一个接口 /api/me/console-entry。 */
  const [consoleEntryVisible, setConsoleEntryVisible] = useState(false)
  /**
   * 辅助标签把右栏撑开之前，用户本来对「只剩摘要」的收起选择。
   * 网页版同一套：开辅助面板时记下偏好，关掉最后一个辅助标签后还原，
   * 不能让右栏停在展开态（chat.js: workbenchSummaryCollapsedBeforeAux）。
   */
  const railPrefBeforeAuxRef = useRef<boolean | null>(null)
  const [taskOpenSignal, setTaskOpenSignal] = useState(0)
  const [agentRunsBySession, setAgentRunsBySession] = useState<Record<string, AgentRun[]>>({})
  const [agentTeamSignal, setAgentTeamSignal] = useState(0)
  const agentTeamBatchRef = useRef('')
  const [taskDetail, setTaskDetail] = useState<WorkTaskDetail | null>(null)
  const [taskDetailLoading, setTaskDetailLoading] = useState(false)
  const [taskDetailError, setTaskDetailError] = useState('')
  const [taskBusy, setTaskBusy] = useState(false)
  const [taskArtifactBusyId, setTaskArtifactBusyId] = useState('')
  const [taskMissingPaths, setTaskMissingPaths] = useState<Record<string, boolean>>({})
  const [taskCancelTarget, setTaskCancelTarget] = useState<WorkTask | null>(null)
  const [pendingProjectMode, setPendingProjectMode] = useState<SessionProjectMode>('chat')
  const [workbenchOpen, setWorkbenchOpen] = useState(false)
  const [tasksPageOpen, setTasksPageOpen] = useState(false)
  const [schedulesOpen, setSchedulesOpen] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [cloudOpen, setCloudOpen] = useState(false)
  const [approvalsOpen, setApprovalsOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  /** 侧栏收起后，鼠标悬停那枚面板图标会浮出侧栏预览卡（豆包同款），移出即收；peekTop 是卡片顶边。 */
  const [sidebarPeekTop, setSidebarPeekTop] = useState<number | null>(null)
  const peekTimerRef = useRef<number | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(() => storedWidth(SIDEBAR_WIDTH_KEY, 264, 200, 2400))
  const [railWidth, setRailWidth] = useState(() => storedWidth(RAIL_WIDTH_KEY, 400, 260, 2400))
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [selectedMessageId, setSelectedMessageId] = useState('')
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('eab.desktop.theme') === 'dark' ? 'dark' : 'light'))
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsTriggerRef = useRef<HTMLElement | null>(null)

  // 设置面板的开关都记一下触发控件：收起来之后焦点要回到原处，找不到就落到「更多」按钮。
  const openSettingsPanel = () => {
    const active = document.activeElement
    settingsTriggerRef.current = active instanceof HTMLElement ? active : null
    setSettingsOpen(true)
  }
  const closeSettingsPanel = () => {
    setSettingsOpen(false)
    setTimeout(() => {
      const trigger = settingsTriggerRef.current
      settingsTriggerRef.current = null
      if (trigger && trigger.isConnected) {
        trigger.focus()
        return
      }
      document.querySelector<HTMLElement>('button[title="更多"]')?.focus()
    }, 0)
  }
  const [updateState, setUpdateState] = useState<DesktopUpdateState | null>(null)
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false)
  const updateTriggerRef = useRef<HTMLElement | null>(null)

  function closeUpdateDialog() {
    setUpdateDialogOpen(false)
    restoreOverlayTrigger(updateTriggerRef.current)
  }
  const [updateApplying, setUpdateApplying] = useState(false)
  const [updateActionError, setUpdateActionError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
  // 批量删除：确认层一次，确认后逐条删。
  const [bulkDeleteIds, setBulkDeleteIds] = useState<string[]>([])
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [messageDeleteTarget, setMessageDeleteTarget] = useState<ChatMessage | null>(null)
  const [messageDeleting, setMessageDeleting] = useState(false)
  const [conversationRefs, setConversationRefs] = useState<ConversationRef[]>([])
  const [selectedSkills, setSelectedSkills] = useState<Array<{ id: string; name: string }>>([])
  const [skillMenuOpen, setSkillMenuOpen] = useState(false)
  const [fileRefMenuOpen, setFileRefMenuOpen] = useState(false)
  const [skillCatalog, setSkillCatalog] = useState<SkillCatalogItem[] | null>(null)
  const [skillCatalogLoading, setSkillCatalogLoading] = useState(false)
  const [docEditor, setDocEditor] = useState<DocEditorState | null>(null)
  const [docDiscardOpen, setDocDiscardOpen] = useState(false)
  const [docBusyId, setDocBusyId] = useState('')
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false)
  /** 顶栏更多菜单里的二级分组（导出 / 更多），照网页端 session-menu 的展开式样。 */
  const [headerSubmenu, setHeaderSubmenu] = useState<'' | 'export' | 'more'>('')
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false)
  const [runtimeMenuOpen, setRuntimeMenuOpen] = useState(false)
  const [approvalMenuOpen, setApprovalMenuOpen] = useState(false)
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  /** 网页版输入框左段第一个胶囊是「对话 / 工作任务」会话模式，这里跟着同一口径。 */
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const [voiceActive, setVoiceActive] = useState(false)
  /**
   * 连续语音对话（蓝本是服务端网页版 state.voiceConversation）：
   * 聆听 → 停顿自动发送 → 回答按句播报 → 开口打断 → 回到聆听。
   */
  const [voiceConv, setVoiceConv] = useState<VoiceConvSnapshot>({ active: false, phase: 'idle', title: '', detail: '' })
  const voiceConvRef = useRef<VoiceConversation | null>(null)
  const voiceConvActiveRef = useRef(false)
  const voiceDockRef = useRef<HTMLDivElement | null>(null)
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings | null>(null)
  const [speakingId, setSpeakingId] = useState('')
  const voiceSettingsRef = useRef<VoiceSettings | null>(null)
  const speechAudioRef = useRef<HTMLAudioElement | null>(null)
  const speechCancelRef = useRef<(() => void) | null>(null)
  const speechChainRef = useRef<Promise<void>>(Promise.resolve())
  const speechTokenRef = useRef(0)
  /** 句级合成缓存：预合成与正式播报共用同一份 promise，同一句不会合成两次。 */
  const speechClipCacheRef = useRef(new Map<string, Promise<SpeechClip>>())
  /** 流式播报：拿到的每一个 AudioContext 都挂在这里，停播时一起关掉，避免攒下多个上下文。 */
  const speechPcmRef = useRef<{ ctx: AudioContext; sources: AudioBufferSourceNode[]; abort: AbortController } | null>(null)
  /** 流式播报复用的音频上下文（整轮一句一个上下文太浪费）。 */
  const speechPcmCtxRef = useRef<AudioContext | null>(null)
  /** 流式起播前攒多少音频：上一句饿死过就加深，一直顺畅就慢慢回落。 */
  const speechPrebufferRef = useRef<number>(SPEECH_PREBUFFER)
  /**
   * 已播完的 PCM 片段（键 = 声音 + 文本）：同一句再播（用户点朗读、打断后重说）直接本地出，
   * 不用再等 0.3 秒首块 + 0.8 秒预缓冲。按总采样量封顶，超了踢最久没用的。
   */
  const speechPcmCacheRef = useRef(new Map<string, { pcm: Int16Array; sampleRate: number }>())
  /**
   * D395 段间流水线：下一句的流式请求在上一句刚开口时就发出去，服务端按单槽排队，
   * 等这句播完，下一句的首块音频已经躺在手里，句间那 300ms 就不见了。
   * 只允许一格（见 `prefetchStreamSegment`），多提只会让前面的句子在队列里空等。
   */
  const speechPendingStreamRef = useRef(new Map<string, {
    sampleRate: number
    body: ReadableStream<Uint8Array>
    scheme: string
    at: number
  }>())
  /**
   * 当前音色方案指纹（服务端按端点 + 声音 + 描述 + seed + 格式算的短哈希）。
   * 同一句话换个「我的声音」或换段描述，音色就变了，本地缓存必须按它分桶，
   * 否则换配音后重播会放出一段旧音色的音频。拿不到就留空，只按声音 id 分桶。
   */
  const speechSchemeRef = useRef('')
  /** 记下服务端这次合成用的音色方案；换方案后旧片段自然落到另一个键上，不再被命中。 */
  const rememberSpeechScheme = useCallback((scheme?: string) => {
    const next = String(scheme || '').trim()
    if (next) speechSchemeRef.current = next
  }, [])
  /** 语音缓存键：声音 + 音色方案 + 文本。方案未知时用 `-` 占位。 */
  const speechCacheKeyOf = useCallback((text: string) => {
    return speechCacheKey(voiceSettingsRef.current?.activeVoiceId, speechSchemeRef.current, text)
  }, [])
  /** 上一次流式合成失败过就整轮退回整段 mp3，不再每句都去撞同一个不可用的端点。 */
  const speechStreamBrokenRef = useRef(false)
  /** D385/D386 播报分段上限：短句优先 40 / 整句优先 600；混合档首句 40、之后 600。每轮开始时刷新一次。 */
  const speechSegmentCharsRef = useRef<number>(SPEECH_SEGMENT_SHORT)
  const speechFirstCharsRef = useRef<number>(SPEECH_SEGMENT_SHORT)
  /** 语音对话引擎要调当前这一次渲染的 deliver，用 ref 拿最新闭包。 */
  const deliverRef = useRef<((text?: string, files?: ChatAttachmentInput[], options?: {
    preserveComposer?: boolean
    replaceMessageId?: string
    clarify?: { flowId?: string; step?: number; rootMessageId?: string }
  }) => Promise<void>) | null>(null)
  const [historyIndex, setHistoryIndex] = useState(-1)
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const nativeLeaseRef = useRef<{ scopes: string[]; expiresAt: number; mode: string } | null>(null)

  // 钉钉头像需要 Bearer 才能取，不能直接把远端 URL 塞给 <img>；换成 object URL 后三处头像共用。
  useEffect(() => {
    const client = clientRef.current
    if (!person?.id || !client) {
      if (personAvatarObjectRef.current) {
        URL.revokeObjectURL(personAvatarObjectRef.current)
        personAvatarObjectRef.current = ''
      }
      setPersonAvatarUrl('')
      return
    }
    let cancelled = false
    const cacheKey = `${person.id}:${person.avatar || ''}`
    client.assetBlob(`/api/me/avatar?v=${encodeURIComponent(cacheKey)}`)
      .then(({ blob }) => {
        if (cancelled) return
        const url = URL.createObjectURL(blob)
        if (personAvatarObjectRef.current) URL.revokeObjectURL(personAvatarObjectRef.current)
        personAvatarObjectRef.current = url
        setPersonAvatarUrl(url)
      })
      .catch(() => {
        if (!cancelled) setPersonAvatarUrl('')
      })
    return () => { cancelled = true }
  }, [person?.id, person?.avatar])

  useEffect(() => () => {
    if (personAvatarObjectRef.current) URL.revokeObjectURL(personAvatarObjectRef.current)
  }, [])

  // 助手头像走 /api/company/assistant-avatar（要带登录头，所以先取 blob 再转对象地址）。
  // 地址里带 updatedAt 版本号，管理后台换图后 URL 会变，缓存自然失效；没配头像时退回首字方块。
  useEffect(() => {
    const client = clientRef.current
    const raw = assistantIdentity.avatarUrl
    if (!raw || !client) {
      if (assistantAvatarObjectRef.current) {
        URL.revokeObjectURL(assistantAvatarObjectRef.current)
        assistantAvatarObjectRef.current = ''
      }
      setAssistantAvatarUrl('')
      return
    }
    let cancelled = false
    client.assetBlob(raw)
      .then(({ blob }) => {
        if (cancelled) return
        const url = URL.createObjectURL(blob)
        if (assistantAvatarObjectRef.current) URL.revokeObjectURL(assistantAvatarObjectRef.current)
        assistantAvatarObjectRef.current = url
        setAssistantAvatarUrl(url)
      })
      .catch(() => {
        if (!cancelled) setAssistantAvatarUrl('')
      })
    return () => { cancelled = true }
  }, [assistantIdentity.avatarUrl])

  useEffect(() => () => {
    if (assistantAvatarObjectRef.current) URL.revokeObjectURL(assistantAvatarObjectRef.current)
  }, [])

  // 「管理后台」入口按服务端权限露出：和网页版同一个接口 /api/me/console-entry。
  useEffect(() => {
    const client = clientRef.current
    if (!person?.id || !client) {
      setConsoleEntryVisible(false)
      return
    }
    let live = true
    client.getConsoleEntry()
      .then((result) => {
        if (live) setConsoleEntryVisible(Boolean(result?.visible))
      })
      .catch(() => {
        if (live) setConsoleEntryVisible(false)
      })
    return () => {
      live = false
    }
  }, [person?.id])

  const activeSession = sessions.find((session) => session.id === activeId) || null
  const agentRuns = activeId ? agentRunsBySession[activeId] || [] : []
  const activeSettings = activeId ? sessionSettings[activeId] : null
  const activeEnvironment: SessionEnvironment = activeSettings?.environment
    ?? (activeSession?.environment === 'local' || activeSession?.environment === 'cloud' ? activeSession.environment : 'none')
  const activeProjectMode: SessionProjectMode = activeSettings?.projectMode
    ?? (activeSession?.projectMode === 'task' ? 'task' : 'chat')
  const activeDeviceId = activeSettings?.deviceId || activeSession?.deviceId || ''
  const currentRuntimeTarget: RuntimeTarget = activeId
    ? runtimeTargetFrom(activeEnvironment, activeProjectMode, activeDeviceId)
    : pendingRuntime
  // 会话模式胶囊照网页版 runtime-chip：图标 + 名字，名字跟执行位置走（本地电脑 / 云电脑 / 对话）。
  const modeChipLabel = currentRuntimeTarget === 'local' ? '本地电脑' : currentRuntimeTarget === 'cloud' ? '云电脑' : '对话'
  const modeChipIcon = currentRuntimeTarget === 'local' ? 'monitor' : currentRuntimeTarget === 'cloud' ? 'cloud' : 'chat'
  const currentApprovalMode: TerminalApprovalMode = activeId
    ? activeSettings?.terminalApprovalMode || 'smart'
    : pendingApproval
  // 「按需确认 / 完全访问」都要在本机登记一次会话授权，否则电脑动作会被本机闸门挡回 forbidden。
  // 历史 always 档不登记：它就是要逐条问。同一会话同一档只登记一次，失败留待切档时重登。
  useEffect(() => {
    if (!activeId) return
    const mode = currentApprovalMode
    if (mode !== 'smart' && mode !== 'allow') return
    const bridge = bridgeRef.current
    if (typeof bridge?.setComputerApproval !== 'function') return
    const key = `${activeId}:${mode}`
    if (approvalRegisteredRef.current.has(key)) return
    approvalRegisteredRef.current.add(key)
    void Promise.resolve(bridge.setComputerApproval({ sessionId: activeId, allow: true, mode }))
      .catch(() => { approvalRegisteredRef.current.delete(key) })
  }, [activeId, currentApprovalMode])
  const activeProjectName = pendingProject?.name || activeSettings?.projectName || activeSession?.projectName || ''
  const activeProjectId = pendingProject?.id || activeSettings?.spaceId || activeSession?.spaceId || ''
  const activeProjectOrigin = pendingProject?.origin || activeSettings?.projectOrigin || null
  const activeProjectDeviceId = pendingProject?.deviceId || activeSettings?.projectDeviceId || null
  // 管理动作只认刚加载出来的项目对象，避免登记名或目录过期时对着幽灵项目操作。
  const activeProject = projects.find((project) => project.id === activeProjectId) || null
  /** 项目胶囊照网页端 space-chip：本地执行位置没选项目就写「选择项目」，云空间没选写「个人云空间」。 */
  const projectChipLabel = currentRuntimeTarget === 'cloud'
    ? (activeProject?.name || '个人云空间')
    : (activeProject?.name || '选择项目')
  const projectChipIcon = currentRuntimeTarget === 'cloud' ? 'cloud' : 'folder'
  const activeTaskSummary = activeSession?.workTask || null
  const taskProject = projects.find((project) => project.id === (taskDetail?.task?.projectId || '')) || null
  const taskRootPath = taskProject?.rootPath || taskProject?.projectPath || ''
  const canOpenTaskFiles = Boolean(taskProject && taskProject.origin === 'local' && taskRootPath)
  /** 当前对话所属项目能不能落进文件工作区：新标签页的「打开项目文件夹 / 新建文件」靠它开关。 */
  const canOpenProjectFiles = Boolean(
    activeProject && activeProject.origin === 'local' && (activeProject.rootPath || activeProject.projectPath),
  )

  // 本机产物与改动以磁盘为准：元数据仍是 active、但文件已被撤回/删除时不再展示产物，改动页标“已删除”。
  useEffect(() => {
    const bridge = bridgeRef.current
    if (!taskDetail || taskProject?.origin !== 'local' || !taskRootPath || !bridge?.pathExists) {
      setTaskMissingPaths({})
      return
    }
    const artifactPaths = taskDetail.artifacts
      .filter((artifact) => !artifact.fileId && artifact.relPath)
      .map((artifact) => artifact.relPath)
    const changePaths = taskDetail.changes
      .map((change) => change.relPath || change.path || '')
      .filter((path) => Boolean(path) && path !== '.')
    const paths = Array.from(new Set([...artifactPaths, ...changePaths]))
    if (!paths.length) {
      setTaskMissingPaths({})
      return
    }
    let cancelled = false
    const root = taskRootPath.replace(/[\\/]+$/, '')
    void Promise.all(paths.map(async (relPath) => {
      const absPath = /^[a-zA-Z]:[\\/]/.test(relPath)
        ? relPath
        : `${root}\\${relPath.replace(/\//g, '\\')}`
      try {
        const result = await bridge.pathExists?.(absPath)
        return [relPath, result?.exists === false] as const
      } catch {
        return [relPath, true] as const
      }
    })).then((entries) => {
      if (!cancelled) setTaskMissingPaths(Object.fromEntries(entries))
    })
    return () => { cancelled = true }
  }, [taskDetail, taskProject?.origin, taskRootPath])

  const visibleTaskDetail = taskDetail ? {
    ...taskDetail,
    artifacts: taskDetail.artifacts.filter((artifact) => !taskMissingPaths[artifact.relPath || '']),
    progress: taskDetail.progress
      ? {
          ...taskDetail.progress,
          artifactCount: taskDetail.artifacts.filter((artifact) => !taskMissingPaths[artifact.relPath || '']).length,
        }
      : taskDetail.progress,
  } : null

  // 任务只是会话上的状态，详情按当前会话的任务摘要单独拉；执行中的任务 5 秒刷新一次。
  useEffect(() => {
    const client = clientRef.current
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    if (!activeId || !activeTaskSummary || !client) {
      setTaskDetail(null)
      setTaskDetailError('')
      setTaskDetailLoading(false)
      return () => { cancelled = true }
    }
    setTaskDetailLoading(true)
    setTaskDetailError('')
    const tick = async () => {
      try {
        const detail = await client.getWorkTask(activeTaskSummary.id)
        if (cancelled) return
        setTaskDetail(detail)
        setTaskDetailError('')
        setTaskDetailLoading(false)
        if (!['completed', 'cancelled'].includes(detail.task.status)) {
          timer = setTimeout(() => void tick(), 5000)
        }
      } catch (failed) {
        if (cancelled) return
        setTaskDetailError((failed as Error).message || '任务详情读取失败')
        setTaskDetailLoading(false)
        timer = setTimeout(() => void tick(), 8000)
      }
    }
    void tick()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [activeId, activeTaskSummary?.id])

  // 项目接口偶发失败时，仍按会话上带的项目快照补全侧栏，避免会话从「最近」消失后无处可去。
  const sidebarProjects = [...navProjects]
  for (const session of sessions) {
    if (!session.spaceId || sidebarProjects.some((project) => project.id === session.spaceId)) continue
    sidebarProjects.push({
      id: session.spaceId,
      name: session.projectName || '未命名项目',
      origin: session.projectOrigin === 'cloud' ? 'cloud' : 'local',
      deviceId: session.deviceId || null,
    })
  }
  const activeSpaceKind: SessionSpaceKind = pendingProject
    ? 'local'
    : activeSettings?.spaceKind || activeSession?.spaceKind || 'none'
  const projectPageSessions = projectPage
    ? sessions.filter((session) => session.spaceId === projectPage.id)
    : []
  const projectPickerAvailable = currentRuntimeTarget !== 'chat'
  const answering = streaming || Boolean(remoteRun)
  const models = catalog?.models || []
  const activeModelId = activeId ? String(modelBySession[activeId] || '') : pendingModelId
  const activeModel = models.find((model) => model.id === activeModelId) || null
  const autoModel = models.find((model) => model.id === catalog?.autoModelId) || null
  const thinkingModel = activeModel || autoModel || null
  const thinkingOptions = thinkingModel?.thinking?.enabled && Array.isArray(thinkingModel.thinking.options)
    ? thinkingModel.thinking.options
    : []
  const rawReasoningEffort = activeId ? String(reasoningBySession[activeId] || '') : pendingReasoningEffort
  const defaultReasoningEffort = thinkingOptions.some((option) => option.id === thinkingModel?.thinking?.defaultEffort)
    ? String(thinkingModel?.thinking?.defaultEffort || '')
    : String(thinkingOptions[0]?.id || '')
  const activeReasoningEffort = thinkingOptions.some((option) => option.id === rawReasoningEffort)
    ? rawReasoningEffort
    : defaultReasoningEffort
  const attachmentsUploading = attachments.some((file) => file.uploadState === 'uploading')
  const updateStatus = updateState?.status || 'idle'
  const updatePercent = Math.round((Number(updateState?.progress) || 0) * 100)
  const updateChipVisible = ['available', 'downloading', 'ready', 'installing'].includes(updateStatus)
  const updateChipLabel = updateStatus === 'available'
    ? `发现 v${updateState?.latest || ''}`
    : updateStatus === 'downloading'
      ? `更新 ${updatePercent}%`
      : updateStatus === 'installing'
        ? `正在安装 v${updateState?.latest || ''}`
        : `重启安装 v${updateState?.latest || ''}`

  useEffect(() => {
    activeIdRef.current = activeId
    agentTeamBatchRef.current = ''
  }, [activeId])

  /** 新开对话等异步动作结束后再聚焦输入框；busy=true 时 textarea 是 disabled，聚焦会被吞掉。 */
  useEffect(() => {
    if (busy || !focusComposerAfterBusyRef.current) return
    focusComposerAfterBusyRef.current = false
    composerRef.current?.focus()
  }, [busy])

  useEffect(() => {
    if (!activeId) return
    const session = sessions.find((item) => item.id === activeId)
    if (!session) return
    setModelBySession((current) => current[activeId] === undefined
      ? { ...current, [activeId]: session.modelId || null }
      : current)
    setReasoningBySession((current) => current[activeId] === undefined
      ? { ...current, [activeId]: String(session.reasoningEffort || '') }
      : current)
  }, [activeId, sessions])

  useEffect(() => {
    streamingRef.current = streaming
  }, [streaming])

  useEffect(() => {
    sendModeRef.current = sendMode
  }, [sendMode])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('eab.desktop.theme', theme)
  }, [theme])

  useEffect(() => {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth))
  }, [sidebarWidth])

  useEffect(() => {
    localStorage.setItem(RAIL_WIDTH_KEY, String(railWidth))
  }, [railWidth])

  // 窗口变窄时把两栏夹回可用范围，保证对话区至少留出 520px。
  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  // 两栏都只保留最小宽度：上限跟着窗口走，不设固定天花板，只要对话区还留得下 520px。
  // 网页端同样是「按内容宽算上下限、不设像素天花板」（splitBounds：对话≥380、右栏≥300）。
  // 右栏打开时版心已取消 1320 上限（.chat-stage.has-rail），所以这里不能再拿 1320/2 封顶。
  const CHAT_MIN_WIDTH = 520
  const sidebarMax = Math.max(200, viewportWidth - (railOpen ? railWidth : 0) - CHAT_MIN_WIDTH)
  const railMax = Math.max(260, viewportWidth - (sidebarOpen ? sidebarWidth : 0) - CHAT_MIN_WIDTH)

  useEffect(() => {
    if (sidebarWidth > sidebarMax) setSidebarWidth(sidebarMax)
  }, [sidebarMax, sidebarWidth])

  useEffect(() => {
    if (railWidth > railMax) setRailWidth(railMax)
  }, [railMax, railWidth])

  // 桌面更新：主进程启动后自动检查并后台下载，这里只订阅状态、负责提示与安装确认。
  useEffect(() => {
    const bridge = bridgeRef.current
    if (!bridge?.getUpdateState) return
    let cancelled = false
    void bridge.getUpdateState().then((state) => {
      if (!cancelled && state) setUpdateState(state)
    }).catch(() => {})
    const unsubscribe = bridge.onUpdate?.((state) => {
      if (!cancelled) setUpdateState(state)
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [])

  // 后台下载完成或启动时发现已下载好的安装包，主动弹一次确认；关掉后同一版本不再打扰。
  useEffect(() => {
    if (updateState?.status !== 'ready') return
    setUpdateActionError('')
    updateTriggerRef.current = captureOverlayTrigger()
    setUpdateDialogOpen(true)
  }, [updateState?.status, updateState?.latest])

  useEffect(() => {
    if (!previewImage) return
    const close = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') closeImagePreview()
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [previewImage])

  useEffect(() => () => {
    attachmentPreviewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url))
    attachmentPreviewUrlsRef.current = []
  }, [])

  useEffect(() => {
    if (!headerMenuOpen && !modelMenuOpen && !thinkingMenuOpen && !runtimeMenuOpen && !approvalMenuOpen && !projectMenuOpen && !attachMenuOpen && !modeMenuOpen) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node
      if (headerMenuRef.current?.contains(target)
        || modelMenuRef.current?.contains(target)
        || thinkingMenuRef.current?.contains(target)
        || runtimeMenuRef.current?.contains(target)
        || approvalMenuRef.current?.contains(target)
        || attachMenuRef.current?.contains(target)
        || projectMenuRef.current?.contains(target)
        || modeMenuRef.current?.contains(target)) return
      setHeaderMenuOpen(false)
      setModelMenuOpen(false)
      setThinkingMenuOpen(false)
      setRuntimeMenuOpen(false)
      setApprovalMenuOpen(false)
      setProjectMenuOpen(false)
      setAttachMenuOpen(false)
      setModeMenuOpen(false)
    }
    const closeByKeyboard = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (attachMenuOpen) attachButtonRef.current?.focus()
      else if (runtimeMenuOpen) runtimeChipRef.current?.focus()
      else if (approvalMenuOpen) approvalChipRef.current?.focus()
      else if (projectMenuOpen) projectChipRef.current?.focus()
      else if (modeMenuOpen) modeChipRef.current?.focus()
      setRuntimeMenuOpen(false)
      setApprovalMenuOpen(false)
      setProjectMenuOpen(false)
      setModeMenuOpen(false)
      setAttachMenuOpen(false)
      setModelMenuOpen(false)
      setThinkingMenuOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', closeByKeyboard)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', closeByKeyboard)
    }
  }, [headerMenuOpen, modelMenuOpen, thinkingMenuOpen, runtimeMenuOpen, approvalMenuOpen, projectMenuOpen, attachMenuOpen, modeMenuOpen])

  const fail = useCallback((message: string) => {
    setError(message)
  }, [])

  /**
   * 任意业务接口返回 401 都说明 Bearer 已失效：清掉本机会话并回登录页。
   * 登录接口自身的 401 由 api 层排除，不会把“账号密码不对”误判成会话过期。
   */
  const handleUnauthorized = useCallback(() => {
    void bridgeRef.current?.clearClientSession().catch(() => undefined)
    setSettingsOpen(false)
    setPhase('login')
    setError('登录已过期，请重新登录。')
  }, [])

  /**
   * 停播。默认是「软停」：只停声，不掐请求（见 `speakPcmStream`），这样被打断那句还能收完整、进缓存。
   * 只有换会话 / 重开一轮语音对话这种「肯定不要了」的场景才传 `hard`，真正掐掉连接释放上游。
   */
  const stopSpeech = useCallback((hard = false) => {
    speechTokenRef.current += 1
    speechCancelRef.current?.()
    speechCancelRef.current = null
    const pcm = speechPcmRef.current
    if (pcm) {
      if (hard) pcm.abort.abort()
      for (const source of pcm.sources) {
        try { source.stop() } catch { /* 已播完的 source 再 stop 会抛错，忽略。 */ }
      }
      speechPcmRef.current = null
    }
    speechAudioRef.current?.pause()
    speechAudioRef.current = null
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel()
    // 预取但还没轮到的下一句：这一轮都停了，它再合完也没人放，直接放掉把槽让出去。
    const pendingStreams = speechPendingStreamRef.current
    if (pendingStreams.size) {
      for (const item of pendingStreams.values()) void item.body.cancel().catch(() => undefined)
      pendingStreams.clear()
    }
    setSpeakingId('')
  }, [])

  /**
   * 句级合成缓存（最多 12 句）：预合成把下一句提前送去合成，播报时直接取这份结果。
   * 失败即从缓存里摘掉，避免一句合成失败以后永远取到同一个 reject。
   */
  const obtainSpeechClip = useCallback((text: string): Promise<SpeechClip> => {
    const client = clientRef.current
    if (!client) return Promise.reject(new Error('连接已断开，重新登录后再试'))
    const key = speechCacheKeyOf(text)
    const cache = speechClipCacheRef.current
    const hit = cache.get(key)
    if (hit) {
      // 命中即提到队尾，淘汰的是最久没用的句子。
      cache.delete(key)
      cache.set(key, hit)
      return hit
    }
    const pending = client.speak(text)
    cache.set(key, pending)
    // 第一句之前还不知道方案指纹，拿到后记下来，后面的句子就能按方案分桶。
    void pending.then((clip) => rememberSpeechScheme(clip?.scheme), () => undefined)
    while (cache.size > 12) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
    void pending.catch(() => {
      if (cache.get(key) === pending) cache.delete(key)
    })
    return pending
  }, [rememberSpeechScheme, speechCacheKeyOf])

  /** 预合成下一句：当前这句还在播，下一句可以先合成好，播完立刻接上。 */
  const prefetchSpeech = useCallback((text: string) => {
    if (!text.trim()) return
    if (!voiceSettingsRef.current?.speechAvailable) return
    void obtainSpeechClip(text).catch(() => undefined)
  }, [obtainSpeechClip])

  /**
   * D395 流式档的预取：把「下一句」的流式请求提前发出去，服务端排在单槽后面慢慢合成。
   * 只提前一句：单槽下提前两句等于让第二句在队列里空等，还会占着槽不让新的句子进。
   */
  const prefetchStreamSegment = useCallback((text: string) => {
    const client = clientRef.current
    if (!client || !text.trim()) return
    if (voiceSettingsRef.current?.speechMode === 'whole') return
    if (speechStreamBrokenRef.current) return
    const pending = speechPendingStreamRef.current
    if (pending.size >= 1) return
    const token = speechTokenRef.current
    const key = speechCacheKeyOf(text)
    if (pending.has(key) || speechPcmCacheRef.current.has(key)) return
    void client.streamSpeech(text)
      .then((streamed) => {
        // 取回来时这一轮已经停了（用户打断 / 退出）：直接放掉，别让它继续占着服务端合成槽。
        if (token !== speechTokenRef.current) {
          void streamed.body.cancel().catch(() => undefined)
          return
        }
        pending.set(key, {
          sampleRate: streamed.sampleRate,
          body: streamed.body,
          scheme: streamed.scheme,
          at: Date.now(),
        })
      })
      .catch(() => undefined)
  }, [speechCacheKeyOf])

  /**
   * 流式播报（`speechMode = stream`）：一句一次请求，服务端回裸 PCM，边收边按时间轴排进 WebAudio。
   * 上游 TTS 合成一句 40 字要 9–10 秒、首块音频却 300ms 就回，所以这条路径是首声时延的主要来源。
   */
  const speakPcmStream = useCallback(async (text: string, token: number) => {
    const client = clientRef.current
    if (!client) throw new Error('连接已断开，重新登录后再试')
    const abort = new AbortController()
    // 请求还在等服务端回头的阶段也要能被打断，所以先挂一个只管 abort 的取消函数。
    // 音频一到手就换成「只停播、不断请求」的软打断（见下），那时 aborts 已经没用了。
    speechCancelRef.current = () => abort.abort()
    let cacheKey = speechCacheKeyOf(text)
    const cache = speechPcmCacheRef.current
    const cached = cache.get(cacheKey)
    const pending = speechPendingStreamRef.current.get(cacheKey)
    let pendingHit = false
    let soft = false
    let sampleRate: number
    let body: ReadableStream<Uint8Array>
    if (cached) {
      // 命中本地 PCM：不再请求合成，直接把整段排进时间轴。
      cache.delete(cacheKey)
      cache.set(cacheKey, cached)
      sampleRate = cached.sampleRate
      body = pcmStreamFromSamples(cached.pcm)
    } else if (pending) {
      // D395 段间流水线：上一句开口时就把这句发出去了，服务端排在单槽后面，首块此刻已经在手里。
      speechPendingStreamRef.current.delete(cacheKey)
      pendingHit = true
      sampleRate = pending.sampleRate
      body = pending.body
      rememberSpeechScheme(pending.scheme)
      cacheKey = speechCacheKeyOf(text)
    } else {
      const streamed = await client.streamSpeech(text, { signal: abort.signal })
      sampleRate = streamed.sampleRate
      body = streamed.body
      // 服务端在这句里给了新的音色方案就记下来，缓存改成按新方案存。
      rememberSpeechScheme(streamed.scheme)
      cacheKey = speechCacheKeyOf(text)
    }
    // 合成一路一句、采样率固定 24kHz，所以整轮复用同一个上下文，省掉每句新建 AudioContext 的开销。
    let ctx = speechPcmCtxRef.current
    if (!ctx || ctx.sampleRate !== sampleRate) {
      void ctx?.close().catch(() => undefined)
      ctx = new AudioContext({ sampleRate })
      speechPcmCtxRef.current = ctx
    }
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
    const sources: AudioBufferSourceNode[] = []
    speechPcmRef.current = { ctx, sources, abort }
    speechCancelRef.current = () => {
      // D395 软打断：只停播、不断请求。上游 vllmtts 是单路合成，客户端断开它也不会停，
      // 提前 abort 只会让服务端白松槽、下一句撞 409；把剩下这段收完还能进缓存，重说直接命中。
      soft = true
      for (const source of sources) {
        try { source.stop() } catch { /* 已经播完的 source 再 stop 会抛错，忽略。 */ }
      }
    }

    try {
      // 一段音频约 0.2 秒/字、上游比播放慢约 12%，所以这段要攒的缓冲 ≈ 字数 × 0.028 秒，
      // 再加 0.2 秒余量：实测 26 字、6 秒音频在 0.65 秒缓冲时，正好在句尾连续饿死 4 次（gap 91ms）。
      const wanted = Math.min(1.4, Math.max(SPEECH_PREBUFFER, text.length * 0.028 + 0.2))
      const prebuffer = cached ? 0 : Math.max(wanted, speechPrebufferRef.current)
      const played = await playPcmStream({
        body,
        sampleRate,
        context: ctx,
        prebufferSec: prebuffer,
        sources,
        collect: !cached,
        drainOnCancel: true,
        isCancelled: () => token !== speechTokenRef.current || soft,
      })
      if (!cached) {
        if (played.pcm) {
          cache.set(cacheKey, { pcm: played.pcm, sampleRate })
          // 本地 PCM 缓存按采样量封顶（约 90 秒音频），超了踢最久没用的，避免长会话把内存吃掉。
          while (cache.size > 6) {
            const oldest = cache.keys().next().value
            if (oldest === undefined) break
            cache.delete(oldest)
          }
        }
        // 上一句缓冲见底过，下一句起播前多攒一点；连续顺畅就逐步回落到默认。
        // 软打断的句子只收不放，它的 underruns 没有参考价值，不动这个系数。
        if (!soft) {
          speechPrebufferRef.current = played.underruns > 0
            ? Math.min(1.5, Math.max(prebuffer, speechPrebufferRef.current) + 0.3)
            : Math.max(SPEECH_PREBUFFER, speechPrebufferRef.current - 0.2)
        }
      }
      ;(window as unknown as { __eabSpeechDebug?: unknown }).__eabSpeechDebug = {
        mode: cached ? 'stream-cache' : 'stream',
        scheme: speechSchemeRef.current || '',
        chars: text.length,
        prebufferSec: Number(prebuffer.toFixed(2)),
        firstChunkMs: Math.round(played.firstChunkMs),
        firstSoundMs: Math.round(played.firstSoundMs),
        audioSec: Number(played.audioSec.toFixed(2)),
        underruns: played.underruns,
        gapMs: played.gapMs,
        softCancel: soft,
        pendingHit,
        at: Date.now(),
      }
    } finally {
      speechCancelRef.current = null
      if (speechPcmRef.current?.ctx === ctx) speechPcmRef.current = null
    }
  }, [rememberSpeechScheme, speechCacheKeyOf])

  const speakOnce = useCallback(async (text: string, token: number) => {
    if (!text.trim() || token !== speechTokenRef.current) return
    const settings = voiceSettingsRef.current
    const client = clientRef.current
    if (settings?.speechAvailable && client) {
      /* 边生成边播（默认档）：先走流式 PCM，端点不可用才退回整段 mp3。 */
      if (settings.speechMode !== 'whole' && !speechStreamBrokenRef.current) {
        try {
          await speakPcmStream(text, token)
          return
        } catch (error) {
          if ((error as Error)?.name === 'AbortError' || token !== speechTokenRef.current) throw error
          speechStreamBrokenRef.current = true
        }
      }
      /* 真机取证：记下这一句走的是服务端语音还是系统朗读。 */
      ;(window as unknown as { __eabSpeechDebug?: unknown }).__eabSpeechDebug = { mode: 'server', chars: text.length, at: Date.now() }
      const clip = await obtainSpeechClip(text)
      if (token !== speechTokenRef.current) return
      await new Promise<void>((resolve, reject) => {
        const audio = new Audio(clip.audio)
        speechAudioRef.current = audio
        speechCancelRef.current = () => {
          audio.pause()
          reject(new DOMException('已停止朗读', 'AbortError'))
        }
        audio.onended = () => resolve()
        audio.onerror = () => reject(new Error('音频播放失败'))
        void audio.play().catch(reject)
      })
      speechAudioRef.current = null
      speechCancelRef.current = null
      return
    }
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      throw new Error('服务端没有配置语音合成，本机也不支持系统朗读')
    }
    await new Promise<void>((resolve, reject) => {
      ;(window as unknown as { __eabSpeechDebug?: unknown }).__eabSpeechDebug = { mode: 'system', chars: text.length, at: Date.now() }
      const utterance = new SpeechSynthesisUtterance(text)
      utterance.lang = 'zh-CN'
      utterance.onend = () => resolve()
      utterance.onerror = () => reject(new Error('系统朗读失败'))
      speechCancelRef.current = () => reject(new DOMException('已停止朗读', 'AbortError'))
      window.speechSynthesis.speak(utterance)
    })
    speechCancelRef.current = null
  }, [obtainSpeechClip, speakPcmStream])

  const enqueueSpeech = useCallback((text: string, messageId: string, token: number) => {
    if (!text.trim() || token !== speechTokenRef.current) return
    setSpeakingId(messageId)
    speechChainRef.current = speechChainRef.current
      .then(async () => {
        if (token !== speechTokenRef.current) return
        await speakOnce(text, token)
      })
      .catch((error) => {
        if ((error as Error)?.name === 'AbortError' || token !== speechTokenRef.current) return
        fail(`朗读失败：${(error as Error)?.message || '未知错误'}`)
      })
  }, [fail, speakOnce])

  const handleSpeak = useCallback((message: ChatMessage) => {
    if (speakingId === message.id) {
      stopSpeech()
      return
    }
    stopSpeech()
    const token = speechTokenRef.current
    setSpeakingId(message.id)
    speechChainRef.current = speechChainRef.current
      .then(async () => {
        if (token !== speechTokenRef.current) return
        await speakOnce(message.text, token)
      })
      .catch((error) => {
        if ((error as Error)?.name !== 'AbortError' && token === speechTokenRef.current) {
          fail(`朗读失败：${(error as Error)?.message || '未知错误'}`)
        }
      })
      .finally(() => {
        if (token === speechTokenRef.current) setSpeakingId('')
      })
  }, [fail, speakingId, speakOnce, stopSpeech])

  /**
   * 语音对话引擎按需创建一次：deps 全部读 ref，避免把某一次渲染的闭包钉进引擎里。
   * 真机探针可以用 `window.__eabVoiceConv` 直接驱动它（引擎内部已挂）。
   */
  const ensureVoiceConv = useCallback(() => {
    if (voiceConvRef.current) return voiceConvRef.current
    const engine = createVoiceConversation({
      transcribe: async (dataUrl) => {
        const client = clientRef.current
        if (!client) throw new Error('连接已断开，重新登录后再试')
        const result = await client.transcribeVoice(dataUrl)
        return String(result?.text || '')
      },
      speakSegment: async (text) => {
        await speakOnce(text, speechTokenRef.current)
      },
      prefetchSegment: (text) => {
        // 整段档：整段 mp3 一次合成，提前拿回来就是缓存的「音」。
        // 流式档：D395 改成把下一句的流式请求提前发出去（服务端单槽排队，播完首块已在手里）。
        if (voiceSettingsRef.current?.speechMode === 'whole' || speechStreamBrokenRef.current) prefetchSpeech(text)
        else prefetchStreamSegment(text)
      },
      segmentChars: () => speechSegmentCharsRef.current,
      firstSegmentChars: () => speechFirstCharsRef.current,
      stopSpeaking: () => stopSpeech(),
      canSpeak: () => Boolean(voiceSettingsRef.current?.speechAvailable)
        || (typeof window !== 'undefined' && 'speechSynthesis' in window),
      onSubmit: async (text) => {
        setDraft(text)
        await new Promise<void>((resolve) => { window.requestAnimationFrame(() => resolve()) })
        setDraft('')
        await deliverRef.current?.(text, undefined, { preserveComposer: true })
      },
      onStatus: (snapshot) => {
        // D379：把对话相位回推主进程，语音输入与半句早动作在对话期间整体让位。
        const reported = bridgeRef.current?.voiceConversationState?.({ active: snapshot.active, phase: snapshot.phase })
        if (reported && typeof reported.catch === 'function') void reported.catch(() => undefined)
        // 对话结束就把唤醒监听按偏好接回来（进对话前由主进程收掉，麦克风同一时间只给一路）。
        if (!snapshot.active && voiceConvActiveRef.current) {
          void bridgeRef.current?.wakeResume?.().catch(() => undefined)
        }
        voiceConvActiveRef.current = snapshot.active
        setVoiceConv(snapshot)
      },
      onLevel: (level) => {
        voiceDockRef.current?.style.setProperty('--voice-level', level.toFixed(3))
      },
    })
    voiceConvRef.current = engine
    return engine
  }, [prefetchStreamSegment, prefetchSpeech, speakOnce, stopSpeech])

  /**
   * 起一次语音对话（入口按钮与唤醒词共用一条）。
   * 麦克风同一时间只给一路：先把语音输入（悬浮窗）收掉，再让主进程停唤醒监听，
   * 退出对话时引擎回调里会把唤醒接回来。
   */
  async function startVoiceConversation(command = '') {
    if (voiceConvRef.current?.isActive()) return
    // 上一轮可能是软打断收尾，那句还在后台往缓存里收；新一轮要用槽，先把旧连接掐干净。
    stopSpeech(true)
    const bridge = bridgeRef.current
    const status = await bridge?.voiceStatus?.().catch(() => null) as { phase?: string } | null
    if (String(status?.phase || '') === 'recording') {
      await bridge?.voiceToggle?.().catch(() => undefined)
      setVoiceActive(false)
    }
    // D385/D386 每轮开始读一次「播报分段」口径，设置页改完下一轮就生效，不用重建引擎。
    const prefs = await bridge?.getDesktopPreferences?.().catch(() => null) as { speechSegmentMode?: string } | null
    const mode = prefs?.speechSegmentMode === 'short' || prefs?.speechSegmentMode === 'sentence'
      ? prefs.speechSegmentMode
      : 'hybrid'
    speechSegmentCharsRef.current = mode === 'short' ? SPEECH_SEGMENT_SHORT : SPEECH_SEGMENT_SENTENCE
    // 首句短：第一段压到 12 字（只在有停顿可切时生效），其余档位首段跟本档一致。
    speechFirstCharsRef.current = mode === 'hybrid'
      ? SPEECH_SEGMENT_OPENER
      : speechSegmentCharsRef.current
    // 流式档段长要收窄：上游交付比播放慢约 10%，长段尾巴上的缺口会把播报切成断续。
    if (voiceSettingsRef.current?.speechMode !== 'whole') {
      speechSegmentCharsRef.current = SPEECH_SEGMENT_STREAM
      speechFirstCharsRef.current = SPEECH_SEGMENT_OPENER
    }
    // 预缓冲按默认起，下一句根据上一句饿死次数自动加深或回落。
    speechPrebufferRef.current = SPEECH_PREBUFFER
    // 上一轮若因端点不可用退回过整段 mp3，新的一轮再试一次流式（链路可能已经恢复）。
    speechStreamBrokenRef.current = false
    // 进对话先热一句「嗯」：第一次合成要 3–7 秒，趁用户还在说话把冷启消化掉；
    // 服务端自己按「同一员工 5 分钟一次」去重，这里不用管开关。
    if (voiceSettingsRef.current?.speechAvailable) {
      void clientRef.current?.warmSpeech?.()
        .then((result) => { if (result?.scheme) rememberSpeechScheme(result.scheme) })
        .catch(() => undefined)
    }
    await bridge?.wakePause?.().catch(() => undefined)
    await ensureVoiceConv().start(command ? { command } : {})
  }

  async function toggleVoiceConversation() {
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    setRuntimeMenuOpen(false)
    setApprovalMenuOpen(false)
    setProjectMenuOpen(false)
    setModeMenuOpen(false)
    setAttachMenuOpen(false)
    if (voiceConvRef.current?.isActive()) {
      voiceConvRef.current.exit()
      return
    }
    await startVoiceConversation()
  }

  // 工作台重载后主进程那份相位可能是上一轮的，进页面先报一次「没在对话」。
  useEffect(() => {
    const reported = bridgeRef.current?.voiceConversationState?.({ active: false, phase: 'idle' })
    if (reported && typeof reported.catch === 'function') void reported.catch(() => undefined)
  }, [])

  // 唤醒命中：主进程把前台窗口亮出来并叫一声，这里直接进对话；带了指令就一并发出这一轮。
  useEffect(() => {
    const bridge = bridgeRef.current
    if (!bridge?.onVoiceConversationOpen) return undefined
    return bridge.onVoiceConversationOpen((payload) => {
      void startVoiceConversation(String(payload?.command || ''))
    })
    // 只在挂载时订阅一次，闭包里只用到 ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 页面卸载必须收掉麦克风，否则 Windows 的收音指示会一直亮着。
  useEffect(() => () => {
    voiceConvRef.current?.exit({ silent: true })
  }, [])

  // 引擎不占麦克风，只在启动时建一次，界面与真机探针都能拿到同一个实例。
  useEffect(() => {
    ensureVoiceConv()
  }, [ensureVoiceConv])


  /**
   * 桌面本机动作由主进程的租约守卫把关。项目目录、文件预览这类 fs 动作
   * 必须先拿一张窄租约；桌面 UI 不做兜底绕过，否则真机上会一律被拒。
   */
  const ensureNativeLease = useCallback(async (scope: 'fs' | 'shell' | 'clipboard' = 'fs') => {
    const bridge = bridgeRef.current
    if (!bridge?.issueLease) return true
    const cached = nativeLeaseRef.current
    if (cached && cached.scopes.includes(scope) && cached.expiresAt - Date.now() > 60_000) return true
    try {
      const current = await bridge.getLeaseState?.()
      if (
        current?.leaseId &&
        Array.isArray(current.scopes) &&
        current.scopes.includes(scope) &&
        Number(current.expiresAt) - Date.now() > 60_000
      ) {
        nativeLeaseRef.current = {
          scopes: current.scopes,
          expiresAt: Number(current.expiresAt),
          mode: current.mode || '',
        }
        return true
      }
      const issued = await bridge.issueLease({
        sessionId: activeIdRef.current || undefined,
        requested: [scope],
      })
      if (!issued?.ok) return false
      nativeLeaseRef.current = {
        scopes: Array.isArray(issued.scopes) ? issued.scopes : [],
        expiresAt: Number(issued.expiresAt) || 0,
        mode: issued.mode || '',
      }
      return true
    } catch {
      return false
    }
  }, [])

  const loadSessions = useCallback(async (client: EabClient, preferredId: string | null = '') => {
    setSessionsLoading(true)
    try {
      const data = await client.listSessions()
      setSessions(data.sessions)
      setActiveId((current) => {
        if (preferredId === null) return ''
        const target = preferredId || current
        if (target && data.sessions.some((session) => session.id === target)) return target
        return data.sessions[0]?.id || ''
      })
    } finally {
      setSessionsLoading(false)
    }
  }, [])

  /** 项目列表跟着执行位置分源；本地只看本机登记过的项目，和网页版过滤口径一致。 */
  const loadProjects = useCallback(async (client: EabClient, target: RuntimeTarget) => {
    if (target === 'chat') {
      setProjects([])
      setProjectLoadError('')
      return
    }
    setProjectsLoading(true)
    setProjectLoadError('')
    try {
      const data = await client.listLocalProjects(target)
      const rows = (data.projects || []).filter((project) => {
        if (target === 'cloud') return project.origin === 'cloud'
        if (project.origin === 'cloud') return false
        if (!deviceId || !project.deviceId) return true
        return project.deviceId === deviceId
      })
      setProjects(rows)
      // 本地项目刷新后同步给主进程：项目文件预览、打开文件夹和本机工具都靠这层绑定。
      if (target === 'local') {
        const bridge = bridgeRef.current
        const bindable = rows
          .filter((project) => project.origin === 'local' && project.rootPath)
          .map((project) => ({ id: project.id, rootPath: String(project.rootPath) }))
        if (bridge?.syncProjects && bindable.length) {
          const sync = bridge.syncProjects.bind(bridge)
          void ensureNativeLease('fs')
            .then((leased) => (leased ? sync(bindable) : undefined))
            .catch(() => undefined)
        }
      }
    } catch (error) {
      setProjects([])
      setProjectLoadError((error as Error).message || '项目列表加载失败')
    } finally {
      setProjectsLoading(false)
    }
  }, [deviceId, ensureNativeLease])

  useEffect(() => {
    if (currentRuntimeTarget === 'chat') {
      setProjectMenuOpen(false)
      setPendingProject(null)
      setProjects([])
      setProjectLoadError('')
      return
    }
    setPendingProject((current) => (current && projectFitsRuntime(currentRuntimeTarget, current, deviceId) ? current : null))
    const client = clientRef.current
    if (!client) return
    void loadProjects(client, currentRuntimeTarget)
  }, [currentRuntimeTarget, loadProjects, projectMenuOpen])

  useEffect(() => {
    if (!projectDialogOrigin) return
    // 弹层关闭后把焦点还给项目 chip，键盘用户不会掉到页面根节点。
    return () => {
      requestAnimationFrame(() => projectChipRef.current?.focus())
    }
  }, [projectDialogOrigin])

  const fetchMessages = useCallback(async (client: EabClient, sessionId: string, replace = true) => {
    const seq = ++loadSeqRef.current
    if (replace) {
      setMessagesLoading(true)
      setMessages([])
    }
    try {
      const data = await client.listMessages(sessionId)
      if (seq !== loadSeqRef.current) return
      setMessages(visibleChatMessages(data.messages))
      setSessionSettings((current) => ({ ...current, [sessionId]: settingsFromSession(data.session) }))
      if (sessionId === activeIdRef.current) {
        void client.markRead(sessionId).then(() => {
          setSessions((current) => current.map((session) => session.id === sessionId ? { ...session, unread: false } : session))
        }).catch(() => undefined)
      }
    } finally {
      if (replace && seq === loadSeqRef.current) setMessagesLoading(false)
    }
  }, [])

  /** 把另一端还在生成的回合并进当前消息列表；换端打开会话时靠它续上。 */
  const applyRemoteRun = useCallback((run: ActiveRun) => {
    remoteRunRef.current = run
    setRemoteRun(run)
    setStatusText(run.text ? '正在回答' : '正在思考')
    setMessages((current) => {
      const index = current.findIndex((message) => message.id === run.messageId)
      if (index >= 0) {
        return current.map((message, at) => (
          at === index
            ? { ...message, text: run.text, modelName: run.modelName, modelId: run.modelId, pending: true, meta: { ...(message.meta || {}), reasoning: run.reasoning || '' } }
            : message
        ))
      }
      return [
        ...current,
        {
          id: run.messageId,
          role: 'assistant' as const,
          text: run.text,
          modelId: run.modelId,
          modelName: run.modelName,
          createdAt: new Date(run.startedAt).toISOString(),
          pending: true,
          meta: { reasoning: run.reasoning || '' },
        },
      ]
    })
  }, [])

  const clearRemoteRun = useCallback(() => {
    remoteRunRef.current = null
    setRemoteRun(null)
    setStatusText('')
  }, [])

  const refreshCatalog = useCallback(async (client: EabClient) => {
    try {
      const data = await client.models()
      setCatalog(data)
      if (data.person) setPerson(data.person)
      if (data.roles) setRoles(data.roles)
    } catch {
      // 模型目录失败不阻塞 chat，聊天仍可按服务端默认模型使用。
    }
  }, [])

  const enterApp = useCallback(async (client: EabClient, preferredId = '') => {
    const [me, voice] = await Promise.all([
      client.me(),
      client.voiceSettings().catch(() => null),
    ])
    setPerson(me.person)
    setRoles(me.roles || [])
    setSendMode(me.chatSendMode === 'interrupt' ? 'interrupt' : 'queue')
    // 语音唤醒默认只认 EAB；账号里配了助手名字就跟着换成那个名字（网页版也按助手名字唤醒）。
    const assistantName = String(me.assistant?.name || '').trim()
    setAssistantIdentity({ name: assistantName, avatarUrl: String(me.assistant?.avatarUrl || '') })
    if (assistantName) {
      const bridge = desktopBridge()
      void bridge?.getDesktopPreferences?.()
        .then((prefs) => (
          prefs && prefs.wakeName !== assistantName
            ? bridge?.setDesktopPreferences?.({ wakeName: assistantName })
            : null
        ))
        .catch(() => undefined)
    }
    setVoiceSettings(voice)
    voiceSettingsRef.current = voice
    await Promise.all([loadSessions(client, preferredId), refreshCatalog(client)])
    setPhase('ready')
  }, [loadSessions, refreshCatalog])

  /** 侧栏项目区不随输入框执行位置切换：本地与云项目一起列，和网页版侧栏口径一致。 */
  useEffect(() => {
    if (phase !== 'ready') return
    const client = clientRef.current
    if (!client) return
    const api = client
    let cancelled = false
    async function loadNavProjects() {
      try {
        const [local, cloud] = await Promise.all([
          api.listLocalProjects('local').catch(() => ({ projects: [] })),
          api.listLocalProjects('cloud').catch(() => ({ projects: [] })),
        ])
        if (cancelled) return
        const localRows = local.projects.filter((project) => (
          project.origin !== 'cloud' && (!deviceId || !project.deviceId || project.deviceId === deviceId)
        ))
        setNavProjects([...localRows, ...cloud.projects])
      } catch {
        // 侧栏项目区属于附加导航，接口抖动时不打断对话主流程。
      }
    }
    void loadNavProjects()
    return () => { cancelled = true }
  }, [phase, deviceId])

  useEffect(() => {
    const bridge = bridgeRef.current
    if (!bridge) {
      setPhase('fatal')
      setError('请从 EAB 桌面端打开这个界面。')
      return
    }
    const unsubscribe = bridge.onWindowChromeState?.(setChrome)
    void bridge.getWindowChromeState?.().then(setChrome).catch(() => undefined)
    void bridge.getDesktopInfo?.().then((info) => {
      setDeviceName(String(info.deviceName || ''))
      setDeviceId(String(info.deviceId || ''))
    }).catch(() => undefined)
    return () => unsubscribe?.()
  }, [])

  useEffect(() => {
    let cancelled = false
    async function boot() {
      const bridge = bridgeRef.current
      if (!bridge) return
      try {
        const info = await bridge.getServerInfo()
        if (cancelled) return
        setServer(info)
        if (!info.serverUrl) {
          setPhase('no-server')
          return
        }
        const stored = await bridge.getClientSession()
        if (cancelled) return
        const desktopInfo = await bridge.getDesktopInfo().catch(() => null)
        if (cancelled) return
        if (desktopInfo) {
          setDeviceName(String(desktopInfo.deviceName || ''))
          setDeviceId(String(desktopInfo.deviceId || ''))
        }
        const client = createClient(info.serverUrl, stored.token, { onUnauthorized: handleUnauthorized })
        clientRef.current = client
        if (!stored.token) {
          setPhase('login')
          return
        }
        try {
          await enterApp(client)
        } catch (error) {
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            await bridge.clearClientSession()
            setPhase('login')
            setError('登录已过期，请重新登录。')
            return
          }
          throw error
        }
      } catch (error) {
        if (cancelled) return
        setPhase('login')
        fail((error as Error).message || '无法连接 EAB 服务')
      }
    }
    void boot()
    return () => { cancelled = true }
  }, [enterApp, fail, handleUnauthorized])

  useEffect(() => {
    const client = clientRef.current
    if (!client || !activeId || phase !== 'ready') {
      setMessages([])
      setMessagesLoading(false)
      return
    }
    if (skipLoadRef.current === activeId) {
      // 新会话是本轮刚创建的，消息马上由发送逻辑写入，不能让“切会话清空”把它抹掉。
      skipLoadRef.current = ''
      setMessagesLoading(false)
      return
    }
    setMessages([])
    setError('')
    setStatusText('')
    setPreviewImage(null)
    setRemoteRun(null)
    remoteRunRef.current = null
    void fetchMessages(client, activeId, true)
      .catch((error) => {
        if (activeIdRef.current === activeId) fail((error as Error).message)
      })
  }, [activeId, fail, fetchMessages, phase])

  /** 切换会话或首次载入时直接定位到最新一条，避免出现从顶部滚到底部的过程。 */
  useLayoutEffect(() => {
    forceBottomRef.current = true
    stickToBottomRef.current = true
  }, [activeId])

  useLayoutEffect(() => {
    const el = conversationScrollRef.current
    if (!el || messagesLoading) return
    if (!forceBottomRef.current && !stickToBottomRef.current) return
    const shouldPin = forceBottomRef.current || stickToBottomRef.current
    el.scrollTop = el.scrollHeight
    forceBottomRef.current = false
    let frame = 0
    frame = requestAnimationFrame(() => {
      if (!el.isConnected || !shouldPin || !stickToBottomRef.current) return
      el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [messages, statusText, messagesLoading, activeId])

  /** 图片、图表、表格等异步撑高内容时继续贴住底部，不把用户顶回顶部。 */
  useEffect(() => {
    const el = conversationScrollRef.current
    const stack = el?.querySelector('.message-stack')
    if (!el || !stack) return
    const observer = new ResizeObserver(() => {
      if (!stickToBottomRef.current && !forceBottomRef.current) return
      el.scrollTop = el.scrollHeight
      forceBottomRef.current = false
    })
    observer.observe(stack)
    return () => observer.disconnect()
  }, [activeId, messagesLoading, messages.length > 0])

  function handleConversationScroll(event: UIEvent<HTMLElement>) {
    const el = event.currentTarget
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72
  }

  // 非回答期的成功提示（复制链接、引用、删除）用短 toast，2.6 秒自动收起。
  useEffect(() => {
    if (!statusText || answering) return
    const timer = setTimeout(() => setStatusText(''), 2600)
    return () => clearTimeout(timer)
  }, [statusText, answering])

  useEffect(() => {
    if (!messages.length) {
      setSelectedMessageId('')
      return
    }
    if (selectedMessageId && messages.some((message) => message.id === selectedMessageId)) return
    const lastAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
    setSelectedMessageId(lastAssistant?.id || messages[messages.length - 1]?.id || '')
  }, [messages, selectedMessageId])

  /** 打开会话时先对一次运行快照：另一端（手机/网页）可能正在回答这条会话。 */
  useEffect(() => {
    const client = clientRef.current
    if (!client || phase !== 'ready' || !activeId || streaming) return
    let cancelled = false
    void (async () => {
      try {
        const data = await client.activeRuns()
        if (cancelled || activeIdRef.current !== activeId) return
        const run = data.runs.find((item) => item.sessionId === activeId)
        if (run) applyRemoteRun(run)
        else if (remoteRunRef.current?.sessionId === activeId) {
          clearRemoteRun()
          await fetchMessages(client, activeId, false)
        }
      } catch {
        // 事件流会负责重连，这里不把偶发失败盖到界面上。
      }
    })()
    return () => { cancelled = true }
  }, [activeId, applyRemoteRun, clearRemoteRun, fetchMessages, phase, runProbe, streaming])

  /** 另一端还在跑：按快照轮询正文，结束后重取落库消息。 */
  useEffect(() => {
    if (!remoteRun || streaming) return
    const client = clientRef.current
    if (!client) return
    const sessionId = remoteRun.sessionId
    let cancelled = false
    const timer = setInterval(() => {
      void (async () => {
        try {
          const data = await client.activeRuns()
          if (cancelled || activeIdRef.current !== sessionId) return
          const run = data.runs.find((item) => item.sessionId === sessionId)
          if (run) {
            applyRemoteRun(run)
            return
          }
          clearRemoteRun()
          await fetchMessages(client, sessionId, false)
          await loadSessions(client, sessionId)
        } catch {
          // 网络抖动时保留当前气泡，下一轮继续对账。
        }
      })()
    }, 2000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [applyRemoteRun, clearRemoteRun, fetchMessages, loadSessions, remoteRun?.runId, remoteRun?.sessionId, streaming])

  /**
   * 全局事件流：所有终端共享同一份会话列表。
   * 手机新建、网页删除、桌面改名都会以 `session` 事件通知其它端，这里只重拉权威快照。
   */
  useEffect(() => {
    if (phase !== 'ready') return
    const liveClient = clientRef.current
    if (!liveClient) return
    const eventClient: EabClient = liveClient
    let cancelled = false
    let controller: AbortController | null = null

    const scheduleSessions = () => {
      if (sessionSyncTimerRef.current) clearTimeout(sessionSyncTimerRef.current)
      sessionSyncTimerRef.current = setTimeout(() => {
        sessionSyncTimerRef.current = null
        if (!cancelled) void loadSessions(eventClient, activeIdRef.current).catch(() => undefined)
      }, 350)
    }

    const scheduleMessages = (sessionId: string) => {
      if (messageSyncTimerRef.current) clearTimeout(messageSyncTimerRef.current)
      messageSyncTimerRef.current = setTimeout(() => {
        messageSyncTimerRef.current = null
        if (cancelled || sessionId !== activeIdRef.current || streamingRef.current) return
        // 本轮还在另一端生成，正文由运行快照轮询维护，先重取会把临时气泡冲掉。
        if (remoteRunRef.current?.sessionId === sessionId) return
        void fetchMessages(eventClient, sessionId, false).catch((error) => fail((error as Error).message))
      }, 350)
    }

    const scheduleRunProbe = () => {
      if (runProbeTimerRef.current) clearTimeout(runProbeTimerRef.current)
      runProbeTimerRef.current = setTimeout(() => {
        runProbeTimerRef.current = null
        if (!cancelled && !streamingRef.current) setRunProbe((value) => value + 1)
      }, 250)
    }

    async function connect() {
      while (!cancelled) {
        controller = new AbortController()
        try {
          await eventClient.openEvents((event, data) => {
            if (cancelled) return
            const type = String(data.type || '')
            const sessionId = String(data.sessionId || '')
            if (event === 'models' || event === 'assistant' || event === 'project' || event === 'workspace') {
              scheduleSessions()
              return
            }
            if (type === 'session') {
              scheduleSessions()
              return
            }
            if (type === 'subagent') {
              scheduleSessions()
              const agentData = data.data && typeof data.data === 'object'
                ? data.data as Record<string, unknown>
                : null
              if (agentData && sessionId) {
                setAgentRunsBySession((current) => ({
                  ...current,
                  [sessionId]: applyAgentEvent(current[sessionId] || [], agentData),
                }))
                const batch = String(agentData.parentRunId || '')
                if (sessionId === activeIdRef.current && batch && batch !== agentTeamBatchRef.current) {
                  agentTeamBatchRef.current = batch
                  setAgentTeamSignal((value) => value + 1)
                  setRailOpen(true)
                }
              }
              return
            }
            if (type === 'clarify') {
              // 另一端作答后，本端挂着的同一张题卡立刻收起，不等防抖重取。
              const action = String(data.action || '')
              const flowId = String(data.flowId || '')
              const rootId = String(data.rootMessageId || data.messageId || '')
              if (action === 'answered' && (flowId || rootId) && (!sessionId || sessionId === activeIdRef.current)) {
                setMessages((current) => current.map((item) => {
                  if (item.role !== 'assistant' || !item.meta?.clarify) return item
                  const itemFlow = String(item.meta.clarifyFlowId || '')
                  const itemRoot = String(item.meta.clarifyRootMessageId || item.id)
                  const hit = (flowId && itemFlow === flowId) || (rootId && (itemRoot === rootId || item.id === rootId))
                  return hit ? { ...item, meta: { ...item.meta, clarify: null } } : item
                }))
              }
            }
            if (type !== 'message' && type !== 'delta' && type !== 'tool' && type !== 'plan'
              && type !== 'approval' && type !== 'clarify' && type !== 'subflow'
              && type !== 'team_stream' && type !== 'team_reasoning' && type !== 'team_progress') return
            scheduleSessions()
            if (sessionId !== activeIdRef.current || streamingRef.current) return
            if (type === 'message' || type === 'approval' || type === 'clarify') scheduleMessages(sessionId)
            else scheduleRunProbe()
          }, controller.signal)
        } catch {
          // 断线后重连；登录失效由下一次普通请求统一处理。
        }
        if (cancelled) return
        await new Promise((resolve) => setTimeout(resolve, 4000))
      }
    }

    void connect()
    return () => {
      cancelled = true
      controller?.abort()
      if (sessionSyncTimerRef.current) clearTimeout(sessionSyncTimerRef.current)
      if (messageSyncTimerRef.current) clearTimeout(messageSyncTimerRef.current)
      if (runProbeTimerRef.current) clearTimeout(runProbeTimerRef.current)
      sessionSyncTimerRef.current = null
      messageSyncTimerRef.current = null
      runProbeTimerRef.current = null
    }
  }, [fail, fetchMessages, loadSessions, phase])

  async function handleLogin(name: string, loginPassword: string) {
    const client = clientRef.current
    const bridge = bridgeRef.current
    if (!client || !bridge || busy) return
    if (!name.trim()) return fail('请输入账号')
    if (!loginPassword) return fail('请输入密码')
    setBusy(true)
    setError('')
    try {
      const verifier = await deriveClientVerifier(loginPassword)
      const result = await client.login(name.trim(), verifier)
      if (!result.token) throw new Error('服务端没有下发桌面会话凭据')
      await bridge.setClientSession(result.token)
      await enterApp(client)
    } catch (error) {
      fail((error as Error).message || '登录失败')
    } finally {
      setBusy(false)
    }
  }

  async function handleSsoLogin(token: string) {
    const client = clientRef.current
    const bridge = bridgeRef.current
    if (!client || !bridge) return
    setBusy(true)
    setError('')
    try {
      await bridge.setClientSession(token)
      await enterApp(client)
    } catch (error) {
      fail((error as Error).message || '扫码登录失败')
    } finally {
      setBusy(false)
    }
  }

  async function handleLogout() {
    const client = clientRef.current
    const bridge = bridgeRef.current
    streamAbortRef.current?.abort()
    try {
      await client?.logout()
    } finally {
      await bridge?.clearClientSession()
      // 退出登录后必须留一个「未登录」客户端：登录页要靠它调 /api/auth/methods 才知道
      // 这台服务器配了哪些扫码渠道。置空会让登录页拉不到配置，只剩账号密码表单。
      const keepUrl = server?.serverUrl || client?.serverOrigin()
      clientRef.current = keepUrl
        ? createClient(keepUrl, '', { onUnauthorized: handleUnauthorized })
        : null
      setPerson(null)
      setSessions([])
      setMessages([])
      setActiveId('')
      setSessionSettings({})
      setPendingRuntime('chat')
      setPendingApproval('smart')
      clearComposerAttachments()
      clearConversationRefs()
      clearRemoteRun()
      setSettingsOpen(false)
      setPhase('login')
    }
  }

  function stopStreaming() {
    if (remoteRunRef.current) {
      const runId = remoteRunRef.current.runId
      const client = clientRef.current
      const sessionId = activeIdRef.current
      void client?.cancelRun(runId).catch((error) => fail((error as Error).message))
      clearRemoteRun()
      setStatusText('已停止')
      if (client && sessionId) {
        setTimeout(() => {
          void fetchMessages(client, sessionId, false).catch(() => undefined)
          void loadSessions(client, sessionId).catch(() => undefined)
        }, 700)
      }
      return
    }
    streamAbortRef.current?.abort()
    streamAbortRef.current = null
    streamingRef.current = false
    setStreaming(false)
    setStatusText('已停止')
  }

  function closePages() {
    closeComposerMenus()
    setWorkbenchOpen(false)
    setTasksPageOpen(false)
    setSchedulesOpen(false)
    setLibraryOpen(false)
    setCloudOpen(false)
    setApprovalsOpen(false)
    setProjectPage(null)
  }

  /** 切页或换会话时收起输入区与标题栏上所有浮层，避免浮层挂在空白处。 */
  function closeComposerMenus() {
    setModeMenuOpen(false)
    setRuntimeMenuOpen(false)
    setApprovalMenuOpen(false)
    setProjectMenuOpen(false)
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    setAttachMenuOpen(false)
    setSkillMenuOpen(false)
    setFileRefMenuOpen(false)
  }

  function showPage(page: 'chat' | 'workbench' | 'schedules' | 'library' | 'cloud' | 'approvals') {
    closeComposerMenus()
    setWorkbenchOpen(page === 'workbench')
    setTasksPageOpen(false)
    setSchedulesOpen(page === 'schedules')
    setLibraryOpen(page === 'library')
    setCloudOpen(page === 'cloud')
    setApprovalsOpen(page === 'approvals')
    setProjectPage(null)
  }

  function navigateTo(sessionId: string, record = true) {
    closePages()
    setProjectPage(null)
    if (sessionId === activeIdRef.current) return
    // 换会话肯定不要这一轮的声音了：硬掐连接，别让上一轮的音还在后台占着合成槽。
    stopSpeech(true)
    setActiveId(sessionId)
    activeIdRef.current = sessionId
    clearConversationRefs()
    if (!record) return
    const stack = historyRef.current.slice(0, historyIndexRef.current + 1)
    if (stack[stack.length - 1] !== sessionId) stack.push(sessionId)
    if (stack.length > 30) stack.shift()
    historyRef.current = stack
    historyIndexRef.current = stack.length - 1
    setHistoryIndex(historyIndexRef.current)
  }

  function historyStep(delta: number) {
    const index = historyIndexRef.current + delta
    const sessionId = historyRef.current[index]
    if (!sessionId) return
    historyIndexRef.current = index
    setHistoryIndex(index)
    navigateTo(sessionId, false)
  }

  function newChat() {
    closePages()
    stopSpeech()
    setActiveId('')
    activeIdRef.current = ''
    setMessages([])
    setDraft('')
    setError('')
    clearRemoteRun()
    clearConversationRefs()
    setPendingModelId(activeModelId)
    setPendingReasoningEffort(activeReasoningEffort)
    setPendingRuntime('chat')
    setPendingProject(null)
    setPendingProjectMode('chat')
    setPendingApproval('smart')
    setTaskDetail(null)
    setTaskDetailError('')
  }

  /** 顶栏＋与 Ctrl+Shift+B：右栏收起时先展开，再落到「新标签页」入口。 */
  function openNewTabPage() {
    // 用户主动开入口：撤掉「辅助标签关完后按原偏好收起」的待还原标记，
    // 否则右栏一挂载（辅助标签数还是 0）就会被这条规则立刻收起。
    railPrefBeforeAuxRef.current = null
    setRailInitialView('newtab')
    setRailOpen(true)
    setNewTabSignal((value) => value + 1)
    // 右栏已经开着时由信号切页；收起状态挂载时靠初始视图落到新标签页。落地后清掉，避免影响下次打开。
    window.setTimeout(() => setRailInitialView(''), 400)
  }

  /** 顶栏「对话摘要」：右栏被别的视图占着时，从主对话顶栏回到摘要（网页版同一处独立入口）。 */
  function openSummaryPane() {
    railPrefBeforeAuxRef.current = null
    setRailInitialView('summary')
    setRailOpen(true)
    setRailSummaryPref(false)
    setSummarySignal((value) => value + 1)
    window.setTimeout(() => setRailInitialView(''), 400)
  }

  /**
   * 侧栏「更多」里的云空间 / 审批：网页版是开右栏面板（openCloudSpacePane / openPermissionPane），
   * 不整页跳走、也不动收起偏好——关掉这枚标签后右栏按原偏好还原。
   */
  function openRailPane(kind: 'cloud' | 'perm' | `native:${string}`) {
    showPage('chat')
    railPrefBeforeAuxRef.current = null
    setRailOpen(true)
    setRailPaneRequest({ kind, seq: (railPaneRequest?.seq || 0) + 1 })
  }

  /** 记用户对「右栏只剩摘要」的收起偏好；系统为了显示辅助标签强制展开时不动这条偏好。 */
  function setRailSummaryPref(collapsed: boolean) {
    setRailSummaryCollapsedPref(collapsed)
    try {
      localStorage.setItem(RAIL_SUMMARY_COLLAPSED_KEY, collapsed ? '1' : '0')
    } catch {
      /* 存不下只影响下次默认，不影响本次 */
    }
  }
  /** 顶栏右栏开关：收起时记住偏好，展开时算作“希望摘要可见”。 */
  function toggleRail() {
    const next = !railOpen
    // 手动展开同样算用户意图，先清掉待还原标记，别被「辅助标签清空后收起」顶回去。
    if (next) railPrefBeforeAuxRef.current = null
    setRailOpen(next)
    setRailSummaryPref(!next)
  }
  function closeRail() {
    setRailOpen(false)
    setRailSummaryPref(true)
  }
  // 辅助标签撑开右栏时记下用户原本的收起偏好；最后一个辅助标签关掉后按偏好还原。
  useEffect(() => {
    const recorded = railPrefBeforeAuxRef.current
    if (railAuxCount > 0) {
      if (recorded === null) railPrefBeforeAuxRef.current = railSummaryCollapsedPref
      return
    }
    if (recorded === null) return
    railPrefBeforeAuxRef.current = null
    if (recorded) setRailOpen(false)
  }, [railAuxCount, railSummaryCollapsedPref])

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return
      if (event.code !== 'KeyB') return
      if (projectPage) return
      event.preventDefault()
      openNewTabPage()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // openNewTabPage 只碰两个 setState，不需要进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPage])

  /** Ctrl+Shift+U 收起/展开右栏摘要（与网页版同一个快捷键）。 */
  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return
      if (event.code !== 'KeyU') return
      if (projectPage) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, [contenteditable="true"]')) return
      event.preventDefault()
      toggleRail()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // toggleRail 要读当前 railOpen，所以这个监听随开关状态重新登记。
  }, [projectPage, railOpen])

  /** Ctrl+B 收起/展开侧栏（与顶栏那枚面板图标同源）；终端里 Ctrl+B 要留给 tmux，聚焦终端时不拦。 */
  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (!event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return
      if (event.code !== 'KeyB') return
      const target = event.target as HTMLElement | null
      if (target?.closest('.xterm')) return
      event.preventDefault()
      setSidebarOpen((open) => !open)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /**
   * 侧栏收起时，鼠标悬停那枚面板图标浮出侧栏预览卡（豆包同款）。
   * 120ms 出现、离开 100ms 收起，跨过图标与卡片之间 6px 的缝隙不会闪。
   */
  function peekSidebar(trigger: HTMLElement) {
    if (peekTimerRef.current) window.clearTimeout(peekTimerRef.current)
    const top = Math.round(trigger.getBoundingClientRect().bottom + 6)
    peekTimerRef.current = window.setTimeout(() => {
      peekTimerRef.current = null
      setSidebarPeekTop(top)
    }, 120)
  }
  function holdSidebarPeek() {
    if (!peekTimerRef.current) return
    window.clearTimeout(peekTimerRef.current)
    peekTimerRef.current = null
  }
  function dropSidebarPeek() {
    holdSidebarPeek()
    peekTimerRef.current = window.setTimeout(() => {
      peekTimerRef.current = null
      setSidebarPeekTop(null)
    }, 100)
  }

  // 侧栏一展开或者换了页面，预览卡立刻收掉，避免两套侧栏同时在场。
  useEffect(() => {
    if (sidebarOpen) setSidebarPeekTop(null)
  }, [sidebarOpen])

  /** 新工作任务和普通对话共用会话体系：空白草稿就把语义定为 task，首条消息发出后由服务端建会话。 */
  function newWorkTask() {
    newChat()
    setPendingProjectMode('task')
    setPendingRuntime(deviceId ? 'local' : 'cloud')
  }

  function openTaskDetails() {
    setRailOpen(true)
    setTaskOpenSignal((value) => value + 1)
  }

  async function refreshTaskDetail(taskId = taskDetail?.task.id || activeTaskSummary?.id) {
    const client = clientRef.current
    if (!taskId || !client) return
    setTaskDetailLoading(true)
    setTaskDetailError('')
    try {
      setTaskDetail(await client.getWorkTask(taskId))
    } catch (failed) {
      setTaskDetailError((failed as Error).message || '任务详情读取失败')
    } finally {
      setTaskDetailLoading(false)
    }
  }

  /** 任务详情「文件」页只在用户点开时拉取，避免每次任务刷新都带一份长清单。 */
  const loadTaskFiles = useCallback(async (taskId: string): Promise<WorkTaskFilesResult> => {
    const client = clientRef.current
    if (!client) throw new Error('尚未连接服务端')
    return client.getWorkTaskFiles(taskId)
  }, [])

  /** 侧栏「更多」里的「打开工作空间」：只有工作任务对话才有自己的项目目录。 */
  async function openCurrentTaskWorkspace() {
    const client = clientRef.current
    const summary = activeTaskSummary
    if (!client || !summary) {
      fail('只有工作任务对话才有自己的工作空间')
      return
    }
    let detail = taskDetail && taskDetail.task.id === summary.id ? taskDetail : null
    if (!detail) {
      try {
        detail = await client.getWorkTask(summary.id)
        setTaskDetail(detail)
      } catch (error) {
        fail((error as Error).message || '任务详情读取失败')
        return
      }
    }
    const projectId = detail?.task.projectId || ''
    if (!projectId) {
      fail('这个任务还没有关联的项目目录')
      return
    }
    openTaskWorkspace(projectId)
  }
  function openTaskWorkspace(projectId: string) {    const project = projects.find((item) => item.id === projectId)
    if (!project) {
      fail('找不到这个任务所属项目')
      return
    }
    void openProjectFileWorkspace(project)
  }

  function openTaskFile(file: WorkTaskFileEntry, projectId: string) {
    if (file.scope !== 'project') return
    const project = projects.find((item) => item.id === projectId)
    if (!project) {
      fail('找不到这个文件所属项目')
      return
    }
    void openProjectFileWorkspace(project, file.path)
  }

  /** 任务详情里的改动与产物都落到项目文件工作区，不在右栏重复做一套预览。 */
  function openTaskPath(path: string, projectId: string) {
    const project = projects.find((item) => item.id === projectId)
    if (!project || project.origin !== 'local') {
      fail('这个任务不属于本机项目，文件只能在云空间下载')
      return
    }
    if (!path) {
      fail('这条记录没有可打开的文件路径')
      return
    }
    void openProjectFileWorkspace(project, path)
  }

  /** 总览里的改动先确认目标文件还在项目目录里；查不到或判断不了时交给打开动作兜底。 */
  const checkChangeFileExists = useCallback(async (change: WorkTaskChange, task: WorkTask): Promise<boolean | null> => {
    const relPath = String(change.path || change.relPath || '').trim()
    const project = projects.find((item) => item.id === task.projectId) || navProjects.find((item) => item.id === task.projectId)
    const root = String(project?.rootPath || project?.projectPath || '').trim()
    const bridge = bridgeRef.current
    if (!project || project.origin !== 'local' || !relPath || !root || !bridge?.pathExists) return null
    const absPath = /^[a-zA-Z]:[\\/]/.test(relPath)
      ? relPath
      : `${root.replace(/[\\/]+$/, '')}\\${relPath.replace(/\//g, '\\')}`
    try {
      const result = await bridge.pathExists(absPath)
      return typeof result?.exists === 'boolean' ? result.exists : null
    } catch {
      return null
    }
  }, [projects, navProjects])

  /** 工作台产物页只判断本机文件是否还在；判断不了时不阻断打开。 */
  const checkArtifactFileExists = useCallback(async (artifact: WorkTaskArtifact, task: WorkTask): Promise<boolean | null> => {
    const relPath = String(artifact.relPath || '').trim()
    const project = projects.find((item) => item.id === task.projectId) || navProjects.find((item) => item.id === task.projectId)
    const root = String(project?.rootPath || project?.projectPath || '').trim()
    const bridge = bridgeRef.current
    if (!project || project.origin !== 'local' || !relPath || !root || !bridge?.pathExists) return null
    const absPath = /^[a-zA-Z]:[\\/]/.test(relPath)
      ? relPath
      : `${root.replace(/[\\/]+$/, '')}\\${relPath.replace(/\//g, '\\')}`
    try {
      const result = await bridge.pathExists(absPath)
      return typeof result?.exists === 'boolean' ? result.exists : null
    } catch {
      return null
    }
  }, [projects, navProjects])

  /** 云端产物直接下载；本机产物已经在项目目录里，打开即可。 */
  async function downloadTaskArtifact(artifact: WorkTaskArtifact) {
    const client = clientRef.current
    if (!client || taskArtifactBusyId) return
    const fileId = String(artifact.fileId || '')
    if (!fileId) {
      fail('这个产物保存在本机项目目录，直接打开即可')
      return
    }
    setTaskArtifactBusyId(artifact.id)
    try {
      const data = await client.workspaceFileBlob(fileId, 'download')
      saveBlob(data.blob, data.filename || artifact.name || '产物')
      setStatusText(`正在下载 ${data.filename || artifact.name || '产物'}`)
    } catch (error) {
      fail(`下载产物失败：${(error as Error)?.message || '未知错误'}`)
    } finally {
      setTaskArtifactBusyId('')
    }
  }

  async function actOnTask(action: 'pause' | 'resume' | 'cancel') {
    const client = clientRef.current
    const taskId = taskDetail?.task.id || activeTaskSummary?.id
    if (!client || !taskId || taskBusy) return
    setTaskBusy(true)
    setTaskDetailError('')
    try {
      if (action === 'pause') {
        await client.pauseWorkTask(taskId)
      } else if (action === 'cancel') {
        await client.cancelWorkTask(taskId)
      } else {
        const result = await client.resumeWorkTask(taskId)
        const prompt = String(result.prompt || '继续这个工作任务。')
        // 和网页版一致：继续任务是把服务端给出的续跑提示发进当前会话，让模型接着做。
        void deliver(prompt, [])
      }
      await refreshTaskDetail(taskId)
      if (client) await loadSessions(client, activeIdRef.current)
      setTaskCancelTarget(null)
    } catch (failed) {
      setTaskDetailError((failed as Error).message || '任务操作失败')
    } finally {
      setTaskBusy(false)
    }
  }

  function openProject(project: LocalProjectView) {
    closePages()
    setProjectPage(project)
    setRailOpen(false)
  }

  function newProjectChat(project: LocalProjectView) {
    newChat()
    setPendingProject(project)
    setPendingRuntime(project.origin === 'cloud' ? 'cloud' : 'local')
    setPendingApproval('smart')
  }

  async function handleSelectModel(modelId: string) {
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    const client = clientRef.current
    const chosen = modelId ? models.find((model) => model.id === modelId) : autoModel
    const config = chosen?.thinking?.enabled && Array.isArray(chosen.thinking.options) ? chosen.thinking.options : []
    const fallback = config.some((option) => option.id === chosen?.thinking?.defaultEffort)
      ? String(chosen?.thinking?.defaultEffort || '')
      : String(config[0]?.id || '')
    const nextEffort = config.some((option) => option.id === activeReasoningEffort) ? activeReasoningEffort : fallback
    if (!activeId) {
      setPendingModelId(modelId)
      setPendingReasoningEffort(nextEffort)
      return
    }
    const previous = modelBySession[activeId]
    const previousEffort = String(reasoningBySession[activeId] || '')
    setModelBySession((current) => ({ ...current, [activeId]: modelId || null }))
    setReasoningBySession((current) => ({ ...current, [activeId]: nextEffort }))
    if (!client) return
    try {
      await client.setSessionModel(activeId, modelId || null, nextEffort || null)
    } catch (failed) {
      setModelBySession((current) => ({ ...current, [activeId]: previous ?? null }))
      setReasoningBySession((current) => ({ ...current, [activeId]: previousEffort }))
      fail((failed as Error).message || '切换模型失败')
    }
  }

  async function handleSelectThinking(effort: string) {
    setThinkingMenuOpen(false)
    if (!thinkingOptions.some((option) => option.id === effort)) return
    if (!activeId) {
      setPendingReasoningEffort(effort)
      return
    }
    const client = clientRef.current
    const previous = String(reasoningBySession[activeId] || '')
    setReasoningBySession((current) => ({ ...current, [activeId]: effort }))
    if (!client) return
    try {
      await client.setSessionModel(activeId, activeModelId || null, effort)
    } catch (failed) {
      setReasoningBySession((current) => ({ ...current, [activeId]: previous }))
      fail((failed as Error).message || '切换思考档位失败')
    }
  }

  /** 执行位置和操作授权都是会话级持久设置；空白会话先记在本轮，建会话时一次带给服务端。 */
  async function handleSelectRuntime(target: RuntimeTarget) {
    setRuntimeMenuOpen(false)
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    setApprovalMenuOpen(false)
    setProjectMenuOpen(false)
    if (target === currentRuntimeTarget) return
    if (target === 'local' && !deviceId) {
      fail('没有读到本机设备标识，暂时不能把执行位置切到本地电脑')
      return
    }
    if (!activeId) {
      setPendingProject((current) => (current && projectFitsRuntime(target, current, deviceId) ? current : null))
      setPendingRuntime(target)
      return
    }
    const client = clientRef.current
    if (!client || settingsWriteRef.current) return
    const previous = activeSettings || (activeSession ? settingsFromSession(activeSession) : null)
    settingsWriteRef.current = true
    setSettingsSaving(true)
    // 和老网页一致：换执行位置时先把不同源的项目摘掉，不能把旧项目 id 硬带过去报 422。
    const projectFits = Boolean(activeProjectId) && projectFitsRuntime(
      target,
      activeProjectOrigin ? { origin: activeProjectOrigin, deviceId: activeProjectDeviceId } : null,
      deviceId,
    )
    const next: SessionRuntimeSettings = {
      environment: target === 'local' ? 'local' : target === 'cloud' ? 'cloud' : 'none',
      projectMode: target === 'cloud' ? 'task' : target === 'local' ? activeProjectMode : 'chat',
      deviceId: target === 'local' ? deviceId : null,
      spaceKind: projectFits ? 'local' : 'cloud',
      spaceId: projectFits ? activeProjectId : null,
      terminalApprovalMode: currentApprovalMode,
      projectName: projectFits ? activeProjectName || null : null,
      projectOrigin: projectFits ? activeProjectOrigin : null,
      projectDeviceId: projectFits ? activeProjectDeviceId : null,
    }
    setSessionSettings((current) => ({ ...current, [activeId]: next }))
    try {
      const result = await client.setSessionRuntime(activeId, {
        target,
        deviceId: target === 'local' ? deviceId : null,
        projectId: projectFits ? activeProjectId : null,
        projectMode: target === 'local' ? next.projectMode : undefined,
      })
      const saved = result.session
      setSessionSettings((current) => ({
        ...current,
        [activeId]: {
          ...settingsFromSession(saved),
          spaceKind: saved.spaceKind || next.spaceKind,
          terminalApprovalMode: currentApprovalMode,
        },
      }))
      await loadSessions(client, activeId)
    } catch (failed) {
      if (previous) setSessionSettings((current) => ({ ...current, [activeId]: previous }))
      fail((failed as Error).message || '切换执行位置失败')
    } finally {
      settingsWriteRef.current = false
      setSettingsSaving(false)
    }
  }

  async function handleSelectProject(project: LocalProjectView | null) {
    setProjectMenuOpen(false)
    if (!activeId) {
      setPendingProject(project)
      return
    }
    if (project && !projectFitsRuntime(currentRuntimeTarget, project, deviceId)) {
      fail('这个项目和当前执行位置不是同一个来源')
      return
    }
    if ((project?.id || '') === activeProjectId && !pendingProject) return
    const client = clientRef.current
    if (!client || settingsWriteRef.current) return
    const previous = activeSettings || (activeSession ? settingsFromSession(activeSession) : null)
    if (!previous) {
      fail('会话状态还没读回来，稍后再试')
      return
    }
    settingsWriteRef.current = true
    setSettingsSaving(true)
    const next: SessionRuntimeSettings = {
      ...previous,
      spaceKind: project ? 'local' : 'cloud',
      spaceId: project?.id || null,
      projectName: project?.name || null,
      projectOrigin: project?.origin || null,
      projectDeviceId: project?.deviceId || null,
    }
    setSessionSettings((current) => ({ ...current, [activeId]: next }))
    try {
      const result = await client.setSessionSpace(activeId, {
        spaceKind: project ? 'local' : 'cloud',
        spaceId: project?.id || null,
      })
      const saved = result.session
      setSessionSettings((current) => ({
        ...current,
        [activeId]: {
          ...settingsFromSession(saved),
          spaceKind: saved.spaceKind || next.spaceKind,
          terminalApprovalMode: currentApprovalMode,
        },
      }))
      await loadSessions(client, activeId)
    } catch (failed) {
      if (previous) setSessionSettings((current) => ({ ...current, [activeId]: previous }))
      fail((failed as Error).message || '切换项目失败')
    } finally {
      settingsWriteRef.current = false
      setSettingsSaving(false)
    }
  }

  function openProjectCreator() {
    if (currentRuntimeTarget === 'chat') return
    setProjectMenuOpen(false)
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    setRuntimeMenuOpen(false)
    setApprovalMenuOpen(false)
    setProjectCreateError('')
    setProjectDialogOrigin(currentRuntimeTarget)
  }

  /** 工作台入口没有输入区上下文，默认在本机建项目；没有本机设备时退到云端。 */
  function createProjectFromWorkspace() {
    const origin: ProjectDraftOrigin = deviceId ? 'local' : 'cloud'
    setPendingRuntime(origin)
    setProjectCreateError('')
    setProjectDialogOrigin(origin)
    setProjectMenuOpen(false)
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    setRuntimeMenuOpen(false)
    setApprovalMenuOpen(false)
  }

  async function pickProjectFolder() {
    const bridge = bridgeRef.current
    if (!bridge?.pickDirectory) throw new Error('当前桌面版本不支持选择本机文件夹')
    if (!(await ensureNativeLease('fs'))) throw new Error('暂时拿不到本机文件访问授权，请稍后再试')
    return bridge.pickDirectory({ title: '选择项目工作目录' })
  }

  /** 新建项目成功后直接归入当前对话；空白会话先记为待绑定，发首条消息时再落库。 */
  async function createProject(draft: ProjectDraftValue) {
    const origin = projectDialogOrigin
    const client = clientRef.current
    if (!origin || !client || projectCreateBusy) return
    if (origin === 'local' && !deviceId) {
      setProjectCreateError('没有读到本机设备标识，不能登记本地项目')
      return
    }
    setProjectCreateBusy(true)
    setProjectCreateError('')
    try {
      const result = await client.createProject({
        origin,
        name: draft.name.trim() || undefined,
        path: origin === 'local' ? draft.path.trim() : undefined,
        deviceId: origin === 'local' ? deviceId : undefined,
        instructions: draft.instructions.trim() || undefined,
      })
      const project = result.project
      setProjects((current) => [project, ...current.filter((item) => item.id !== project.id)])
      let bindError = ''
      if (origin === 'local') {
        const bridge = bridgeRef.current
        if (bridge?.bindProject) {
          try {
            if (!(await ensureNativeLease('fs'))) {
              bindError = '暂时拿不到本机文件访问授权，请稍后重试'
            } else {
              const bound = await bridge.bindProject(project.id, String(project.rootPath || draft.path.trim()))
              if (!bound?.ok) bindError = bound?.error || '主进程没有确认目录绑定'
            }
          } catch (failed) {
            bindError = (failed as Error).message || '主进程没有确认目录绑定'
          }
        }
      }
      setProjectDialogOrigin(null)
      await handleSelectProject(project)
      if (bindError) fail(`项目已创建，但本机目录绑定失败：${bindError}`)
      else setStatusText(`已创建项目「${project.name}」`)
    } catch (failed) {
      setProjectCreateError((failed as Error).message || '新建项目失败')
    } finally {
      setProjectCreateBusy(false)
    }
  }

  function closeProjectMenus() {
    setProjectMenuOpen(false)
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    setRuntimeMenuOpen(false)
    setApprovalMenuOpen(false)
  }

  /** 侧栏项目行或顶部项目菜单都能打开重命名，统一只读项目快照。 */
  function openProjectRename(project: LocalProjectView) {
    closeProjectMenus()
    setProjectRenameError('')
    setProjectRenameTarget(project)
  }

  function openActiveProjectRename() {
    if (activeProject) openProjectRename(activeProject)
  }

  async function renameProject(name: string) {
    const target = projectRenameTarget
    const client = clientRef.current
    if (!target || !client || projectRenameBusy) return
    setProjectRenameBusy(true)
    setProjectRenameError('')
    try {
      const result = await client.updateProject(target.id, { name })
      const project = result.project
      applyProjectUpdate(project)
      setProjectRenameTarget(null)
      setStatusText(`项目已重命名为「${project.name}」`)
    } catch (failed) {
      setProjectRenameError((failed as Error).message || '重命名失败')
    } finally {
      setProjectRenameBusy(false)
    }
  }

  /** 项目文件工作区在主窗口里开成一条标签；旧桌面这块能力不能因为换壳丢掉。 */
  async function openProjectFileWorkspace(project = activeProject, relPath = '', line = 0, newFile = false) {
    if (!project || project.origin !== 'local') return
    const root = String(project.rootPath || project.projectPath || '').trim()
    if (!root) {
      fail('这个项目没有记录本机目录')
      return
    }
    closeProjectMenus()
    const bridge = bridgeRef.current
    if (!bridge?.openFileWorkspace) {
      fail('当前桌面版本不能打开文件工作区')
      return
    }
    try {
      if (!(await ensureNativeLease('fs'))) {
        fail('暂时拿不到本机文件访问授权，请稍后再试')
        return
      }
      const result = await bridge.openFileWorkspace(project.id, activeIdRef.current || '', relPath, line, newFile)
      if (result?.ok === false) {
        fail(result.error || '打开文件工作区失败')
        return
      }
      // 文件工作区现在画在右栏里：主进程开好这条标签后直接落到它上面。
      const pageId = String((result?.state as { pageId?: string } | undefined)?.pageId || '')
      if (pageId) openRailPane(`native:${pageId}`)
      else setRailOpen(true)
    } catch (failed) {
      fail((failed as Error).message || '打开文件工作区失败')
    }
  }

  async function openActiveProjectFolder(project = activeProject) {
    if (!project || project.origin !== 'local') return
    const root = String(project.rootPath || project.projectPath || '').trim()
    if (!root) {
      fail('这个项目没有记录本机目录')
      return
    }
    closeProjectMenus()
    const bridge = bridgeRef.current
    if (!bridge?.openPath) {
      fail('当前桌面版本不能打开项目文件夹')
      return
    }
    try {
      if (!(await ensureNativeLease('fs'))) {
        fail('暂时拿不到本机文件访问授权，请稍后再试')
        return
      }
      const result = await bridge.openPath(root)
      if (!result?.ok) fail(result?.error || '打开项目文件夹失败')
    } catch (failed) {
      fail((failed as Error).message || '打开项目文件夹失败')
    }
  }

  async function revealProjectFile(project: LocalProjectView, relPath: string) {
    const root = String(project.rootPath || project.projectPath || '').trim()
    if (!root) {
      fail('这个项目没有记录本机目录')
      return
    }
    const bridge = bridgeRef.current
    if (!bridge?.revealPath) {
      fail('当前桌面版本不能定位文件')
      return
    }
    const separator = root.includes('\\') ? '\\' : '/'
    const absPath = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(relPath)
      ? relPath
      : `${root.replace(/[\\/]+$/, '')}${separator}${relPath.replace(/^[\\/]+/, '')}`
    try {
      if (!(await ensureNativeLease('fs'))) {
        fail('暂时拿不到本机文件访问授权，请稍后再试')
        return
      }
      const result = await bridge.revealPath(absPath)
      if (!result?.ok) fail(result?.error || '定位文件失败')
    } catch (failed) {
      fail((failed as Error).message || '定位文件失败')
    }
  }

  // 项目配置保存后同时回写项目主页、项目列表和侧栏快照，避免三处名称/指令短时不一致。
  function applyProjectUpdate(next: LocalProjectView) {
    setProjectPage((current) => current && current.id === next.id ? { ...current, ...next } : current)
    setProjects((current) => current.map((item) => item.id === next.id ? { ...item, ...next } : item))
    setNavProjects((current) => current.map((item) => item.id === next.id ? { ...item, ...next } : item))
    setPendingProject((current) => current && current.id === next.id ? { ...current, ...next } : current)
  }

  function requestRemoveProject(project: LocalProjectView) {
    closeProjectMenus()
    setProjectDeleteTarget(project)
  }

  function requestRemoveActiveProject() {
    if (activeProject) requestRemoveProject(activeProject)
  }

  async function confirmRemoveProject() {
    const target = projectDeleteTarget
    const client = clientRef.current
    if (!target || !client || projectDeleting) return
    const runtimeBefore = currentRuntimeTarget
    const deletingCurrent = activeProjectId === target.id
    setProjectDeleting(true)
    try {
      const result = await client.deleteProject(target.id)
      if (target.origin === 'local') {
        const bridge = bridgeRef.current
        if (bridge?.unbindProject) {
          const leased = await ensureNativeLease('fs').catch(() => false)
          if (leased) await bridge.unbindProject(target.id).catch(() => {})
        }
      }
      setProjects((current) => current.filter((item) => item.id !== target.id))
      setPendingProject((current) => current && current.id === target.id ? null : current)
      setProjectPage((current) => current && current.id === target.id ? null : current)
      setProjectDeleteTarget(null)
      if (deletingCurrent) {
        newChat()
        if (runtimeBefore !== 'chat') setPendingRuntime(runtimeBefore)
      }
      // 删掉当前项目后要停在新的空白会话里，不能把别的历史会话顶上来。
      await loadSessions(client, deletingCurrent ? null : activeIdRef.current)
      await loadProjects(client, runtimeBefore)
      if (target.origin === 'cloud') {
        const freed = Number(result.recycledFiles || 0)
        setStatusText(`已删除云空间项目「${target.name}」；${freed > 0 ? `${freed} 个文件已移到回收区` : '项目内对话已清空'}`)
      } else {
        setStatusText(`已移除项目「${target.name}」；本机文件夹没有改动`)
      }
    } catch (failed) {
      fail((failed as Error).message || '移除项目失败')
    } finally {
      setProjectDeleting(false)
    }
  }

  async function handleSelectApproval(mode: TerminalApprovalMode) {
    setApprovalMenuOpen(false)
    setModelMenuOpen(false)
    setThinkingMenuOpen(false)
    setRuntimeMenuOpen(false)
    setProjectMenuOpen(false)
    if (mode === currentApprovalMode) return
    if (!activeId) {
      setPendingApproval(mode)
      return
    }
    const client = clientRef.current
    const bridge = bridgeRef.current
    if (!client || settingsWriteRef.current) return
    const previousMode = currentApprovalMode
    settingsWriteRef.current = true
    setSettingsSaving(true)
    setSessionSettings((current) => {
      const base = current[activeId] || (activeSession ? settingsFromSession(activeSession) : null)
      return base ? { ...current, [activeId]: { ...base, terminalApprovalMode: mode } } : current
    })
    try {
      await client.setSessionTerminalApproval(activeId, mode)
      if (mode === 'allow' || mode === 'smart') {
        if (typeof bridge?.setComputerApproval !== 'function') {
          throw new Error('当前桌面端没有登记本机操作授权，已保持原来的档位')
        }
        // 两档都登记，但把档位一起报上去：本机会记住「按需确认」还是「完全访问」，不给远程调档升权。
        await bridge.setComputerApproval({ sessionId: activeId, allow: true, mode })
      } else {
        if (typeof bridge?.setComputerApproval === 'function') {
          await bridge.setComputerApproval({ sessionId: activeId, allow: false }).catch(() => undefined)
        }
      }
    } catch (failed) {
      const message = (failed as Error).message || '保存操作授权失败'
      setSessionSettings((current) => {
        const base = current[activeId] || (activeSession ? settingsFromSession(activeSession) : null)
        return base ? { ...current, [activeId]: { ...base, terminalApprovalMode: previousMode } } : current
      })
      // 「完全访问」必须同时落到服务端和本机；任何一步失败都退回原档位，不能只亮一个勾。
      await client.setSessionTerminalApproval(activeId, previousMode).catch(() => undefined)
      if ((mode === 'allow' || mode === 'smart') && typeof bridge?.setComputerApproval === 'function') {
        await bridge.setComputerApproval({ sessionId: activeId, allow: false }).catch(() => undefined)
      }
      fail(message)
    } finally {
      settingsWriteRef.current = false
      setSettingsSaving(false)
    }
  }

  async function handlePinSession(id: string, pinned: boolean) {
    const client = clientRef.current
    if (!client) return
    setSessions((current) => current.map((session) => session.id === id ? { ...session, pinnedAt: pinned ? new Date().toISOString() : null } : session))
    try {
      await client.setPinned(id, pinned)
      await loadSessions(client, activeIdRef.current)
    } catch (failed) {
      fail((failed as Error).message || '置顶失败')
      await loadSessions(client, activeIdRef.current).catch(() => undefined)
    }
  }

  async function handleArchiveSession(id: string, archived: boolean) {
    const client = clientRef.current
    if (!client) return
    try {
      const result = await client.setArchived(id, archived)
      setSessions((current) => current.map((session) => session.id === id
        ? { ...session, archivedAt: result.archivedAt }
        : session))
      setStatusText(archived ? '已归档' : '已取消归档')
    } catch (failed) {
      fail((failed as Error).message || (archived ? '归档失败' : '取消归档失败'))
    }
  }

  async function handleRenameSession(id: string, title: string) {
    const client = clientRef.current
    if (!client) return
    try {
      await client.renameSession(id, title)
      setSessions((current) => current.map((session) => session.id === id ? { ...session, title } : session))
      await loadSessions(client, activeIdRef.current)
    } catch (failed) {
      fail((failed as Error).message || '重命名失败')
    }
  }

  /** 标题旁的铅笔：先记下触发按钮，收层时焦点要回到它身上。 */
  function openSessionRename(trigger: HTMLElement | null) {
    if (!activeSession) return
    sessionRenameTriggerRef.current = trigger || captureOverlayTrigger()
    setSessionRenameError('')
    setSessionRenameOpen(true)
  }

  function closeSessionRename() {
    if (sessionRenameBusy) return
    setSessionRenameOpen(false)
    setSessionRenameError('')
    restoreOverlayTrigger(sessionRenameTriggerRef.current)
  }

  async function submitSessionRename(title: string) {
    const session = activeSession
    const client = clientRef.current
    if (!session || !client) return
    setSessionRenameBusy(true)
    setSessionRenameError('')
    try {
      await client.renameSession(session.id, title)
      setSessions((current) => current.map((item) => item.id === session.id ? { ...item, title } : item))
      setSessionRenameOpen(false)
      restoreOverlayTrigger(sessionRenameTriggerRef.current)
    } catch (failed) {
      setSessionRenameError((failed as Error).message || '改名失败')
    } finally {
      setSessionRenameBusy(false)
    }
  }

  function handleDeleteSession(id: string) {
    const target = sessions.find((session) => session.id === id) || null
    if (target) setDeleteTarget(target)
  }

  /** 批量归档：逐条提交，成功的立刻改本地态，失败的最后汇总一句话。 */
  async function handleBulkArchive(ids: string[], archived: boolean) {
    const client = clientRef.current
    if (!client || ids.length === 0) return
    let failed = 0
    for (const id of ids) {
      try {
        const result = await client.setArchived(id, archived)
        setSessions((current) => current.map((session) => session.id === id ? { ...session, archivedAt: result.archivedAt } : session))
      } catch {
        failed += 1
      }
    }
    if (failed) setStatusText(`${failed} 条${archived ? '归档' : '取消归档'}失败`)
    else setStatusText(`${archived ? '已归档' : '已取消归档'} ${ids.length} 条`)
  }

  /** 批量删除先落一次确认层，确认后逐条删；当前会话被删时切到下一条。 */
  function handleBulkDelete(ids: string[]) {
    if (ids.length) setBulkDeleteIds(ids)
  }

  async function confirmBulkDelete() {
    const ids = bulkDeleteIds
    const client = clientRef.current
    if (!client || ids.length === 0 || bulkDeleting) return
    setBulkDeleting(true)
    const removedIds: string[] = []
    let failed = 0
    for (const id of ids) {
      try {
        await client.deleteSession(id)
        removedIds.push(id)
      } catch {
        failed += 1
      }
    }
    const removed = new Set(removedIds)
    const remaining = sessions.filter((session) => !removed.has(session.id))
    setSessions(remaining)
    if (removed.has(activeIdRef.current)) {
      const next = remaining.find((session) => !session.archivedAt)?.id || remaining[0]?.id || ''
      setActiveId(next)
      activeIdRef.current = next
      if (!next) setMessages([])
    }
    setBulkDeleteIds([])
    setBulkDeleting(false)
    await loadSessions(client, activeIdRef.current)
    if (failed) setStatusText(`${failed} 条删除失败`)
  }

  async function confirmDeleteSession() {
    const target = deleteTarget
    const client = clientRef.current
    if (!client || !target || deleting) return
    setDeleting(true)
    try {
      await client.deleteSession(target.id)
      const remaining = sessions.filter((session) => session.id !== target.id)
      setSessions(remaining)
      if (activeIdRef.current === target.id) {
        const next = remaining[0]?.id || ''
        setActiveId(next)
        activeIdRef.current = next
        if (!next) setMessages([])
      }
      setDeleteTarget(null)
      await loadSessions(client, activeIdRef.current)
    } catch (failed) {
      fail((failed as Error).message || '删除失败')
    } finally {
      setDeleting(false)
    }
  }

  async function handleExportSession(id: string, format: 'md' | 'json' = 'md') {
    const client = clientRef.current
    if (!client) return
    try {
      const data = await client.exportSession(id, format)
      const blob = new Blob([data.text], { type: data.contentType })
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = data.filename || `EAB-${id}.${format === 'json' ? 'json' : 'md'}`
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(href), 2000)
    } catch (failed) {
      fail((failed as Error).message || '导出失败')
    }
  }

  function openImagePreview(target: ImagePreviewTarget) {
    previewTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPreviewImage(target)
  }

  function closeImagePreview() {
    setPreviewImage(null)
    const trigger = previewTriggerRef.current
    previewTriggerRef.current = null
    if (trigger) window.requestAnimationFrame(() => trigger.focus())
  }

  async function handleDownloadAttachment(attachment: ChatMessageAttachment) {
    const client = clientRef.current
    const fileId = String(attachment.workspaceFileId || '')
    if (!client || !fileId) {
      fail(`${attachment.name} 还没有保存到云空间，暂时不能下载`)
      return
    }
    try {
      const data = await client.workspaceFileBlob(fileId, 'download')
      saveBlob(data.blob, data.filename || attachment.name)
      setStatusText(`正在下载 ${data.filename || attachment.name}`)
    } catch (error) {
      fail((error as Error).message || `下载 ${attachment.name} 失败`)
    }
  }

  function openUpdateDialog() {
    setUpdateActionError('')
    updateTriggerRef.current = captureOverlayTrigger()
    setUpdateDialogOpen(true)
  }

  async function checkDesktopUpdate() {
    const bridge = bridgeRef.current
    if (!bridge?.checkUpdates) {
      fail('当前桌面版本不支持在线更新')
      return
    }
    setUpdateActionError('')
    try {
      const state = await bridge.checkUpdates()
      if (state) {
        setUpdateState(state)
        if (state.status === 'available' || state.status === 'ready') {
          updateTriggerRef.current = captureOverlayTrigger()
          setUpdateDialogOpen(true)
        }
      }
    } catch (error) {
      setUpdateActionError((error as Error).message || '检查更新失败')
      updateTriggerRef.current = captureOverlayTrigger()
      setUpdateDialogOpen(true)
    }
  }

  async function installDesktopUpdate() {
    const bridge = bridgeRef.current
    if (!bridge?.applyUpdate || updateApplying) return
    setUpdateApplying(true)
    setUpdateActionError('')
    try {
      const result = await bridge.applyUpdate()
      if (result?.started === false) {
        setUpdateActionError(result.error || '安装没有开始，请重新点击安装')
        return
      }
      closeUpdateDialog()
    } catch (error) {
      setUpdateActionError((error as Error).message || '安装没有开始')
    } finally {
      setUpdateApplying(false)
    }
  }

  function openExternal(path: string) {
    const bridge = bridgeRef.current
    if (!bridge || !server?.serverUrl) return
    const url = new URL(path, server.serverUrl).href
    void bridge.open(url)
  }

  /**
   * 管理后台：先按当前员工身份换一张一次性后台入口票据，再交给桌面壳打开后台窗口。
   *
   * 直接把 /admin 丢给系统浏览器会落到后台登录页（两套 Cookie 不通），
   * 所以走服务端签发的入口票据，进后台就是本人、且只看到本人被授权的页面。
   */
  async function openConsole() {
    const bridge = bridgeRef.current
    const client = clientRef.current
    if (!server?.serverUrl) return
    if (!client || !bridge?.openConsole) {
      openExternal('/admin')
      return
    }
    try {
      const { url } = await client.consoleEntryTicket()
      const result = await bridge.openConsole(url)
      if (result && result.ok === false) fail(result.error || '打开管理后台失败')
    } catch (error) {
      fail((error as Error).message || '打开管理后台失败')
    }
  }

  async function copyToClipboard(text: string): Promise<boolean> {
    try {
      const result = await bridgeRef.current?.terminalCopy?.(text) as { ok?: boolean } | undefined
      if (result?.ok) return true
    } catch { /* 退回网页剪贴板 */ }
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }

  function copySessionLink() {
    if (!activeSession || !server?.serverUrl) return
    const base = new URL(server.serverUrl)
    const url = `${base.origin}/chat?session=${encodeURIComponent(activeSession.id)}`
    void copyToClipboard(url).then((copied) => {
      if (copied) setStatusText('分享链接已复制')
      else fail('复制链接失败')
    })
    setHeaderMenuOpen(false)
  }


  /** 引用/追问：和网页版一致，引用块放输入框最上面，用户已写的草稿接在后面。 */
  function quoteMessage(message: ChatMessage) {
    const raw = String(message.text || '').replace(/\s+/g, ' ').trim()
    if (!raw) {
      setStatusText('这条消息没有可引用的正文')
      return
    }
    const excerpt = raw.length > 180 ? `${raw.slice(0, 180)}…` : raw
    setDraft((current) => {
      const typed = current.trim()
      return `> ${excerpt}\n\n${typed ? `${typed}\n\n` : ''}追问：`
    })
    setStatusText('已引用这条消息，继续输入你的追问')
    setTimeout(() => {
      const input = composerRef.current
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    }, 0)
  }

  /** 编辑用户提问并重发：先删掉原消息及之后的回答，再把新文字按正常发送走一遍。 */
  function editAndResend(message: ChatMessage, text: string) {
    const clean = String(text || '').trim()
    if (!clean) return
    if (message.role !== 'user') return
    if (answering || busy) {
      setStatusText('回复结束后再编辑重发')
      return
    }
    setStatusText('正在用编辑后的消息替换原提问')
    void deliver(clean, [], { replaceMessageId: message.id })
  }

  function requestDeleteMessage(message: ChatMessage) {
    if (answering || messageDeleting) return
    setMessageDeleteTarget(message)
  }

  async function confirmDeleteMessage() {
    const target = messageDeleteTarget
    const client = clientRef.current
    if (!target || !client || messageDeleting) return
    setMessageDeleting(true)
    try {
      const result = await client.deleteMessage(target.id, target.role === 'user' ? 'turn' : 'message')
      const removed = new Set(result.deletedIds || [target.id])
      setMessages((current) => current.filter((message) => !removed.has(message.id)))
      setSelectedMessageId((current) => (current && removed.has(current) ? '' : current))
      setMessageDeleteTarget(null)
      setStatusText('已删除消息')
      await loadSessions(client, activeIdRef.current)
    } catch (failed) {
      fail((failed as Error).message || '删除消息失败')
    } finally {
      setMessageDeleting(false)
    }
  }

  function removeConversationRef(id: string) {
    setConversationRefs((current) => current.filter((item) => item.id !== id))
  }

  /** 「＋ → 技能」：目录按需加载一次，选中项作为 skillIds 随消息下发（与网页版一致）。 */
  async function openSkillMenu() {
    setSkillMenuOpen((open) => !open)
    if (skillCatalog || skillCatalogLoading) return
    const client = clientRef.current
    if (!client) return
    setSkillCatalogLoading(true)
    try {
      setSkillCatalog(await client.listSkillCatalog())
    } catch (error) {
      setSkillCatalog([])
      setStatusText(error instanceof ApiError ? error.message : '技能列表加载失败')
    } finally {
      setSkillCatalogLoading(false)
    }
  }

  /** 本会话里出现过的文件，供「引用对话中的文件」重新挂到待发送附件。 */
  const sessionFiles = useMemo(() => {
    const seen = new Map<string, ChatMessageAttachment>()
    for (const message of messages) {
      const list = message.meta?.attachments
      if (!Array.isArray(list)) continue
      for (const file of list) {
        const key = String(file.workspaceFileId || file.name || '')
        if (!key || seen.has(key)) continue
        if (!file.workspaceFileId) continue
        seen.set(key, file)
      }
    }
    return Array.from(seen.values()).reverse().slice(0, 40)
  }, [messages])

  function referenceSessionFile(file: ChatMessageAttachment) {
    const fileId = String(file.workspaceFileId || '')
    if (!fileId) return
    setAttachments((current) => {
      if (current.some((item) => item.workspaceFileId === fileId)) return current
      return [
        ...current,
        {
          localId: `ref-${fileId}`,
          uploadState: 'ready' as UploadState,
          name: file.name,
          size: Number(file.size || 0),
          type: String(file.type || 'application/octet-stream'),
          workspaceFileId: fileId,
          workspaceRelPath: file.workspaceRelPath || undefined,
          workspaceMime: file.workspaceMime || undefined,
          workspaceKind: file.workspaceKind || undefined,
          workspaceStatus: file.workspaceStatus || undefined,
        },
      ]
    })
  }

  function toggleSkill(skill: { id: string; name: string }) {
    setSelectedSkills((current) => (
      current.some((item) => item.id === skill.id)
        ? current.filter((item) => item.id !== skill.id)
        : [...current, skill]
    ))
  }

  /** 回答转文档：先落成云空间 Markdown，再在桌面内直接编辑、覆盖保存。 */
  async function convertAnswerToDocument(message: ChatMessage, sourceTitle?: string) {
    const client = clientRef.current
    if (!client || answering || docBusyId) return
    const text = String(message.text || '').trim()
    if (!text) {
      setStatusText('这条回答没有可转为文档的正文')
      return
    }
    setDocBusyId(message.id)
    try {
      const stamp = new Date()
      const pad = (value: number) => String(value).padStart(2, '0')
      const suffix = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
      const heading = (String(sourceTitle || '').trim() || text.split('\n').find((line) => line.trim()) || '对话回答')
        .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 24) || '对话回答'
      const fileName = `${heading}-${suffix}.md`
      const content = `# ${heading}\n\n${text}\n`
      const file = new File([content], fileName, { type: 'text/markdown;charset=utf-8' })
      const uploaded = await client.uploadWorkspaceFile(file, `对话导出/${fileName}`)
      setDocEditor({
        fileId: uploaded.id,
        relPath: uploaded.relPath,
        title: fileName,
        content,
        saved: content,
        busy: false,
        error: '',
      })
      setStatusText('已转为工作区文档，可以直接编辑')
    } catch (failed) {
      fail((failed as Error).message || '转为文档失败')
    } finally {
      setDocBusyId('')
    }
  }

  async function saveDocumentEditor() {
    const editor = docEditor
    const client = clientRef.current
    if (!editor || editor.busy || editor.content === editor.saved || !client) return
    setDocEditor((current) => current ? { ...current, busy: true, error: '' } : current)
    const content = editor.content
    try {
      const name = editor.relPath.split('/').pop() || editor.title
      const file = new File([content], name, { type: 'text/markdown;charset=utf-8' })
      const uploaded = await client.uploadWorkspaceFile(file, editor.relPath)
      setDocEditor((current) => current ? {
        ...current,
        fileId: uploaded.id,
        relPath: uploaded.relPath,
        saved: content,
        busy: false,
        error: '',
      } : current)
      setStatusText('文档已保存到云空间')
    } catch (failed) {
      setDocEditor((current) => current ? { ...current, busy: false, error: (failed as Error).message || '保存文档失败' } : current)
    }
  }

  function closeDocumentEditor() {
    if (!docEditor || docEditor.busy) return
    if (docEditor.content !== docEditor.saved) {
      setDocDiscardOpen(true)
      return
    }
    setDocEditor(null)
  }

  /** 在新对话中继续：当前会话作为常驻引用带进新会话，和网页版同一语义。 */
  async function continueInNewChat() {
    const client = clientRef.current
    if (!client || answering) return
    const sourceId = activeIdRef.current
    if (!sourceId) {
      setStatusText('当前对话还没有保存，先发一条消息再继续')
      return
    }
    const sourceTitle = activeSession?.title || '上一段对话'
    setBusy(true)
    try {
      const created = await client.createSession()
      skipLoadRef.current = created.session.id
      setSessions((current) => [created.session, ...current.filter((item) => item.id !== created.session.id)])
      setActiveId(created.session.id)
      activeIdRef.current = created.session.id
      setMessages([])
      setSelectedMessageId('')
      setDraft('')
      clearComposerAttachments()
      setConversationRefs([{ id: sourceId, title: sourceTitle }])
      setStatusText('已在新对话中继续，上一段对话作为常驻引用')
      focusComposerAfterBusyRef.current = true
    } catch (failed) {
      fail((failed as Error).message || '新开对话失败')
    } finally {
      setBusy(false)
    }
  }

  /** 存为技能：复用网页版提示词，让 Agent 走 skill_dev 闭环，不在本地伪造技能包。 */
  function saveAnswerAsSkill(message: ChatMessage) {
    if (answering) return
    const excerpt = String(message.text || '').trim().slice(0, 120)
    const prompt = excerpt
      ? `${SAVE_SKILL_PROMPT}\n\n参考依据：我刚收到的这条回答——\n${excerpt}`
      : SAVE_SKILL_PROMPT
    setStatusText('正在把这条回答沉淀为个人技能')
    void deliver(prompt, [], { preserveComposer: true })
  }

  function releaseAttachmentPreview(file: LocalAttachment) {
    if (!file.previewUrl) return
    URL.revokeObjectURL(file.previewUrl)
    attachmentPreviewUrlsRef.current = attachmentPreviewUrlsRef.current.filter((url) => url !== file.previewUrl)
  }

  function clearComposerAttachments() {
    attachmentPreviewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url))
    attachmentPreviewUrlsRef.current = []
    setAttachments([])
  }

  function clearConversationRefs() {
    setConversationRefs([])
  }

  function removeAttachment(localId: string) {
    setAttachments((current) => {
      const target = current.find((file) => file.localId === localId)
      if (target) releaseAttachmentPreview(target)
      return current.filter((file) => file.localId !== localId)
    })
  }

  async function uploadAttachment(item: LocalAttachment) {
    const client = clientRef.current
    if (!client || !item.file) {
      setAttachments((current) => current.map((file) => file.localId === item.localId
        ? { ...file, uploadState: 'failed', uploadError: '附件内容已不可用，请重新选择' }
        : file))
      return
    }
    setAttachments((current) => current.map((file) => file.localId === item.localId
      ? { ...file, uploadState: 'uploading', uploadError: undefined }
      : file))
    try {
      const saved = await client.uploadWorkspaceFile(item.file)
      setAttachments((current) => current.map((file) => file.localId === item.localId
        ? {
            ...file,
            name: saved.name || file.name,
            size: Number(saved.size) || file.size,
            workspaceFileId: saved.id,
            workspaceRelPath: saved.relPath,
            workspaceMime: saved.mime || file.type,
            workspaceKind: 'file',
            workspaceStatus: 'active',
            uploadState: 'ready',
            uploadError: undefined,
            file: undefined,
          }
        : file))
    } catch (error) {
      setAttachments((current) => current.map((file) => file.localId === item.localId
        ? { ...file, uploadState: 'failed', uploadError: (error as Error).message || '上传失败' }
        : file))
    }
  }

  function retryAttachment(localId: string) {
    const target = attachments.find((file) => file.localId === localId)
    if (target?.file) void uploadAttachment(target)
  }

  /**
   * D376：语音输入的相位与结果都听主进程的。
   * 麦克风按钮不再自己维护「我在录音」——开录/结束、甚至快捷键和语音唤醒起的那一轮，
   * 主进程换相都会推过来，这里跟着亮灭；识别结论由主进程判定「EAB 在前台」后直接回填草稿。
   */
  useEffect(() => {
    const bridge = bridgeRef.current
    if (!bridge) return
    let alive = true
    void bridge.voiceStatus?.()
      .then((status) => {
        if (!alive || !status) return
        setVoiceActive(String((status as { phase?: string }).phase || '') === 'recording')
      })
      .catch(() => { /* 拿不到就当没在录 */ })
    const offPhase = bridge.onVoicePhase?.((payload) => {
      setVoiceActive(String(payload?.phase || '') === 'recording')
    })
    const offText = bridge.onVoiceText?.((payload) => {
      const text = String(payload?.text || '').trim()
      if (!text) return
      setDraft((current) => {
        if (!current) return text
        return /\s$/.test(current) ? `${current}${text}` : `${current} ${text}`
      })
      setVoiceActive(false)
      composerRef.current?.focus()
    })
    return () => {
      alive = false
      offPhase?.()
      offText?.()
    }
  }, [])

  /** 「＋ → 截图提问」：由壳层抓一张当前屏幕，直接当图片附件塞进输入区（网页版这条只提示 Ctrl+V）。 */
  async function captureScreenshot() {
    const bridge = desktopBridge()
    if (!bridge?.captureScreen) {
      fail('当前环境不支持直接截屏，按 Ctrl + V 粘贴截图即可')
      return
    }
    setAttachMenuOpen(false)
    setSkillMenuOpen(false)
    setStatusText('正在截取屏幕')
    try {
      const shot = await bridge.captureScreen()
      if (!shot?.dataUrl) {
        fail('截屏失败，按 Ctrl + V 粘贴截图即可')
        return
      }
      const base64 = String(shot.dataUrl).split(',')[1] || ''
      if (!base64) {
        fail('截屏失败，按 Ctrl + V 粘贴截图即可')
        return
      }
      // 渲染层 CSP 禁 data: 请求，别用 fetch 转 blob，直接解 base64。
      const binary = atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      const file = new File([new Blob([bytes], { type: 'image/png' })], shot.name || '屏幕截图.png', { type: 'image/png' })
      await readAttachmentFiles([file])
    } catch (error) {
      fail(error instanceof ApiError ? error.message : '截屏失败，按 Ctrl + V 粘贴截图即可')
    }
  }

  /** 输入框粘贴：剪贴板里有图片/文件时当附件收下，纯文本仍走浏览器默认粘贴。 */
  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const items = event.clipboardData?.items
    if (!items) return
    const pasted: File[] = []
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (!file) continue
      if (!file.name) {
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
        pasted.push(new File([file], `粘贴图片-${Date.now()}.${ext}`, { type: file.type || 'image/png' }))
      } else {
        pasted.push(file)
      }
    }
    if (pasted.length === 0) return
    event.preventDefault()
    void readAttachmentFiles(pasted)
  }

  async function readAttachmentFiles(files: FileList | File[] | null) {
    if (!files?.length) return
    const room = Math.max(0, 5 - attachments.length)
    if (room === 0) {
      fail('最多添加 5 个附件，请先移除一个再选')
      if (fileInputRef.current) fileInputRef.current.value = ''
      return
    }
    const incoming = Array.from(files)
    if (incoming.length > room) fail(`最多添加 5 个附件，本次只加入前 ${room} 个`)
    const accepted = incoming.slice(0, room)
    const next: LocalAttachment[] = []
    for (const file of accepted) {
      if (file.size > 20 * 1024 * 1024) {
        fail(`${file.name} 超过 20MB，未添加`)
        continue
      }
      const previewUrl = isImageFile(file) ? URL.createObjectURL(file) : undefined
      if (previewUrl) attachmentPreviewUrlsRef.current.push(previewUrl)
      next.push({
        localId: crypto.randomUUID(),
        name: file.name,
        size: file.size,
        type: file.type || 'application/octet-stream',
        uploadState: 'uploading',
        file,
        previewUrl,
      })
    }
    if (next.length) {
      setAttachments((current) => [...current, ...next].slice(0, 5))
      next.forEach((item) => { void uploadAttachment(item) })
    }
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  /**
   * D376：输入框麦克风接主进程的语音链路（和快捷键、语音唤醒同一条）。
   * 原来这里用的是浏览器 SpeechRecognition，Electron 没有这个 API，
   * 点下去只会弹「没有可用的语音识别」；现在识别、半句早动作都走主进程，
   * 按钮的亮灭由主进程回推的 phase 决定，不再自己猜。
   */
  async function toggleVoice() {
    const api = window.eabDesktop
    if (!api?.voiceToggle) {
      fail('当前桌面环境没有接入语音输入。')
      return
    }
    try {
      const result = await api.voiceToggle()
      if (result && result.ok === false) {
        const phase = String(result.phase || '')
        if (phase === 'recording') fail('语音输入还在识别，请稍等')
        else fail(String(result.error || '语音输入没有启动'))
        setVoiceActive(phase === 'recording')
        return
      }
      setVoiceActive(String(result?.phase || '') === 'recording')
    } catch (error) {
      fail(error instanceof Error ? error.message : '语音输入没有启动')
    }
  }

  /**
   * 网页版支持的模型切换口令，桌面端同一套规则：
   * `/model` `/模型` `换模型` 列出可用模型；`/auto` `/自动` 切回自动；
   * `/model X` `切换到 X` `换成 X` `用 X 模型` 按模型名或 id 模糊匹配。
   */
  async function handleModelCommand(text: string, hasFiles: boolean): Promise<boolean> {
    const handled = await runModelCommand(text, hasFiles)
    // 口令只在本地生效，输入框要跟着清空，不能把 /model 之类留在草稿里。
    if (handled) setDraft('')
    return handled
  }

  async function runModelCommand(text: string, hasFiles: boolean): Promise<boolean> {
    const raw = String(text || '').trim()
    if (!raw || raw.length > 160 || hasFiles || answering) return false
    if (/^\/(model|models|模型)$/i.test(raw) || /^(切换模型|换模型)$/.test(raw)) {
      setModelMenuOpen(true)
      setStatusText(`可用模型 ${models.length} 个，点一个切换`)
      return true
    }
    if (/^\/(auto|自动)$/i.test(raw)) {
      await handleSelectModel('')
      setStatusText(`已切回自动选择${autoModel?.name ? `（现在会选「${autoModel.name}」）` : ''}`)
      return true
    }
    const patterns = [
      /^\/model\s+([\s\S]+)$/i,
      /^切换到\s*([\s\S]+)$/,
      /^切换模型(?:到|为|成)?\s*([\s\S]+)$/,
      /^换成\s*([\s\S]+)$/,
      /^换用\s*([\s\S]+)$/,
      /^使用\s*([\s\S]+?)\s*模型$/,
      /^用\s*([\s\S]+?)\s*模型$/,
    ]
    let query = ''
    for (const pattern of patterns) {
      const match = pattern.exec(raw)
      if (match) {
        query = String(match[1] || '').trim().replace(/(?:模型|吧|呢|。|！|!)$/g, '').trim()
        break
      }
    }
    if (!query) return false
    const compact = compactModelText(query)
    if (compact === '自动' || compact === 'auto' || compact === '默认') {
      await handleSelectModel('')
      setStatusText(`已切回自动选择${autoModel?.name ? `（现在会选「${autoModel.name}」）` : ''}`)
      return true
    }
    const matches = modelMatches(models, query)
    if (matches.length === 1) {
      await handleSelectModel(matches[0].id)
      setStatusText(`已切换到「${matches[0].name}」。接下来的消息会使用它。`)
      return true
    }
    setModelMenuOpen(true)
    setStatusText(matches.length === 0
      ? `没有找到「${query}」，可用模型见列表`
      : `找到 ${matches.length} 个匹配「${query}」的模型，点一个切换`)
    return true
  }

  async function deliver(
    textOverride = '',
    fileOverride?: ChatAttachmentInput[],
    options: {
      preserveComposer?: boolean
      replaceMessageId?: string
      clarify?: { flowId?: string; step?: number; rootMessageId?: string }
    } = {},
  ) {
    const client = clientRef.current
    if (!client) return
    const preserveComposer = Boolean(options.preserveComposer)
    const replaceMessageId = options.replaceMessageId
    const clarifyAnswer = options.clarify
    // 卡片还挂着时，输入框里发出去的话就是这次澄清的答案（网页端同一行为）：
    // 不带这三个字段，服务端会当成普通新问题，卡片永远停在待答。
    const inferredClarify = clarifyAnswer || replaceMessageId ? null : pendingClarifyTarget(messagesRef.current)
    const clarifyForTurn = clarifyAnswer
      || (inferredClarify
        ? { flowId: inferredClarify.flowId, step: inferredClarify.step, rootMessageId: inferredClarify.rootId }
        : undefined)
    const text = textOverride.trim()
    const composerFiles = attachments
    if (!fileOverride) {
      if (composerFiles.some((file) => file.uploadState === 'uploading')) {
        fail('附件还在上传，请稍候再发送')
        return
      }
      if (composerFiles.some((file) => file.uploadState === 'failed')) {
        fail('有附件没有上传成功，请重试或移除后再发送')
        return
      }
    }
    const commandFiles = (fileOverride?.length ?? 0) + attachments.length
    if (!replaceMessageId && await handleModelCommand(text, commandFiles > 0)) return
    forceBottomRef.current = true
    stickToBottomRef.current = true
    const files: ChatAttachmentInput[] = fileOverride
      ? fileOverride
      : [
          ...composerFiles.map((file) => ({
            name: file.name,
            size: file.size,
            type: file.type,
            workspaceFileId: file.workspaceFileId,
            workspaceRelPath: file.workspaceRelPath,
            workspaceMime: file.workspaceMime,
            workspaceKind: file.workspaceKind,
            workspaceStatus: file.workspaceStatus,
          })),
          ...conversationRefs.map((ref) => ({
            name: ref.title,
            size: 0,
            type: 'application/x-eab-conversation',
            conversationId: ref.id,
            conversationTitle: ref.title,
            conversationIsCurrent: false,
          })),
        ]
    if (!text && files.length === 0) return
    if (replaceMessageId) {
      if (streamingRef.current || remoteRunRef.current) {
        fail('回复结束后再编辑重发')
        return
      }
      setBusy(true)
      try {
        // 编辑重发等于“回退到原消息之前 + 重新发一轮”，
        // 旧回答必须从服务端删掉，否则模型会在旧上下文上继续，界面也会留下两条相近提问。
        const removed = await client.deleteMessage(replaceMessageId, 'after')
        const removedIds = new Set(removed.deletedIds || [])
        setMessages((current) => current.filter((item) => !removedIds.has(item.id)))
        setSelectedMessageId((current) => removedIds.has(current) ? '' : current)
      } catch (failed) {
        setBusy(false)
        fail((failed as Error).message || '替换原消息失败')
        return
      }
    }
    // 回复中再发消息：按个人设置排队或打断，不再静默丢掉用户输入。
    if (streamingRef.current || remoteRunRef.current) {
      if (sendModeRef.current === 'interrupt') {
        stopStreaming()
        if (!preserveComposer) setDraft('')
        if (!fileOverride && !preserveComposer) {
          clearComposerAttachments()
          clearConversationRefs()
        }
        await new Promise((resolve) => setTimeout(resolve, 160))
        if (streamingRef.current || remoteRunRef.current) {
          fail('上一轮还没停下，请稍后再发')
          return
        }
        return deliver(text, files.length ? files : undefined, options)
      }
      const queued = { text, files, sessionId: activeIdRef.current }
      queuedTurnRef.current = queued
      setQueuedTurn(queued)
      if (!preserveComposer) {
        setDraft('')
        clearComposerAttachments()
        clearConversationRefs()
      }
      return
    }
    const turnReasoningEffort = activeReasoningEffort
    // 播报总开关跟手机端共用同一个键：关着就不开口，语音对话仍可用（只回文字）
    const autoRead = Boolean(voiceSettingsRef.current?.enabled) && autoSpeakOn()
    const autoSpeechMode = voiceSettingsRef.current?.speechMode || 'whole'
    stopSpeech()
    const speechToken = speechTokenRef.current
    let spokenUpTo = 0
    setError('')
    if (!preserveComposer) setDraft('')
    if (!fileOverride && !preserveComposer) {
      clearComposerAttachments()
      clearConversationRefs()
    }
    let sessionId = activeId
    let sessionTitle = activeSession?.title || '新对话'
    setBusy(true)
    try {
      if (!sessionId) {
        const createProject = pendingProject && projectFitsRuntime(currentRuntimeTarget, pendingProject, deviceId) ? pendingProject : null
        const created = await client.createSession({
          environment: currentRuntimeTarget === 'local' ? 'local' : currentRuntimeTarget === 'cloud' ? 'cloud' : 'none',
          deviceId: currentRuntimeTarget === 'local' ? deviceId : null,
          projectMode: pendingProjectMode === 'task' || createProject || currentRuntimeTarget === 'cloud' ? 'task' : 'chat',
          // 本地项目可在建会话时一次绑定；云项目在服务端的创建契约里不带 spaceId，建完再归位。
          spaceKind: createProject?.origin === 'local' ? 'local' : 'cloud',
          spaceId: createProject?.origin === 'local' ? createProject.id : null,
          terminalApprovalMode: currentApprovalMode,
        })
        sessionId = created.session.id
        sessionTitle = created.session.title
        let boundView: ChatSessionView | SessionSummary = created.session
        if (createProject?.origin === 'cloud') {
          try {
            boundView = (await client.setSessionSpace(sessionId, {
              spaceKind: 'local',
              spaceId: createProject.id,
            })).session
          } catch (failed) {
            await client.deleteSession(sessionId).catch(() => undefined)
            throw new Error(`项目绑定失败：${(failed as Error).message || '请重新选择项目'}`)
          }
        }
        skipLoadRef.current = sessionId
        setSessions((current) => [created.session, ...current])
        setSessionSettings((current) => ({
          ...current,
          [sessionId]: {
            ...settingsFromSession(boundView),
            terminalApprovalMode: currentApprovalMode,
          },
        }))
        setPendingProject(null)
        setActiveId(sessionId)
        activeIdRef.current = sessionId
        // 空白会话选「完全访问」或「按需确认」时还没有 sessionId，本机授权必须等建会话后再登记；
        // 登记失败就退回按需确认之外的安全档，避免只亮着一个本机其实不放行的档位。
        if (currentApprovalMode === 'allow' || currentApprovalMode === 'smart') {
          const bridge = bridgeRef.current
          let registered = false
          if (typeof bridge?.setComputerApproval === 'function') {
            try {
              await bridge.setComputerApproval({ sessionId, allow: true, mode: currentApprovalMode })
              registered = true
            } catch {
              registered = false
            }
          }
          if (!registered) {
            await client.setSessionTerminalApproval(sessionId, 'smart').catch(() => undefined)
            setSessionSettings((current) => ({
              ...current,
              [sessionId]: { ...current[sessionId], terminalApprovalMode: 'smart' },
            }))
            setPendingApproval('smart')
            setError('本机操作授权登记失败，这条会话已退回「按需确认」')
          }
        }
        if (pendingModelId || pendingReasoningEffort) {
          await client.setSessionModel(sessionId, pendingModelId || null, pendingReasoningEffort || null).catch(() => undefined)
          setModelBySession((current) => ({ ...current, [sessionId]: pendingModelId || null }))
          setReasoningBySession((current) => ({ ...current, [sessionId]: pendingReasoningEffort }))
        }
      }
      const userMessageId = `local-user-${Date.now()}`
      const assistantId = `local-assistant-${Date.now()}`
      const clientMessageId = `desktop_${crypto.randomUUID()}`
      const userMessage: UiMessage = {
        id: userMessageId,
        role: 'user',
        text,
        createdAt: new Date().toISOString(),
        meta: files.length
          ? {
              attachments: files.map((file) => ({
                name: file.name,
                size: file.size,
                type: file.type,
                workspaceFileId: file.workspaceFileId,
                workspaceRelPath: file.workspaceRelPath,
                workspaceMime: file.workspaceMime,
                workspaceKind: file.workspaceKind,
                workspaceStatus: file.workspaceStatus,
              })),
            }
          : null,
      }
      const assistantMessage: UiMessage = {
        id: assistantId,
        role: 'assistant',
        text: '',
        createdAt: new Date().toISOString(),
        pending: true,
        meta: {},
      }
      if (inferredClarify) {
        // 用输入框作答：本端先把卡片收起，等 done 重取后时序节点会变成 answered。
        setMessages((current) => current.map((item) => (
          item.id === inferredClarify.messageId ? { ...item, meta: { ...(item.meta || {}), clarify: null } } : item
        )))
      }
      setMessages((current) => (
        clarifyForTurn
          // 澄清作答：答案会作为 answered 记录回到根消息的时序里，
          // 不额外的用户气泡（与网页端同一口径），只在末尾挂待回复行。
          ? [...current, assistantMessage]
          : [...current, userMessage, assistantMessage]
      ))
      setSelectedMessageId(assistantId)
      streamingRef.current = true
      remoteRunRef.current = null
      setRemoteRun(null)
      setStreaming(true)
      setStatusText('正在思考')
      streamSessionRef.current = sessionId
      const pinnedSkillIds = selectedSkills.map((skill) => skill.id)
      const controller = new AbortController()
      streamAbortRef.current = controller
      let assistantText = ''
      await client.sendMessage(sessionId, text, files, (event, data) => {
        if (streamSessionRef.current !== sessionId) return
        if (event === 'meta') {
          // 本地气泡先用临时 id 挂住，做完再整页重取消息；这里不替换 key，避免后续 delta 找不到节点。
          return
        }
        if (event === 'delta') {
          const piece = String(data.text || '')
          assistantText += piece
          setMessages((current) => current.map((message) => (
            message.id === assistantId ? { ...message, text: assistantText } : message
          )))
          // 语音对话自己按句播报，这里把增量喂给引擎即可（不再走「朗读」那条 autoRead 链路）。
          if (piece && voiceConvRef.current?.isActive()) voiceConvRef.current.feed(piece)
          if (autoRead && autoSpeechMode === 'stream' && !voiceConvRef.current?.isActive()) {
            const boundary = Math.max(
              assistantText.lastIndexOf('。'),
              assistantText.lastIndexOf('！'),
              assistantText.lastIndexOf('？'),
              assistantText.lastIndexOf('!'),
              assistantText.lastIndexOf('?'),
              assistantText.lastIndexOf('\n'),
            ) + 1
            if (boundary > spokenUpTo && boundary - spokenUpTo >= 4) {
              const sentence = assistantText.slice(spokenUpTo, boundary)
              spokenUpTo = boundary
              enqueueSpeech(sentence, assistantId, speechToken)
            }
          }
          return
        }
        if (event === 'status' || event === 'phase') {
          setStatusText(String(data.text || '正在处理'))
          return
        }
        if (event === 'reasoning') {
          setStatusText('正在推理')
          const reasoning = String(data.text || '')
          if (reasoning) {
            setMessages((current) => current.map((message) => message.id === assistantId
              ? { ...message, meta: { ...(message.meta || {}), reasoning: `${message.meta?.reasoning || ''}${reasoning}` } }
              : message))
          }
          return
        }
        if (event === 'tool') {
          const name = String(data.name || data.toolId || '工具')
          setStatusText(`正在使用 ${name}`)
          const toolCall = {
            id: String(data.id || `live-${Date.now()}`),
            name,
            toolId: data.toolId ? String(data.toolId) : undefined,
            status: String(data.status || 'running'),
            summary: data.summary ? String(data.summary) : undefined,
            durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
          }
          setMessages((current) => current.map((message) => {
            if (message.id !== assistantId) return message
            const previous = message.meta?.toolCalls || []
            const index = previous.findIndex((item) => item.id === toolCall.id)
            return {
              ...message,
              meta: {
                ...(message.meta || {}),
                toolCalls: index >= 0
                  ? previous.map((item, at) => at === index ? { ...item, ...toolCall } : item)
                  : [...previous, toolCall],
              },
            }
          }))
          return
        }
        if (event === 'tool_result') {
          const id = String(data.id || '')
          if (!id) return
          setMessages((current) => current.map((message) => {
            if (message.id !== assistantId) return message
            const previous = message.meta?.toolCalls || []
            return {
              ...message,
              meta: {
                ...(message.meta || {}),
                toolCalls: previous.map((item) => item.id === id
                  ? {
                    ...item,
                    status: String(data.status || item.status || 'done'),
                    summary: data.summary ? String(data.summary) : item.summary,
                    durationMs: typeof data.durationMs === 'number' ? data.durationMs : item.durationMs,
                  }
                  : item),
              },
            }
          }))
          return
        }
        if (event === 'plan' && data.plan && typeof data.plan === 'object') {
          setMessages((current) => current.map((message) => message.id === assistantId
            ? { ...message, meta: { ...(message.meta || {}), plan: data.plan as AgentPlanView } }
            : message))
          return
        }
        if (event === 'done') {
          const finalText = String(data.text || assistantText)
          const modelName = data.modelName ? String(data.modelName) : null
          setMessages((current) => current.map((message) => (
            message.id === assistantId
              ? {
                ...message,
                text: finalText,
                modelName,
                pending: false,
                meta: mergeDoneMeta(message.meta, data),
              }
              : message
          )))
          setStatusText('')
          // 语音对话：本轮回答收尾，把可能没切完的尾巴补进播报队列。
          if (voiceConvRef.current?.isActive()) voiceConvRef.current.endReply(finalText)
          setSessions((current) => current.map((session) => (
            session.id === sessionId ? { ...session, title: session.title || sessionTitle, updatedAt: new Date().toISOString() } : session
          )))
          if (autoRead && !voiceConvRef.current?.isActive()) {
            if (autoSpeechMode === 'whole') {
              enqueueSpeech(finalText, assistantId, speechToken)
            } else {
              const rest = finalText.slice(spokenUpTo)
              if (rest.trim()) enqueueSpeech(rest, assistantId, speechToken)
            }
            speechChainRef.current
              .then(() => {
                if (speechToken === speechTokenRef.current) setSpeakingId('')
              })
              .catch(() => undefined)
          }
          return
        }
        if (event === 'error') {
          setStatusText('')
          // 本轮没有 done，语音对话要自己收尾，否则会一直停在「正在思考」。
          if (voiceConvRef.current?.isActive()) voiceConvRef.current.endReply('')
          fail(String(data.message || '回答生成失败'))
        }
      }, controller.signal, clientMessageId, turnReasoningEffort, pinnedSkillIds, clarifyForTurn)
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        setStatusText('已停止')
      } else {
        fail((error as Error).message || '发送失败')
      }
      if (voiceConvRef.current?.isActive()) voiceConvRef.current.endReply('')
      setMessages((current) => current.map((message) => (
        message.pending ? { ...message, pending: false, text: message.text || '（本轮没有生成内容）' } : message
      )))
    } finally {
      streamAbortRef.current = null
      streamSessionRef.current = ''
      streamingRef.current = false
      setStreaming(false)
      setBusy(false)
      if (sessionId) {
        // done 已带回整轮 meta；再重取一次，补服务端落库后才有的字段与附件状态。
        await fetchMessages(client, sessionId, false).catch(() => undefined)
        void loadSessions(client, sessionId).catch(() => undefined)
      }
      // 排队的下一条：本轮刚结束就发；期间切了会话就作废，避免发错地方。
      const pending = queuedTurnRef.current
      if (pending) {
        queuedTurnRef.current = null
        setQueuedTurn(null)
        if (pending.sessionId === activeIdRef.current) {
          setTimeout(() => { void deliver(pending.text, pending.files.length ? pending.files : undefined) }, 80)
        }
      }
    }
  }

  deliverRef.current = deliver

  /**
   * 当前还挂着的一张待答澄清卡：桌面端没有网页的浮层坞，
   * 直接看消息流里最后一条带 clarify 的助手消息，并且时序里仍有 pending 节点。
   */
  function pendingClarifyTarget(list: UiMessage[]) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i]
      if (item.role !== 'assistant' || !item.meta?.clarify) continue
      const nodes = (item.meta.timeline || []).filter((node) => node.kind === 'clarify')
      const pending = nodes.length === 0 || nodes.some((node) => node.state === 'pending')
      if (!pending) continue
      return {
        messageId: item.id,
        flowId: String(item.meta.clarifyFlowId || (item.id ? `cf_${item.id}` : '')),
        rootId: String(item.meta.clarifyRootMessageId || item.id),
        step: Math.max(1, Number(item.meta.clarifyStep) || 1) + 1,
      }
    }
    return null
  }

  /**
   * 澄清作答：卡片长在根 assistant 消息的 meta.clarify 上，
   * 提交时先在本端把卡片收起（避免重复点击），再带
   * clarifyFlowId / clarifyStep / clarifyRootMessageId 发一轮——
   * 服务端据此把时序里的 pending 节点标成 answered，并广播给其他端。
   */
  function answerClarify(message: UiMessage, text: string) {
    const answer = text.trim()
    if (!answer) return
    const flowId = String(message.meta?.clarifyFlowId || (message.id ? `cf_${message.id}` : ''))
    const rootMessageId = String(message.meta?.clarifyRootMessageId || message.id)
    const step = Math.max(1, Number(message.meta?.clarifyStep) || 1) + 1
    setMessages((current) => current.map((item) => (
      item.id === message.id
        ? { ...item, meta: { ...(item.meta || {}), clarify: null } }
        : item
    )))
    void deliver(answer, [], {
      clarify: { flowId: flowId || undefined, step, rootMessageId: rootMessageId || undefined },
    })
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void deliver(draft)
    }
  }

  if (phase === 'loading') {
    return (
      <Frame chrome={chrome}>
        <BootSkeleton />
      </Frame>
    )
  }

  if (phase === 'no-server' || phase === 'fatal') {
    return (
      <Frame chrome={chrome}>
        <div className="center-state">
          <div className="brand-mark">EAB</div>
          <h1>{phase === 'fatal' ? '请在桌面端打开' : '还没有连接服务器'}</h1>
          <p>{error || '先填写 EAB 服务地址，再回来登录。'}</p>
          {phase === 'no-server' && (
            <button className="primary" onClick={() => void bridgeRef.current?.openServerSettings()}>
              设置服务器
            </button>
          )}
        </div>
      </Frame>
    )
  }

  if (phase === 'login') {
    return (
      <Frame chrome={chrome}>
        <LoginPage
          client={clientRef.current}
          serverLabel={server ? safeHost(server.serverUrl) : '企业智能体基座'}
          error={error}
          busy={busy}
          onClearError={() => setError('')}
          onPasswordLogin={handleLogin}
          onSsoLogin={handleSsoLogin}
          onSwitchServer={() => void bridgeRef.current?.openServerSettings()}
        />
      </Frame>
    )
  }

  /**
   * 侧栏的两套形态（收起时的预览卡、常驻侧栏）共用同一份 props，
   * 内容一处维护，预览卡里点任意入口都和真侧栏行为一致。
   */
  const sidebarProps: Omit<ComponentProps<typeof Sidebar>, 'collapsed'> = {
    person,
    personAvatarUrl,
    roles,
    sessions,
    projects: sidebarProjects,
    sessionsLoading,
    onSearchSessions: (word, limit) => clientRef.current
      ? clientRef.current.searchChat(word, limit)
      : Promise.resolve({ query: '', items: [], titleHits: 0, messageHits: 0, truncated: false }),
    activeId,
    activeProjectId: projectPage?.id || activeProjectId,
    view: projectPage ? 'project' : workbenchOpen ? 'workbench' : schedulesOpen ? 'schedules' : libraryOpen ? 'library' : cloudOpen ? 'cloud' : approvalsOpen ? 'approvals' : 'chat',
    onNewChat: newChat,
    onNewTask: newWorkTask,
    onOpenProject: openProject,
    onNewProjectChat: newProjectChat,
    onOpenProjectFolder: (project) => void openActiveProjectFolder(project),
    onOpenProjectWorkspace: (project) => void openProjectFileWorkspace(project),
    onRenameProject: openProjectRename,
    onDeleteProject: requestRemoveProject,
    onOpenWorkbench: () => showPage('workbench'),
    onOpenTeam: () => { showPage('chat'); setAgentTeamSignal((value) => value + 1); setRailOpen(true) },
    onOpenSchedules: () => showPage('schedules'),
    onOpenPlugins: () => showPage('library'),
    onOpenCloud: () => openRailPane('cloud'),
    onOpenApprovals: () => openRailPane('perm'),
    onOpenWorkspace: () => void openCurrentTaskWorkspace(),
    workspaceEntryVisible: Boolean(activeTaskSummary),
    canOpenConsole: consoleEntryVisible,
    onOpenConsole: () => void openConsole(),
    onOpenSettings: openSettingsPanel,
    // 设置页是整屏覆盖层，侧栏还露在外面：从这里选中会话（含搜索浮层点结果）要先把设置收掉，
    // 否则会话已经切过去了，用户眼前还是设置页。
    onSelectSession: (id) => { setSettingsOpen(false); navigateTo(id) },
    onPinSession: (id, pinned) => void handlePinSession(id, pinned),
    onArchiveSession: (id, archived) => void handleArchiveSession(id, archived),
    onRenameSession: (id, title) => void handleRenameSession(id, title),
    onDeleteSession: (id) => void handleDeleteSession(id),
    onBulkArchive: (ids, archived) => void handleBulkArchive(ids, archived),
    onBulkDelete: (ids) => handleBulkDelete(ids),
    onExportSession: (id) => void handleExportSession(id),
    onExternal: openExternal,
    onLogout: () => void handleLogout(),
    canHistoryBack: historyIndex > 0,
    canHistoryForward: historyIndex < historyRef.current.length - 1,
    onHistoryBack: () => historyStep(-1),
    onHistoryForward: () => historyStep(1),
  }

  return (
    <Frame chrome={chrome}>
      <div
        className={`workspace${sidebarOpen ? '' : ' is-side-collapsed'}`}
        style={{
          '--sidebar-width': `${sidebarWidth}px`,
          '--rail-width': `${railWidth}px`,
        } as CSSProperties}
      >
        <Sidebar {...sidebarProps} collapsed={!sidebarOpen} />


        {sidebarOpen && (
          <SplitResizer
            side="left"
            value={sidebarWidth}
            min={200}
            max={sidebarMax}
            label="拖动调整侧边栏宽度"
            onChange={setSidebarWidth}
          />
        )}

        {/* 侧栏收起时，悬停那枚面板图标浮出预览卡（豆包同款），移出即收；卡内点任何入口都是真动作。 */}
        {!sidebarOpen && sidebarPeekTop !== null && (
          <div
            className="side-peek"
            style={{ top: sidebarPeekTop }}
            onMouseEnter={holdSidebarPeek}
            onMouseLeave={dropSidebarPeek}
          >
            <Sidebar {...sidebarProps} collapsed={false} />
          </div>
        )}

        <main className={`chat-stage${railOpen ? ' has-rail' : ''}`}>
          <NativeTabSessionSync userId={person?.id || ''} sessionId={activeId || ''} />
          <header className="chat-head">
            <div className="chat-head-left">
              <div className="head-nav">
                {/* 顶栏左段与服务端网页版同序（chat.html 会话头）：后退、前进、左栏开关、新建对话；与右段各自贴边，标题居中。 */}
                <button type="button" className="icon-button" data-tip="后退" aria-label="后退" disabled={historyIndex <= 0} onClick={() => historyStep(-1)}>
                  <Icon name="back" />
                </button>
                <button type="button" className="icon-button" data-tip="前进" aria-label="前进" disabled={historyIndex >= historyRef.current.length - 1} onClick={() => historyStep(1)}>
                  <Icon name="forward" />
                </button>
                <button
                  type="button"
                  className="icon-button sidebar-toggle"
                  data-tip={sidebarOpen ? '收起侧栏 Ctrl+B' : '展开侧栏 Ctrl+B'}
                  aria-label={sidebarOpen ? '收起侧栏' : '展开侧栏'}
                  aria-keyshortcuts="Control+B"
                  onMouseEnter={(event) => { if (!sidebarOpen) peekSidebar(event.currentTarget) }}
                  onMouseLeave={() => dropSidebarPeek()}
                  onClick={() => setSidebarOpen((open) => !open)}
                >
                  <Icon name="sidebar" />
                </button>
                <button type="button" className="icon-button" data-tip="新对话" aria-label="新对话" onClick={newChat}>
                  <Icon name="compose" />
                </button>
              </div>
            </div>

            <div className="chat-title">
              <div className="chat-title-row">
                <h1 title={projectPage ? projectPage.name : undefined}>
                  {projectPage ? projectPage.name : activeSession?.title || (pendingProjectMode === 'task' ? '新工作任务' : '新对话')}
                </h1>
                {!projectPage && activeSession && (
                  <button
                    type="button"
                    className="chat-title-edit"
                    title="编辑对话名称"
                    aria-label="编辑对话名称"
                    aria-haspopup="dialog"
                    onClick={(event) => openSessionRename(event.currentTarget)}
                  >
                    <Icon name="edit" />
                  </button>
                )}
                {!projectPage && answering && <span className="answer-badge"><i />正在回答</span>}
              </div>
            </div>

            <div className="chat-head-right">
              {updateChipVisible && (
                <button
                  type="button"
                  className={`update-chip${updateStatus === 'ready' ? ' is-ready' : ''}${updateStatus === 'downloading' || updateStatus === 'installing' ? ' is-progress' : ''}`}
                  title={`${updateChipLabel}，点击查看更新`}
                  onClick={openUpdateDialog}
                >
                  <Icon name="download" />
                  <span>{updateChipLabel}</span>
                  {(updateStatus === 'downloading' || updateStatus === 'installing') && (
                    <i className="update-chip-bar" style={{ width: `${updateStatus === 'installing' ? 100 : updatePercent}%` }} />
                  )}
                </button>
              )}
              <div className="head-menu-wrap" ref={headerMenuRef}>
                <button
                  type="button"
                  className="icon-button"
                  data-tip="更多"
                  aria-label="更多"
                  aria-haspopup="menu"
                  aria-expanded={headerMenuOpen}
                  onClick={() => setHeaderMenuOpen((open) => {
                    setHeaderSubmenu('')
                    return !open
                  })}
                >
                  <Icon name="more" />
                </button>
                {headerMenuOpen && (
                  <div className="head-menu" role="menu">
                    <div className="head-menu-title" title={activeSession?.title || '新对话'}>{activeSession?.title || '新对话'}</div>
                    <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); copySessionLink() }} disabled={!activeSession || Boolean(projectPage)}>
                      <Icon name="share" /><span className="head-menu-label">分享链接</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setHeaderMenuOpen(false); openSessionRename(headerMenuRef.current) }}
                      disabled={!activeSession || Boolean(projectPage)}
                    >
                      <Icon name="rename" /><span className="head-menu-label">重命名</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="is-danger"
                      onClick={() => { setHeaderMenuOpen(false); if (activeSession) void handleDeleteSession(activeSession.id) }}
                      disabled={!activeSession || Boolean(projectPage)}
                    >
                      <Icon name="trash" /><span className="head-menu-label">删除</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={headerSubmenu === 'export' ? 'is-open' : ''}
                      aria-expanded={headerSubmenu === 'export'}
                      onClick={() => setHeaderSubmenu((value) => value === 'export' ? '' : 'export')}
                      disabled={!activeSession || Boolean(projectPage)}
                    >
                      <Icon name="download" /><span className="head-menu-label">导出对话</span>
                      <span className="head-menu-subarrow" aria-hidden="true">›</span>
                    </button>
                    <div className="head-menu-submenu" hidden={headerSubmenu !== 'export'}>
                      <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); if (activeSession) void handleExportSession(activeSession.id, 'md') }}>
                        <Icon name="download" /><span className="head-menu-label">Markdown（阅读稿）</span><span className="head-menu-shortcut">.md</span>
                      </button>
                      <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); if (activeSession) void handleExportSession(activeSession.id, 'json') }}>
                        <Icon name="download" /><span className="head-menu-label">JSON（含工具轨迹）</span><span className="head-menu-shortcut">.json</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      role="menuitem"
                      className={headerSubmenu === 'more' ? 'is-open' : ''}
                      aria-expanded={headerSubmenu === 'more'}
                      onClick={() => setHeaderSubmenu((value) => value === 'more' ? '' : 'more')}
                    >
                      <Icon name="more" /><span className="head-menu-label">更多</span>
                      <span className="head-menu-subarrow" aria-hidden="true">›</span>
                    </button>
                    <div className="head-menu-submenu" hidden={headerSubmenu !== 'more'}>
                      <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); void continueInNewChat() }} disabled={answering}>
                        <Icon name="branch" /><span className="head-menu-label">在新对话中继续</span>
                      </button>
                      <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); setTheme((value) => value === 'light' ? 'dark' : 'light') }}>
                        <Icon name={theme === 'light' ? 'moon' : 'sun'} /><span className="head-menu-label">{theme === 'light' ? '切换到深色' : '切换到浅色'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
              {messages.length > 0 && (
                <button
                  type="button"
                  className="icon-button"
                  data-tip="分享链接"
                  aria-label="分享链接"
                  disabled={!activeSession || Boolean(projectPage)}
                  onClick={copySessionLink}
                >
                  <Icon name="share" />
                </button>
              )}
              {!(railOpen && railTabKind === 'summary') && (
                <button
                  type="button"
                  className="head-toggle"
                  data-tip="打开对话摘要"
                  aria-label="打开对话摘要"
                  aria-expanded="false"
                  disabled={Boolean(projectPage)}
                  onClick={openSummaryPane}
                >
                  <Icon name="sliders" />
                </button>
              )}
              {!railOpen && (
                <button
                  type="button"
                  className="head-toggle head-newtab"
                  data-tip={`${railNativeTabCount ? '打开标签页' : '新建标签页'} Ctrl+Shift+B`}
                  aria-label={railNativeTabCount ? '打开标签页' : '新建标签页'}
                  aria-keyshortcuts="Control+Shift+B"
                  disabled={Boolean(projectPage)}
                  onClick={openNewTabPage}
                >
                  <Icon name="plus" />
                </button>
              )}
            </div>
          </header>

          {error && (
            <div className="error-bar" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setError('')}>关闭</button>
            </div>
          )}

          <div className={`chat-body${railOpen ? ' with-rail' : ''}`}>
            <div className="chat-main">
              {projectPage ? (
                <ProjectPage
                  project={projectPage}
                  sessions={projectPageSessions}
                  client={clientRef.current!}
                  onClose={() => setProjectPage(null)}
                  onOpenSession={(id) => navigateTo(id)}
                  onNewChat={() => newProjectChat(projectPage)}
                  onOpenFolder={() => void openActiveProjectFolder(projectPage)}
                  onOpenWorkspace={() => void openProjectFileWorkspace(projectPage)}
                  onProjectUpdated={applyProjectUpdate}
                />
              ) : (
                <>
              <section
                ref={conversationScrollRef}
                onScroll={handleConversationScroll}
                className={`conversation${messages.length === 0 && !messagesLoading ? ' blank' : ''}`}
                aria-busy={messagesLoading}
              >
                {messagesLoading ? (
                  conversationSkeleton ? <ConversationSkeleton /> : <div className="conversation-hold" />
                ) : messages.length === 0 ? (
                  <div className="welcome">
                    <div className="welcome-logo" aria-hidden="true">EAB</div>
                    <h1>你好</h1>
                    <div className="welcome-grid">
                      {SUGGESTIONS.map((suggestion) => (
                        <button type="button" key={suggestion.title} className="welcome-card" onClick={() => setDraft(suggestion.prompt)}>
                          <strong>{suggestion.title}</strong>
                          <i><Icon name="forward" /></i>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="message-stack">
                    {messages.map((message, index) => {
                      const sourceTitle = [...messages.slice(0, index)].reverse().find((item) => item.role === 'user')?.text || ''
                      return (
                        <MessageCard
                          key={message.id}
                          message={message}
                          sourceTitle={sourceTitle}
                          selfName={person?.name}
                          selfAvatarUrl={personAvatarUrl}
                          assistantName={assistantIdentity.name}
                          assistantAvatarUrl={assistantAvatarUrl}
                          last={index === messages.length - 1}
                          answering={answering && index === messages.length - 1}
                          liveStatus={index === messages.length - 1 && answering ? (remoteRun ? '另一端正在回答…' : statusText || '正在生成回答…') : ''}
                          canAnswer={!answering && Boolean(message.meta?.clarify)}
                          client={clientRef.current!}
                          onAnswer={(text) => answerClarify(message, text)}
                          onOpenProcess={(id) => { setSelectedMessageId(id); setRailOpen(true) }}
                          onPreviewImage={openImagePreview}
                          onDownloadAttachment={(attachment) => void handleDownloadAttachment(attachment)}
                          onQuote={quoteMessage}
                          onDelete={requestDeleteMessage}
                          deleteDisabled={answering}
                          onEditResend={editAndResend}
                          onBranch={() => void continueInNewChat()}
                          editDisabled={answering || busy}
                          onSpeak={handleSpeak}
                          speaking={speakingId === message.id}
                          canSpeak={Boolean(voiceSettings)}
                          onToDocument={(target, title) => void convertAnswerToDocument(target, title)}
                          onContinueInNewChat={() => void continueInNewChat()}
                          onSaveAsSkill={saveAnswerAsSkill}
                          actionBusy={answering || Boolean(docBusyId)}
                        />
                      )
                    })}
                  </div>
                )}
              </section>

              <footer className="composer-wrap">
                <TaskDock
                  summary={activeTaskSummary}
                  detail={visibleTaskDetail}
                  busy={taskBusy}
                  onDetails={openTaskDetails}
                  onPause={() => void actOnTask('pause')}
                  onResume={() => void actOnTask('resume')}
                  onCancel={() => setTaskCancelTarget(taskDetail?.task || null)}
                />
                {queuedTurn && (
                  <div className="composer-queue">
                    <Icon name="clock" />
                    <span className="composer-queue-text" title={queuedTurn.text}>已排队 {queuedTurn.files.length ? `${queuedTurn.files.length} 个附件` : ''}：{queuedTurn.text}</span>
                    <small>本轮结束后自动发出</small>
                    <button type="button" onClick={() => { queuedTurnRef.current = null; setQueuedTurn(null) }}>取消</button>
                  </div>
                )}
                {conversationRefs.length > 0 && (
                  <div className="attachment-strip conversation-ref-strip">
                    {conversationRefs.map((ref) => (
                      <div className="attachment-chip is-conversation" key={ref.id} title={`常驻引用：${ref.title}`}>
                        <span className="attachment-icon"><Icon name="chat" /></span>
                        <span className="attachment-name">{ref.title}</span>
                        <small>对话历史</small>
                        <button type="button" aria-label={`移除引用 ${ref.title}`} onClick={() => removeConversationRef(ref.id)}>
                          <Icon name="close" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {selectedSkills.length > 0 && (
                  <div className="attachment-strip skill-strip">
                    {selectedSkills.map((skill) => (
                      <div className="attachment-chip is-skill" key={skill.id} title={`技能：${skill.name}`}>
                        <span className="attachment-icon"><Icon name="book" /></span>
                        <span className="attachment-name">{skill.name}</span>
                        <small>技能</small>
                        <button type="button" aria-label={`移除技能 ${skill.name}`} onClick={() => toggleSkill(skill)}>
                          <Icon name="close" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {attachments.length > 0 && (
                  <div className="attachment-strip">
                    {attachments.map((file) => (
                      <div className={`attachment-chip is-${file.uploadState}`} key={file.localId} data-attachment-state={file.uploadState}>
                        {file.previewUrl && isImageFile(file) ? <img src={file.previewUrl} alt="" /> : <span className="attachment-icon"><Icon name="attach" /></span>}
                        <span className="attachment-name" title={file.name}>{file.name}</span>
                        {file.uploadState === 'uploading' ? (
                          <span className="attachment-status"><span className="spinner tiny" />上传中</span>
                        ) : file.uploadState === 'failed' ? (
                          <span className="attachment-status is-error" title={file.uploadError || '上传失败'}>上传失败</span>
                        ) : (
                          <small>{formatSize(file.size)}</small>
                        )}
                        {file.uploadState === 'failed' && (
                          <button type="button" className="attachment-retry" onClick={() => retryAttachment(file.localId)} title="重新上传">
                            重试
                          </button>
                        )}
                        <button type="button" aria-label={`移除 ${file.name}`} onClick={() => removeAttachment(file.localId)}>
                          <Icon name="close" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {voiceConv.active && (
                  <div
                    className={`voice-dock phase-${voiceConv.phase}`}
                    ref={voiceDockRef}
                    role="status"
                    aria-live="polite"
                  >
                    <div className="voice-dock-main">
                      <span className="voice-dock-orb" aria-hidden="true"><i /><i /><i /></span>
                      <span className="voice-dock-text">
                        <strong>{voiceConv.title}</strong>
                        {voiceConv.detail ? <span>{voiceConv.detail}</span> : null}
                      </span>
                      <span className="voice-dock-meter" aria-hidden="true">
                        {Array.from({ length: 5 }, (_, index) => <i key={index} style={{ animationDelay: `${index * 90}ms` }} />)}
                      </span>
                    </div>
                    <div className="voice-dock-actions">
                      {voiceConv.phase === 'listening' && (
                        <button type="button" onClick={() => voiceConvRef.current?.finishTurn()}>结束这句</button>
                      )}
                      {voiceConv.phase === 'speaking' && (
                        <button type="button" onClick={() => voiceConvRef.current?.interrupt()}>打断播报</button>
                      )}
                      {(voiceConv.phase === 'paused' || voiceConv.phase === 'error') && (
                        <button type="button" onClick={() => voiceConvRef.current?.interrupt()}>继续聆听</button>
                      )}
                      <button type="button" className="voice-dock-exit" onClick={() => voiceConvRef.current?.exit()}>退出</button>
                    </div>
                  </div>
                )}
                <div className="composer">
                  <textarea
                    ref={composerRef}
                    rows={1}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={handleComposerKeyDown}
                    onPaste={handleComposerPaste}
                    placeholder="输入消息，Enter 发送"
                    disabled={busy && !streaming}
                  />
                  <div className="composer-toolbar">
                    <div className="composer-tools">
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        hidden
                        onChange={(event) => void readAttachmentFiles(event.target.files)}
                      />
                      {/* 网页版左段第一个是语音按钮，第二个才是 ＋；桌面端按同一顺序排。 */}
                      <button
                        type="button"
                        className={`tool-button composer-voice${voiceActive ? ' is-live' : ''}`}
                        aria-label={voiceActive ? '停止语音输入' : '语音输入'}
                        title={voiceActive ? '语音输入中，再点结束' : '语音输入'}
                        onClick={() => {
                          setModelMenuOpen(false)
                          setThinkingMenuOpen(false)
                          setRuntimeMenuOpen(false)
                          setApprovalMenuOpen(false)
                          setProjectMenuOpen(false)
                          setModeMenuOpen(false)
                          setAttachMenuOpen(false)
                          toggleVoice()
                        }}
                      >
                        <Icon name="mic" />
                      </button>
                      <button
                        type="button"
                        className={`tool-button composer-voice-mode${voiceConv.active ? ' is-live' : ''}`}
                        aria-label={voiceConv.active ? '退出语音对话' : '语音对话'}
                        title={voiceConv.active ? '退出语音对话' : '语音对话'}
                        aria-pressed={voiceConv.active}
                        onClick={() => { void toggleVoiceConversation() }}
                      >
                        <Icon name="voice" />
                      </button>
                      <div className="model-pop-wrap composer-setting attach-setting" ref={attachMenuRef}>
                        <button
                          ref={attachButtonRef}
                          type="button"
                          className="tool-button"
                          aria-haspopup="menu"
                          aria-expanded={attachMenuOpen}
                          aria-label="添加内容"
                          title="添加内容"
                          onClick={() => {
                            setModelMenuOpen(false)
                            setThinkingMenuOpen(false)
                            setRuntimeMenuOpen(false)
                            setApprovalMenuOpen(false)
                            setProjectMenuOpen(false)
                            setAttachMenuOpen(!attachMenuOpen)
                            if (!attachMenuOpen) {
                              setSkillMenuOpen(false)
                              setFileRefMenuOpen(false)
                            }
                          }}
                        >
                          <Icon name="plus" />
                        </button>
                        {attachMenuOpen && (
                          <div className={`model-pop composer-setting-pop attach-pop${skillMenuOpen || fileRefMenuOpen ? ' is-wide' : ''}`} role="menu" aria-label="添加内容">
                            <button type="button" role="menuitem" onClick={() => { setAttachMenuOpen(false); fileInputRef.current?.click() }}>
                              <span className="composer-setting-title"><Icon name="attach" />文件与图片</span>
                              
                            </button>
                            <button type="button" role="menuitem" className={voiceActive ? 'is-active' : ''} onClick={() => { setAttachMenuOpen(false); toggleVoice() }}>
                              <span className="composer-setting-title"><Icon name="mic" />{voiceActive ? '停止语音输入' : '语音输入'}</span>
                              
                            </button>
                            <button type="button" role="menuitem" onClick={() => { void captureScreenshot() }}>
                              <span className="composer-setting-title"><Icon name="camera" />截图提问</span>
                              
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className={`has-sub${fileRefMenuOpen ? ' is-open' : ''}`}
                              aria-expanded={fileRefMenuOpen}
                              onClick={() => setFileRefMenuOpen((open) => !open)}
                            >
                              <span className="composer-setting-title">
                                <Icon name="file" />引用对话中的文件{sessionFiles.length > 0 ? ` · ${sessionFiles.length}` : ''}
                              </span>
                              
                            </button>
                            {fileRefMenuOpen && (
                              <div className="attach-submenu" role="group" aria-label="会话文件">
                                {sessionFiles.length === 0 && <div className="attach-submenu-empty">本会话还没有文件</div>}
                                {sessionFiles.map((file) => {
                                  const chosen = attachments.some((item) => item.workspaceFileId && item.workspaceFileId === file.workspaceFileId)
                                  return (
                                    <button
                                      key={String(file.workspaceFileId)}
                                      type="button"
                                      className={`attach-submenu-item${chosen ? ' is-active' : ''}`}
                                      aria-pressed={chosen}
                                      onClick={() => referenceSessionFile(file)}
                                    >
                                      <span className="attach-submenu-check">{chosen ? <Icon name="check" /> : null}</span>
                                      <span className="attach-submenu-text">
                                        <span className="attach-submenu-name">{file.name}</span>
                                      </span>
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                            <button
                              type="button"
                              role="menuitem"
                              className={`has-sub${skillMenuOpen ? ' is-open' : ''}`}
                              aria-expanded={skillMenuOpen}
                              onClick={() => { setFileRefMenuOpen(false); void openSkillMenu() }}
                            >
                              <span className="composer-setting-title"><Icon name="book" />技能{selectedSkills.length > 0 ? ` · 已选 ${selectedSkills.length}` : ''}</span>
                              
                            </button>
                            {skillMenuOpen && (
                              <div className="attach-submenu" role="group" aria-label="技能">
                                {skillCatalogLoading && <div className="attach-submenu-empty">加载技能中…</div>}
                                {!skillCatalogLoading && (skillCatalog?.length ?? 0) === 0 && (
                                  <div className="attach-submenu-empty">暂无可选用的技能</div>
                                )}
                                {(skillCatalog ?? []).map((skill) => {
                                  const active = selectedSkills.some((item) => item.id === skill.id)
                                  return (
                                    <button
                                      key={skill.id}
                                      type="button"
                                      className={`attach-submenu-item${active ? ' is-active' : ''}`}
                                      aria-pressed={active}
                                      onClick={() => toggleSkill({ id: skill.id, name: skill.name })}
                                    >
                                      <span className="attach-submenu-check">{active ? <Icon name="check" /> : null}</span>
                                      <span className="attach-submenu-text">
                                        <span className="attach-submenu-name">{skill.name}</span>
                                        
                                      </span>
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      {/* 网页版左段顺序是 语音 → ＋ → 对话 → 按需确认，会话模式胶囊排在 ＋ 之后。 */}
                      <div className="model-pop-wrap composer-setting mode-setting" ref={modeMenuRef}>
                        <button
                          ref={modeChipRef}
                          type="button"
                          className="model-chip composer-chip mode-chip"
                          aria-haspopup="menu"
                          aria-expanded={modeMenuOpen}
                          aria-label={`会话模式：${modeChipLabel}`}
                          title={`会话模式：${modeChipLabel}`}
                          onClick={() => {
                            setModelMenuOpen(false)
                            setThinkingMenuOpen(false)
                            setRuntimeMenuOpen(false)
                            setApprovalMenuOpen(false)
                            setProjectMenuOpen(false)
                            setAttachMenuOpen(false)
                            setModeMenuOpen((open) => !open)
                          }}
                        >
                          <span className="mode-chip-icon"><Icon name={modeChipIcon} /></span>
                          <span>{modeChipLabel}</span>
                          {/* 网页版 runtime-chip 的箭头是右向 12 号线性 chevron，展开时转 90° 变成向下。 */}
                          <Icon name="chevronRight" />
                        </button>
                        {modeMenuOpen && (
                          <div className="model-pop composer-setting-pop mode-pop" role="menu" aria-label="会话模式">
                            {/* 照网页版 runtime-menu 的三段结构：对话 / 在电脑上执行·本地电脑 / 工作任务·云电脑。
                                「工作任务」不是独立模式，它就是云电脑那一行的类型标签；本地那行的类型标签跟当前会话模式走。 */}
                            <button
                              type="button"
                              role="menuitemradio"
                              aria-checked={currentRuntimeTarget === 'chat'}
                              className={currentRuntimeTarget === 'chat' ? 'is-active' : ''}
                              onClick={() => {
                                setModeMenuOpen(false)
                                void handleSelectRuntime('chat')
                              }}
                            >
                              <span className="cso-icon"><Icon name="chat" /></span>
                              <span className="cso-copy"><strong>对话</strong></span>
                              <span className="cso-check" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              role="menuitemradio"
                              aria-checked={currentRuntimeTarget === 'local'}
                              disabled={!deviceId}
                              title={deviceName || '本地电脑'}
                              className={currentRuntimeTarget === 'local' ? 'is-active' : ''}
                              onClick={() => {
                                setModeMenuOpen(false)
                                void handleSelectRuntime('local')
                              }}
                            >
                              <span className="cso-icon"><Icon name="monitor" /></span>
                              <span className="cso-copy">
                                <span className="cso-line">
                                  <em className="cso-kind">{activeProjectMode === 'task' ? '工作任务' : '在电脑上执行'}</em>
                                  <i className="cso-dot" />
                                  <strong>本地电脑</strong>
                                </span>
                              </span>
                              <span className="cso-check" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              role="menuitemradio"
                              aria-checked={currentRuntimeTarget === 'cloud'}
                              className={currentRuntimeTarget === 'cloud' ? 'is-active' : ''}
                              onClick={() => {
                                setModeMenuOpen(false)
                                void handleSelectRuntime('cloud')
                              }}
                            >
                              <span className="cso-icon"><Icon name="cloud" /></span>
                              <span className="cso-copy">
                                <span className="cso-line">
                                  <em className="cso-kind">工作任务</em>
                                  <i className="cso-dot" />
                                  <strong>云电脑</strong>
                                </span>
                              </span>
                              <span className="cso-check" aria-hidden="true" />
                            </button>
                            
                          </div>
                        )}
                      </div>
                      {/* 网页端输入区左段顺序是 ＋ → 对话 → 项目 → 按需确认：项目胶囊独立跟在对话胶囊后面，
                          点开只列项目（space-menu），不再把项目塞进对话菜单里。 */}                      {projectPickerAvailable && (
                        <div className="model-pop-wrap composer-setting project-setting" ref={projectMenuRef}>
                          <button
                            ref={projectChipRef}
                            type="button"
                            className="model-chip composer-chip project-chip"
                            aria-haspopup="menu"
                            aria-expanded={projectMenuOpen}
                            aria-label={`项目：${projectChipLabel}`}
                            title={`项目：${projectChipLabel}`}
                            onClick={() => {
                              setModelMenuOpen(false)
                              setThinkingMenuOpen(false)
                              setRuntimeMenuOpen(false)
                              setApprovalMenuOpen(false)
                              setModeMenuOpen(false)
                              setAttachMenuOpen(false)
                              setProjectMenuOpen((open) => !open)
                            }}
                          >
                            <Icon name={projectChipIcon} />
                            <span>{projectChipLabel}</span>
                            <Icon name="chevronRight" />
                          </button>
                          {projectMenuOpen && (
                            <div className="model-pop composer-setting-pop project-pop" role="menu" aria-label="项目">
                              <ProjectMenuBody
                                projects={projects}
                                loading={projectsLoading}
                                error={projectLoadError}
                                activeProjectId={activeProjectId}
                                activeProject={activeProject}
                                activeSpaceKind={activeSpaceKind}
                                runtime={currentRuntimeTarget}
                                createDisabled={currentRuntimeTarget === 'local' && !deviceId}
                                onRetry={() => {
                                  const client = clientRef.current
                                  if (client) void loadProjects(client, currentRuntimeTarget)
                                }}
                                onSelect={(project) => {
                                  setProjectMenuOpen(false)
                                  void handleSelectProject(project)
                                }}
                                onCreate={() => {
                                  setProjectMenuOpen(false)
                                  openProjectCreator()
                                }}
                                onSelectNone={() => {
                                  setProjectMenuOpen(false)
                                  void handleSelectProject(null)
                                }}
                                onOpenFolder={() => void openActiveProjectFolder()}
                                onRename={openActiveProjectRename}
                                onRemove={requestRemoveActiveProject}
                              />
                            </div>
                          )}
                        </div>
                      )}
                      <div className="model-pop-wrap composer-setting" ref={approvalMenuRef}>
                        <button
                          ref={approvalChipRef}
                          type="button"
                          className={`model-chip composer-chip approval-chip is-${currentApprovalMode}${settingsSaving ? ' is-busy' : ''}`}
                          aria-haspopup="menu"
                          aria-expanded={approvalMenuOpen}
                          aria-label={`操作授权：${TERMINAL_APPROVAL_META[currentApprovalMode].label}`}
                          title={`操作授权：${TERMINAL_APPROVAL_META[currentApprovalMode].label}`}
                          disabled={settingsSaving}
                          onClick={() => {
                            setModelMenuOpen(false)
                            setThinkingMenuOpen(false)
                            setRuntimeMenuOpen(false)
                            setModeMenuOpen(false)
                            setApprovalMenuOpen((open) => !open)
                          }}
                        >
                          <Icon name={TERMINAL_APPROVAL_META[currentApprovalMode].icon} />
                          <span>{TERMINAL_APPROVAL_META[currentApprovalMode].label}</span>
                          {/* 网页版 terminal-approval-chip 同款：右向 chevron，展开转 90°。 */}
                          <Icon name="chevronRight" />
                        </button>
                        {approvalMenuOpen && (
                          <div className="model-pop composer-setting-pop approval-pop" role="menu" aria-label="操作授权">
                            {(['always', 'smart', 'allow'] as TerminalApprovalMode[]).map((mode) => {
                              const meta = TERMINAL_APPROVAL_META[mode]
                              return (
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={mode === currentApprovalMode}
                                  key={mode}
                                  className={`${mode === currentApprovalMode ? 'is-active' : ''}${mode === 'allow' ? ' is-warn' : ''}`}
                                  onClick={() => void handleSelectApproval(mode)}
                                >
                                  <span className="cso-icon"><Icon name={meta.icon} /></span>
                                  <span className="cso-copy"><strong>{meta.label}</strong><em>{meta.desc}</em></span>
                                  <span className="cso-check" aria-hidden="true" />
                                </button>
                              )
                            })}
                            
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="composer-send">
                      <div className="model-pop-wrap" ref={modelMenuRef}>
                        <button
                          type="button"
                          className="model-chip"
                          aria-haspopup="menu"
                          aria-expanded={modelMenuOpen}
                          onClick={() => {
                            setThinkingMenuOpen(false)
                            setRuntimeMenuOpen(false)
                            setApprovalMenuOpen(false)
                            setModeMenuOpen(false)
                            setModelMenuOpen((open) => !open)
                          }}
                        >
                          {/* 网页版这一格是纯文字：自动时「自动（解析到的模型名）」，手选时只写模型名。 */}
                          {activeModelId ? (activeModel?.name || '自动') : (
                            <>
                              自动
                              {(activeModel || autoModel)?.name && <span className="model-chip-sub">（{(activeModel || autoModel)!.name}）</span>}
                            </>
                          )}
                          <Icon name="chevron" />
                        </button>
                        {modelMenuOpen && (
                          <div className="model-menu" role="menu">
                            {/* 照网页版 model-menu 的三段：滚动列表 / 推理强度行 / 向左展开的档位面板。 */}
                            <div className="model-menu-list">
                              <button type="button" role="menuitem" className={`model-option${!activeModelId ? ' is-active' : ''}`} onClick={() => void handleSelectModel('')}>
                                <strong>自动选择</strong>
                                <span>{autoModel?.name ? `让系统按你的权限挑，现在会选 ${autoModel.name}` : '让系统按你的权限挑'}</span>
                              </button>
                              {models.map((model) => (
                                <button type="button" role="menuitem" key={model.id} className={`model-option${model.id === activeModelId ? ' is-active' : ''}`} onClick={() => void handleSelectModel(model.id)}>
                                  <strong>{model.name}</strong>
                                  <span>{model.desc || model.providerName || '聊天模型'}</span>
                                </button>
                              ))}
                            </div>
                            {thinkingOptions.length > 0 && (
                              <>
                                <button
                                  type="button"
                                  className="model-think-row"
                                  aria-haspopup="listbox"
                                  aria-expanded={thinkingMenuOpen}
                                  onClick={() => setThinkingMenuOpen((open) => !open)}
                                >
                                  <span className="model-think-icon" aria-hidden="true"><Icon name="think" /></span>
                                  <span className="model-think-label">推理强度</span>
                                  <span className="model-think-value">
                                    {thinkingOptions.find((option) => option.id === activeReasoningEffort)?.label || activeReasoningEffort}
                                  </span>
                                  <span className="model-think-chevron" aria-hidden="true"><Icon name="chevronRight" /></span>
                                </button>
                                {thinkingMenuOpen && (
                                  <div className="model-think-panel" role="listbox" aria-label="推理强度">
                                    {thinkingOptions.map((option) => (
                                      <button
                                        type="button"
                                        role="option"
                                        aria-selected={option.id === activeReasoningEffort}
                                        key={option.id}
                                        className={`think-option${option.id === activeReasoningEffort ? ' is-active' : ''}`}
                                        onClick={() => void handleSelectThinking(option.id)}
                                      >
                                        <strong>{option.label || option.id}</strong>
                                        <span className="think-check" aria-hidden="true" />
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                      {answering ? (
                        <>
                          {(draft.trim().length > 0 || attachments.length > 0) && (
                            <button
                              type="button"
                              className="send is-queued"
                              onClick={() => void deliver(draft)}
                              disabled={attachmentsUploading}
                              title={sendMode === 'interrupt' ? '打断当前回答并发送' : '排队，当前回答结束后发送'}
                            >
                              <Icon name="send" />
                            </button>
                          )}
                          {sendMode === 'queue' && (
                            <button
                              type="button"
                              className="send is-queued"
                              onClick={() => void deliver(draft)}
                              disabled={!draft.trim() && attachments.length === 0}
                              title="加入排队，当前回答结束后发送"
                            >
                              <Icon name="send" />
                            </button>
                          )}
                          <button type="button" className="send stop" onClick={stopStreaming} title="停止">
                            <Icon name="stop" />
                          </button>
                        </>
                      ) : (
                        <button type="button" className="send" onClick={() => void deliver(draft)} disabled={(!draft.trim() && attachments.length === 0) || attachmentsUploading} title={attachmentsUploading ? '附件上传中' : '发送'}>
                          <Icon name="send" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </footer>
                </>
              )}
            </div>

            {railOpen && (
              <div className="rail-dock">
                <SplitResizer
                  side="right"
                  value={railWidth}
                  min={260}
                  max={railMax}
                  label="拖动调整摘要栏宽度"
                  onChange={setRailWidth}
                />
                <RightRail
                  open={railOpen}
                  messages={messages}
                  streaming={answering}
                  selectedId={selectedMessageId}
                  onSelectMessage={(id) => setSelectedMessageId(id)}
                  onClose={closeRail}
                  client={clientRef.current}
                  selfId={person?.id || ''}
                  sessionId={activeSession?.id || ''}
                  taskSummary={activeTaskSummary}
                  taskDetail={visibleTaskDetail}
                  taskLoading={taskDetailLoading}
                  taskError={taskDetailError}
                  taskBusy={taskBusy}
                  taskOpenSignal={taskOpenSignal}
                  newTabSignal={newTabSignal}
                  initialView={railInitialView}
                  summarySignal={summarySignal}
                  onTabKind={setRailTabKind}
                  onAuxCountChange={setRailAuxCount}
                  onNativeTabCountChange={setRailNativeTabCount}
          paneRequest={railPaneRequest}
                  onTaskRefresh={() => void refreshTaskDetail()}
                  onTaskPause={() => void actOnTask('pause')}
                  onTaskResume={() => void actOnTask('resume')}
                  onTaskCancel={() => setTaskCancelTarget(taskDetail?.task || null)}
                  loadTaskFiles={loadTaskFiles}
                  onTaskOpenWorkspace={openTaskWorkspace}
                  onTaskOpenFile={openTaskFile}
                  onTaskOpenChange={openTaskPath}
                  onTaskOpenArtifact={(artifact, projectId) => openTaskPath(artifact.relPath, projectId)}
                  onTaskDownloadArtifact={(artifact) => void downloadTaskArtifact(artifact)}
                  taskArtifactBusyId={taskArtifactBusyId}
                  taskMissingPaths={taskMissingPaths}
                  canOpenTaskFiles={canOpenTaskFiles}
                  canOpenChangeFiles={Boolean(activeProject && activeProject.origin === 'local' && (activeProject.rootPath || activeProject.projectPath))}
                  onOpenChangeFile={(path) => { if (activeProject) void openProjectFileWorkspace(activeProject, path) }}
                  agentRuns={agentRuns}
                  agentTeamSignal={agentTeamSignal}
                  parentName={activeSession?.title || '当前对话'}
                  onOpenWorkspace={canOpenProjectFiles ? () => { void openProjectFileWorkspace(activeProject) } : undefined}
                  onNewFile={canOpenProjectFiles ? () => { void openProjectFileWorkspace(activeProject, '', 0, true) } : undefined}
                  onPickProject={projectPickerAvailable ? () => setProjectMenuOpen(true) : undefined}
                  onOpenUrl={(url) => { setRailOpen(true); void bridgeRef.current?.open?.(url)?.catch(() => null) }}
                />
              </div>
            )}
          </div>
          {workbenchOpen && tasksPageOpen && clientRef.current && (
            <WorkbenchPage
              client={clientRef.current}
              title="任务"
              onCloseLabel="返回工作台"
              onClose={() => setTasksPageOpen(false)}
              onOpenSession={(sessionId) => {
                setTasksPageOpen(false)
                navigateTo(sessionId)
              }}
              onOpenChangeFile={(change, task) => {
                const project = projects.find((item) => item.id === task.projectId) || navProjects.find((item) => item.id === task.projectId)
                const relPath = String(change.path || change.relPath || '').trim()
                if (!project || project.origin !== 'local' || !relPath) {
                  fail('这个改动没有对应的本机项目文件')
                  return
                }
                void openProjectFileWorkspace(project, relPath, Number(change.line) || 0)
              }}
              onRevealChangeFile={(change, task) => {
                const project = projects.find((item) => item.id === task.projectId) || navProjects.find((item) => item.id === task.projectId)
                const relPath = String(change.path || change.relPath || '').trim()
                if (!project || project.origin !== 'local' || !relPath) {
                  fail('这个改动没有对应的本机项目文件')
                  return
                }
                void revealProjectFile(project, relPath)
              }}
              checkChangeFile={checkChangeFileExists}
              onOpenArtifact={(artifact, task) => {
                const project = projects.find((item) => item.id === task.projectId) || navProjects.find((item) => item.id === task.projectId)
                const relPath = String(artifact.relPath || '').trim()
                if (!project || project.origin !== 'local' || !relPath) {
                  fail('这个产物没有对应的本机项目文件')
                  return
                }
                void openProjectFileWorkspace(project, relPath)
              }}
              onRevealArtifact={(artifact, task) => {
                const project = projects.find((item) => item.id === task.projectId) || navProjects.find((item) => item.id === task.projectId)
                const relPath = String(artifact.relPath || '').trim()
                if (!project || project.origin !== 'local' || !relPath) {
                  fail('这个产物没有对应的本机项目文件')
                  return
                }
                void revealProjectFile(project, relPath)
              }}
              checkArtifactFile={checkArtifactFileExists}
            />
          )}
          {workbenchOpen && !tasksPageOpen && clientRef.current && (
            <WorkspacePage
              client={clientRef.current}
              personName={person?.name}
              projects={sidebarProjects}
              sessions={sessions}
              onClose={() => showPage('chat')}
              onOpenProject={openProject}
              onOpenSession={navigateTo}
              onOpenTasks={() => setTasksPageOpen(true)}
              onNewTask={newWorkTask}
              onNewChat={newChat}
              onCreateProject={createProjectFromWorkspace}
              onOpenCloud={() => showPage('cloud')}
              onOpenSchedules={() => showPage('schedules')}
              onOpenPlugins={() => showPage('library')}
              onOpenSettings={openSettingsPanel}
              onRefresh={async () => {
                const client = clientRef.current
                if (!client) return
                await loadSessions(client, activeIdRef.current)
                if (currentRuntimeTarget !== 'chat') await loadProjects(client, currentRuntimeTarget)
              }}
            />
          )}
          {schedulesOpen && clientRef.current && (
            <SchedulesPage
              client={clientRef.current}
              onClose={() => setSchedulesOpen(false)}
              onOpenSession={navigateTo}
              onNewChat={newChat}
              sessions={sessions}
              activeSessionId={activeId}
            />
          )}
          {libraryOpen && clientRef.current && (
            <LibraryPage
              client={clientRef.current}
              personName={person?.name}
              onClose={() => setLibraryOpen(false)}
            />
          )}
          {cloudOpen && clientRef.current && (
            <CloudPage
              client={clientRef.current}
              onClose={() => setCloudOpen(false)}
            />
          )}
          {approvalsOpen && clientRef.current && person && (
            <ApprovalsPage
              client={clientRef.current}
              selfId={person.id}
              onClose={() => setApprovalsOpen(false)}
            />
          )}
          {/* 设置页和舞台页一样占主区，左栏保持可见（网页版 settings-stage 也是这个分区）。 */}
          <SettingsPanel
            open={settingsOpen}
            server={server}
            personName={person?.name || ''}
            personAvatarUrl={personAvatarUrl}
            client={clientRef.current}
            theme={theme}
            onClose={closeSettingsPanel}
            onTheme={setTheme}
            onOpenServerSettings={() => void bridgeRef.current?.openServerSettings()}
            onOpenAdmin={() => { setSettingsOpen(false); void openConsole() }}
            canOpenAdmin={consoleEntryVisible}
            onLogout={() => void handleLogout()}
            onSendModeChange={(mode) => setSendMode(mode)}
            onVoiceChange={(settings) => {
              setVoiceSettings(settings)
              voiceSettingsRef.current = settings
            }}
            update={updateState}
            onCheckUpdate={() => void checkDesktopUpdate()}
            onOpenUpdate={openUpdateDialog}
            queuedPending={Boolean(queuedTurn)}
            sessionId={activeId}
          />
        </main>
      </div>

      {statusText && !answering && (
        <div className="app-toast" role="status" aria-live="polite">{statusText}</div>
      )}

      {previewImage && (
        <div className="image-viewer-layer" role="dialog" aria-modal="true" aria-label={`查看图片：${previewImage.name}`} onClick={closeImagePreview} onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}>
          <div className="image-viewer-card" onClick={(event) => event.stopPropagation()}>
            <header className="image-viewer-head">
              <div>
                <strong>{previewImage.name}</strong>
                
              </div>
              <div className="image-viewer-actions">
                {previewImage.workspaceFileId && (
                  <button type="button" onClick={() => void handleDownloadAttachment({ name: previewImage.name, workspaceFileId: previewImage.workspaceFileId })}>
                    <Icon name="download" />下载原图
                  </button>
                )}
                <button type="button" autoFocus aria-label="关闭图片预览" onClick={closeImagePreview}>
                  <Icon name="close" />
                </button>
              </div>
            </header>
            <div className="image-viewer-canvas">
              <img src={previewImage.src} alt={previewImage.name} />
            </div>
          </div>
        </div>
      )}

      {docEditor && (
        <div className="eab-dialog-layer is-doc-editor" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeDocumentEditor()
        }}>
          <div className="doc-editor" role="dialog" aria-modal="true" aria-labelledby="doc-editor-title" onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}>
            <header className="doc-editor-head">
              <div className="doc-editor-title">
                <span className="doc-editor-icon"><Icon name="file" /></span>
                <div>
                  <span className="doc-editor-eyebrow">工作区文档</span>
                  <h3 id="doc-editor-title">{docEditor.title}</h3>
                  <small title={docEditor.relPath}>{docEditor.relPath}</small>
                </div>
              </div>
              <div className="doc-editor-actions">
                {docEditor.content !== docEditor.saved && <span className="doc-editor-dirty">未保存</span>}
                <button type="button" className="doc-editor-close" aria-label="关闭文档编辑" disabled={docEditor.busy} onClick={closeDocumentEditor}>
                  <Icon name="close" />
                </button>
              </div>
            </header>
            <textarea
              className="doc-editor-body"
              value={docEditor.content}
              spellCheck={false}
              autoFocus
              onChange={(event) => {
                const content = event.target.value
                setDocEditor((current) => current ? { ...current, content, error: '' } : current)
              }}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  void saveDocumentEditor()
                }
              }}
            />
            {docEditor.error && <p className="doc-editor-error" role="alert">{docEditor.error}</p>}
            <footer className="doc-editor-foot">
              
              <div>
                <button type="button" className="wb-text-button" disabled={docEditor.busy} onClick={closeDocumentEditor}>关闭</button>
                <button type="button" className="primary" disabled={docEditor.busy || docEditor.content === docEditor.saved} onClick={() => void saveDocumentEditor()}>
                  {docEditor.busy ? <><span className="spinner tiny" />保存中…</> : '保存到云空间'}
                </button>
              </div>
            </footer>
          </div>
        </div>
      )}

      {updateDialogOpen && (
        <div
          className="eab-dialog-layer is-update"
          role="presentation"
          onClick={() => {
            if (updateApplying || updateStatus === 'installing') return
            closeUpdateDialog()
          }}
        >
          <div className="update-dialog" role="dialog" aria-modal="true" aria-labelledby="update-dialog-title" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (!updateApplying && closeOverlayOnEscape(event, closeUpdateDialog, updateTriggerRef.current)) return; trapOverlayTab(event, event.currentTarget) }}>
            <div className="update-dialog-head">
              <span className={`update-dialog-icon is-${updateStatus}`}><Icon name={updateStatus === 'ready' ? 'check' : 'download'} /></span>
              <div>
                <span className="update-dialog-eyebrow">桌面端更新</span>
                <h3 id="update-dialog-title">
                  {updateStatus === 'ready'
                    ? '新版本已下载完成'
                    : updateStatus === 'installing'
                      ? '正在安装更新'
                      : updateStatus === 'downloading' || updateStatus === 'available'
                        ? '正在从 EAB 服务器更新'
                        : updateStatus === 'error'
                          ? '更新没有完成'
                          : 'EAB 桌面版更新'}
                </h3>
                
              </div>
            </div>
            <div className="update-dialog-versions">
              <span>当前 <strong>v{updateState?.current || server?.version || '—'}</strong></span>
              <Icon name="forward" />
              <span>最新 <strong>v{updateState?.latest || updateState?.version || '—'}</strong></span>
            </div>
            {(updateStatus === 'downloading' || updateStatus === 'installing') && (
              <div className="update-dialog-progress">
                <div className="update-dialog-bar"><span style={{ width: `${updateStatus === 'installing' ? 100 : updatePercent}%` }} /></div>
                <small>
                  {updateStatus === 'installing'
                    ? '安装器会原地覆盖旧版本；如果弹出 Windows 管理员权限，请选择“是”。'
                    : `${updatePercent}% · ${Math.round((Number(updateState?.received) || 0) / 1048576)} / ${Math.round((Number(updateState?.total) || 0) / 1048576)} MB`}
                </small>
              </div>
            )}
            {updateState?.notes && (
              <div className="update-dialog-notes">
                <strong>更新说明</strong>
                <pre>{updateState.notes}</pre>
              </div>
            )}
            {updateActionError && <p className="update-dialog-error">{updateActionError}</p>}
            {!updateActionError && updateStatus === 'error' && updateState?.error && (
              <p className="update-dialog-error">{updateState.error}</p>
            )}
            <div className="update-dialog-actions">
              {updateStatus === 'ready' ? (
                <>
                  <button type="button" className="update-btn is-ghost" autoFocus disabled={updateApplying} onClick={() => closeUpdateDialog()}>稍后</button>
                  <button type="button" className="update-btn is-primary" disabled={updateApplying} onClick={() => void installDesktopUpdate()}>
                    {updateApplying ? '正在启动安装…' : '重启并安装'}
                  </button>
                </>
              ) : updateStatus === 'installing' ? (
                <button type="button" className="update-btn is-primary" disabled>正在安装…</button>
              ) : updateStatus === 'error' ? (
                <>
                  <button type="button" className="update-btn is-ghost" onClick={() => closeUpdateDialog()}>关闭</button>
                  <button type="button" className="update-btn is-primary" onClick={() => void checkDesktopUpdate()}>重新检查</button>
                </>
              ) : (
                <>
                  <span className="update-dialog-wait">后台下载中，完成后会再次提示</span>
                  <button type="button" className="update-btn is-ghost" onClick={() => closeUpdateDialog()}>知道了</button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {projectDialogOrigin && (
        <ProjectDialog
          origin={projectDialogOrigin}
          deviceName={deviceName}
          busy={projectCreateBusy}
          error={projectCreateError}
          onClose={() => {
            if (projectCreateBusy) return
            setProjectDialogOrigin(null)
            setProjectCreateError('')
          }}
          onPickFolder={pickProjectFolder}
          onCreate={(draft) => void createProject(draft)}
        />
      )}

      {sessionRenameOpen && activeSession && (
        <SessionRenameDialog
          title={activeSession.title}
          busy={sessionRenameBusy}
          error={sessionRenameError}
          onClose={closeSessionRename}
          onRename={(title) => void submitSessionRename(title)}
        />
      )}

      {projectRenameTarget && (
        <ProjectRenameDialog
          name={projectRenameTarget.name}
          origin={projectRenameTarget.origin}
          busy={projectRenameBusy}
          error={projectRenameError}
          onClose={() => {
            if (projectRenameBusy) return
            setProjectRenameTarget(null)
            setProjectRenameError('')
          }}
          onRename={(name) => void renameProject(name)}
        />
      )}

      <ConfirmLayer
        open={Boolean(taskCancelTarget)}
        tone="danger"
        title="取消这个工作任务？"
        message={taskCancelTarget ? `「${taskCancelTarget.title || '当前任务'}」会停止执行；已经生成的文件和对话内容保留，之后不能从原任务继续。` : ''}
        confirmLabel="取消任务"
        cancelLabel="继续执行"
        busy={taskBusy}
        onCancel={() => {
          if (taskBusy) return
          setTaskCancelTarget(null)
        }}
        onConfirm={() => void actOnTask('cancel')}
      />

      <ConfirmLayer
        open={Boolean(projectDeleteTarget)}
        tone="danger"
        title={projectDeleteTarget?.origin === 'cloud' ? '删除这个云空间项目？' : '把项目从列表移除？'}
        message={projectDeleteTarget?.origin === 'cloud'
          ? `「${projectDeleteTarget.name}」里的文件会移到个人云空间回收区，项目内的对话一并删除，不会改这台电脑上的目录。`
          : `「${projectDeleteTarget?.name || ''}」会从所有终端消失，项目内的对话一并删除；这台电脑上的文件夹原样保留。`}
        confirmLabel={projectDeleteTarget?.origin === 'cloud' ? '删除项目' : '移除项目'}
        cancelLabel="保留"
        busy={projectDeleting}
        onCancel={() => {
          if (projectDeleting) return
          setProjectDeleteTarget(null)
        }}
        onConfirm={() => void confirmRemoveProject()}
      />

      <ConfirmLayer
        open={Boolean(deleteTarget)}
        tone="danger"
        title="删除这条对话？"
        message={deleteTarget ? `「${deleteTarget.title || '未命名对话'}」会在所有终端消失，消息和关联记录不可恢复。` : ''}
        confirmLabel="删除对话"
        cancelLabel="保留"
        busy={deleting}
        onCancel={() => {
          if (deleting) return
          setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDeleteSession()}
      />

      <ConfirmLayer
        open={bulkDeleteIds.length > 0}
        tone="danger"
        title={`删除 ${bulkDeleteIds.length} 条对话？`}
        message={`这 ${bulkDeleteIds.length} 条对话会在所有终端消失，消息和关联记录不可恢复。`}
        confirmLabel="全部删除"
        cancelLabel="保留"
        busy={bulkDeleting}
        onCancel={() => {
          if (bulkDeleting) return
          setBulkDeleteIds([])
        }}
        onConfirm={() => void confirmBulkDelete()}
      />

      <ConfirmLayer
        open={Boolean(messageDeleteTarget)}
        tone="danger"
        title={messageDeleteTarget?.role === 'user' ? '删除这一轮对话？' : '删除这条回答？'}
        message={messageDeleteTarget?.role === 'user'
          ? '这条提问和紧随其后的回答会一起删除，所有终端同步消失，不可恢复。'
          : '这条回答会从所有终端删除，不可恢复。'}
        confirmLabel="删除消息"
        cancelLabel="保留"
        busy={messageDeleting}
        onCancel={() => {
          if (messageDeleting) return
          setMessageDeleteTarget(null)
        }}
        onConfirm={() => void confirmDeleteMessage()}
      />

      <ConfirmLayer
        open={docDiscardOpen}
        tone="danger"
        title="放弃文档修改？"
        message="这篇文档还有没保存的内容。关闭后修改会丢失，云空间里的上一版仍然保留。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        busy={docEditor?.busy}
        onCancel={() => setDocDiscardOpen(false)}
        onConfirm={() => {
          setDocDiscardOpen(false)
          setDocEditor(null)
        }}
      />
    </Frame>
  )
}

function Frame({ chrome, children }: { chrome: WindowChromeState; children: ReactNode }) {
  const bridge = desktopBridge()
  return (
    <div className="app-frame">
      {bridge?.usesCustomWindowChrome && (
        <header className="titlebar">
          {/* 标题条只留拖拽区和窗口按钮：产品名在侧栏顶部，重复一遍是冗余。 */}
          <div className="titlebar-drag" />
          <div className="window-actions">
            <button title="最小化" onClick={() => bridge.minimizeWindow()}><MinimizeIcon /></button>
            <button title={chrome.maximized ? '还原' : '最大化'} onClick={() => void bridge.toggleMaximizeWindow()}>
              {chrome.maximized ? <RestoreIcon /> : <MaximizeIcon />}
            </button>
            <button className="close" title="关闭" onClick={() => bridge.closeWindow()}><CloseIcon /></button>
          </div>
        </header>
      )}
      <div className="frame-body">{children}</div>
    </div>
  )
}

function safeHost(value: string) {
  try { return new URL(value).host } catch { return value }
}

function formatSize(size?: number) {
  if (!size) return ''
  if (size < 1024) return `${size}B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`
  return `${(size / 1024 / 1024).toFixed(1)}MB`
}

function isImageFile(file: { name: string; type?: string }) {
  if (/^image\//i.test(String(file.type || ''))) return true
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(file.name || ''))
}

function saveBlob(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = filename || 'EAB-文件'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(href), 2000)
}

function MinimizeIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14" /></svg>
}
function MaximizeIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14v14H5z" /></svg>
}
function RestoreIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 8h11v11H8zM5 5h11v3M5 5v11h3" /></svg>
}
function CloseIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
}






type ProjectMenuBodyProps = {
  projects: LocalProjectView[]
  loading: boolean
  error: string
  activeProjectId: string
  activeProject: LocalProjectView | null
  activeSpaceKind: SessionSpaceKind
  runtime: 'chat' | 'local' | 'cloud'
  createDisabled?: boolean
  onRetry: () => void
  onSelect: (project: LocalProjectView) => void
  onCreate: () => void
  onSelectNone: () => void
  onOpenFolder: () => void
  onRename: () => void
  onRemove: () => void
}

/**
 * 项目列表：对话菜单与输入区「项目」胶囊共用同一份，
 * 照网页端 space-menu 的行结构（项目名 + 设备/路径 + 勾选 + 创建 + 不使用项目 + 管理动作）。
 */
function ProjectMenuBody(props: ProjectMenuBodyProps) {
  const cloud = props.runtime === 'cloud'
  return (
    <>
      <div className="mode-pop-scroll">
        {props.loading && <div className="project-empty">正在读取项目…</div>}
        {!props.loading && props.error && (
          <div className="project-empty is-error">
            <span>{props.error}</span>
            <button type="button" onClick={props.onRetry}>重试</button>
          </div>
        )}
        {!props.loading && !props.error && props.projects.length === 0 && (
          <div className="project-empty">{cloud ? '个人云空间里还没有项目' : '这台电脑上还没有登记项目'}</div>
        )}
        {!props.loading && !props.error && props.projects.map((project) => {
          const checked = project.id === props.activeProjectId
          return (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              key={project.id}
              className={`project-item${checked ? ' is-active' : ''}`}
              onClick={() => props.onSelect(project)}
            >
              <span className="project-item-main">
                <Icon name={project.origin === 'cloud' ? 'cloud' : 'folder'} />
                <span className="project-item-name">{project.name}</span>
                {checked && <Icon name="check" />}
              </span>
              <span className="project-item-sub">
                {project.projectPath || project.rootPath || (project.origin === 'cloud' ? '个人云空间' : '本机目录')}
                {project.deviceOnline === false ? ' · 离线' : ''}
              </span>
            </button>
          )
        })}
        <button
          type="button"
          className="project-item project-create"
          disabled={props.createDisabled}
          onClick={props.onCreate}
        >
          <span className="project-item-main">
            <Icon name="plus" />
            <span className="project-item-name">{cloud ? '在云空间创建项目' : '创建新项目'}</span>
          </span>
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={!props.activeProjectId && props.activeSpaceKind === 'cloud'}
          className={`project-item project-none${!props.activeProjectId && props.activeSpaceKind === 'cloud' ? ' is-active' : ''}`}
          onClick={props.onSelectNone}
        >
          <span className="project-item-main">
            <Icon name={cloud ? 'cloud' : 'folder'} />
            <span className="project-item-name">{cloud ? '个人云空间' : '不使用项目'}</span>
          </span>
        </button>
      </div>
      {props.activeProject && (
        <div className="mode-pop-manage">
          {props.activeProject.origin === 'local' && (
            <button
              type="button"
              title="打开文件夹"
              disabled={!props.activeProject.rootPath && !props.activeProject.projectPath}
              onClick={props.onOpenFolder}
            >
              <Icon name="folder" />
            </button>
          )}
          <button type="button" title="重命名" onClick={props.onRename}>
            <Icon name="rename" />
          </button>
          <button
            type="button"
            title={props.activeProject.origin === 'cloud' ? '删除项目' : '移除项目'}
            onClick={props.onRemove}
          >
            <Icon name="trash" />
          </button>
        </div>
      )}
    </>
  )
}