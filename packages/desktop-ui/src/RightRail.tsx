import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { ChatMessage, ChatToolCall, EabClient, MemoryItemView, MySkill, WorkTaskArtifact, WorkTaskDetail, WorkTaskFileEntry, WorkTaskFilesResult, WorkTaskSessionSummary, WorkspaceFileEntry } from './api'
import type { AgentRun } from './agentTeam'
import { AgentTeamPane } from './AgentTeamPane'
import { ApprovalsPage } from './ApprovalsPage'
import { CloudPage } from './CloudPage'
import { ConfirmLayer } from './ConfirmLayer'
import { Icon } from './Icons'
import { normalizeAddress } from './NativeTabs'
import { RailNativePane, type RailNativeTabInfo } from './RailNativePane'
import { desktopBridge } from './desktop'
import { SUMMARY_THUMB_EXTS, fileExtOf, visibleSummaryFiles } from './summaryFiles'
import { tablistKeyDown } from './tablist'
import { TaskDetailPane } from './TaskWorkspace'


/** xterm 只在用户点开终端时加载，避免给普通对话首屏背 300KB。 */
const TerminalPane = lazy(() => import('./TerminalPane').then((module) => ({ default: module.TerminalPane })))

interface RightRailProps {
  open: boolean
  messages: ChatMessage[]
  streaming: boolean
  selectedId: string
  onSelectMessage: (id: string) => void
  onClose: () => void
  client: EabClient | null
  selfId: string
  sessionId: string
  taskSummary?: WorkTaskSessionSummary | null
  taskDetail?: WorkTaskDetail | null
  taskLoading?: boolean
  taskError?: string
  taskBusy?: boolean
  taskOpenSignal?: number
  /** 顶栏「新建标签页」按钮（Ctrl+Shift+B）推下来的信号：直接落到新标签页。 */
  newTabSignal?: number
  /** 顶栏「新建标签页」把右栏顶开时指定的落地视图：右栏是按需挂载的，初始视图得由打开方给。 */
  initialView?: string
  onTaskRefresh?: () => void
  onTaskPause?: () => void
  onTaskResume?: () => void
  onTaskCancel?: () => void
  loadTaskFiles: (taskId: string) => Promise<WorkTaskFilesResult>
  onTaskOpenWorkspace: (projectId: string) => void
  onTaskOpenFile: (file: WorkTaskFileEntry, projectId: string) => void
  onTaskOpenChange?: (path: string, projectId: string) => void
  onTaskOpenArtifact?: (artifact: WorkTaskArtifact, projectId: string) => void
  onTaskDownloadArtifact?: (artifact: WorkTaskArtifact) => void
  taskArtifactBusyId?: string
  taskMissingPaths?: Record<string, boolean>
  canOpenTaskFiles?: boolean
  canOpenChangeFiles?: boolean
  onOpenChangeFile?: (path: string) => void
  agentRuns?: AgentRun[]
  agentTeamSignal?: number
  /** 侧栏「更多」里的云空间 / 审批入口：直接落到右栏对应面板（网页版 openCloudSpacePane / openPermissionPane）。 */
  paneRequest?: { kind: string; seq: number } | null
  parentName?: string
  /** 新标签页入口：打开当前项目的本机目录（文件工作区标签）。 */
  onOpenWorkspace?: () => void
  /** 新标签页入口：同上，但落进文件工作区就停在新建立的那一行。 */
  onNewFile?: () => void
  /** 还没有项目时，新标签页的文件入口先让用户定项目（输入框那枚项目 chip 的菜单）。 */
  onPickProject?: () => void
  /** 新标签页入口：按网址新建一条网页标签。 */
  onOpenUrl?: (url: string) => void
  /** 把当前视图种类报给主区：顶栏据此决定「对话摘要」独立入口是否露出（对齐网页版 syncChatHeadLayout）。 */
  onTabKind?: (kind: string) => void
  /** 顶栏「对话摘要」按钮推下来的信号：右栏回到摘要。 */
  summarySignal?: number
  /** 辅助面板（除摘要外的标签）还剩几枚：为 0 时右栏按用户偏好决定是否收起，对齐网页版 hasAuxContent。 */
  onAuxCountChange?: (count: number) => void
  /** 浏览器页签数量：顶栏「新建标签页」在有页签时改叫「打开标签页」，和网页版同一口径。 */
  onNativeTabCountChange?: (count: number) => void
}

type Tab = 'summary' | 'team' | 'plan' | 'process' | 'task' | 'changes' | 'cloud' | 'perm' | 'terminal' | 'newtab'
/** 右栏正在显示谁：业务视图、一条原生网页/文件标签（`native:<pageId>`）、一枚空白标签页（`blank:<id>`），
 *  或终端 / 云空间的某一枚实例页签（`terminal:<id>` / `cloud:<id>`）。
 *  空白标签页、终端、云空间都能同时开多枚，每枚各自独立。 */
type RailView = Tab | `native:${string}` | `blank:${string}` | `terminal:${string}` | `cloud:${string}`
function isNativeView(view: RailView): view is `native:${string}` {
  return view.startsWith('native:')
}
function isBlankView(view: RailView): view is `blank:${string}` {
  return view.startsWith('blank:')
}
function isTerminalView(view: RailView): view is `terminal:${string}` {
  return view.startsWith('terminal:')
}
function isCloudView(view: RailView): view is `cloud:${string}` {
  return view.startsWith('cloud:')
}
function terminalKeyOf(id: string): RailView {
  return `terminal:${id}`
}
function cloudKeyOf(id: string): RailView {
  return `cloud:${id}`
}
/**
 * 头部 ≡ 面板里的分组：豆包点开图标后是"灰色分组标题 + 组内条目"，不是一串平铺菜单，
 * 这里把右栏的业务视图按对话 / 任务 / 工作台三类分开。
 */
type RailViewGroup = 'chat' | 'task' | 'desk'
const RAIL_VIEW_GROUPS: Array<{ key: RailViewGroup; label: string }> = [
  { key: 'chat', label: '对话' },
  { key: 'task', label: '任务' },
  { key: 'desk', label: '工作台' },
]
/** 业务视图在标签条上用的图标，口径跟服务端 workbenchTabIcon 一致。 */
const RAIL_TAB_ICON: Record<string, string> = {
  summary: 'chat',
  team: 'grid',
  task: 'check',
  plan: 'list',
  changes: 'edit',
  cloud: 'cloud',
  perm: 'shield',
  terminal: 'terminal',

  process: 'clock',
  newtab: 'monitor',
}

/** 标签条上的一枚标签。服务端视图用 key=Tab，原生网页/文件标签用 key=`native:<pageId>`。 */
interface RailTabItem {
  key: string
  label: string
  icon?: string
  count?: number
  pageId?: string
}

/** 标签顺序按窗口记住，跟会话无关：换会话不该把用户拖出来的次序打乱。 */
const RAIL_TAB_ORDER_KEY = 'eab.desktop.rail-tab-order'

interface RailChangeEntry {
  key: string
  path: string
  name: string
  kind: string
  created: boolean
  operations: number
  added: number
  removed: number
  linesTotal: number
  bytes: number
  edits: number
  from: string
  to: string
  undoIds: string[]
  undoable: boolean
  undoHint: string
}

const RAIL_UNDO_KEY = 'eab.desktop.railUndoDone'
/** 文件类型徽标：网页版 summaryFileBadge 的 labelMap（chat.js@15766-15791）。 */
const SUMMARY_BADGE_LABEL: Record<string, string> = {
  md: 'M', markdown: 'M', txt: 'TXT', json: '{}', js: 'JS', mjs: 'JS', cjs: 'JS',
  ts: 'TS', tsx: 'TS', jsx: 'JS', html: 'H', css: 'C', csv: 'CSV',
  png: 'IMG', jpg: 'IMG', jpeg: 'IMG', webp: 'IMG', gif: 'GIF', svg: 'SVG',
  pdf: 'PDF', doc: 'DOC', docx: 'DOC', xls: 'XLS', xlsx: 'XLS', ppt: 'PPT', pptx: 'PPT',
  zip: 'ZIP', rar: 'ZIP', '7z': 'ZIP', mp4: 'VID', mov: 'VID', mp3: 'AUD', wav: 'AUD',
}
const SUMMARY_BADGE_TONE: Record<string, string> = {
  md: 'doc', txt: 'doc', doc: 'doc', docx: 'doc', pdf: 'pdf',
  xls: 'sheet', xlsx: 'sheet', csv: 'sheet', ppt: 'ppt', pptx: 'ppt',
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', svg: 'image',
  js: 'code', mjs: 'code', cjs: 'code', ts: 'code', tsx: 'code', jsx: 'code', json: 'code', html: 'code', css: 'code',
}
function fileBadgeOf(name: string): { label: string; tone: string } {
  const ext = fileExtOf(name)
  return {
    label: SUMMARY_BADGE_LABEL[ext] || (ext ? ext.slice(0, 3).toUpperCase() : '?'),
    tone: SUMMARY_BADGE_TONE[ext] || 'file',
  }
}
/** 右栏标签跟着会话走：网页版把「这条对话开着哪些标签」按会话存，切回来再恢复。 */
const RAIL_SESSION_KEY = 'eab.desktop.railSessionState'
/** 终端 / 云空间页签是按实例存的：几枚页签、各自 id 都要留住，切回对话时才接得上同一条壳。 */
type RailSessionState = {
  tab: RailView
  teamEnabled: boolean
  dismissed: Record<string, boolean>
  terminals?: string[]
  clouds?: string[]
}
/** 网页版右栏只有摘要/团队/任务详情/本轮改动/云空间/审批/文件/网页/终端这几类视图，其余历史键一律回落到摘要。 */
const RAIL_TAB_KEYS: Tab[] = ['summary', 'team', 'task', 'changes', 'cloud', 'perm', 'terminal', 'newtab']
/** 一枚空白标签页：地址框内容各自独立，关掉只影响自己。 */
type RailBlankTab = { id: string; url: string; error: string }
function blankKeyOf(id: string): RailView {
  return `blank:${id}`
}
function sanitizeRailTab(value: unknown): RailView {
  if (typeof value === 'string' && value.startsWith('native:')) return value as RailView
  if (typeof value === 'string' && value.startsWith('blank:')) return value as RailView
  if (typeof value === 'string' && (value.startsWith('terminal:') || value.startsWith('cloud:'))) return value as RailView
  return RAIL_TAB_KEYS.includes(value as Tab) ? (value as Tab) : 'summary'
}
/**
 * 空白标签页的地址输入历史：字段与网页端 readWebInputHistory 同形（value / url / ts），
 * 桌面端自己存一份，只用来出建议，不影响打开。
 */
const WEB_INPUT_HISTORY_KEY = 'eab.desktop.webInputHistory.v1'
const WEB_INPUT_HISTORY_MAX = 30
type WebInputHistoryEntry = { value: string; url: string; ts: number }
/** 建议去重口径照网页端：https://example.com/ 和 example.com 算同一条。 */
function normalizeWebInputKey(value: string) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '')
}
function readWebInputHistory(): WebInputHistoryEntry[] {
  try {
    const raw = localStorage.getItem(WEB_INPUT_HISTORY_KEY)
    if (!raw) return []
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list.filter((item) => item && typeof item.value === 'string' && item.value.trim())
  } catch {
    return []
  }
}
function rememberWebInput(rawValue: string, resolvedUrl = '') {
  const value = rawValue.trim()
  if (!value) return
  const key = normalizeWebInputKey(value)
  const list = readWebInputHistory().filter(
    (item) => normalizeWebInputKey(item.value) !== key && normalizeWebInputKey(item.url) !== key,
  )
  list.unshift({ value, url: resolvedUrl, ts: Date.now() })
  try {
    localStorage.setItem(WEB_INPUT_HISTORY_KEY, JSON.stringify(list.slice(0, WEB_INPUT_HISTORY_MAX)))
  } catch {
    // 存不下只影响建议，不影响打开。
  }
}
/** 网页端 browserAddressHost：建议里只露域名，不带协议与尾部斜杠。 */
function addressHost(value: string) {
  try {
    return new URL(value).host
  } catch {
    return value.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  }
}
/** 一条输入建议：查询本身（搜索 / 打开网址）、同名已开标签、历史输入。 */
type BlankSuggestion = { kind: 'search' | 'url' | 'history'; title: string; meta: string; value: string }
/** 摘要分组折叠状态按窗口存一份，右栏收起再展开被重挂载时不至于整片铺开。 */
const RAIL_SUMMARY_FOLDED_KEY = 'eab.desktop.railSummaryFolded'
function readSummaryFolded(): Record<string, boolean> {
  try {
    const stored = JSON.parse(localStorage.getItem(RAIL_SUMMARY_FOLDED_KEY) || '{}')
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  } catch {
    return {}
  }
}
/**
 * 云空间 / 审批 / 终端在网页版都是「打开才算内容」（cloudSpaceOpen / permOpen / terminalOpen），
 * 所以一条对话第一次打开时它们不该出现在标签条上，用户从 ≡ 或侧栏入口点开后才长出来。
 */
