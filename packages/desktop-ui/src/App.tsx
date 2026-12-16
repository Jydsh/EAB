import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentProps, CSSProperties, KeyboardEvent, ReactNode, UIEvent } from 'react'
import {
  ApiError,
  createClient,
  type ActiveRun,
  type AgentPlanView,
  type ChatAttachmentInput,
  type ChatMessage,
  type ChatMessageAttachment,
  type ChatMessageMeta,
  type ChatSessionView,
  type ChatShareState,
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
import { NativeWorkspace } from './NativeWorkspace'
import { captureOverlayTrigger, closeOverlayOnEscape, restoreOverlayTrigger, trapOverlayTab } from './overlayTrap'

type Phase = 'loading' | 'no-server' | 'login' | 'ready' | 'fatal'
type Theme = 'light' | 'dark'

const SIDEBAR_WIDTH_KEY = 'eab.desktop.sidebar-width'
const RAIL_WIDTH_KEY = 'eab.desktop.rail-width'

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

/** 多页澄清的中间轮只喂 Agent 上下文，服务端不把它们画成消息。 */
function isHiddenClarifyStep(message: ChatMessage) {
  if (message.role === 'user') return Boolean(message.meta?.clarifyFlowId)
  return message.role === 'assistant' && Boolean(message.meta?.clarify)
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

const RUNTIME_META: Record<RuntimeTarget, { label: string; desc: string; icon: string }> = {
  chat: { label: '对话', desc: '直接对话，不占用电脑', icon: 'chat' },
  local: { label: '本地电脑', desc: '在这台电脑上执行任务', icon: 'monitor' },
  cloud: { label: '云电脑', desc: '在个人云空间执行任务', icon: 'cloud' },
}

const TERMINAL_APPROVAL_META: Record<TerminalApprovalMode, { label: string; desc: string; icon: string }> = {
  always: { label: '始终询问', desc: '执行每条命令前都先问你', icon: 'alert' },
  smart: { label: '按需确认', desc: '由助手自己判断：拿不准、或有不可逆影响的操作前问你，其余直接执行', icon: 'check' },
  allow: { label: '完全访问', desc: '本机文件读写、命令行、应用控制、截屏与联网全部直接执行，不再问你', icon: 'alert' },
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
  const shareMenuRef = useRef<HTMLDivElement | null>(null)
  const modelMenuRef = useRef<HTMLDivElement | null>(null)
  const thinkingMenuRef = useRef<HTMLDivElement | null>(null)
  const runtimeMenuRef = useRef<HTMLDivElement | null>(null)
  const approvalMenuRef = useRef<HTMLDivElement | null>(null)
  const projectMenuRef = useRef<HTMLDivElement | null>(null)
  const attachMenuRef = useRef<HTMLDivElement | null>(null)
  const attachButtonRef = useRef<HTMLButtonElement | null>(null)
  const runtimeChipRef = useRef<HTMLButtonElement | null>(null)
  const approvalChipRef = useRef<HTMLButtonElement | null>(null)
  const projectChipRef = useRef<HTMLButtonElement | null>(null)
  const settingsWriteRef = useRef(false)
  const approvalRegisteredRef = useRef<Set<string>>(new Set())
  const recognitionRef = useRef<{ start: () => void; stop: () => void; abort: () => void } | null>(null)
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
  const [roles, setRoles] = useState<string[]>([])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [activeId, setActiveId] = useState('')
  const [messages, setMessages] = useState<UiMessage[]>([])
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
  const [railOpen, setRailOpen] = useState(false)
  const [newTabSignal, setNewTabSignal] = useState(0)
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
  const [railWidth, setRailWidth] = useState(() => storedWidth(RAIL_WIDTH_KEY, 320, 260, 2400))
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
  const [docEditor, setDocEditor] = useState<DocEditorState | null>(null)
  const [docDiscardOpen, setDocDiscardOpen] = useState(false)
  const [docBusyId, setDocBusyId] = useState('')
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false)
  const [shareMenuOpen, setShareMenuOpen] = useState(false)
  const [shareInfo, setShareInfo] = useState<ChatShareState | null>(null)
  const [shareBusy, setShareBusy] = useState(false)
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false)
  const [runtimeMenuOpen, setRuntimeMenuOpen] = useState(false)
  const [approvalMenuOpen, setApprovalMenuOpen] = useState(false)
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  const [voiceActive, setVoiceActive] = useState(false)
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettings | null>(null)
  const [speakingId, setSpeakingId] = useState('')
  const voiceSettingsRef = useRef<VoiceSettings | null>(null)
  const speechAudioRef = useRef<HTMLAudioElement | null>(null)
  const speechCancelRef = useRef<(() => void) | null>(null)
  const speechChainRef = useRef<Promise<void>>(Promise.resolve())
  const speechTokenRef = useRef(0)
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
  const projectChipLabel = activeProjectName || '选择项目'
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
  const activeThinkingOption = thinkingOptions.find((option) => option.id === activeReasoningEffort) || null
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
    if (!headerMenuOpen && !shareMenuOpen && !modelMenuOpen && !thinkingMenuOpen && !runtimeMenuOpen && !approvalMenuOpen && !projectMenuOpen && !attachMenuOpen) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node
      if (headerMenuRef.current?.contains(target)
        || shareMenuRef.current?.contains(target)
        || modelMenuRef.current?.contains(target)
        || thinkingMenuRef.current?.contains(target)
        || runtimeMenuRef.current?.contains(target)
        || approvalMenuRef.current?.contains(target)
        || attachMenuRef.current?.contains(target)
        || projectMenuRef.current?.contains(target)) return
      setHeaderMenuOpen(false)
      setShareMenuOpen(false)
      setModelMenuOpen(false)
      setThinkingMenuOpen(false)
      setRuntimeMenuOpen(false)
      setApprovalMenuOpen(false)
      setProjectMenuOpen(false)
      setAttachMenuOpen(false)
    }
    const closeByKeyboard = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (attachMenuOpen) attachButtonRef.current?.focus()
      else if (runtimeMenuOpen) runtimeChipRef.current?.focus()
      else if (approvalMenuOpen) approvalChipRef.current?.focus()
      else if (projectMenuOpen) projectChipRef.current?.focus()
      setRuntimeMenuOpen(false)
      setApprovalMenuOpen(false)
      setProjectMenuOpen(false)
      setAttachMenuOpen(false)
      setShareMenuOpen(false)
      setModelMenuOpen(false)
      setThinkingMenuOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', closeByKeyboard)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', closeByKeyboard)
    }
  }, [headerMenuOpen, shareMenuOpen, modelMenuOpen, thinkingMenuOpen, runtimeMenuOpen, approvalMenuOpen, projectMenuOpen, attachMenuOpen])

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

  const stopSpeech = useCallback(() => {
    speechTokenRef.current += 1
    speechCancelRef.current?.()
    speechCancelRef.current = null
    speechAudioRef.current?.pause()
    speechAudioRef.current = null
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel()
    setSpeakingId('')
  }, [])

  const speakOnce = useCallback(async (text: string, token: number) => {
    if (!text.trim() || token !== speechTokenRef.current) return
    const settings = voiceSettingsRef.current
    const client = clientRef.current
    if (settings?.speechAvailable && client) {
      const clip = await client.speak(text)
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
      const utterance = new SpeechSynthesisUtterance(text)
      utterance.lang = 'zh-CN'
      utterance.onend = () => resolve()
      utterance.onerror = () => reject(new Error('系统朗读失败'))
      speechCancelRef.current = () => reject(new DOMException('已停止朗读', 'AbortError'))
      window.speechSynthesis.speak(utterance)
    })
    speechCancelRef.current = null
  }, [])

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
      clientRef.current = null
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
    setWorkbenchOpen(false)
    setTasksPageOpen(false)
    setSchedulesOpen(false)
    setLibraryOpen(false)
    setCloudOpen(false)
    setApprovalsOpen(false)
    setProjectPage(null)
  }

  function showPage(page: 'chat' | 'workbench' | 'schedules' | 'library' | 'cloud' | 'approvals') {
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
    stopSpeech()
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
    setRailOpen(true)
    setNewTabSignal((value) => value + 1)
  }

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

  function openTaskWorkspace(projectId: string) {
    const project = projects.find((item) => item.id === projectId)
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
      if (result?.ok === false) fail(result.error || '打开文件工作区失败')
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

  async function handleExportSession(id: string) {
    const client = clientRef.current
    if (!client) return
    try {
      const data = await client.exportSession(id)
      const blob = new Blob([data.text], { type: data.contentType })
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = data.filename || `EAB-${id}.md`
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
      if (copied) setStatusText('链接已复制到剪贴板')
      else fail('复制链接失败')
    })
    setHeaderMenuOpen(false)
  }

  function publicShareUrl(info: ChatShareState | null) {
    if (!info?.path || !server?.serverUrl) return ''
    return new URL(info.path, new URL(server.serverUrl).origin).href
  }

  function shareExpiryText(info: ChatShareState | null) {
    if (!info?.expiresAt) return '链接长期有效'
    const date = new Date(info.expiresAt)
    if (Number.isNaN(date.getTime())) return '链接已生效'
    return `${date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} 前可访问`
  }

  function toggleShareMenu() {
    setHeaderMenuOpen(false)
    setShareMenuOpen((open) => {
      const next = !open
      if (next && activeSession) {
        const sessionId = activeSession.id
        setShareInfo(null)
        void clientRef.current?.getSessionShare(sessionId)
          .then((info) => {
            if (activeId === sessionId) setShareInfo(info)
          })
          .catch(() => setShareInfo(null))
      }
      return next
    })
  }

  async function createPublicShare() {
    if (!activeSession || !clientRef.current) return
    setShareBusy(true)
    try {
      const info = await clientRef.current.createSessionShare(activeSession.id)
      setShareInfo({ ...info, shared: true })
      const url = publicShareUrl(info)
      if (url && await copyToClipboard(url)) setStatusText('公开分享链接已复制，7 天内可访问')
      else if (url) setStatusText('分享链接已创建，可从菜单复制')
    } catch (error) {
      fail((error as Error).message || '创建分享链接失败')
    } finally {
      setShareBusy(false)
    }
  }

  async function copyPublicShare() {
    const url = publicShareUrl(shareInfo)
    if (!url) return
    if (await copyToClipboard(url)) setStatusText('分享链接已复制')
    else fail('复制分享链接失败')
  }

  async function stopPublicShare() {
    if (!activeSession || !clientRef.current) return
    setShareBusy(true)
    try {
      await clientRef.current.revokeSessionShare(activeSession.id)
      setShareInfo({ shared: false })
      setStatusText('已停止分享')
    } catch (error) {
      fail((error as Error).message || '停止分享失败')
    } finally {
      setShareBusy(false)
    }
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

  async function readAttachmentFiles(files: FileList | null) {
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

  function toggleVoice() {
    if (voiceActive) {
      recognitionRef.current?.stop()
      recognitionRef.current = null
      setVoiceActive(false)
      return
    }
    const Ctor = (window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike }).SpeechRecognition
      || (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecognitionLike }).webkitSpeechRecognition
    if (!Ctor) {
      fail('当前桌面环境没有可用的语音识别，请改用文字输入。')
      return
    }
    const recognition = new Ctor()
    recognition.lang = 'zh-CN'
    recognition.continuous = true
    recognition.interimResults = true
    let base = draft
    recognition.onresult = (event: SpeechRecognitionEventLike) => {
      let finalText = ''
      let interim = ''
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index]
        if (result.isFinal) finalText += result[0]?.transcript || ''
        else interim += result[0]?.transcript || ''
      }
      if (finalText) base = `${base}${finalText}`
      setDraft(`${base}${interim}`)
    }
    recognition.onerror = () => {
      setVoiceActive(false)
      recognitionRef.current = null
    }
    recognition.onend = () => {
      setVoiceActive(false)
      recognitionRef.current = null
    }
    try {
      recognition.start()
      recognitionRef.current = recognition
      setVoiceActive(true)
    } catch {
      fail('语音识别启动失败，请重试。')
    }
  }

  async function deliver(
    textOverride = '',
    fileOverride?: ChatAttachmentInput[],
    options: { preserveComposer?: boolean; replaceMessageId?: string } = {},
  ) {
    const client = clientRef.current
    if (!client) return
    const preserveComposer = Boolean(options.preserveComposer)
    const replaceMessageId = options.replaceMessageId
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
    const autoRead = Boolean(voiceSettingsRef.current?.enabled)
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
      setMessages((current) => [...current, userMessage, assistantMessage])
      setSelectedMessageId(assistantId)
      streamingRef.current = true
      remoteRunRef.current = null
      setRemoteRun(null)
      setStreaming(true)
      setStatusText('正在思考')
      streamSessionRef.current = sessionId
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
          assistantText += String(data.text || '')
          setMessages((current) => current.map((message) => (
            message.id === assistantId ? { ...message, text: assistantText } : message
          )))
          if (autoRead && autoSpeechMode === 'stream') {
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
          setSessions((current) => current.map((session) => (
            session.id === sessionId ? { ...session, title: session.title || sessionTitle, updatedAt: new Date().toISOString() } : session
          )))
          if (autoRead) {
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
          fail(String(data.message || '回答生成失败'))
        }
      }, controller.signal, clientMessageId, turnReasoningEffort)
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        setStatusText('已停止')
      } else {
        fail((error as Error).message || '发送失败')
      }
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
    onOpenCloud: () => showPage('cloud'),
    onOpenApprovals: () => showPage('approvals'),
    onOpenSettings: openSettingsPanel,
    onSelectSession: (id) => navigateTo(id),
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
          <NativeWorkspace userId={person?.id || ''} sessionId={activeId || ''} />
          <header className="chat-head">
            <div className="chat-head-left">
              <div className="head-nav">
                {/* 顶栏左段与服务端网页版同序：左栏开关、后退、前进、新建对话；与右段各自贴边，标题居中。 */}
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
                <button type="button" className="icon-button" data-tip="后退" aria-label="后退" disabled={historyIndex <= 0} onClick={() => historyStep(-1)}>
                  <Icon name="back" />
                </button>
                <button type="button" className="icon-button" data-tip="前进" aria-label="前进" disabled={historyIndex >= historyRef.current.length - 1} onClick={() => historyStep(1)}>
                  <Icon name="forward" />
                </button>
                <button type="button" className="icon-button" data-tip="新对话" aria-label="新对话" onClick={newChat}>
                  <Icon name="compose" />
                </button>
              </div>
            </div>

            <div className="chat-title">
              <div className="chat-title-row">
                <span className="chat-title-dot" aria-hidden="true" />
                <h1 title={projectPage ? projectPage.name : `共享会话 · ${server ? safeHost(server.serverUrl) : 'EAB'} · 所有端同步`}>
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
                  onClick={() => setHeaderMenuOpen((open) => !open)}
                >
                  <Icon name="more" />
                </button>
                {headerMenuOpen && (
                  <div className="head-menu" role="menu">
                    <div className="head-menu-note head-menu-device" title={deviceName || '本机'}>执行设备 · {deviceName || '本机'}</div>
                    <button type="button" role="menuitem" onClick={copySessionLink} disabled={!activeSession || Boolean(projectPage)}>
                      <Icon name="copy" />复制会话链接
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); if (activeSession) void handleExportSession(activeSession.id) }} disabled={!activeSession || Boolean(projectPage)}>
                      <Icon name="download" />导出 Markdown
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); setRailOpen(true) }} disabled={Boolean(projectPage)}>
                      <Icon name="layers" />打开工作台
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); setTheme((value) => value === 'light' ? 'dark' : 'light') }}>
                      <Icon name={theme === 'light' ? 'moon' : 'sun'} />{theme === 'light' ? '切换深色模式' : '切换浅色模式'}
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); openExternal('/admin') }}>
                      <Icon name="grid" />管理后台
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setHeaderMenuOpen(false); openSettingsPanel() }}>
                      <Icon name="gear" />设置
                    </button>
                  </div>
                )}
              </div>
              <div className="head-menu-wrap" ref={shareMenuRef}>
                <button
                  type="button"
                  className="icon-button"
                  data-tip="分享会话"
                  aria-label="分享会话"
                  aria-haspopup="menu"
                  aria-expanded={shareMenuOpen}
                  disabled={!activeSession || Boolean(projectPage)}
                  onClick={toggleShareMenu}
                >
                  <Icon name="share" />
                </button>
                {shareMenuOpen && (
                  <div className="head-menu head-share-menu" role="menu">
                    <div className="head-menu-note">
                      {shareInfo?.shared ? `公开链接 · ${shareExpiryText(shareInfo)}` : '公开链接对方无需登录即可查看'}
                    </div>
                    <button type="button" role="menuitem" onClick={copySessionLink} disabled={!activeSession}>
                      <Icon name="copy" />复制会话链接
                    </button>
                    {shareInfo?.shared ? (
                      <>
                        <button type="button" role="menuitem" onClick={() => void copyPublicShare()} disabled={shareBusy}>
                          <Icon name="share" />复制分享链接
                        </button>
                        <button type="button" role="menuitem" className="is-danger" onClick={() => void stopPublicShare()} disabled={shareBusy}>
                          <Icon name="trash" />{shareBusy ? '正在停止…' : '停止分享'}
                        </button>
                      </>
                    ) : (
                      <button type="button" role="menuitem" onClick={() => void createPublicShare()} disabled={shareBusy || !activeSession}>
                        <Icon name="share" />{shareBusy ? '正在创建…' : '创建分享链接（7 天）'}
                      </button>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                className={`head-toggle${railOpen ? ' is-active' : ''}`}
                data-tip={projectPage ? '项目主页不显示摘要栏' : railOpen ? '关闭摘要与任务栏' : '打开摘要与任务栏'}
                aria-label={railOpen ? '关闭摘要与任务栏' : '打开摘要与任务栏'}
                aria-pressed={railOpen}
                disabled={Boolean(projectPage)}
                onClick={() => setRailOpen((open) => !open)}
              >
                <Icon name="sliders" />
              </button>
              <button
                type="button"
                className="head-toggle head-newtab"
                data-tip="新建标签页 Ctrl+Shift+B"
                aria-label="新建标签页"
                aria-keyshortcuts="Control+Shift+B"
                disabled={Boolean(projectPage)}
                onClick={openNewTabPage}
              >
                <Icon name="plus" />
              </button>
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
                          last={index === messages.length - 1}
                          answering={answering && index === messages.length - 1}
                          liveStatus={index === messages.length - 1 && answering ? (remoteRun ? '另一端正在回答…' : statusText || '正在生成回答…') : ''}
                          canAnswer={index === messages.length - 1 && !answering && Boolean(message.meta?.clarify)}
                          client={clientRef.current!}
                          onAnswer={(text) => void deliver(text, [])}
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
                <div className="composer">
                  <textarea
                    ref={composerRef}
                    rows={1}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={handleComposerKeyDown}
                    placeholder="输入消息，Enter 发送，Shift + Enter 换行"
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
                      <div className="model-pop-wrap composer-setting attach-setting" ref={attachMenuRef}>
                        <button
                          ref={attachButtonRef}
                          type="button"
                          className={`tool-button${voiceActive ? ' is-live' : ''}`}
                          aria-haspopup="menu"
                          aria-expanded={attachMenuOpen}
                          aria-label="添加内容"
                          title={voiceActive ? '语音输入中' : '添加文件、图片或语音输入'}
                          onClick={() => {
                            setModelMenuOpen(false)
                            setThinkingMenuOpen(false)
                            setRuntimeMenuOpen(false)
                            setApprovalMenuOpen(false)
                            setProjectMenuOpen(false)
                            setAttachMenuOpen((open) => !open)
                          }}
                        >
                          {voiceActive ? <span className="voice-icon"><i /></span> : <Icon name="plus" />}
                        </button>
                        {attachMenuOpen && (
                          <div className="model-pop composer-setting-pop attach-pop" role="menu" aria-label="添加内容">
                            <button type="button" role="menuitem" onClick={() => { setAttachMenuOpen(false); fileInputRef.current?.click() }}>
                              <span className="composer-setting-title"><Icon name="attach" />文件与图片</span>
                              <span>最多 5 个，单个 20MB</span>
                            </button>
                            <button type="button" role="menuitem" className={voiceActive ? 'is-active' : ''} onClick={() => { setAttachMenuOpen(false); toggleVoice() }}>
                              <span className="composer-setting-title"><Icon name="mic" />{voiceActive ? '停止语音输入' : '语音输入'}</span>
                              <span>{voiceActive ? '再次点击结束本次听写' : '说出的内容会直接进输入框'}</span>
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="model-pop-wrap composer-setting" ref={runtimeMenuRef}>
                        <button
                          ref={runtimeChipRef}
                          type="button"
                          className={`model-chip composer-chip is-${currentRuntimeTarget}${settingsSaving ? ' is-busy' : ''}`}
                          aria-haspopup="menu"
                          aria-expanded={runtimeMenuOpen}
                          aria-label={`执行位置：${RUNTIME_META[currentRuntimeTarget].label}`}
                          title={`执行位置：${RUNTIME_META[currentRuntimeTarget].label} · ${RUNTIME_META[currentRuntimeTarget].desc}`}
                          disabled={settingsSaving}
                          onClick={() => {
                            setModelMenuOpen(false)
                            setThinkingMenuOpen(false)
                            setApprovalMenuOpen(false)
                            setRuntimeMenuOpen((open) => !open)
                          }}
                        >
                          <Icon name={RUNTIME_META[currentRuntimeTarget].icon} />
                          <span>{RUNTIME_META[currentRuntimeTarget].label}</span>
                          <Icon name="chevron" />
                        </button>
                        {runtimeMenuOpen && (
                          <div className="model-pop composer-setting-pop" role="menu" aria-label="执行位置">
                            <div className="model-pop-head">这条会话在哪执行</div>
                            {(['chat', 'local', 'cloud'] as RuntimeTarget[]).map((target) => {
                              const meta = RUNTIME_META[target]
                              const disabled = target === 'local' && !deviceId
                              return (
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={target === currentRuntimeTarget}
                                  key={target}
                                  disabled={disabled}
                                  className={target === currentRuntimeTarget ? 'is-active' : ''}
                                  onClick={() => void handleSelectRuntime(target)}
                                >
                                  <span className="composer-setting-title"><Icon name={meta.icon} />{meta.label}{disabled ? ' · 未连接' : ''}</span>
                                  <span>{target === 'local' && deviceName ? `${meta.desc}（${deviceName}）` : meta.desc}</span>
                                </button>
                              )
                            })}
                            <div className="composer-setting-note">切换后从下一条消息起生效，会话列表会同步归到对应分组。</div>
                          </div>
                        )}
                      </div>
                      {projectPickerAvailable && (
                        <div className="model-pop-wrap composer-setting project-setting" ref={projectMenuRef}>
                          <button
                            ref={projectChipRef}
                            type="button"
                            className={`model-chip composer-chip project-chip${activeProjectId ? ' has-project' : ''}${settingsSaving ? ' is-busy' : ''}`}
                            aria-haspopup="menu"
                            aria-expanded={projectMenuOpen}
                            aria-label={`项目：${projectChipLabel}`}
                            title={activeProjectName ? `项目：${activeProjectName}` : '选择这条会话使用的项目'}
                            disabled={settingsSaving}
                            onClick={() => {
                              setModelMenuOpen(false)
                              setThinkingMenuOpen(false)
                              setRuntimeMenuOpen(false)
                              setApprovalMenuOpen(false)
                              setProjectMenuOpen((open) => !open)
                            }}
                          >
                            <Icon name={currentRuntimeTarget === 'cloud' ? 'cloud' : 'folder'} />
                            <span>{projectChipLabel}</span>
                            <Icon name="chevron" />
                          </button>
                          {projectMenuOpen && (
                            <div className="model-pop composer-setting-pop project-pop" role="menu" aria-label="项目">
                              <div className="model-pop-head">这条会话使用哪个项目</div>
                              <div className="project-list">
                                {projectsLoading && <div className="project-empty">正在读取项目…</div>}
                                {!projectsLoading && projectLoadError && (
                                  <div className="project-empty is-error">
                                    <span>{projectLoadError}</span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const client = clientRef.current
                                        if (client) void loadProjects(client, currentRuntimeTarget)
                                      }}
                                    >
                                      重试
                                    </button>
                                  </div>
                                )}
                                {!projectsLoading && !projectLoadError && projects.length === 0 && (
                                  <div className="project-empty">
                                    {currentRuntimeTarget === 'cloud' ? '个人云空间里还没有项目' : '这台电脑上还没有登记项目'}
                                  </div>
                                )}
                                {!projectsLoading && !projectLoadError && projects.map((project) => {
                                  const checked = project.id === activeProjectId
                                  return (
                                    <button
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={checked}
                                      key={project.id}
                                      className={`project-item${checked ? ' is-active' : ''}`}
                                      onClick={() => void handleSelectProject(project)}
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
                                  role="menuitem"
                                  className="project-item project-create"
                                  disabled={currentRuntimeTarget === 'local' && !deviceId}
                                  title={currentRuntimeTarget === 'local' && !deviceId ? '没有读到本机设备标识，暂时不能登记本地项目' : undefined}
                                  onClick={openProjectCreator}
                                >
                                  <span className="project-item-main">
                                    <Icon name="plus" />
                                    <span className="project-item-name">{currentRuntimeTarget === 'cloud' ? '在云空间创建项目' : '创建新项目'}</span>
                                  </span>
                                  <span className="project-item-sub">
                                    {currentRuntimeTarget === 'cloud' ? '在个人云空间建目录，云电脑直接执行' : '选择这台电脑上的文件夹作为项目目录'}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={!activeProjectId && activeSpaceKind === 'cloud'}
                                  className={`project-item project-none${!activeProjectId && activeSpaceKind === 'cloud' ? ' is-active' : ''}`}
                                  onClick={() => void handleSelectProject(null)}
                                >
                                    <span className="project-item-main">
                                      <Icon name={currentRuntimeTarget === 'cloud' ? 'cloud' : 'folder'} />
                                      <span className="project-item-name">{currentRuntimeTarget === 'cloud' ? '个人云空间' : '不使用项目'}</span>
                                      <Icon name="check" />
                                    </span>
                                    <span className="project-item-sub">
                                      {currentRuntimeTarget === 'cloud' ? '只聊这件事，不落到具体项目目录' : '文件仍跟对话走，不绑定项目目录'}
                                    </span>
                                  </button>
                              </div>
                              {activeProject && (
                                <div className="project-manage" role="group" aria-label="管理当前项目">
                                  {activeProject.origin === 'local' && (
                                    <button
                                      type="button"
                                      className="project-manage-action"
                                      title={activeProject.rootPath ? `在资源管理器打开 ${activeProject.rootPath}` : '这个项目没有记录本机目录'}
                                      disabled={!activeProject.rootPath && !activeProject.projectPath}
                                      onClick={() => void openActiveProjectFolder()}
                                    >
                                      <Icon name="folder" />
                                      打开文件夹
                                    </button>
                                  )}
                                  <button type="button" className="project-manage-action" onClick={openActiveProjectRename}>
                                    <Icon name="rename" />
                                    重命名
                                  </button>
                                  <button
                                    type="button"
                                    className="project-manage-action is-danger"
                                    onClick={requestRemoveActiveProject}
                                  >
                                    <Icon name="trash" />
                                    {activeProject.origin === 'cloud' ? '删除项目' : '移除项目'}
                                  </button>
                                </div>
                              )}
                              <div className="composer-setting-note">
                                {currentRuntimeTarget === 'cloud'
                                  ? '这里只列个人云空间里的项目；本地项目仍在那台电脑上使用。'
                                  : '这里只列这台电脑登记过的项目；离线项目不能选中执行。'}
                              </div>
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
                            setApprovalMenuOpen((open) => !open)
                          }}
                        >
                          <Icon name={TERMINAL_APPROVAL_META[currentApprovalMode].icon} />
                          <span>{TERMINAL_APPROVAL_META[currentApprovalMode].label}</span>
                          <Icon name="chevron" />
                        </button>
                        {approvalMenuOpen && (
                          <div className="model-pop composer-setting-pop approval-pop" role="menu" aria-label="操作授权">
                            <div className="model-pop-head">本机操作的授权方式</div>
                            {((currentApprovalMode === 'always' ? ['smart', 'allow', 'always'] : ['smart', 'allow']) as TerminalApprovalMode[]).map((mode) => {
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
                                  <span className="composer-setting-title"><Icon name={meta.icon} />{meta.label}</span>
                                  <span>{meta.desc}</span>
                                </button>
                              )
                            })}
                            <div className="composer-setting-note">「完全访问」只对这条会话生效，并同步登记本机电脑授权；公司策略与审计记录仍然生效。</div>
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
                            setModelMenuOpen((open) => !open)
                          }}
                        >
                          <span className="model-dot" />
                          {activeModel?.name || '自动'}
                          <Icon name="chevron" />
                        </button>
                        {modelMenuOpen && (
                          <div className="model-pop" role="menu">
                            <div className="model-pop-head">本轮模型</div>
                            <button type="button" role="menuitem" className={!activeModelId ? 'is-active' : ''} onClick={() => void handleSelectModel('')}>
                              <strong>自动选择模型</strong>
                              <span>按任务类型与实测速度自动路由</span>
                            </button>
                            {models.map((model) => (
                              <button type="button" role="menuitem" key={model.id} className={model.id === activeModelId ? 'is-active' : ''} onClick={() => void handleSelectModel(model.id)}>
                                <strong>{model.name}</strong>
                                <span>{model.desc || model.providerName || '聊天模型'}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      {thinkingOptions.length > 0 && (
                        <div className="think-pop-wrap" ref={thinkingMenuRef}>
                          <button
                            type="button"
                            className="model-chip think-chip"
                            aria-haspopup="menu"
                            aria-expanded={thinkingMenuOpen}
                            title="本轮思考深度"
                            onClick={() => {
                              setModelMenuOpen(false)
                              setRuntimeMenuOpen(false)
                              setApprovalMenuOpen(false)
                              setThinkingMenuOpen((open) => !open)
                            }}
                          >
                            <Icon name="layers" />
                            {activeThinkingOption?.label || activeReasoningEffort}
                            <Icon name="chevron" />
                          </button>
                          {thinkingMenuOpen && (
                            <div className="model-pop think-pop" role="menu" aria-label="思考档位">
                              <div className="model-pop-head">本轮思考深度</div>
                              {thinkingOptions.map((option) => (
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={option.id === activeReasoningEffort}
                                  key={option.id}
                                  className={option.id === activeReasoningEffort ? 'is-active' : ''}
                                  onClick={() => void handleSelectThinking(option.id)}
                                >
                                  <strong>{option.label || option.id}</strong>
                                  <span>{option.hint || '模型声明的思考档位'}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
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
                  onClose={() => setRailOpen(false)}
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
                  onOpenUrl={(url) => { void bridgeRef.current?.open?.(url)?.catch(() => null) }}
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
        </main>
      </div>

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
        onOpenAdmin={() => { setSettingsOpen(false); openExternal('/admin') }}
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
      />

      {statusText && !answering && (
        <div className="app-toast" role="status" aria-live="polite">{statusText}</div>
      )}

      {previewImage && (
        <div className="image-viewer-layer" role="dialog" aria-modal="true" aria-label={`查看图片：${previewImage.name}`} onClick={closeImagePreview} onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}>
          <div className="image-viewer-card" onClick={(event) => event.stopPropagation()}>
            <header className="image-viewer-head">
              <div>
                <strong>{previewImage.name}</strong>
                <small>来自共享云空间，所有端都能打开</small>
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
              <span>保存在个人云空间，网页、手机和桌面共用同一份文件。</span>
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
                <small>更新包来自当前登录的 EAB 服务器，安装前会校验 SHA256。</small>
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
          <div className="titlebar-drag">
            <span className="titlebar-brand">EAB</span>
            <span className="titlebar-sep" />
            <span className="titlebar-title">企业智能体基座</span>
          </div>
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

interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  start: () => void
  stop: () => void
  abort: () => void
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: (() => void) | null
  onend: (() => void) | null
}
interface SpeechRecognitionEventLike {
  resultIndex: number
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>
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


