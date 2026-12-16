import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { ChatMessage, ChatToolCall, EabClient, WorkTaskArtifact, WorkTaskDetail, WorkTaskFileEntry, WorkTaskFilesResult, WorkTaskSessionSummary } from './api'
import type { AgentRun } from './agentTeam'
import { AgentTeamPane } from './AgentTeamPane'
import { ApprovalsPage } from './ApprovalsPage'
import { CloudPage } from './CloudPage'
import { ConfirmLayer } from './ConfirmLayer'
import { Icon } from './Icons'
import { normalizeAddress } from './NativeWorkspace'
import { desktopBridge } from './desktop'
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
  parentName?: string
  /** 新标签页入口：打开当前项目的本机目录（文件工作区标签）。 */
  onOpenWorkspace?: () => void
  /** 新标签页入口：同上，但落进文件工作区就停在新建立的那一行。 */
  onNewFile?: () => void
  /** 还没有项目时，新标签页的文件入口先让用户定项目（输入框那枚项目 chip 的菜单）。 */
  onPickProject?: () => void
  /** 新标签页入口：按网址新建一条网页标签。 */
  onOpenUrl?: (url: string) => void
}

type Tab = 'summary' | 'team' | 'plan' | 'process' | 'task' | 'changes' | 'cloud' | 'perm' | 'terminal' | 'newtab'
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
  const [tab, setTab] = useState<Tab>('summary')
  const [teamEnabled, setTeamEnabled] = useState(false)
  const [visited, setVisited] = useState<Record<string, boolean>>({ summary: true })
  /** 头部 ≡ 的视图菜单：面板态切换摘要/执行过程/审批这些业务视图。 */
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  /** 菜单顶部的分类筛选：全部 / 对话 / 任务 / 工作台，跟豆包命令面板那排胶囊同一个口径。 */
  const [viewFilter, setViewFilter] = useState<'all' | RailViewGroup>('all')
  /** roving tabindex 的落点：菜单里只有这一项 tabIndex=0，上下方向键在条目之间走。 */
  const [viewActiveKey, setViewActiveKey] = useState<string>('')
  const viewBtnRef = useRef<HTMLButtonElement | null>(null)
  /** 被用户 ✕ 掉的业务视图：从标签条移除，摘要不可关；再从 ≡ 菜单点开就回来。 */
  const [dismissed, setDismissed] = useState<Record<string, boolean>>({})
  const [newTabUrl, setNewTabUrl] = useState('')
  const [newTabError, setNewTabError] = useState('')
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
  /** 主进程里的原生网页/文件标签：桌面端这两类内容在主区显示，这里只出标签入口。 */
  const [nativeTabs, setNativeTabs] = useState<Array<{ pageId: string; title: string; url: string; fileProjectId?: string }>>([])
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
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [footNotice, setFootNotice] = useState('')
  const openTriggerRef = useRef<HTMLElement | null>(null)
  const hasTask = Boolean(props.taskSummary || props.taskDetail)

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
        })))
        setActiveNativeId(String(payload.activePageId || ''))
      } catch {
        // 拿不到清单就先空着，下一条浏览器事件会再拉一次。
      }
    }
    void Promise.resolve(api.setBrowserSession?.(props.sessionId)).catch(() => null)
    void load()
    const disposers = [
      api.onTabOpen?.(load),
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
  /** 落到新标签页并把光标放进地址框：顶栏 ＋、Ctrl+Shift+B、标签条尾巴那枚 ＋ 共用。 */
  function openNewTabPage() {
    setTab('newtab')
    window.setTimeout(() => {
      document.querySelector<HTMLInputElement>('.rail-newtab .newtab-search input')?.focus()
    }, 0)
  }
  useEffect(() => {
    if ((props.newTabSignal || 0) === 0) return
    // 顶栏按钮 / Ctrl+Shift+B 进来时直接可以输网址，不再要求用户再点一次输入框。
    openNewTabPage()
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
  const { questions, replies, attachments, citations } = useMemo(() => summarise(props.messages), [props.messages])
  const plan = useMemo(() => [...props.messages].reverse().find((message) => message.meta?.plan)?.meta?.plan || null, [props.messages])
  const selected = props.messages.find((message) => message.id === props.selectedId) || null
  const tools = selected?.meta?.toolCalls || []
  const reasoning = selected?.meta?.reasoning || ''
  const changeEntries = useMemo(() => collectRailChanges(tools), [tools])
  const activeChangeCount = changeEntries.filter((entry) => !undoDone[undoKey(selected?.id || '', entry.key)]).length
  const hasPlan = Boolean(plan?.steps?.length)
  const hasChanges = changeEntries.length > 0
  useEffect(() => {
    if (!hasTask && tab === 'task') setTab('summary')
    else if (!hasPlan && tab === 'plan') setTab('summary')
    else if (!hasChanges && tab === 'changes') setTab('process')
  }, [hasTask, hasPlan, hasChanges, tab])
  const tabs = useMemo(() => {
    const list: Array<{ key: Tab; label: string; count?: number; icon?: string; group: RailViewGroup }> = [
      { key: 'summary', label: '对话摘要', group: 'chat' },
    ]
    if (teamEnabled) list.push({ key: 'team', label: 'Agent 团队', count: agentRuns.length || undefined, group: 'task' })
    if (hasTask) list.push({ key: 'task', label: '任务详情', group: 'task' })
    if (!hasTask && hasPlan) list.push({ key: 'plan', label: '任务计划', group: 'task' })
    if (hasChanges) list.push({ key: 'changes', label: '本轮改动', count: activeChangeCount || undefined, group: 'task' })
    if (props.client) list.push({ key: 'cloud', label: '云空间', icon: 'cloud', group: 'desk' })
    if (props.client && props.selfId) list.push({ key: 'perm', label: '审批', icon: 'shield', count: permTodo || undefined, group: 'desk' })
    // 服务端工作台顶层只有终端页签；网页和文件在桌面端走原生标签，不重复挂右栏。
    if (typeof window !== 'undefined' && window.eabDesktop?.terminalCreate) {
      list.push({ key: 'terminal', label: '终端', icon: 'terminal', group: 'desk' })
    }
    list.push({ key: 'process', label: '执行过程', group: 'chat' })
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
    for (const item of tabs) {
      if (item.key === 'summary') {
        head.push({ key: 'summary', label: '对话摘要', icon: 'chat' })
        continue
      }
      if (dismissed[item.key]) continue
      const entry: RailTabItem = { key: item.key, label: item.label, icon: item.icon || RAIL_TAB_ICON[item.key] || 'grid', count: item.count }
      // 终端和执行过程排在网页/文件标签之后，跟服务端的分区次序一致。
      if (item.key === 'terminal' || item.key === 'process') tail.push(entry)
      else head.push(entry)
    }
    const natives: RailTabItem[] = nativeTabs.map((item) => ({
      key: `native:${item.pageId}`,
      label: item.title || item.url || (item.fileProjectId ? '文件工作区' : '网页'),
      icon: item.fileProjectId ? 'folder' : 'monitor',
      pageId: item.pageId,
    }))
    const list = [...head, ...natives, ...tail]
    if (tab === 'newtab') list.push({ key: 'newtab', label: '新标签页', icon: 'monitor' })
    // 拖过的标签按用户顺序排前面，没拖过的按默认口径跟在后面，新标签页恒在最末。
    if (order.length === 0) return list
    const ranked = list.filter((item) => item.key !== 'newtab')
    const newTab = list.find((item) => item.key === 'newtab')
    const sorted = [...ranked].sort((left, right) => rankOf(left.key) - rankOf(right.key))
    return newTab ? [...sorted, newTab] : sorted
  }, [dismissed, nativeTabs, order, tab, tabs])
  function rankOf(key: string) {
    const index = order.indexOf(key)
    return index < 0 ? order.length + defaultIndexOf(key) : index
  }
  function defaultIndexOf(key: string) {
    const index = nativeTabs.findIndex((item) => `native:${item.pageId}` === key)
    return index < 0 ? nativeTabs.length : index
  }
  /** 关掉一枚标签：网页/文件标签交给桌面壳关，业务视图记进 dismissed 让它从标签条消失。 */
  function closeRailTab(key: string) {
    if (key.startsWith('native:')) {
      const pageId = key.slice('native:'.length)
      void window.eabDesktop?.close?.(pageId)
      setNativeTabs((current) => current.filter((item) => item.pageId !== pageId))
      if (activeNativeId === pageId) setActiveNativeId('')
      return
    }
    // 摘要恒在，关不掉；关的若是当前视图，回落到摘要。
    if (key === 'summary') return
    setDismissed((current) => ({ ...current, [key]: true }))
    if (tab === key) setTab('summary')
  }
  // 任何方式切到某个业务视图（≡ 菜单、新标签页入口、壳层回调）都算重新打开它。
  useEffect(() => {
    setDismissed((current) => (current[tab] ? { ...current, [tab]: false } : current))
  }, [tab])
  /** 打开某个业务视图：记成 visited 好让对应正文挂上，然后切过去。 */
  function openRailTab(key: Tab) {
    setVisited((current) => (current[key] ? current : { ...current, [key]: true }))
    setTab(key)
    setViewMenuOpen(false)
  }
  /** 原生网页/文件标签的正文在主区，这里点一下就把那条标签提上来。 */
  async function activateNativeTab(pageId: string) {
    const api = desktopBridge()
    if (!api?.activateTab) return
    const result = await api.activateTab(pageId).catch(() => null)
    if (result?.ok === false) return
    setActiveNativeId(pageId)
    // 正文在主区，右栏留在「新标签页」入口页没有意义，退回摘要。
    setTab('summary')
  }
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
  const summarySections = useMemo(() => {
    const list: Array<{ key: string; label: string; meta?: string; hasBody: boolean }> = []
    list.push({ key: 'qa', label: '对话摘要', meta: `${questions.length} 轮 · ${props.messages.length} 条消息`, hasBody: questions.length > 0 })
    if (attachments.length > 0 || citations.length > 0) {
      list.push({ key: 'material', label: '相关材料', meta: '', hasBody: true })
    }
    if (changeEntries.length > 0) {
      list.push({ key: 'artifact', label: '对话产物', meta: '', hasBody: true })
    }
    if (props.taskSummary) {
      list.push({ key: 'task', label: '后台任务', meta: '', hasBody: true })
    }
    if (hasPlan) {
      list.push({ key: 'plan', label: '任务规划', meta: '', hasBody: true })
    }
    list.push({ key: 'next', label: '下一条消息', meta: '', hasBody: true })
    return list
  }, [attachments.length, changeEntries.length, citations.length, hasPlan, props.messages.length, props.taskSummary, questions.length])
  const presentFolded = summarySections.filter((item) => folded[item.key]).length
  const allFolded = presentFolded === summarySections.length
  /** 同一份附件在一轮里会被反复挂载，按文件名合并成一行并标次数，避免整列同名文件。 */
  const attachmentRows = useMemo(() => {
    const map = new Map<string, { name: string; count: number }>()
    for (const item of attachments) {
      const name = String(item.name || item.title || item.path || '').trim() || '未命名附件'
      // 同一份文件在不同轮次里的名字可能带不可见差异，归一化后再合并。
      const key = name.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
      const row = map.get(key)
      if (row) row.count += 1
      else map.set(key, { name, count: 1 })
    }
    return [...map.values()]
  }, [attachments])
  const citationRows = useMemo(() => {
    const map = new Map<string, { title: string; url: string; count: number }>()
    for (const item of citations) {
      const title = String(item.title || item.url || '').trim() || '未命名引用'
      const key = title.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
      const row = map.get(key)
      if (row) row.count += 1
      else map.set(key, { title, url: String(item.url || ''), count: 1 })
    }
    return [...map.values()]
  }, [citations])
  const materialCount = attachmentRows.length + citationRows.length
  function toggleAllSections() {
    if (allFolded) {
      setFolded({})
      return
    }
    const next: Record<string, boolean> = {}
    for (const item of summarySections) next[item.key] = true
    setFolded(next)
  }
  async function copySummary() {
    const lines: string[] = []
    for (const item of questions.slice(-4)) {
      lines.push(`问：${item.text}`, `答：${item.reply || '（未回答）'}`, '')
    }
    if (!lines.length) {
      lines.push(`${questions.length} 轮 · ${props.messages.length} 条消息`)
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
      if (tab !== 'newtab' && keys.includes(tab)) return tab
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

  if (!props.open) return null

  return (
    <aside className="rail" aria-label="对话工作台" onKeyDown={railKeyDown}>
      <header className="rail-head" ref={headRef}>
        {/* 分区照服务端 workbench：标签条常驻，每种视图占一枚标签（摘要恒在、其余可关），
            ＋ 挂在新标签页，右侧图标组负责切视图与收起右栏。 */}
        <div
          className={`rail-tabbar${dragKey ? ' is-dragging' : ''}`}
          role="tablist"
          aria-label="工作台标签"
          ref={tabListRef}
          onKeyDown={(event) => tablistKeyDown(event, tabListRef.current)}
        >
          {railTabs.map((item) => {
            // 白底选中态只表示「右栏正在显示谁」；原生网页标签在主区显示，另用一种描边表示。
            const isActive = item.pageId ? false : tab === item.key
            const isNativeLive = Boolean(item.pageId) && item.pageId === activeNativeId
            return (
            <div
              className={`rail-tab${isActive ? ' is-active' : ''}${isNativeLive ? ' is-native-live' : ''}${dragKey === item.key ? ' is-dragging' : ''}`}
              key={item.key}
              data-tab-key={item.key}
              onPointerDown={(event) => {
                // 新标签页恒在最末，不参与拖动。
                if (item.key === 'newtab' || event.button !== 0) return
                dragRef.current = { key: item.key, startX: event.clientX, active: false }
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive || isNativeLive ? 0 : -1}
                className="rail-tab-main"
                title={item.label}
                onClick={() => {
                  if (item.pageId) {
                    void activateNativeTab(item.pageId)
                    return
                  }
                  const key = item.key as Tab
                  setVisited((current) => (current[key] ? current : { ...current, [key]: true }))
                  setTab(key)
                }}
              >
                <Icon name={item.icon || (item.key === 'newtab' ? 'monitor' : 'grid')} />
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
        {/* 标签条尾巴这枚 ＋ 不参与标签滚动：标签多到需要横向滚动时它仍然看得见。 */}
        <button
          type="button"
          className={`rail-tab-add${tab === 'newtab' ? ' is-active' : ''}`}
          title="新建标签页 Ctrl+Shift+B"
          aria-label="新建标签页"
          onClick={openNewTabPage}
        >
          <Icon name="plus" />
        </button>
        <div className="rail-head-actions">
          {tab === 'summary' && (
            <button
              type="button"
              className="icon-button"
              title={allFolded ? '展开全部分区' : '收起全部分区'}
              aria-label={allFolded ? '展开全部分区' : '收起全部分区'}
              onClick={toggleAllSections}
            >
              <Icon name="layers" />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            title="切换视图"
            aria-label="切换视图"
            aria-haspopup="menu"
            aria-expanded={viewMenuOpen}
            ref={viewBtnRef}
            onClick={() => setViewMenuOpen((current) => !current)}
          >
            <Icon name="list" />
          </button>
          <button
            type="button"
            className="icon-button"
            title="收起右栏"
            aria-label="收起右栏"
            onClick={() => {
              setViewMenuOpen(false)
              props.onClose()
            }}
          >
            <Icon name="close" />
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
                      className={`rail-view-item${tab === item.key ? ' is-current' : ''}`}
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

      <div className={`rail-body${tab === 'summary' ? ' is-summary' : ''}${tab === 'task' ? ' is-task' : ''}${tab === 'team' ? ' is-team' : ''}${tab === 'changes' ? ' is-changes' : ''}${tab === 'terminal' ? ' is-terminal' : ''}${tab === 'newtab' ? ' is-newtab' : ''}${tab === 'cloud' || tab === 'perm' ? ' is-embed' : ''}`}>
        {tab === 'newtab' && (
          <div className="rail-newtab">
            <form
              className="newtab-search"
              onSubmit={(event) => {
                event.preventDefault()
                const target = normalizeAddress(newTabUrl)
                if (!target) {
                  setNewTabError(newTabUrl.trim() ? '请输入 http 或 https 网址' : '')
                  return
                }
                if (!props.onOpenUrl) {
                  setNewTabError('当前版本不能打开网页标签')
                  return
                }
                setNewTabError('')
                props.onOpenUrl(target)
                setNewTabUrl('')
                setTab('summary')
              }}
            >
              <Icon name="search" />
              <input
                value={newTabUrl}
                aria-label="搜索或输入网址"
                aria-invalid={Boolean(newTabError)}
                placeholder="搜索或输入网址"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setNewTabUrl(event.target.value)
                  if (newTabError) setNewTabError('')
                }}
              />
            </form>
            {newTabError && <p className="newtab-error">{newTabError}</p>}
            <div className="newtab-actions">
              <button
                type="button"
                className="newtab-action"
                disabled={!props.onOpenWorkspace && !props.onPickProject}
                title={!props.onOpenWorkspace && !props.onPickProject ? '这条对话还没有绑定本机项目' : undefined}
                onClick={() => (props.onOpenWorkspace ? props.onOpenWorkspace() : props.onPickProject?.())}
              >
                <Icon name="folder" />
                打开项目文件夹
              </button>
              <button
                type="button"
                className="newtab-action"
                disabled={!props.client}
                onClick={() => openRailTab('cloud')}
              >
                <Icon name="cloud" />
                打开资料库文件
              </button>
              <button
                type="button"
                className="newtab-action"
                disabled={!props.onNewFile && !props.onPickProject}
                title={!props.onNewFile && !props.onPickProject ? '这条对话还没有绑定本机项目' : undefined}
                onClick={() => (props.onNewFile ? props.onNewFile() : props.onPickProject?.())}
              >
                <Icon name="file-plus" />
                新建文件
              </button>
              <button type="button" className="newtab-action" onClick={() => openRailTab('terminal')}>
                <Icon name="terminal" />
                打开终端
              </button>
            </div>
          </div>
        )}        {visited.terminal && window.eabDesktop?.terminalCreate && (
          <div className={`rail-embed terminal-embed${tab === 'terminal' ? '' : ' is-hidden'}`}>
            <Suspense fallback={<div className="terminal-loading" aria-label="终端加载中" />}>
              <TerminalPane
                sessionId={props.sessionId}
                active={tab === 'terminal'}
                autoFocus
                onClose={() => setTab('summary')}
              />
            </Suspense>
          </div>
        )}
        {visited.cloud && props.client && (
          <div className={`rail-embed${tab === 'cloud' ? '' : ' is-hidden'}`}>
            <CloudPage client={props.client} embedded onClose={() => setTab('summary')} />
          </div>
        )}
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
          <>
            <RailSection
              id="qa"
              label="对话摘要"
              meta={`${questions.length} 轮`}
              folded={Boolean(folded.qa)}
              onToggle={() => setFolded((current) => ({ ...current, qa: !current.qa }))}
            >
              {questions.length === 0
                ? <p className="rail-muted">发送第一条消息后，这里会自动整理问题与结论。</p>
                : questions.slice(-4).map((item) => (
                  <div className="rail-summary-item" key={item.id}>
                    <p className="rail-summary-q">{item.text}</p>
                    <p className="rail-summary-a">{item.reply || '等待回答…'}</p>
                  </div>
                ))}
            </RailSection>

            {(attachments.length > 0 || citations.length > 0) && (
              <RailSection
                id="material"
                label="相关材料"
                meta={materialCount > 0 ? `${materialCount}` : ''}
                folded={Boolean(folded.material)}
                onToggle={() => setFolded((current) => ({ ...current, material: !current.material }))}
              >
                {attachmentRows.slice(0, 6).map((row) => (
                  <div className="rail-file" key={`attachment-${row.name}`} data-name={row.name}>
                    <Icon name="attach" />
                    <span>{row.name}</span>
                    {row.count > 1 && <span className="rail-file-count">{row.count}</span>}
                  </div>
                ))}
                {citationRows.slice(0, 6).map((row) => (
                  <button type="button" className="rail-file" key={`citation-${row.title}`} onClick={() => {
                    if (row.url) void window.eabDesktop?.open(row.url)
                  }}>
                    <Icon name="book" />
                    <span>{row.title}</span>
                    {row.count > 1 && <span className="rail-file-count">{row.count}</span>}
                  </button>
                ))}
              </RailSection>
            )}

            {changeEntries.length > 0 && (
              <RailSection
                id="artifact"
                label="对话产物"
                meta={`${changeEntries.length}`}
                folded={Boolean(folded.artifact)}
                onToggle={() => setFolded((current) => ({ ...current, artifact: !current.artifact }))}
                more={hasChanges ? { label: '查看更多', onOpen: () => setTab('changes') } : undefined}
              >
                {changeEntries.slice(0, 5).map((entry) => (
                  <button
                    type="button"
                    className="rail-file"
                    key={entry.key}
                    disabled={!props.canOpenChangeFiles || !entry.path}
                    onClick={() => {
                      if (entry.path) props.onOpenChangeFile?.(entry.path)
                    }}
                  >
                    <Icon name={entry.created ? 'file' : 'edit'} />
                    <span>{entry.name || entry.path}</span>
                  </button>
                ))}
              </RailSection>
            )}

            {props.taskSummary && (
              <RailSection
                id="task"
                label="后台任务"
                meta={`${props.taskSummary.stepDone}/${props.taskSummary.stepTotal} 步`}
                folded={Boolean(folded.task)}
                onToggle={() => setFolded((current) => ({ ...current, task: !current.task }))}
                more={{ label: '查看更多', onOpen: () => setTab('task') }}
              >
                <button type="button" className="rail-file" onClick={() => setTab('task')}>
                  <Icon name="clock" />
                  <span>{props.taskSummary.title || '这个会话的工作任务'}</span>
                </button>
                <div className="rail-task-line">
                  <span className={`plan-status is-${props.taskSummary.status}`}>{planLabel(props.taskSummary.status)}</span>
                  <span>{props.taskSummary.stepDone}/{props.taskSummary.stepTotal} 步 · {props.taskSummary.artifactCount} 个产物</span>
                </div>
              </RailSection>
            )}

            {hasPlan && (
              <RailSection
                id="plan"
                label="任务规划"
                meta={`${plan?.steps?.length || 0} 步`}
                folded={Boolean(folded.plan)}
                onToggle={() => setFolded((current) => ({ ...current, plan: !current.plan }))}
                more={{ label: '查看更多', onOpen: () => setTab('plan') }}
              >
                <div className="rail-task-line">
                  <span className={`plan-status is-${plan?.status || 'pending'}`}>{planLabel(plan?.status || 'pending')}</span>
                  <span>{plan?.title || '当前任务计划'}</span>
                </div>
                {plan?.steps?.slice(0, 3).map((step, index) => (
                  <div className="rail-file is-plain" key={step.id || index}>
                    <span className="rail-step-dot">{step.status === 'done' ? <Icon name="check" /> : index + 1}</span>
                    <span>{step.title}</span>
                  </div>
                ))}
              </RailSection>
            )}

            <RailSection
              id="next"
              label="下一条消息"
              meta={replies.length ? `最近回答 ${formatTime(replies[replies.length - 1]?.createdAt)}` : ''}
              folded={Boolean(folded.next)}
              onToggle={() => setFolded((current) => ({ ...current, next: !current.next }))}
            >
              <div className="rail-kpis">
                <div><strong>{props.messages.filter((message) => message.role === 'assistant').length}</strong><span>回答</span></div>
                <div><strong>{tools.length}</strong><span>工具调用</span></div>
                <div><strong>{props.streaming ? '运行中' : '就绪'}</strong><span>状态</span></div>
              </div>
            </RailSection>
          </>
        )}

        {tab === 'plan' && (
          <section className="rail-card rail-plan">
            <div className="rail-card-head">
              <strong>{plan?.title || '暂无任务计划'}</strong>
              {plan?.status && <span className={`plan-status is-${plan.status}`}>{planLabel(plan.status)}</span>}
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
            {!selected && <p className="rail-muted">选择一条回答，查看它当时的思考、工具和产物。</p>}
            {selected && reasoning && (
              <div className="rail-process-block">
                <strong>思考</strong>
                <p>{trim(reasoning, 1200)}</p>
              </div>
            )}
            {tools.length === 0 && selected && <p className="rail-muted">这条回答没有记录工具调用。</p>}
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
        <button type="button" className="icon-button" title="回到对话摘要" aria-label="回到对话摘要" onClick={() => { setTab('summary'); setFolded({}) }}>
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
    </aside>
  )
}

function RailSection({ id, label, meta, more, folded, onToggle, children }: {
  id: string
  label: string
  meta?: string
  more?: { label: string; onOpen: () => void }
  folded: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <section className={`rail-sec${folded ? ' is-folded' : ''}`} data-section={id}>
      <div className="rail-sec-head">
        <button type="button" className="rail-sec-toggle" aria-expanded={!folded} onClick={onToggle} title={folded ? `展开${label}` : `收起${label}`}>
          <span className="rail-sec-caret" aria-hidden="true"><Icon name="chevron" /></span>
          <strong>{label}</strong>
          {meta && <span className="rail-sec-meta">{meta}</span>}
        </button>
        {more && (
          <button type="button" className="rail-more" onClick={more.onOpen}>{more.label}</button>
        )}
      </div>
      {!folded && <div className="rail-sec-body">{children}</div>}
    </section>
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