const RAIL_DEFAULT_DISMISSED: Record<string, boolean> = { cloud: true, perm: true, terminal: true }
function defaultDismissed(): Record<string, boolean> {
  return { ...RAIL_DEFAULT_DISMISSED }
}

function readRailSessionStates(): Record<string, RailSessionState> {
  try {
    const stored = JSON.parse(localStorage.getItem(RAIL_SESSION_KEY) || '{}')
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  } catch {
    return {}
  }
}
/** 还没落库的新对话（没有 sessionId）也留一格，免得新建即发消息前右栏状态全丢。 */
const RAIL_DRAFT_KEY = '__draft'
function railStateKey(sessionId: string) {
  return sessionId || RAIL_DRAFT_KEY
}
function writeRailSessionState(sessionId: string, next: RailSessionState) {
  try {
    const all = readRailSessionStates()
    all[railStateKey(sessionId)] = next
    localStorage.setItem(RAIL_SESSION_KEY, JSON.stringify(all))
  } catch {
    /* 存不下不影响本次会话的使用 */
  }
}

const RAIL_FILE_TOOLS = new Set([
  'workspace.write',
  'workspace.edit',
  'office.replace',
  'office.insert',
  'office.format',
  'office.comment',
  'workspace.rename',
  'workspace.delete',
  'project.write',
  'project.edit',
  'project.rename',
  'project.delete',
])
const RAIL_OFFICE_KINDS: Record<string, string> = {
  'office.replace': 'edit',
  'office.insert': 'insert',
  'office.format': 'format',
  'office.comment': 'comment',
}

export function RightRail(props: RightRailProps) {
  const initialSessionId = props.sessionId || ''
  const initialSessionState = readRailSessionStates()[railStateKey(initialSessionId)]
  /** 空白标签页的 id 序号：只用于区分同一秒内连开的多枚，不参与持久化。 */
  const blankSeqRef = useRef(0)
  function createBlankId() {
    blankSeqRef.current += 1
    return `b${Date.now().toString(36)}${blankSeqRef.current}`
  }
  /** 初始视图可能来自顶栏 ＋（props.initialView）或会话存档，两处都要落成一枚真的空白标签页。 */
  const initialViewRef = useRef<{ view: RailView; blanks: RailBlankTab[] } | null>(null)
  /** 由顶栏 ＋ 的初始视图顺带建出来的那枚空白标签页：随后到的同一个信号只聚焦它，不再叠一枚。 */
  const signalBlankIdRef = useRef('')
  /** 终端 / 云空间页签的 id 序号：同空白标签页，只用来区分同一毫秒连开的多枚。 */
  const instanceSeqRef = useRef(0)
  function createInstanceId(prefix: 't' | 'c') {
    instanceSeqRef.current += 1
    return `${prefix}${Date.now().toString(36)}${instanceSeqRef.current}`
  }
  /** 挂载时按会话存档把终端 / 云空间的实例页签一并还原。 */
  const initialInstancesRef = useRef<{ terminals: string[]; clouds: string[] } | null>(null)
  if (!initialViewRef.current) {
    const raw = sanitizeRailTab(props.initialView || initialSessionState?.tab)
    const storedTerminals = (initialSessionState?.terminals || []).filter((id): id is string => typeof id === 'string' && Boolean(id))
    const storedClouds = (initialSessionState?.clouds || []).filter((id): id is string => typeof id === 'string' && Boolean(id))
    let view: RailView = raw
    // 旧存档里终端 / 云空间是单例键：按新模型补成一枚实例页签，正文不至于打不开。
    if (raw === 'terminal') {
      const id = createInstanceId('t')
      storedTerminals.push(id)
      view = terminalKeyOf(id)
    } else if (raw === 'cloud') {
      const id = createInstanceId('c')
      storedClouds.push(id)
      view = cloudKeyOf(id)
    } else if (isTerminalView(raw)) {
      const id = raw.slice('terminal:'.length)
      if (!storedTerminals.includes(id)) storedTerminals.push(id)
    } else if (isCloudView(raw)) {
      const id = raw.slice('cloud:'.length)
      if (!storedClouds.includes(id)) storedClouds.push(id)
    }
    initialInstancesRef.current = { terminals: storedTerminals, clouds: storedClouds }
    if (isBlankView(raw)) {
      initialViewRef.current = { view: raw, blanks: [{ id: raw.slice('blank:'.length), url: '', error: '' }] }
    } else if (raw === 'newtab') {
      // 旧版本只存一枚 newtab：按新模型补成一枚空白标签页，不留在已废弃的视图键上。
      const id = createBlankId()
      signalBlankIdRef.current = id
      initialViewRef.current = { view: blankKeyOf(id), blanks: [{ id, url: '', error: '' }] }
    } else {
      initialViewRef.current = { view, blanks: [] }
    }
  }
  const [tab, setTab] = useState<RailView>(initialViewRef.current.view)
  const [blankTabs, setBlankTabs] = useState<RailBlankTab[]>(initialViewRef.current.blanks)
  /** 终端 / 云空间的实例页签：跟空白标签页同一个模型，一枚页签一份独立状态（终端各连一条 PTY）。 */
  const [terminalTabs, setTerminalTabs] = useState<string[]>(() => initialInstancesRef.current?.terminals || [])
  const [cloudTabs, setCloudTabs] = useState<string[]>(() => initialInstancesRef.current?.clouds || [])
  const [teamEnabled, setTeamEnabled] = useState(Boolean(initialSessionState?.teamEnabled))
  const [visited, setVisited] = useState<Record<string, boolean>>({ summary: true })
  /** 头部 ≡ 的视图菜单：面板态切换摘要/执行过程/审批这些业务视图。 */
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  /** 菜单顶部的分类筛选：全部 / 对话 / 任务 / 工作台，跟豆包命令面板那排胶囊同一个口径。 */
  const [viewFilter, setViewFilter] = useState<'all' | RailViewGroup>('all')
  /** roving tabindex 的落点：菜单里只有这一项 tabIndex=0，上下方向键在条目之间走。 */
  const [viewActiveKey, setViewActiveKey] = useState<string>('')
  const viewBtnRef = useRef<HTMLButtonElement | null>(null)
  /** 被用户 ✕ 掉的业务视图：从标签条移除，摘要不可关；再从 ≡ 菜单点开就回来。 */
  const [dismissed, setDismissed] = useState<Record<string, boolean>>(() => initialSessionState?.dismissed || defaultDismissed())
  const tabListRef = useRef<HTMLDivElement | null>(null)
  /** 用户拖出来的标签顺序（持久化）；没拖过的按默认口径跟在后面。 */
  const [order, setOrder] = useState<string[]>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(RAIL_TAB_ORDER_KEY) || '[]')
      return Array.isArray(stored) ? stored.filter((item) => typeof item === 'string') : []
    } catch {
      return []
    }
  })
  /** 主进程里的原生网页/文件标签：正文就在右栏（网页版 web-pane 同口径），这里既出标签也出正文。 */
  const [nativeTabs, setNativeTabs] = useState<RailNativeTabInfo[]>([])
  const [activeNativeId, setActiveNativeId] = useState('')
  const [dragKey, setDragKey] = useState('')
  const dragRef = useRef<{ key: string; startX: number; active: boolean } | null>(null)
  const [permTodo, setPermTodo] = useState(0)
  const [undoTarget, setUndoTarget] = useState<{ entry: RailChangeEntry; messageId: string } | null>(null)
  const [undoBusy, setUndoBusy] = useState(false)
  const [undoDone, setUndoDone] = useState<Record<string, { restored: number; failed: number }>>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(RAIL_UNDO_KEY) || '{}')
      return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
    } catch {
      return {}
    }
  })
  const [undoNotice, setUndoNotice] = useState('')
  const lastAgentCount = useRef(0)
  const headRef = useRef<HTMLElement | null>(null)
  /** 目录式摘要的每个分区都能单独收起，头部那颗 ≡ 一键全收 / 全展。 */
  const [folded, setFoldedState] = useState<Record<string, boolean>>(readSummaryFolded)
  /** 折起来的状态要跟着窗口留住：右栏收起再展开会重挂载，不存就会整片重新铺开。 */
  const setFolded = (update: Record<string, boolean> | ((current: Record<string, boolean>) => Record<string, boolean>)) => {
    setFoldedState((current) => {
      const next = typeof update === 'function' ? update(current) : update
      try {
        localStorage.setItem(RAIL_SUMMARY_FOLDED_KEY, JSON.stringify(next))
      } catch {
        // 存不下只影响下次挂载时的默认展开。
      }
      return next
    })
  }
  const [footNotice, setFootNotice] = useState('')
  /** 空白标签页地址框的建议：选中第几条、这次输入是否已被 Escape 收掉。 */
  const [suggestIndex, setSuggestIndex] = useState(0)
  const [suggestOff, setSuggestOff] = useState(false)
  const openTriggerRef = useRef<HTMLElement | null>(null)
  const hasTask = Boolean(props.taskSummary || props.taskDetail)
  /** 事件回调里读当前视图：桌面壳的标签创建不走 tab-open 事件，只在清单变化时出现。 */
  const tabRef = useRef<RailView>(tab)
  tabRef.current = tab
  /** 刚请求打开、但清单还没回的原生页：这时候别把它当成「页面没了」判死。 */
  const pendingNativeRef = useRef('')
  /** 上一次看到的浏览器活动页：只有它变了才说明刚提交网址打开了新页，才把正文从新标签页切过去。 */
  const lastActiveNativeRef = useRef('')
  /** 挂载后的第一次清单只用来登记基线，不拿它判断「刚打开新页」，否则一挂载就被顶到旧网页上。 */
  const nativeBaselineRef = useRef(false)
  /** 终端页签 → 当前 PTY id：关页签时按它把壳真正关掉。 */
  const terminalSessionRef = useRef<Record<string, string>>({})

  // 原生网页 / 文件标签列表：主进程是唯一真源，这里跟着事件重拉，清单和主区标签条保持一致。
  useEffect(() => {
    const api = desktopBridge()
    if (!api?.listTabs) return
    let cancelled = false
    const load = async () => {
      try {
        const payload = await api.listTabs?.(props.selfId || '', props.sessionId)
        if (cancelled || !payload || !Array.isArray(payload.tabs)) return
        setNativeTabs(payload.tabs.map((item) => ({
          pageId: item.pageId,
          title: item.title || '',
          url: item.url || '',
          fileProjectId: item.fileProjectId,
          canGoBack: Boolean(item.canGoBack),
          canGoForward: Boolean(item.canGoForward),
          loading: Boolean(item.loading),
        })))
        setActiveNativeId(String(payload.activePageId || ''))
        const ids = new Set(payload.tabs.map((item) => item.pageId))
        const current = tabRef.current
        if (typeof current === 'string' && current.startsWith('native:')) {
          const currentId = current.slice('native:'.length)
          if (ids.has(currentId)) {
            pendingNativeRef.current = ''
          } else if (currentId !== pendingNativeRef.current) {
            // 存着的原生页已经不在了（比如重启后主进程那边没这枚页面）：回落摘要，别停在空正文上。
            setTab('summary')
          }
        }
        // 停在新标签页入口时刚提交过网址：清单里出现新的活动页就把正文切过去（网页版打开网页即进正文）。
        // 只在活动页真的换了才切，否则每次重拉清单都会把「新建标签页」顶掉。
        const activeId = String(payload.activePageId || '')
        if (!nativeBaselineRef.current) {
          nativeBaselineRef.current = true
          lastActiveNativeRef.current = activeId
        } else if (activeId && activeId !== lastActiveNativeRef.current) {
          lastActiveNativeRef.current = activeId
          const current = tabRef.current
          if (isBlankView(current)) {
            // 网页版里空白标签页提交网址后就变成本页：这里把这枚空白标签页收掉，正文换成新页。
            const blankId = current.slice('blank:'.length)
            setBlankTabs((items) => items.filter((item) => item.id !== blankId))
            setTab(`native:${activeId}` as RailView)
          }
        }
      } catch {
        // 拿不到清单就先空着，下一条浏览器事件会再拉一次。
      }
    }
    void Promise.resolve(api.setBrowserSession?.(props.sessionId)).catch(() => null)
    void load()
    const disposers = [
      // 新开的网页/文件标签直接切过去：网页版打开网页就把右栏正文换过去，不留在摘要上。
      api.onTabOpen?.((state) => {
        void load()
        const pageId = String((state as { pageId?: string } | null)?.pageId || '')
        if (!pageId) return
        pendingNativeRef.current = pageId
        setActiveNativeId(pageId)
        setTab(`native:${pageId}` as RailView)
      }),
      api.onState?.(load),
      api.onClosed?.(load),
      api.onActivate?.(load),
      api.onCommand?.(load),
    ]
    return () => {
      cancelled = true
      for (const dispose of disposers) dispose?.()
    }
  }, [props.selfId, props.sessionId])

  // 打开右栏时把焦点放进标签条第一枚标签，关闭时还给打开它的那个按钮。
  useEffect(() => {
    if (!props.open) return
    const active = document.activeElement
    openTriggerRef.current = active instanceof HTMLElement && active !== document.body ? active : null
    const frame = window.requestAnimationFrame(() => {
      headRef.current?.querySelector<HTMLElement>('.rail-tab[aria-selected="true"] .rail-tab-main')?.focus()
    })
    return () => {
      window.cancelAnimationFrame(frame)
      const target = openTriggerRef.current
      openTriggerRef.current = null
      if (!target || !target.isConnected) return
      window.requestAnimationFrame(() => {
        if (target.isConnected) target.focus()
      })
    }
  }, [props.open])
  useEffect(() => {
    if (!footNotice) return
    const timer = window.setTimeout(() => setFootNotice(''), 4000)
    return () => window.clearTimeout(timer)
  }, [footNotice])
  const agentRuns = props.agentRuns || []
  useEffect(() => {
    if ((props.taskOpenSignal || 0) > 0) {
      setTab('task')
      // 通过「任务详情」进来的话，打开瞬间选中的还是上一轮页签，等切换落到任务详情再聚焦，
      // 否则焦点会停在摘要上，用户以为面板没接管键盘。
      window.setTimeout(() => headRef.current?.querySelector<HTMLElement>('.rail-view-toggle')?.focus(), 0)
    }
  }, [props.taskOpenSignal])
  useEffect(() => {
    if ((props.agentTeamSignal || 0) > 0) {
      setTeamEnabled(true)
      setTab('team')
    }
  }, [props.agentTeamSignal])
  /**
   * 侧栏「更多」打开的云空间 / 审批：网页版是开右栏面板，不是整页跳走。
   * 这里只切视图，不动用户的收起偏好——关掉这枚标签后按偏好还原。
   */
  useEffect(() => {
    const request = props.paneRequest
    if (!request || !request.seq) return
    const kind = sanitizeRailTab(request.kind)
    if (kind.startsWith('native:')) {
      // 主区开好的原生标签（文件工作区 / 网页）：正文在右栏，直接把视图切过去。
      pendingNativeRef.current = kind.slice('native:'.length)
      setActiveNativeId(kind.slice('native:'.length))
      setTab(kind)
      return
    }
    // 侧栏入口是「打开这个面板」：已经开着就聚焦最后一枚，没有才新建，不因为连点堆出一排同样的页签。
    if (kind === 'terminal') {
      setDismissed((prev) => (prev.terminal ? { ...prev, terminal: false } : prev))
      const open = terminalTabs[terminalTabs.length - 1]
      if (open) setTab(terminalKeyOf(open))
      else openTerminalTab()
      return
    }
    if (kind === 'cloud') {
      setDismissed((prev) => (prev.cloud ? { ...prev, cloud: false } : prev))
      const open = cloudTabs[cloudTabs.length - 1]
      if (open) setTab(cloudKeyOf(open))
      else openCloudTab()
      return
    }
    setDismissed((prev) => (prev[kind] ? { ...prev, [kind]: false } : prev))
    setTab(kind)
  }, [props.paneRequest])
  /** 落进某一枚空白标签页的地址框。 */
  function focusBlankInput(id: string) {
    window.setTimeout(() => {
      document.querySelector<HTMLInputElement>(`.rail-newtab[data-blank="${id}"] .newtab-search input`)?.focus()
    }, 0)
  }
  /** 新建一枚空白标签页并切过去：顶栏 ＋、标签条尾巴那枚 ＋、Ctrl+Shift+B 共用。
   *  网页版 ＋ 是「再开一枚」而不是复用当前那枚，所以这里每次都新建。 */
  function openNewTabPage() {
    const id = createBlankId()
    setBlankTabs((items) => [...items, { id, url: '', error: '' }])
    setTab(blankKeyOf(id))
    focusBlankInput(id)
  }
  useEffect(() => {
    if ((props.newTabSignal || 0) === 0) return
    // 右栏是被这次点击打开的：随后按会话还原页签会把 tab 拉回摘要，这里先登记打开意向。
    openIntentRef.current = 'newtab'
    // 顶栏按钮 / Ctrl+Shift+B 进来时直接可以输网址；初始视图顺带建出的那枚只聚焦，不再叠一枚。
    const current = tabRef.current
    if (isBlankView(current) && signalBlankIdRef.current === current.slice('blank:'.length)) {
      signalBlankIdRef.current = ''
      focusBlankInput(current.slice('blank:'.length))
    } else {
      openNewTabPage()
    }
    // openNewTabPage 只碰 setState 与一次聚焦，不需要进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.newTabSignal])
  useEffect(() => {
    if (agentRuns.length > 0) setTeamEnabled(true)
    if (agentRuns.length > 0 && lastAgentCount.current === 0) setTab('team')
    lastAgentCount.current = agentRuns.length
  }, [agentRuns.length])
  useEffect(() => {
    setVisited((current) => (current[tab] ? current : { ...current, [tab]: true }))
  }, [tab])
  /** 当前页签滚进可视区：页签多到要横向滚动时，新开的那枚不能被切掉半个（网页版切页也会把标签滚出来）。 */
  useEffect(() => {
    const bar = tabListRef.current
    if (!bar || tab === 'summary') return
    const active = bar.querySelector<HTMLElement>('.rail-tab.is-active')
    if (!active) return
    const left = active.offsetLeft
    const right = left + active.offsetWidth
    const viewLeft = bar.scrollLeft
    const viewRight = viewLeft + bar.clientWidth
    if (left < viewLeft + 8) bar.scrollTo({ left: Math.max(0, left - 8), behavior: 'smooth' })
    else if (right > viewRight - 8) bar.scrollTo({ left: right - bar.clientWidth + 8, behavior: 'smooth' })
  }, [blankTabs, tab])
  useEffect(() => {
    const client = props.client
    if (!client) return
    let live = true
    client.listPermissionRequests('todo')
      .then((result) => {
        if (live) setPermTodo((result.requests || []).length)
      })
      .catch(() => {
        /* 审批数读不到不影响其它页签 */
      })
    return () => {
      live = false
    }
  }, [props.client])
  useEffect(() => {
    if (!undoNotice) return
    const timer = window.setTimeout(() => setUndoNotice(''), 6000)
    return () => window.clearTimeout(timer)
  }, [undoNotice])
  // 标签跟对话走：本会话内的每次变更都写回，切会话时先存旧的再恢复新的（网页版同款口径）。
  const railSessionRef = useRef(initialSessionId)
  /** 顶栏「新建标签页」刚把右栏顶开时登记的打开意向：让随后的会话状态还原让一步。 */
  const openIntentRef = useRef('')
  /** 摘要信号的挂载基线：信号只表示「顶栏点了摘要」，挂载时不能把已打开的视图顶回摘要。 */
  const summarySignalRef = useRef(props.summarySignal || 0)
  useEffect(() => {
    writeRailSessionState(railSessionRef.current, { tab, teamEnabled, dismissed, terminals: terminalTabs, clouds: cloudTabs })
  }, [tab, teamEnabled, dismissed, terminalTabs, cloudTabs])
  useEffect(() => {
    const next = props.sessionId || ''
    const previous = railSessionRef.current
    if (previous === next) return
    writeRailSessionState(previous, { tab, teamEnabled, dismissed, terminals: terminalTabs, clouds: cloudTabs })
    railSessionRef.current = next
    // 这次切换是顶栏刚打开的右栏带来的：保留刚开的那一页，不按历史还原。
    if (openIntentRef.current) {
      openIntentRef.current = ''
      return
    }
    const restored = readRailSessionStates()[railStateKey(next)]
    // 草稿发出第一条消息后有了正式会话：这边没有存过的状态，就把当前视图带过去，别把刚开的网页/文件标签顶掉。
    if (!restored && !previous) {
      writeRailSessionState(next, { tab, teamEnabled, dismissed, terminals: terminalTabs, clouds: cloudTabs })
      return
    }
    const restoredTab = sanitizeRailTab(restored?.tab)
    const restoredTerminals = (restored?.terminals || []).filter((id): id is string => typeof id === 'string' && Boolean(id))
    const restoredClouds = (restored?.clouds || []).filter((id): id is string => typeof id === 'string' && Boolean(id))
    setTerminalTabs(restoredTerminals)
    setCloudTabs(restoredClouds)
    // 存档里的实例页签已经不在了（比如终端页签被别处关掉）：正文回落到摘要，别停在空壳上。
    if (isTerminalView(restoredTab) && !restoredTerminals.includes(restoredTab.slice('terminal:'.length))) setTab('summary')
    else if (isCloudView(restoredTab) && !restoredClouds.includes(restoredTab.slice('cloud:'.length))) setTab('summary')
    else setTab(restoredTab)
    setTeamEnabled(Boolean(restored?.teamEnabled))
    setDismissed(restored?.dismissed || defaultDismissed())
  }, [props.sessionId, tab, teamEnabled, dismissed, terminalTabs, cloudTabs])

  const { questions } = useMemo(() => summarise(props.messages), [props.messages])

  const plan = useMemo(() => [...props.messages].reverse().find((message) => message.meta?.plan)?.meta?.plan || null, [props.messages])
  const selected = props.messages.find((message) => message.id === props.selectedId) || null
  const tools = selected?.meta?.toolCalls || []
  const reasoning = selected?.meta?.reasoning || ''
  const changeEntries = useMemo(() => collectRailChanges(tools), [tools])
  const activeChangeCount = changeEntries.filter((entry) => !undoDone[undoKey(selected?.id || '', entry.key)]).length
  const hasPlan = Boolean(plan?.steps?.length)
  const hasChanges = changeEntries.length > 0

  /** 网页版摘要靠服务端汇总接口取记忆；桌面端先读个人有效记忆，作为「相关记忆」段的兜底来源。 */
  const [memories, setMemories] = useState<MemoryItemView[]>([])
  const [summaryMore, setSummaryMore] = useState<Record<string, boolean>>({})
  useEffect(() => {
    const client = props.client
    if (!client || tab !== 'summary') return
    let alive = true
    client.memories('active')
      .then((data) => { if (alive) setMemories(Array.isArray(data.memories) ? data.memories.slice(0, 5) : []) })
      .catch(() => { if (alive) setMemories([]) })
    return () => { alive = false }
  }, [props.client, props.sessionId, tab])

  /**
   * 网页版 `summaryRecallHitsFromMessages` 的同口径：按消息从新到旧读回答里的召回轨迹，
   * 按记忆 id 去重，有召回就只显示真正召回过的记忆，没有才退回个人有效记忆。
   */
  const recallHits = useMemo(() => {
    const seen = new Map<string, { id: string; content: string }>()
    for (const message of [...props.messages].reverse()) {
      const traces = message.meta?.longTermMemoryRecall
      if (!Array.isArray(traces)) continue
      for (const hit of traces) {
        const id = String(hit?.id || '')
        if (!id || seen.has(id)) continue
        const content = String(hit?.excerpt || '').trim()
        if (!content) continue
        seen.set(id, { id, content })
      }
    }
    return [...seen.values()]
  }, [props.messages])

  /** 技能：网页版取 `/api/my/skills` 里启用且可用的，最多 20 条。 */
  const [skills, setSkills] = useState<MySkill[]>([])
  /** 最近文件：网页版直接读云空间文件列表，按更新时间倒序，展示前几条。 */
  const [recentFiles, setRecentFiles] = useState<WorkspaceFileEntry[]>([])
  /** 图片文件的缩略图（blob → objectURL）；取不到的行按网页版整行撤掉，不留一个点进去是空的条目。 */
  const [fileThumbs, setFileThumbs] = useState<Record<string, string>>({})
  /** 已经确定取不到缩略图的文件 id，避免同一次会话里反复去要 preview。 */
  const [fileThumbFailed, setFileThumbFailed] = useState<Record<string, true>>({})
  /** 最近文件删除：网页版点行尾垃圾桶先过一层危险确认，再走 DELETE /api/workspace/files/:id。 */
  const [deleteFile, setDeleteFile] = useState<WorkspaceFileEntry | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  /** 摘要里删过一条就重新拉一次列表：和网页版 loadWorkspaceFiles + renderSessionSummary 一致。 */
  const [fileRefresh, setFileRefresh] = useState(0)
  useEffect(() => {
    const client = props.client
    if (!client || tab !== 'summary') return
    let alive = true
    client.listMySkills()
      .then((data) => {
        if (!alive) return
        setSkills((Array.isArray(data.skills) ? data.skills : []).filter((skill) => skill.enabled && skill.valid).slice(0, 20))
      })
      .catch(() => { if (alive) setSkills([]) })
    client.listWorkspaceFiles()
      .then((data) => {
        if (!alive) return
        const items = (Array.isArray(data.items) ? data.items : [])
          .filter((file) => file && file.exists !== false && file.name)
          .slice()
          .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime())
          .slice(0, 8)
        setRecentFiles(items)
      })
      .catch(() => { if (alive) setRecentFiles([]) })
    return () => { alive = false }
  }, [props.client, props.sessionId, tab, fileRefresh])

  // 缩略图按需取：图片后缀且拿到 id 才请求 preview。网页版是「加载成功才显示这行，取不到就撤行」，
  // 所以失败的记进 fileThumbFailed，渲染时直接过滤掉，不再退回类型徽标装成正常条目。
  useEffect(() => {
    const client = props.client
    if (!client || tab !== 'summary') return
    const pending = recentFiles.filter((file) => file.id && SUMMARY_THUMB_EXTS.has(fileExtOf(file.name)) && !fileThumbs[file.id] && !fileThumbFailed[file.id])
    if (!pending.length) return
    let alive = true
    const created: string[] = []
    void Promise.all(pending.map(async (file) => {
      try {
        const blob = await client.workspaceFileBlob(file.id, 'preview')
        if (!alive) return
        const url = URL.createObjectURL(blob.blob)
        created.push(url)
        setFileThumbs((current) => (current[file.id] ? current : { ...current, [file.id]: url }))
      } catch {
        if (!alive) return
        setFileThumbFailed((current) => (current[file.id] ? current : { ...current, [file.id]: true }))
      }
    }))
    return () => {
      alive = false
      for (const url of created) URL.revokeObjectURL(url)
    }
    // fileThumbs / fileThumbFailed 只作去重判断，不作为依赖，否则每次写回都会重跑一遍。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.client, tab, recentFiles])


  /** 对话资源：网页版取用户消息里已落到云空间的附件，按文件去重。 */
  const summaryResources = useMemo(() => {
    const seen = new Map<string, string>()
    for (const message of props.messages) {
      if (message.role !== 'user') continue
      for (const item of message.meta?.attachments || []) {
        const key = String(item.workspaceFileId || item.name || '')
        if (!key || seen.has(key)) continue
        if (['deleted', 'missing', 'forbidden', 'pending', 'unsaved'].includes(String(item.workspaceStatus || ''))) continue
        seen.set(key, item.name || key)
      }
    }
    return [...seen.entries()].map(([key, name]) => ({ key, name }))
  }, [props.messages])

  type SummaryRow = {
    key: string
    label: string
    icon: string
    onClick?: () => void
    disabled?: boolean
    memory?: boolean
    /** 技能行用首字母字标，文件行用后缀徽标，都不占图标位。 */
    letter?: string
    badge?: { label: string; tone: string }
    thumbUrl?: string
    onDelete?: () => void
  }
  type SummaryGroup = { key: string; title: string; rows: SummaryRow[]; note?: string; onMore?: () => void }
  const summaryGroups: SummaryGroup[] = []
  const memoryRows = recallHits.length
    ? recallHits.slice(0, 5).map((hit) => ({ key: hit.id, content: hit.content }))
    : memories
      .filter((memory) => String(memory.content || '').trim())
      .map((memory) => ({ key: memory.id, content: String(memory.content || '').trim().slice(0, 80) }))
  if (memoryRows.length) {
    summaryGroups.push({
      key: 'memories',
      title: '相关记忆',
      note: recallHits.length ? undefined : '当前对话未召回记忆，展示最近有效的个人记忆',
      rows: memoryRows.map((row) => ({ key: row.key, label: row.content, icon: 'book', memory: true })),
    })
  }
  if (changeEntries.length) {
    summaryGroups.push({
      key: 'artifacts',
      title: '对话产物',
      rows: changeEntries.map((entry) => ({
        key: entry.key,
        label: entry.name || entry.path || '未命名产物',
        icon: entry.created ? 'file' : 'edit',
        disabled: !props.canOpenChangeFiles || !entry.path,
        onClick: () => { if (entry.path) props.onOpenChangeFile?.(entry.path) },
      })),
      onMore: hasChanges ? () => setTab('changes') : undefined,
    })
  }
  if (summaryResources.length) {
    summaryGroups.push({
      key: 'resources',
      title: '对话资源',
      rows: summaryResources.map((item) => ({ key: item.key, label: item.name, icon: 'attach' })),
    })
  }
  if (props.taskSummary) {
    summaryGroups.push({
      key: 'task',
      title: '后台任务',
      rows: [{
        key: props.taskSummary.id || 'task',
        label: `${props.taskSummary.title || '这个会话的工作任务'} · ${planLabel(props.taskSummary.status)} ${props.taskSummary.stepDone}/${props.taskSummary.stepTotal} 步`,
        icon: 'clock',
        onClick: () => setTab('task'),
      }],
      onMore: () => setTab('task'),
    })
  }
  if (hasPlan && plan?.steps?.length) {
    summaryGroups.push({
      key: 'plan',
      title: '任务规划',
      rows: plan.steps.map((step, index) => ({ key: step.id || String(index), label: step.title || `第 ${index + 1} 步`, icon: step.status === 'done' ? 'check' : 'layers', onClick: () => setTab('plan') })),
      onMore: () => setTab('plan'),
    })
  }
  if (agentRuns.length) {
    summaryGroups.push({
      key: 'runs',
      title: 'Agent 团队',
      rows: agentRuns.slice(0, 6).map((run) => ({ key: run.childId || run.key || run.title || '', label: `${run.title || '子 Agent'} · ${run.status || ''}`, icon: 'user', onClick: () => setTab('team') })),
      onMore: () => setTab('team'),
    })
  }

  if (skills.length) {
    summaryGroups.push({
      key: 'skills',
      title: '技能',
      // 网页版技能行是名字首字母的方形字标（summary-row-skill），不用图标。
      rows: skills.map((skill) => ({
        key: skill.id,
        label: skill.name || skill.id,
        icon: 'book',
        letter: String(skill.name || skill.id || '技').slice(0, 1).toUpperCase(),
      })),
    })
  }
  // 图片行等缩略图到位才出现（网页版 is-thumb-pending）：没到就不列，取不到就永久不列。
  const visibleRecentFiles = useMemo(() => visibleSummaryFiles(recentFiles, fileThumbs), [recentFiles, fileThumbs])
  if (visibleRecentFiles.length) {
    summaryGroups.push({
      key: 'files',
      title: '最近文件',
      rows: visibleRecentFiles.map((file) => ({
        key: file.id,
        label: file.name || file.relPath,
        icon: 'file',
        badge: fileBadgeOf(file.name || file.relPath || ''),
        thumbUrl: fileThumbs[file.id],
        onClick: () => openCloudTab(),
        onDelete: file.id ? () => setDeleteFile(file) : undefined,
      })),
      onMore: () => openCloudTab(),
    })
  }

  useEffect(() => {
    if (!hasTask && tab === 'task') setTab('summary')
    else if (!hasPlan && tab === 'plan') setTab('summary')
    else if (!hasChanges && tab === 'changes') setTab('summary')
  }, [hasTask, hasPlan, hasChanges, tab])
  const tabs = useMemo(() => {
    const list: Array<{ key: Tab; label: string; count?: number; icon?: string; group: RailViewGroup }> = [
      { key: 'summary', label: '对话摘要', group: 'chat' },
    ]
    if (teamEnabled) list.push({ key: 'team', label: 'Agent 团队', count: agentRuns.length || undefined, group: 'task' })
    if (hasTask) list.push({ key: 'task', label: '任务详情', group: 'task' })
    if (hasChanges) list.push({ key: 'changes', label: '本轮改动', count: activeChangeCount || undefined, group: 'task' })
    if (props.client) list.push({ key: 'cloud', label: '云空间', icon: 'cloud', group: 'desk' })
    if (props.client && props.selfId) list.push({ key: 'perm', label: '审批', icon: 'shield', count: permTodo || undefined, group: 'desk' })
    // 服务端工作台顶层只有终端页签；网页和文件在桌面端走原生标签，不重复挂右栏。
    if (typeof window !== 'undefined' && window.eabDesktop?.terminalCreate) {
      list.push({ key: 'terminal', label: '终端', icon: 'terminal', group: 'desk' })
    }
    // D351：虚拟桌面是独立窗口，不占右栏页签；入口在「新标签页」和右键菜单里。
    return list
  }, [activeChangeCount, agentRuns.length, hasChanges, hasPlan, hasTask, permTodo, props.client, props.selfId, teamEnabled])
  /** 菜单里实际列出的条目：先过分类筛选，再按分组顺序铺开。 */
  const viewItems = useMemo(
    () => tabs.filter((item) => viewFilter === 'all' || item.group === viewFilter),
    [tabs, viewFilter],
  )
  /**
   * 标签条上实际显示的标签。分区口径照服务端 workbench：
   * 摘要 / Agent 团队 / 任务详情 / 任务计划 / 本轮改动 / 云空间 / 审批 / 网页(文件) / 终端 / 执行过程，
   * 每种视图占一枚标签，除摘要外都能 ✕ 关掉；关掉的从标签条消失，再从 ≡ 菜单或新标签页打开。
   */
  const railTabs = useMemo(() => {
    const head: RailTabItem[] = []
    const tail: RailTabItem[] = []
    // 云空间 / 终端是多实例：标签条上铺的是实例，不是那一枚菜单键，所以遇到这两种键先跳过去。
    const cloudItems: RailTabItem[] = cloudTabs.map((id, index) => ({
      key: cloudKeyOf(id),
      label: cloudTabs.length > 1 ? `云空间 ${index + 1}` : '云空间',
      icon: 'cloud',
    }))
    const terminalItems: RailTabItem[] = terminalTabs.map((id, index) => ({
      key: terminalKeyOf(id),
      label: terminalTabs.length > 1 ? `终端 ${index + 1}` : '终端',
      icon: 'terminal',
    }))
    for (const item of tabs) {
      if (item.key === 'summary') {
        head.push({ key: 'summary', label: '对话摘要', icon: 'chat' })
        continue
      }
      if (item.key === 'cloud') {
        head.push(...cloudItems)
        continue
      }
      if (item.key === 'terminal') {
        tail.push(...terminalItems)
        continue
      }
      if (dismissed[item.key]) continue
      head.push({ key: item.key, label: item.label, icon: item.icon || RAIL_TAB_ICON[item.key] || 'grid', count: item.count })
    }
    const natives: RailTabItem[] = nativeTabs.map((item) => ({
      key: `native:${item.pageId}`,
      label: item.title || item.url || (item.fileProjectId ? '文件工作区' : '网页'),
      icon: item.fileProjectId ? 'folder' : 'monitor',
      pageId: item.pageId,
    }))
    const list = [...head, ...natives, ...tail]
    // 空白标签页：网页版 browserTabs 里可以同时开多枚，按开启顺序排，恒在标签条最末。
    for (const blank of blankTabs) list.push({ key: blankKeyOf(blank.id), label: '新标签页', icon: 'monitor' })
    // 拖过的标签按用户顺序排前面，没拖过的按默认口径跟在后面，空白标签页恒在最末。
    if (order.length === 0) return list
    const blankKeys = new Set<string>(blankTabs.map((blank) => blankKeyOf(blank.id)))
    const ranked = list.filter((item) => !blankKeys.has(item.key))
    const blanks = list.filter((item) => blankKeys.has(item.key))
    const sorted = [...ranked].sort((left, right) => rankOf(left.key) - rankOf(right.key))
    return [...sorted, ...blanks]
  }, [blankTabs, cloudTabs, dismissed, nativeTabs, order, tabs, terminalTabs])
  /** 被 ✕ 关掉的视图数：只有真有关掉的，标签条右边才需要那枚「切换视图」入口。 */
  const hiddenViewCount = useMemo(
    () => tabs.filter((item) => item.key !== 'summary' && dismissed[item.key]).length,
    [tabs, dismissed],
  )
  /**
   * 视图本身不存在时（这条对话没有工作任务 / 没有改动）当前视图回落摘要，
   * 否则会停在一条没有内容的正文上（网页版 tabAvailable 同一条兜底）。
   * 用 tabs 而不是 railTabs 判断：视图存在但用户刚点开、dismissed 还没清掉的那一帧不能回落。
   */
  useEffect(() => {
    if (tab === 'summary') return
    if (isBlankView(tab)) {
      // 空白标签页被 ✕ 掉之后，正文落回还开着的那一枚；一枚都没了按关闭规则兜底（不弹摘要）。
      if (blankTabs.some((blank) => blankKeyOf(blank.id) === tab)) return
      fallbackAfterClose()
      return
    }
    if (isTerminalView(tab)) {
      if (terminalTabs.some((id) => terminalKeyOf(id) === tab)) return
      fallbackAfterClose({ instanceKey: tab })
      return
    }
    if (isCloudView(tab)) {
      if (cloudTabs.some((id) => cloudKeyOf(id) === tab)) return
      fallbackAfterClose({ instanceKey: tab })
      return
    }
    if (!isNativeView(tab)) {
      if (tabs.some((item) => item.key === tab)) return
      setTab('summary')
      return
    }
    // 原生标签被关掉或随对话切走时，正文不能停在一条不存在的页面上。
    const pageId = tab.slice('native:'.length)
    if (!nativeTabs.length) return
    if (nativeTabs.some((item) => item.pageId === pageId)) return
    setTab('summary')
  }, [blankTabs, cloudTabs, nativeTabs, tabs, tab, terminalTabs])
  /**
   * 摘要以外的标签（辅助面板）还剩几枚，报给主区；零枚时右栏按用户偏好收起，
   * 与网页版 hasAuxContent / summaryCollapsedPref 同一条规则。
   */
  useEffect(() => {
    // 空白标签页也算右栏里的内容：关掉审批这类面板后正文落回还开着的那枚空白页，
    // 这时如果按「辅助面板为零」把右栏收起，用户就会看到右栏连空白页一起消失。
    const aux = railTabs.filter((item) => item.key !== 'summary').length
    props.onAuxCountChange?.(aux)
  }, [props.onAuxCountChange, railTabs])
  useEffect(() => {
    props.onNativeTabCountChange?.(nativeTabs.length)
  }, [props.onNativeTabCountChange, nativeTabs.length])
  function rankOf(key: string) {
    const index = order.indexOf(key)
    return index < 0 ? order.length + defaultIndexOf(key) : index
  }
  function defaultIndexOf(key: string) {
    const index = nativeTabs.findIndex((item) => `native:${item.pageId}` === key)
    return index < 0 ? nativeTabs.length : index
  }
  /**
   * 关掉当前页签之后正文去哪儿：照网页端 removeBrowserTab 那一条规则——右栏里还有别的面板就切过去，
   * 一枚都不剩就直接收起右栏；不能把「对话摘要」当成兜底内容弹出来（用户没主动展开过它）。
   */
  function fallbackAfterClose(options?: { nativePageId?: string; blankId?: string; instanceKey?: string }) {
    const closing = options?.instanceKey || tab
    const open = tabs.filter((item) => item.key !== 'summary' && item.key !== closing && !dismissed[item.key])
    for (const key of ['team', 'task', 'changes', 'perm']) {
      if (open.some((item) => item.key === key)) {
        setTab(key as RailView)
        return
      }
    }
    // 云空间 / 终端现在是多实例：关掉一枚先落到同类的另一枚，没有再落到别的面板。
    const otherCloud = cloudTabs.filter((id) => cloudKeyOf(id) !== closing)
    if (otherCloud.length) {
      setTab(cloudKeyOf(otherCloud[otherCloud.length - 1]))
      return
    }
    const otherTerminal = terminalTabs.filter((id) => terminalKeyOf(id) !== closing)
    if (otherTerminal.length) {
      setTab(terminalKeyOf(otherTerminal[otherTerminal.length - 1]))
      return
    }
    const otherNative = nativeTabs.filter((item) => item.pageId && item.pageId !== (options?.nativePageId || ''))
    if (otherNative.length) {
      setTab(`native:${otherNative[otherNative.length - 1].pageId}` as RailView)
      return
    }
    const otherBlank = blankTabs.filter((item) => item.id !== (options?.blankId || ''))
    if (otherBlank.length) {
      setTab(blankKeyOf(otherBlank[otherBlank.length - 1].id))
      return
    }
    if (open.length) {
      setTab(open[0].key as RailView)
      return
    }
    props.onClose()
  }
  /** 关掉一枚标签：网页/文件标签交给桌面壳关，空白标签页只摘自己，业务视图记进 dismissed 让它从标签条消失。 */
  function closeRailTab(key: string) {
    if (key.startsWith('blank:')) {
      const blankId = key.slice('blank:'.length)
      const index = blankTabs.findIndex((item) => item.id === blankId)
      const rest = blankTabs.filter((item) => item.id !== blankId)
      if (tab === key) {
        const neighbour = rest[Math.min(index, rest.length - 1)]
        if (neighbour) setTab(blankKeyOf(neighbour.id))
        else fallbackAfterClose({ blankId })
      }
      setBlankTabs(rest)
      return
    }
    if (key.startsWith('native:')) {
      const pageId = key.slice('native:'.length)
      void window.eabDesktop?.close?.(pageId)
      setNativeTabs((current) => current.filter((item) => item.pageId !== pageId))
      if (activeNativeId === pageId) setActiveNativeId('')
      if (tab === key) fallbackAfterClose({ nativePageId: pageId })
      return
    }
    if (key.startsWith('terminal:')) {
      const id = key.slice('terminal:'.length)
      closeTerminalInstance(id)
      return
    }
    if (key.startsWith('cloud:')) {
      const id = key.slice('cloud:'.length)
      closeCloudInstance(id)
      return
    }
    // 摘要恒在，关不掉；关的若是当前视图，按同一条兜底规则走。
    if (key === 'summary') return
    setDismissed((current) => ({ ...current, [key]: true }))
    if (tab === key) fallbackAfterClose()
  }
  /** 关掉一枚终端页签：页签摘掉，同时把这条 PTY 真正关掉，不留孤儿壳。 */
  function closeTerminalInstance(id: string) {
    const instanceKey = terminalKeyOf(id)
    const termId = terminalSessionRef.current[id]
    delete terminalSessionRef.current[id]
    if (termId) void window.eabDesktop?.terminalClose?.(termId).catch(() => undefined)
    setTerminalTabs((current) => {
      const rest = current.filter((item) => item !== id)
      // 最后一枚终端关掉后，把「终端」记进 dismissed，标签条右上的切换视图入口才会露出来。
      if (rest.length === 0) setDismissed((prev) => (prev.terminal ? prev : { ...prev, terminal: true }))
      return rest
    })
    if (tab === instanceKey) fallbackAfterClose({ instanceKey })
  }
  /** 关掉一枚云空间页签：只摘自己，不动别的实例。 */
  function closeCloudInstance(id: string) {
    const instanceKey = cloudKeyOf(id)
    setCloudTabs((current) => {
      const rest = current.filter((item) => item !== id)
      if (rest.length === 0) setDismissed((prev) => (prev.cloud ? prev : { ...prev, cloud: true }))
      return rest
    })
    if (tab === instanceKey) fallbackAfterClose({ instanceKey })
  }
  /** 打开一枚新终端页签：每次都是一条新的壳，不再覆盖已有的那枚。 */
  function openTerminalTab() {
    if (!window.eabDesktop?.terminalCreate) return
    const id = createInstanceId('t')
    setTerminalTabs((current) => [...current, id])
    setDismissed((current) => (current.terminal ? { ...current, terminal: false } : current))
    setTab(terminalKeyOf(id))
    setViewMenuOpen(false)
  }
  /** 打开一枚新云空间页签：每枚页签各看各的目录。 */
  function openCloudTab() {
    if (!props.client) return
    const id = createInstanceId('c')
    setCloudTabs((current) => [...current, id])
    setDismissed((current) => (current.cloud ? { ...current, cloud: false } : current))
    setTab(cloudKeyOf(id))
    setViewMenuOpen(false)
  }
  // 任何方式切到某个业务视图（≡ 菜单、新标签页入口、壳层回调）都算重新打开它。
  useEffect(() => {
    // 终端 / 云空间的实例页签在主键上带实例 id，dismissed 记的是种类。
    const key = isTerminalView(tab) ? 'terminal' : isCloudView(tab) ? 'cloud' : tab
    setDismissed((current) => (current[key] ? { ...current, [key]: false } : current))
  }, [tab])
  // 终端 / 云空间的实例正文挂在 visited 上：不管从菜单、标签条还是会话还原进来，切到就先登记一次。
  useEffect(() => {
    if (!isTerminalView(tab) && !isCloudView(tab)) return
    setVisited((current) => (current[tab] ? current : { ...current, [tab]: true }))
  }, [tab])
  /** 打开某个业务视图：记成 visited 好让对应正文挂上，然后切过去。终端 / 云空间每次开一枚新实例。 */  function openRailTab(key: Tab) {
    if (key === 'terminal') {
      openTerminalTab()
      return
    }
    if (key === 'cloud') {
      openCloudTab()
      return
    }
    setVisited((current) => (current[key] ? current : { ...current, [key]: true }))
    setTab(key)
    setViewMenuOpen(false)
  }
  /** 原生网页/文件标签：正文也在右栏，点一下把这条提上来（主进程侧同时标成活动页）。 */
  async function activateNativeTab(pageId: string) {
    const api = desktopBridge()
    const result = api?.activateTab ? await api.activateTab(pageId).catch(() => null) : null
    if (result?.ok === false) return
    setActiveNativeId(pageId)
    setTab(`native:${pageId}` as RailView)
  }
  /** 页签多到装不下时标签条要能横向滚动：切到哪一枚就把它滚进可视范围，别让新开的页签藏在边界外。 */
  useEffect(() => {
    const strip = tabListRef.current
    if (!strip) return
    const active = strip.querySelector<HTMLElement>(`[data-tab-key="${tab}"]`)
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [tab, railTabs.length])
  function persistOrder(keys: string[]) {
    setOrder(keys)
    try {
      localStorage.setItem(RAIL_TAB_ORDER_KEY, JSON.stringify(keys))
    } catch {
      // 本机存储不可用时只保留本次窗口里的顺序。
    }
  }
  // 标签拖动排序：按下先只记起点，横向挪过 6px 才算真拖，避免点一下就被当成拖动。
  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (!drag) return
      if (!drag.active) {
        if (Math.abs(event.clientX - drag.startX) < 6) return
        drag.active = true
        setDragKey(drag.key)
      }
      const container = tabListRef.current
      if (!container) return
      const nodes = Array.from(container.querySelectorAll<HTMLElement>('.rail-tab'))
      const keys = nodes.map((node) => node.dataset.tabKey || '').filter(Boolean)
      const from = keys.indexOf(drag.key)
      if (from < 0) return
      // 指针落在某一枚标签的左半边就插到它前面，右半边插到它后面。
      let insertAt = keys.length
      for (let index = 0; index < nodes.length; index += 1) {
        const rect = nodes[index].getBoundingClientRect()
        if (event.clientX < rect.left + rect.width / 2) {
          insertAt = index
          break
        }
      }
      const without = keys.filter((key) => key !== drag.key)
      const index = insertAt > from ? insertAt - 1 : insertAt
      without.splice(Math.max(0, Math.min(index, without.length)), 0, drag.key)
      if (without.join('|') !== keys.join('|')) persistOrder(without)
    }
    const onUp = () => {
      if (dragRef.current?.active) setDragKey('')
      dragRef.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])
  async function copySummary() {
    const lines: string[] = []
    for (const group of summaryGroups) {
      lines.push(`## ${group.title}`)
      for (const row of group.rows) lines.push(`- ${row.label}`)
      lines.push('')
    }
    if (!lines.length) {
      lines.push(questions.length ? `${questions.length} 轮 · ${props.messages.length} 条消息` : '当前对话还没有内容')
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setFootNotice('摘要已复制')
    } catch {
      setFootNotice('复制失败，请手动选择文本')
    }
  }
  async function exportSummary() {
    const client = props.client
    if (!client || !props.sessionId) {
      setFootNotice('当前会话不可导出')
      return
    }
    try {
      const data = await client.exportSession(props.sessionId)
      const blob = new Blob([data.text], { type: data.contentType })
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = data.filename || `EAB-${props.sessionId}.md`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(href), 2000)
      setFootNotice('已导出 Markdown')
    } catch (error) {
      setFootNotice(`导出失败：${(error as Error)?.message || '请稍后重试'}`)
    }
  }
  async function confirmDeleteFile() {
    const target = deleteFile
    const client = props.client
    if (!target || !client || deleteBusy) return
    setDeleteBusy(true)
    try {
      const result = await client.deleteWorkspaceFile(target.id)
      void result
      setDeleteFile(null)
      setFootNotice(`已删除《${target.name}》`)
      setFileThumbs((current) => {
        const next = { ...current }
        if (next[target.id]) {
          URL.revokeObjectURL(next[target.id])
          delete next[target.id]
        }
        return next
      })
      setFileRefresh((value) => value + 1)
    } catch (error) {
      setDeleteFile(null)
      setFootNotice(error instanceof Error ? error.message : '删除失败，请重试')
    } finally {
      setDeleteBusy(false)
    }
  }
  async function applyUndo() {
    const target = undoTarget
    const client = props.client
    if (!target || !client || !props.sessionId || undoBusy) return
    setUndoBusy(true)
    const key = undoKey(target.messageId, target.entry.key)
    try {
      const result = await client.undoChatFiles(props.sessionId, target.entry.undoIds)
      setUndoDone((current) => {
        const next = { ...current, [key]: { restored: result.restored, failed: result.failed } }
        try {
          localStorage.setItem(RAIL_UNDO_KEY, JSON.stringify(next))
        } catch {
          // 本机存储不可用时只保留当前页面状态。
        }
        return next
      })
      setUndoNotice(result.failed > 0
        ? `已恢复 ${result.restored} 项，${result.failed} 项没撤成`
        : `已撤回「${target.entry.name || target.entry.path}」`)
      setUndoTarget(null)
    } catch (error) {
      setUndoNotice(`撤回失败：${(error as Error)?.message || '请稍后重试'}`)
    } finally {
      setUndoBusy(false)
    }
  }
  // 视图菜单点外面就收；Esc 仍归右栏整体收起，这里只处理点穿。
  useEffect(() => {
    if (!viewMenuOpen) return
    const onDown = (event: PointerEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest('.rail-view-menu') || target?.closest('.rail-head-actions')) return
      setViewMenuOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [viewMenuOpen])
  // 菜单打开或筛切换时重置 roving 落点：当前视图在列表里就停在它上面，否则落第一项。
  useEffect(() => {
    if (!viewMenuOpen) return
    const keys = viewItems.map((item) => item.key as string)
    setViewActiveKey((current) => {
      if (keys.includes(current)) return current
      if (!isBlankView(tab) && keys.includes(tab)) return tab
      return keys[0] || ''
    })
  }, [viewMenuOpen, tab, viewItems])
  /** 视图菜单的键盘模型：胶囊行左右走，条目上下走，Home/End 到首末，Esc 收起并回焦 ≡。 */
  function railViewKeyDown(event: KeyboardEvent<HTMLElement>) {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (event.key === 'Escape') {
      event.preventDefault()
      setViewMenuOpen(false)
      viewBtnRef.current?.focus()
      return
    }
    const items = Array.from(document.querySelectorAll<HTMLButtonElement>('.rail-view-item'))
    const pills = Array.from(document.querySelectorAll<HTMLButtonElement>('.rail-view-filter'))
    const move = (list: HTMLButtonElement[], index: number) => {
      if (!list.length) return
      event.preventDefault()
      list[Math.max(0, Math.min(list.length - 1, index))].focus()
    }
    const inPills = Boolean(target?.closest('.rail-view-filters'))
    if (inPills) {
      const index = pills.findIndex((node) => node === target)
      if (event.key === 'ArrowRight') return move(pills, index + 1)
      if (event.key === 'ArrowLeft') return move(pills, index - 1)
      if (event.key === 'ArrowDown') return move(items, 0)
      return
    }
    const index = items.findIndex((node) => node === target)
    if (event.key === 'ArrowDown') return move(items, index + 1)
    if (event.key === 'ArrowUp') return index <= 0 ? move(pills, pills.length - 1) : move(items, index - 1)
    if (event.key === 'Home') return move(items, 0)
    if (event.key === 'End') return move(items, items.length - 1)
  }
  // 侧栏惯例是 Esc 收起。层里还开着确认层、内嵌页自己的弹层，或者焦点在终端里
  // （Esc 要送给 shell）时都不抢这个键。
  function railKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (target && target.closest('.terminal-embed')) return
    if (document.querySelector('.eab-dialog-layer')) return
    event.preventDefault()
    props.onClose()
  }

  useEffect(() => {
    props.onTabKind?.(isNativeView(tab) ? 'web' : tab)
  }, [props.onTabKind, tab])
  useEffect(() => {
    if ((props.summarySignal || 0) === summarySignalRef.current) return
    summarySignalRef.current = props.summarySignal || 0
    setTab('summary')
    setViewMenuOpen(false)
  }, [props.summarySignal])
  if (!props.open) return null

  const summaryMode = tab === 'summary'
  const nativeView = isNativeView(tab)
    ? nativeTabs.find((item) => `native:${item.pageId}` === tab) || null
    : null
  const nativeMode = isNativeView(tab)
  /** 当前正显示的那枚空白标签页（每枚各自一份地址框内容）。 */
  const blankView = isBlankView(tab) ? blankTabs.find((item) => blankKeyOf(item.id) === tab) || null : null
  function updateBlankTab(id: string, patch: Partial<Omit<RailBlankTab, 'id'>>) {
    setBlankTabs((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }
  /**
   * 空白页的输入建议照网页端 buildWebNewtabSuggestions 的三段次序：
   * 查询本身（搜索 / 打开网址）→ 同名已开标签 → 历史输入，去重按 normalizeWebInputKey。
   */
  function blankSuggestions(rawValue: string): BlankSuggestion[] {
    const query = rawValue.trim()
    if (!query) return []
    const lower = query.toLowerCase()
    const target = normalizeAddress(query)
    const items: BlankSuggestion[] = []
    const seen = new Set<string>()
    if (target) {
      items.push({ kind: 'url', title: addressHost(target), meta: '打开网址', value: query })
      seen.add(normalizeWebInputKey(target))
    } else {
      items.push({ kind: 'search', title: query, meta: '搜索', value: query })
    }
    seen.add(normalizeWebInputKey(query))
    for (const tab of nativeTabs) {
      const url = String(tab.url || '')
      if (!url || seen.has(normalizeWebInputKey(url))) continue
      const title = String(tab.title || '')
      if (!title.toLowerCase().includes(lower) && !url.toLowerCase().includes(lower)) continue
      items.push({ kind: 'url', title: title || addressHost(url), meta: addressHost(url), value: url })
      seen.add(normalizeWebInputKey(url))
      if (items.length >= 4) break
    }
    for (const entry of readWebInputHistory()) {
      const value = String(entry.value || '')
      const url = String(entry.url || '')
      if (seen.has(normalizeWebInputKey(value)) || (url && seen.has(normalizeWebInputKey(url)))) continue
      if (!value.toLowerCase().includes(lower) && !url.toLowerCase().includes(lower)) continue
      items.push({ kind: 'history', title: value, meta: url ? addressHost(url) : '', value })
      seen.add(normalizeWebInputKey(value))
      if (items.length >= 7) break
    }
    return items
  }
  /** 提交一枚空白标签页的输入：认成网址就打开，认不成就交给搜索引擎（网页端 browserInputTarget 同一条）。 */
  function submitBlankTab(blank: RailBlankTab, rawValue: string) {
    const value = rawValue.trim()
    if (!value) {
      updateBlankTab(blank.id, { error: '' })
      return
    }
    const target = normalizeAddress(value) || `https://www.bing.com/search?q=${encodeURIComponent(value)}`
    if (!props.onOpenUrl) {
      updateBlankTab(blank.id, { error: '当前版本不能打开网页标签' })
      return
    }
    rememberWebInput(value, target)
    setSuggestOff(true)
    updateBlankTab(blank.id, { error: '', url: '' })
    props.onOpenUrl(target)
    // 打开成功会有一条「标签打开」事件回来，右栏据此把这枚空白标签页换成那条网页；这里不预先退回摘要。
  }
  /** 当前这枚空白页的建议行；Escape 收起过一次，下一次输入才重新弹出。 */
  const suggestions = blankView ? blankSuggestions(blankView.url) : []
  const showSuggest = Boolean(blankView) && !suggestOff && suggestions.length > 0
  const activeSuggestion = suggestions[Math.min(suggestIndex, Math.max(suggestions.length - 1, 0))] || null

  return (
    <aside className="rail" aria-label="对话工作台" onKeyDown={railKeyDown}>
      <header className={`rail-head${summaryMode ? ' is-summary' : ' is-tabs'}`} ref={headRef}>
        {/* 照服务端 chat-head-rail：摘要不是浏览器标签页。摘要作为右栏主视图时，
            标签条里只留一行「对话摘要」标题（role=heading、不可点、无 ✕），其余标签整条隐藏；
            切到任一标签页后摘要那枚从标签条消失，改由主对话顶栏的「打开对话摘要」按钮回来。 */}
        <div
          className={`rail-tabbar${dragKey ? ' is-dragging' : ''}`}
          role={summaryMode ? 'presentation' : 'tablist'}
          aria-label={summaryMode ? '对话摘要' : '工作台标签'}
          ref={tabListRef}
          onKeyDown={(event) => tablistKeyDown(event, tabListRef.current)}
        >
          {(summaryMode ? railTabs.filter((item) => item.key === 'summary') : railTabs.filter((item) => item.key !== 'summary')).map((item) => {
            // 选中态统一表示「右栏正在显示谁」：业务视图和原生网页/文件标签走同一套白底胶囊。
            const isActive = tab === item.key
            // 摘要就是右栏本身：它就是当前视图时，这枚标签在语义上是标题行，不是可切换的页签。
            const isSummaryHeading = !item.pageId && item.key === 'summary' && summaryMode
            return (
            <div
              className={`rail-tab${isActive ? ' is-active' : ''}${dragKey === item.key ? ' is-dragging' : ''}`}
              key={item.key}
              data-tab-key={item.key}
              onPointerDown={(event) => {
                // 空白标签页恒在最末，不参与拖动。
                if (item.key.startsWith('blank:') || event.button !== 0) return
                dragRef.current = { key: item.key, startX: event.clientX, active: false }
              }}
            >
              <button
                type="button"
                role={isSummaryHeading ? 'heading' : 'tab'}
                {...(isSummaryHeading ? { 'aria-level': 2 } : { 'aria-selected': isActive })}
                tabIndex={isSummaryHeading ? -1 : isActive ? 0 : -1}
                className="rail-tab-main"
                title={item.label}
                onClick={() => {
                  if (item.pageId) {
                    void activateNativeTab(item.pageId)
                    return
                  }
                  const key = item.key
                  setVisited((current) => (current[key] ? current : { ...current, [key]: true }))
                  setTab(key as RailView)
                }}
              >
                <span className="rail-tab-icon">
                  <Icon name={item.icon || (item.key.startsWith('blank:') ? 'monitor' : 'grid')} />
                </span>
                <span className="rail-tab-label">{item.label}</span>
                {typeof item.count === 'number' && <span className="rail-tab-count">{item.count}</span>}
              </button>
              {item.key !== 'summary' && (
                <button
                  type="button"
                  className="rail-tab-close"
                  title={`关闭${item.label}`}
                  aria-label={`关闭${item.label}`}
                  onClick={() => closeRailTab(item.key)}
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
            )
          })}
        </div>
        {/* 标签条尾巴这枚 ＋ 不参与标签滚动：标签多到需要横向滚动时它仍然看得见。
            摘要模式下标签条本身就是标题，入口让位给右栏动作里的「打开标签页」。 */}
        <button
          type="button"
          className={`rail-tab-add${isBlankView(tab) ? ' is-active' : ''}`}
          title="新建标签页 Ctrl+Shift+B"
          aria-label="新建标签页"
          hidden={summaryMode}
          onClick={openNewTabPage}
        >
          <Icon name="plus" />
        </button>
        <div className="rail-head-actions">
          {summaryMode && (
            <button
              type="button"
              className="icon-button"
              title={nativeTabs.length ? '打开标签页' : '新建标签页'}
              aria-label={nativeTabs.length ? '打开标签页' : '新建标签页'}
              onClick={openNewTabPage}
            >
              <Icon name="openTab" />
            </button>
          )}
          {hiddenViewCount > 0 && (
            <button
              type="button"
              className="icon-button rail-view-toggle"
              title="切换视图"
              aria-label="切换视图"
              aria-haspopup="menu"
              aria-expanded={viewMenuOpen}
              ref={viewBtnRef}
              onClick={() => setViewMenuOpen((current) => !current)}
            >
              <Icon name="list" />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            title={summaryMode ? '收起摘要' : '收起右栏'}
            aria-label={summaryMode ? '收起摘要' : '收起右栏'}
            onClick={() => {
              setViewMenuOpen(false)
              props.onClose()
            }}
          >
            <Icon name="sidebar" />
          </button>
        </div>
        {viewMenuOpen && (
          <div className="rail-view-menu" role="menu" aria-label="切换视图" onKeyDown={railViewKeyDown}>
            <div className="rail-view-filters" role="group" aria-label="分类">
              {([{ key: 'all', label: '全部' }, ...RAIL_VIEW_GROUPS] as Array<{ key: 'all' | RailViewGroup; label: string }>).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`rail-view-filter${viewFilter === item.key ? ' is-active' : ''}`}
                  aria-pressed={viewFilter === item.key}
                  onClick={() => setViewFilter(item.key)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {viewItems.length === 0 && <div className="rail-view-empty">暂无</div>}
            {RAIL_VIEW_GROUPS.map((group) => {
              const items = viewItems.filter((item) => item.group === group.key)
              if (items.length === 0) return null
              return (
                <div className="rail-view-group" key={group.key} role="group" aria-label={group.label}>
                  <span className="rail-view-group-title">{group.label}</span>
                  {items.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitem"
                      tabIndex={viewActiveKey === item.key ? 0 : -1}
                      onFocus={() => setViewActiveKey(item.key)}
                      className={`rail-view-item${
                        item.key === 'terminal' ? (isTerminalView(tab) ? ' is-current' : '') : item.key === 'cloud' ? (isCloudView(tab) ? ' is-current' : '') : tab === item.key ? ' is-current' : ''
                      }`}
                      onClick={() => openRailTab(item.key)}
                    >
                      <Icon name={item.icon || 'grid'} />
                      <span className="rail-view-label">{item.label}</span>
                      {typeof item.count === 'number' && <span className="rail-view-count">{item.count}</span>}
                    </button>
                  ))}
                </div>
              )
            })}
          </div>
        )}
      </header>

      <div className={`rail-body${tab === 'summary' ? ' is-summary' : ''}${tab === 'task' ? ' is-task' : ''}${tab === 'team' ? ' is-team' : ''}${tab === 'changes' ? ' is-changes' : ''}${isTerminalView(tab) ? ' is-terminal' : ''}${blankView ? ' is-newtab' : ''}${nativeMode ? ' is-native' : ''}${isCloudView(tab) || tab === 'perm' ? ' is-embed' : ''}`}>
        {nativeView && <RailNativePane tab={nativeView} hidden={viewMenuOpen} />}
        {blankView && (
          <div className="rail-newtab" data-blank={blankView.id}>
            <form
              className="newtab-search"
              onSubmit={(event) => {
                event.preventDefault()
                submitBlankTab(blankView, activeSuggestion ? activeSuggestion.value : blankView.url)
              }}
            >
              <span className="newtab-search-icon" aria-hidden="true"><Icon name="search" /></span>
              <input
                value={blankView.url}
                aria-label="搜索或输入网址"
                aria-autocomplete="list"
                aria-expanded={showSuggest}
                aria-invalid={Boolean(blankView.error)}
                placeholder="搜索或输入网址"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setSuggestOff(false)
                  setSuggestIndex(0)
                  updateBlankTab(blankView.id, { url: event.target.value, error: '' })
                }}
                onKeyDown={(event) => {
                  if (!showSuggest) return
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    setSuggestIndex((index) => Math.min(index + 1, suggestions.length - 1))
                    return
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault()
                    setSuggestIndex((index) => Math.max(index - 1, 0))
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    setSuggestOff(true)
                  }
                }}
              />
              {blankView.url.trim() ? (
                <button type="submit" className="newtab-go" title="打开（Enter）" aria-label="打开">
                  <Icon name="send" />
                </button>
              ) : null}
              {showSuggest && (
                <div className="newtab-suggest" role="listbox" aria-label="搜索建议">
                  {suggestions.map((item, index) => (
                    <button
                      key={`${item.kind}-${index}`}
                      type="button"
                      role="option"
                      aria-selected={index === suggestIndex}
                      className={`newtab-sug${index === suggestIndex ? ' is-active' : ''}${item.kind === 'history' ? ' is-history' : ''}`}
                      // 按下时别让输入框先失焦，否则建议列表在 click 之前就被收掉。
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => submitBlankTab(blankView, item.value)}
                    >
                      <span className="newtab-sug-icon" aria-hidden="true">
                        <Icon name={item.kind === 'search' ? 'search' : 'link'} />
                      </span>
                      <span className="newtab-sug-title">{item.title}</span>
                      {item.meta ? (
                        <span className={item.kind === 'url' ? 'newtab-sug-url' : 'newtab-sug-meta'}>
                          {item.kind === 'url' ? item.meta : `— ${item.meta}`}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              )}
            </form>
            {blankView.error && <p className="newtab-error">{blankView.error}</p>}
            <div className="newtab-actions">
              {agentRuns.length > 0 && (
                <button
                  type="button"
                  className="newtab-action"
                  onClick={() => {
                    setTeamEnabled(true)
                    openRailTab('team')
                  }}
                >
                  <span className="newtab-action-icon" aria-hidden="true"><Icon name="layers" /></span>
                  <span className="newtab-action-text">
                    <span className="newtab-action-title">打开 Agent 团队</span>
                    <span className="newtab-action-desc">查看本次任务的智能体协作</span>
                  </span>
                </button>
              )}
              <button
                type="button"
                className="newtab-action"
                disabled={!props.client || !props.selfId}
                onClick={() => openRailTab('perm')}
              >
                <span className="newtab-action-icon" aria-hidden="true"><Icon name="shield" /></span>
                <span className="newtab-action-text">
                  <span className="newtab-action-title">打开审批</span>
                  <span className="newtab-action-desc">处理待办审批与授权</span>
                </span>
              </button>
              <button
                type="button"
                className="newtab-action"
                disabled={!props.client}
                onClick={() => openRailTab('cloud')}
              >
                <span className="newtab-action-icon" aria-hidden="true"><Icon name="cloud" /></span>
                <span className="newtab-action-text">
                  <span className="newtab-action-title">打开云空间</span>
                  <span className="newtab-action-desc">浏览全部云端文件</span>
                </span>
              </button>
              <button
                type="button"
                className="newtab-action"
                disabled={!props.onOpenWorkspace && !props.onPickProject}
                onClick={() => (props.onOpenWorkspace ? props.onOpenWorkspace() : props.onPickProject?.())}
              >
                <span className="newtab-action-icon" aria-hidden="true"><Icon name="folder" /></span>
                <span className="newtab-action-text">
                  <span className="newtab-action-title">打开工作空间</span>
                  <span className="newtab-action-desc">当前任务所在项目的目录</span>
                </span>
              </button>
              {window.eabDesktop?.terminalCreate && (
                <button type="button" className="newtab-action" onClick={() => openRailTab('terminal')}>
                  <span className="newtab-action-icon" aria-hidden="true"><Icon name="terminal" /></span>
                  <span className="newtab-action-text">
                    <span className="newtab-action-title">新建终端</span>
                    <span className="newtab-action-desc">在会话工作区运行命令</span>
                  </span>
                  <span className="newtab-action-shortcut" aria-hidden="true">Ctrl + `</span>
                </button>
              )}
              {window.eabDesktop?.openVirtualDesktopPreview && (
                <button type="button" className="newtab-action" onClick={() => void window.eabDesktop?.openVirtualDesktopPreview?.('')}>
                  <span className="newtab-action-icon" aria-hidden="true"><Icon name="monitor" /></span>
                  <span className="newtab-action-text">
                    <span className="newtab-action-title">虚拟桌面</span>
                    <span className="newtab-action-desc">在独立窗口里打开智能体操作的那块桌面</span>
                  </span>
                </button>
              )}
            </div>
          </div>
        )}        {window.eabDesktop?.terminalCreate &&
          terminalTabs.map((id) => {
            const instanceKey = terminalKeyOf(id)
            // 只挂打开过的：每枚终端背后都是一条真 PTY，不能为了保险先把壳全起起来。
            if (!visited[instanceKey]) return null
            return (
              <div key={id} className={`rail-embed terminal-embed${tab === instanceKey ? '' : ' is-hidden'}`}>
                <Suspense fallback={<div className="terminal-loading" aria-label="终端加载中" />}>
                  <TerminalPane
                    tabKey={id}
                    sessionId={props.sessionId}
                    active={tab === instanceKey}
                    autoFocus
                    onSessionId={(termId) => {
                      terminalSessionRef.current[id] = termId
                    }}
                    onClose={() => closeTerminalInstance(id)}
                  />
                </Suspense>
              </div>
            )
          })}
        {props.client &&
          cloudTabs.map((id) => {
            const instanceKey = cloudKeyOf(id)
            const client = props.client
            if (!visited[instanceKey] || !client) return null
            return (
              <div key={id} className={`rail-embed${tab === instanceKey ? '' : ' is-hidden'}`}>
                <CloudPage client={client} embedded onClose={() => closeCloudInstance(id)} />
              </div>
            )
          })}
        {visited.perm && props.client && props.selfId && (
          <div className={`rail-embed${tab === 'perm' ? '' : ' is-hidden'}`}>
            <ApprovalsPage client={props.client} selfId={props.selfId} embedded onClose={() => setTab('summary')} />
          </div>
        )}
        {tab === 'team' && (
          <AgentTeamPane runs={agentRuns} parentName={props.parentName} />
        )}
        {tab === 'task' && (
          <TaskDetailPane
            detail={props.taskDetail || null}
            summary={props.taskSummary}
            loading={Boolean(props.taskLoading)}
            error={props.taskError || ''}
            busy={Boolean(props.taskBusy)}
            onRefresh={() => props.onTaskRefresh?.()}
            onPause={() => props.onTaskPause?.()}
            onResume={() => props.onTaskResume?.()}
            onCancel={() => props.onTaskCancel?.()}
            loadFiles={props.loadTaskFiles}
            onOpenWorkspace={props.onTaskOpenWorkspace}
            onOpenFile={props.onTaskOpenFile}
            canOpenFiles={Boolean(props.canOpenTaskFiles)}
            onOpenChange={props.onTaskOpenChange}
            onOpenArtifact={props.onTaskOpenArtifact}
            onDownloadArtifact={props.onTaskDownloadArtifact}
            artifactBusyId={props.taskArtifactBusyId}
            missingPaths={props.taskMissingPaths}
            onUndoTaskFile={props.client && props.sessionId && props.taskDetail?.task?.projectId
              ? (file) => {
                if (!file.undoOpId) return Promise.reject(new Error('这处改动没有可撤回的编号'))
                return props.client!.undoChatFiles(props.sessionId, [file.undoOpId])
              }
              : undefined}
          />
        )}
        {tab === 'changes' && (
          <ChangesPane
            entries={changeEntries}
            message={selected}
            canOpen={Boolean(props.canOpenChangeFiles)}
            onOpenFile={props.onOpenChangeFile}
            canUndo={Boolean(props.client && props.sessionId)}
            doneByMessage={undoDone}
            notice={undoNotice}
            onUndo={(entry) => {
              if (selected) setUndoTarget({ entry, messageId: selected.id })
            }}
          />
        )}
        {tab === 'summary' && (
          <div className="sm-pane">
            {summaryGroups.length === 0 && (
              <p className="rail-muted">还没有内容</p>
            )}
            {summaryGroups.map((group) => {
              const collapsed = Boolean(folded[`sm-${group.key}`])
              const expanded = Boolean(summaryMore[group.key])
              const visible = expanded ? group.rows : group.rows.slice(0, 3)
              return (
                <section className="sm-section" key={group.key} data-summary-section={group.key}>
                  <div className="sm-section-head">
                    <button
                      type="button"
                      className="sm-section-toggle"
                      aria-expanded={!collapsed}
                      onClick={() => setFolded((current) => ({ ...current, [`sm-${group.key}`]: !current[`sm-${group.key}`] }))}
                    >
                      <span>{group.title}</span>
                      <span className="sm-chevron"><Icon name="chevron" /></span>
                    </button>
                  </div>
                  {!collapsed && (
                    <div className="sm-section-body">
                      {visible.map((row) => {
                        const lead = row.thumbUrl ? (
                          <span className="sm-row-icon is-thumb"><img src={row.thumbUrl} alt="" /></span>
                        ) : row.letter ? (
                          <span className="sm-row-icon is-letter">{row.letter}</span>
                        ) : row.badge ? (
                          <span className={`sm-row-icon is-badge is-${row.badge.tone}`}>{row.badge.label}</span>
                        ) : (
                          <span className="sm-row-icon"><Icon name={row.icon} /></span>
                        )
                        const body = (
                          <>
                            {lead}
                            <span className="sm-row-title">{row.label}</span>
                          </>
                        )
                        // 带删除键的行不能用 <button> 套 <button>，外框降级成 role=button。
                        if (row.onDelete) {
                          return (
                            <div
                              className="sm-row has-action"
                              key={`${group.key}-${row.key}`}
                              role="button"
                              tabIndex={0}
                              title={row.label}
                              aria-disabled={row.disabled || undefined}
                              onClick={row.disabled ? undefined : row.onClick}
                              onKeyDown={(event) => {
                                if (row.disabled) return
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  row.onClick?.()
                                }
                              }}
                            >
                              {body}
                              <button
                                type="button"
                                className="sm-row-del"
                                title={`删除「${row.label}」`}
                                aria-label={`删除「${row.label}」`}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  row.onDelete?.()
                                }}
                              >
                                <Icon name="trash" />
                              </button>
                            </div>
                          )
                        }
                        return (
                          <button
                            type="button"
                            className={`sm-row${row.memory ? ' is-memory' : ''}`}
                            key={`${group.key}-${row.key}`}
                            title={row.label}
                            disabled={row.disabled}
                            onClick={row.onClick}
                          >
                            {body}
                          </button>
                        )
                      })}
                      {group.rows.length > 3 && (
                        <button type="button" className="sm-more" aria-expanded={expanded} onClick={() => setSummaryMore((current) => ({ ...current, [group.key]: !current[group.key] }))}>
                          {expanded ? '收起' : '查看更多'}
                        </button>
                      )}
                      {group.note && <div className="sm-note">{group.note}</div>}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}

        {tab === 'plan' && (
          <section className="rail-card rail-plan">
            <div className="plan-board-head">
              <div>
                <span className="plan-board-kicker">TASK PLAN</span>
                <strong>任务计划</strong>
              </div>
              <div className="plan-board-side">
                {typeof plan?.version === 'number' && <span className="plan-board-version">v{plan.version}</span>}
                <span className={`plan-board-status is-${planTone(plan?.status || 'pending')}`}>{planLabel(plan?.status || 'pending')}</span>
              </div>
            </div>
            {plan?.steps?.map((step, index) => (
              <div className={`plan-step is-${step.status || 'pending'}`} key={step.id || index}>
                <span className="plan-step-index">{step.status === 'done' ? <Icon name="check" /> : index + 1}</span>
                <div>
                  <strong>{step.title}</strong>
                  {step.detail && <p>{step.detail}</p>}
                  {step.note && <small>{step.note}</small>}
                  {step.acceptance && <em>验收：{step.acceptance}</em>}
                </div>
              </div>
            ))}
          </section>
        )}

        {tab === 'process' && (
          <section className="rail-card">
            <div className="rail-card-head">
              <strong>执行过程</strong>
              {selected && <span>{formatTime(selected.createdAt)}</span>}
            </div>
            
            {selected && reasoning && (
              <div className="rail-process-block">
                <strong>思考</strong>
                <p>{trim(reasoning, 1200)}</p>
              </div>
            )}
            {tools.length === 0 && selected && <p className="rail-muted">没有工具调用</p>}
            {tools.map((tool) => <RailTool key={tool.id} tool={tool} />)}
            {selected && (
              <button type="button" className="rail-select-hint" onClick={() => props.onSelectMessage(selected.id)}>
                定位到这条回答
              </button>
            )}
          </section>
        )}
      </div>
      <footer className="rail-foot">
        {footNotice && <span className="rail-foot-note" role="status">{footNotice}</span>}
        <button type="button" className="icon-button" title="回到对话摘要" aria-label="回到对话摘要" onClick={() => setTab('summary')}>
          <Icon name="list" />
        </button>
        <button type="button" className="icon-button" title="复制摘要" aria-label="复制摘要" onClick={() => void copySummary()}>
          <Icon name="copy" />
        </button>
        <button type="button" className="icon-button" title="导出 Markdown" aria-label="导出 Markdown" onClick={() => void exportSummary()}>
          <Icon name="download" />
        </button>
      </footer>
      <ConfirmLayer
        open={Boolean(undoTarget)}
        title="撤回本轮改动"
        message={undoTarget
          ? `把「${undoTarget.entry.name || undoTarget.entry.path}」在本轮的 ${undoTarget.entry.undoIds.length} 项改动恢复到本轮开始前。撤回后不能再恢复这些改动。`
          : ''}
        confirmLabel="撤回"
        tone="danger"
        busy={undoBusy}
        onCancel={() => { if (!undoBusy) setUndoTarget(null) }}
        onConfirm={() => void applyUndo()}
      />
      {/* 网页版删除最近文件：标题「确定删除这个文件？」+ 移到回收区说明 + 「删除文件」。 */}
      <ConfirmLayer
        open={Boolean(deleteFile)}
        title="确定删除这个文件？"
        message={deleteFile ? `「${deleteFile.name}」会移到云空间回收区并保留元数据，之后可以在回收区还原。` : ''}
        confirmLabel="删除文件"
        tone="danger"
        busy={deleteBusy}
        onCancel={() => { if (!deleteBusy) setDeleteFile(null) }}
        onConfirm={() => void confirmDeleteFile()}
      />
    </aside>
  )
}

function RailTool({ tool }: { tool: ChatToolCall }) {
  return (
    <div className={`rail-tool is-${tool.status || 'done'}`}>
      <span className="rail-tool-dot" />
      <div>
        <strong>{tool.summary || tool.name || tool.toolId || '工具调用'}</strong>
        <small>{tool.toolId || tool.name} {tool.durationMs ? `· ${formatDuration(tool.durationMs)}` : ''}</small>
      </div>
    </div>
  )
}

function ChangesPane({ entries, message, canOpen, onOpenFile, canUndo, doneByMessage, notice, onUndo }: {
  entries: RailChangeEntry[]
  message: ChatMessage | null
  canOpen: boolean
  onOpenFile?: (path: string) => void
  canUndo: boolean
  doneByMessage: Record<string, { restored: number; failed: number }>
  notice: string
  onUndo: (entry: RailChangeEntry) => void
}) {
  const groups = [
    { key: 'new', label: '本轮新建' },
    { key: 'edit', label: '本轮修改' },
    { key: 'other', label: '删除与重命名' },
  ]
  const messageId = message?.id || ''
  return (
    <section className="rail-card rail-changes">
      <div className="rail-card-head">
        <strong>本轮改动</strong>
        <span>{message ? formatTime(message.createdAt) : ''}</span>
      </div>
      {notice && <div className="rail-undo-note" role="status">{notice}</div>}
      {groups.map((group) => {
        const rows = entries.filter((entry) => changeGroup(entry) === group.key)
        if (!rows.length) return null
        const activeCount = rows.filter((entry) => !messageId || !doneByMessage[undoKey(messageId, entry.key)]).length
        return (
          <div className="rail-change-group" key={group.key}>
            <div className="rail-change-group-head">{group.label}{activeCount > 0 && <span>{activeCount}</span>}</div>
            {rows.map((entry) => {
              const done = Boolean(messageId && doneByMessage[undoKey(messageId, entry.key)])
              const openable = !done && Boolean(canOpen && entry.path && entry.kind !== 'delete')
              const undoable = canUndo && entry.undoable && entry.undoIds.length > 0 && !done
              return (
                <div
                  className={`rail-change${openable ? ' is-openable' : ''}${done ? ' is-undone' : ''}`}
                  key={entry.key}
                  title={entry.path || entry.name}
                  role={openable ? 'button' : undefined}
                  tabIndex={openable ? 0 : undefined}
                  onClick={() => { if (openable) onOpenFile?.(entry.path) }}
                  onKeyDown={(event) => {
                    if (!openable) return
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      onOpenFile?.(entry.path)
                    }
                  }}
                >
                  <span className={`rail-change-badge is-${changeGroup(entry)}`}>{changeBadge(entry)}</span>
                  <span className="rail-change-main">
                    <strong>{entry.name || entry.path || '文件'}</strong>
                    <small>{done ? '已撤回，文件回到本轮开始前' : changeMeta(entry)}</small>
                  </span>
                  <span className="rail-change-actions">
                    {undoable && (
                      <button
                        type="button"
                        className="rail-change-undo"
                        title={entry.undoHint || '撤回这一项本轮改动'}
                        onClick={(event) => {
                          event.stopPropagation()
                          onUndo(entry)
                        }}
                      >撤回</button>
                    )}
                    {done && <span className="rail-change-done">已撤回</span>}
                    {openable && <span className="rail-change-open" aria-hidden="true">打开</span>}
                  </span>
                </div>
              )
            })}
          </div>
        )
      })}
    </section>
  )
}

function undoKey(messageId: string, entryKey: string) {
  return `${messageId}:${entryKey}`
}

function changeGroup(entry: RailChangeEntry) {
  if (entry.kind === 'delete' || entry.kind === 'rename') return 'other'
  if (entry.kind === 'write' && entry.created) return 'new'
  return 'edit'
}

function changeBadge(entry: RailChangeEntry) {
  if (entry.kind === 'rename') return '重命名'
  if (entry.kind === 'delete') return '删除'
  if (entry.kind === 'insert') return '插入'
  if (entry.kind === 'format') return '格式'
  if (entry.kind === 'comment') return '批注'
  if (entry.kind === 'write') return entry.created ? '新建' : '写入'
  return '修改'
}

function changeMeta(entry: RailChangeEntry) {
  const bits: string[] = []
  if (entry.kind === 'rename') bits.push(`${entry.from || '—'} → ${entry.to || '—'}`)
  else if (entry.path && entry.name && entry.path !== entry.name) bits.push(entry.path)
  if (entry.operations > 1) bits.push(`${entry.operations} 次操作`)
  if (entry.edits > 0) bits.push(`${entry.edits} 处修改`)
  if (entry.kind === 'delete') bits.push('已移入回收目录')
  return bits.join(' · ')
}

function collectRailChanges(tools: ChatToolCall[]): RailChangeEntry[] {
  const rows: RailChangeEntry[] = []
  const index = new Map<string, RailChangeEntry>()
  for (const tool of tools) {
    if (tool.status === 'error' || tool.status === 'running') continue
    const toolId = railToolId(tool)
    if (!toolId) continue
    const kind = RAIL_OFFICE_KINDS[toolId] || toolId.split('.').pop() || ''
    const args = tool.args || {}
    const summary = parseToolSummary(tool.summary)
    const rawPath = String(args.path || '').trim()
    const summaryPath = String(summary?.path || summary?.relPath || '').trim()
    const path = kind === 'rename'
      ? String(summary?.to || args.newName || rawPath).trim()
      : (summaryPath || rawPath)
    const name = String(summary?.fileName || summary?.name || baseName(path) || (kind === 'delete' ? baseName(String(summary?.from || rawPath)) : '')).trim()
    if (!path && !name) continue
    const key = `${kind}:${path || name}`
    const text = kind === 'write'
      ? String(args.text ?? summary?.text ?? '')
      : kind === 'edit'
        ? String(args.newText ?? summary?.nextText ?? '')
        : kind === 'insert'
          ? String(args.text ?? '')
          : ''
    const linesTotal = text ? countLines(text) : 0
    const bytes = Number(summary?.size) || 0
    const created = summary?.created === true
    const overwritten = summary?.overwritten === true
    const undoId = String(tool.undo?.undoId || summary?.undoId || '').trim()
    const undoable = Boolean(undoId) && tool.undo?.undoable !== false && summary?.undoable !== false
    const undoHint = String(tool.undo?.hint || summary?.undoHint || '').trim()
    const edits = kind === 'edit'
      ? Number(summary?.changes ?? summary?.replacements ?? (Array.isArray(args.edits) ? args.edits.length : 0)) || 0
      : 0
    const current = index.get(key)
    if (current) {
      current.operations += 1
      current.edits += edits
      current.linesTotal = Math.max(current.linesTotal, linesTotal)
      current.bytes = Math.max(current.bytes, bytes)
      if (created) current.created = true
      if (overwritten) current.added = 0
      if (undoId && !current.undoIds.includes(undoId)) current.undoIds.push(undoId)
      if (!undoable) current.undoable = false
      if (undoHint && !current.undoHint) current.undoHint = undoHint
      continue
    }
    const entry: RailChangeEntry = {
      key,
      path,
      name: name || path,
      kind,
      created,
      operations: 1,
      added: created && !overwritten ? linesTotal : 0,
      removed: 0,
      linesTotal,
      bytes,
      edits,
      from: String(summary?.from || rawPath || ''),
      to: String(summary?.to || args.newName || ''),
      undoIds: undoId ? [undoId] : [],
      undoable,
      undoHint,
    }
    index.set(key, entry)
    rows.push(entry)
  }
  return rows
}

function railToolId(tool: ChatToolCall) {
  const normalize = (value: unknown) => String(value || '')
    .trim()
    .replace(/^workspace_/, 'workspace.')
    .replace(/^project_/, 'project.')
    .replace(/^office_/, 'office.')
  const candidates = [normalize(tool.toolId), normalize(tool.name)]
  return candidates.find((value) => RAIL_FILE_TOOLS.has(value)) || ''
}

function parseToolSummary(raw?: string): Record<string, unknown> | null {
  const text = String(raw || '').trim()
  if (!text.startsWith('{')) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function baseName(path: string) {
  const value = String(path || '').trim()
  return value.split(/[\\/]/).pop() || value
}

function countLines(text: string) {
  const value = String(text || '').replace(/\r\n?/g, '\n').replace(/\n$/, '')
  return value ? value.split('\n').length : 0
}

function summarise(messages: ChatMessage[]) {
  const questions: Array<{ id: string; text: string; reply: string }> = []
  const replies: ChatMessage[] = []
  const attachments: Array<Record<string, unknown>> = []
  const citations: Array<Record<string, unknown>> = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'user') {
      const next = messages.slice(index + 1).find((candidate) => candidate.role === 'assistant')
      questions.push({ id: message.id, text: trim(plain(message.text), 180), reply: next ? trim(plain(next.text), 260) : '' })
    }
    if (message.role === 'assistant') {
      replies.push(message)
      for (const item of message.meta?.attachments || []) attachments.push(item)
      for (const item of message.meta?.citations || []) citations.push(item)
    }
  }
  return { questions, replies, attachments, citations }
}

function trim(text: string, limit: number) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

/** 摘要卡不渲染 Markdown，先去掉标题井号、强调符和代码围栏，只留可读正文。 */
function plain(text: string) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const PLAN_LABELS: Record<string, string> = {
  draft: '草稿',
  planning: '制定计划',
  waiting_plan_confirm: '待确认计划',
  running: '执行中',
  waiting_user: '等你补充',
  waiting_approval: '待审批',
  paused: '已暂停',
  pending: '待开始',
  partial: '部分完成',
  completed: '已完成',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

function planLabel(status: string) {
  return PLAN_LABELS[status] || status
}

/** 状态胶囊只分四档色：完成 / 异常 / 进行 / 未开始，与网页版 plan-board-status 的 ok|bad|run|muted 同名。 */
function planTone(status: string) {
  if (status === 'done' || status === 'completed') return 'ok'
  if (status === 'failed' || status === 'cancelled') return 'bad'
  if (status === 'pending' || status === 'planning') return 'muted'
  return 'run'
}

function formatDuration(ms: number) {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatTime(value?: string) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}




