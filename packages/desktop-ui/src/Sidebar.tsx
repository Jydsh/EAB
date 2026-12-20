import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { LocalProjectView, SessionSummary } from './api'
import type { ChatSearchHit, ChatSearchResult, PersonView } from './api'
import { Icon } from './Icons'
import { UserAvatar } from './UserAvatar'
import { taskDotTone, taskStatusMeta } from './TaskWorkspace'
import { SidebarLoadingRows } from './Skeleton'
import { captureOverlayTrigger, closeOverlayOnEscape, restoreOverlayTrigger, trapOverlayTab } from './overlayTrap'

interface SidebarProps {
  person: PersonView | null
  personAvatarUrl?: string
  roles: string[]
  sessions: SessionSummary[]
  projects: LocalProjectView[]
  sessionsLoading: boolean
  onSearchSessions: (query: string, limit?: number) => Promise<ChatSearchResult>
  activeId: string
  activeProjectId?: string
  collapsed: boolean
  view: 'chat' | 'project' | 'workbench' | 'schedules' | 'library' | 'cloud' | 'approvals'
  onNewChat: () => void
  onNewTask: () => void
  onOpenProject: (project: LocalProjectView) => void
  onNewProjectChat: (project: LocalProjectView) => void
  onOpenProjectFolder: (project: LocalProjectView) => void
  onOpenProjectWorkspace: (project: LocalProjectView) => void
  onRenameProject: (project: LocalProjectView) => void
  onDeleteProject: (project: LocalProjectView) => void
  onOpenWorkbench: () => void
  onOpenTeam: () => void
  onOpenSchedules: () => void
  onOpenPlugins: () => void
  onOpenCloud: () => void
  onOpenApprovals: () => void
  onOpenWorkspace?: () => void
  workspaceEntryVisible?: boolean
  canOpenConsole?: boolean
  /** 管理后台走一次性入口票据，由主进程开后台窗口；没有这个回调时退回系统浏览器。 */
  onOpenConsole?: () => void
  onOpenSettings: () => void
  onSelectSession: (id: string) => void
  onPinSession: (id: string, pinned: boolean) => void
  onArchiveSession: (id: string, archived: boolean) => void
  onRenameSession: (id: string, title: string) => void
  onDeleteSession: (id: string) => void
  /** 批量归档 / 批量删除：勾选模式下对选中集合一次性提交。 */
  onBulkArchive: (ids: string[], archived: boolean) => void
  onBulkDelete: (ids: string[]) => void
  onExportSession: (id: string) => void
  onExternal: (path: string) => void
  onLogout: () => void
  /** 会话历史的前后跳：桌面端把它放在左栏品牌行右侧，与服务端网页版的位置一致。 */
  canHistoryBack: boolean
  canHistoryForward: boolean
  onHistoryBack: () => void
  onHistoryForward: () => void
}

export function Sidebar(props: SidebarProps) {
  const [query, setQuery] = useState('')
  const [searchHits, setSearchHits] = useState<Record<string, ChatSearchHit>>({})
  const [searching, setSearching] = useState(false)
  const searchSeqRef = useRef(0)
  /** 顶栏搜索按钮打开的是居中命令面板，不是左栏内联输入框。 */
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteFilter, setPaletteFilter] = useState<'all' | 'chat' | 'message'>('all')
  const [paletteIndex, setPaletteIndex] = useState(-1)
  const paletteRef = useRef<HTMLDivElement | null>(null)
  const paletteInputRef = useRef<HTMLInputElement | null>(null)
  const paletteTriggerRef = useRef<HTMLElement | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set())
  const [showArchived, setShowArchived] = useState(false)
  const [sessionMenu, setSessionMenu] = useState<{ id: string; left: number; top: number } | null>(null)
  const [projectMenu, setProjectMenu] = useState<{ id: string; left: number; top: number } | null>(null)
  const [renameId, setRenameId] = useState('')
  const [renameText, setRenameText] = useState('')
  const moreRef = useRef<HTMLDivElement | null>(null)
  const brandRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const projectMenuRef = useRef<HTMLDivElement | null>(null)
  // 菜单项自己会随菜单消失，不能拿它当回焦目标；打开时记下常驻的触发按钮。
  const renameTriggerRef = useRef<HTMLElement | null>(null)
  const projectMenuAnchorRef = useRef<HTMLElement | null>(null)
  // 会话行勾选：点到行尾那枚勾选框就进勾选模式，之后行体点击改为切换勾选，不再打开会话。
  const [bulkMode, setBulkMode] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const bulkTriggerRef = useRef<HTMLElement | null>(null)

  function enterBulk(id: string, trigger: HTMLElement | null) {
    bulkTriggerRef.current = trigger || captureOverlayTrigger()
    setBulkMode(true)
    setPicked(new Set([id]))
  }

  function togglePick(id: string) {
    setPicked((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function exitBulk() {
    const anchor = bulkTriggerRef.current
    bulkTriggerRef.current = null
    setBulkMode(false)
    setPicked(new Set())
    setTimeout(() => {
      if (anchor && anchor.isConnected) anchor.focus()
    }, 0)
  }

  /** 「更多」里选完一项就收起菜单，并把焦点还给「更多」按钮——否则焦点掉到 body。 */
  function closeMore(restoreFocus = true) {
    setMoreOpen(false)
    if (restoreFocus) setTimeout(() => moreRef.current?.querySelector<HTMLButtonElement>('.side-nav-more')?.focus(), 0)
  }

  function openPalette(trigger: HTMLElement | null) {
    paletteTriggerRef.current = trigger
    setQuery('')
    setPaletteFilter('all')
    setPaletteIndex(-1)
    setPaletteOpen(true)
    // 面板挂载后把光标放进搜索框：点击触发按钮时焦点先落在按钮上，光靠 autoFocus 不可靠。
    window.setTimeout(() => paletteInputRef.current?.focus(), 40)
  }

  function closePalette() {
    const trigger = paletteTriggerRef.current
    paletteTriggerRef.current = null
    setPaletteOpen(false)
    setQuery('')
    setTimeout(() => {
      if (trigger && trigger.isConnected) trigger.focus()
    }, 0)
  }

  useEffect(() => {
    if (!moreOpen && !sessionMenu && !projectMenu) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node
      if (moreRef.current?.contains(target) || brandRef.current?.contains(target) || menuRef.current?.contains(target) || projectMenuRef.current?.contains(target)) return
      setMoreOpen(false)
      setSessionMenu(null)
      setProjectMenu(null)
    }
    // Escape 只收层、不改动页面状态，焦点回到当初打开它的那颗按钮。
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (moreOpen) {
        event.preventDefault()
        closeMore()
        return
      }
      if (sessionMenu) {
        event.preventDefault()
        setSessionMenu(null)
        restoreOverlayTrigger(renameTriggerRef.current)
        return
      }
      if (projectMenu) {
        event.preventDefault()
        setProjectMenu(null)
        restoreOverlayTrigger(projectMenuAnchorRef.current)
      }
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [moreOpen, sessionMenu, projectMenu])

  // 标题本地即时过滤；正文命中走服务端 /api/chat/search，晚到的旧查询不能覆盖新结果。
  useEffect(() => {
    const word = query.trim()
    const seq = ++searchSeqRef.current
    if (!word) {
      setSearchHits({})
      setSearching(false)
      return
    }
    setSearching(true)
    const timer = setTimeout(() => {
      props.onSearchSessions(word, 20)
        .then((result) => {
          if (seq !== searchSeqRef.current) return
          const next: Record<string, ChatSearchHit> = {}
          for (const item of result.items || []) {
            if (item?.sessionId) next[item.sessionId] = item
          }
          setSearchHits(next)
        })
        .catch(() => {
          if (seq !== searchSeqRef.current) return
          setSearchHits({})
        })
        .finally(() => {
          if (seq === searchSeqRef.current) setSearching(false)
        })
    }, 260)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  // 勾选模式下 Escape 退出勾选；菜单/弹层还开着时让它们先收。
  useEffect(() => {
    if (!bulkMode) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (moreOpen || sessionMenu || projectMenu || renameId) return
      event.preventDefault()
      exitBulk()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkMode, moreOpen, sessionMenu, projectMenu, renameId])

  const activeProjectSpaceId = props.activeProjectId || props.sessions.find((session) => session.id === props.activeId)?.spaceId || ''

  useEffect(() => {
    if (!activeProjectSpaceId) return
    setExpandedProjects((current) => {
      if (current.has(activeProjectSpaceId)) return current
      const next = new Set(current)
      next.add(activeProjectSpaceId)
      return next
    })
  }, [activeProjectSpaceId])

  const activeSessions = props.sessions.filter((session) => !session.archivedAt)
  const archivedSessions = props.sessions
    .filter((session) => Boolean(session.archivedAt))
    .sort((a, b) => Date.parse(b.archivedAt || '') - Date.parse(a.archivedAt || ''))
  const projectIds = new Set(props.projects.map((project) => project.id))
  const belongsToProject = (session: SessionSummary) => Boolean(session.spaceId && projectIds.has(session.spaceId))
  // 搜索已经搬到居中命令面板，左栏列表不再随输入变短。
  const filteredAll = activeSessions
  // 项目会话归到「项目」分组，最近只留不属于任何项目的对话，避免同一行出现两次。
  const filtered = filteredAll.filter((session) => !belongsToProject(session))
  // 抽屉只有「项目」和「最近」两块：工作任务不再单列，和对话一起进最近，按置顶+更新时间排。
  const chatSessions = filtered
  const pinned = chatSessions.filter((session) => session.pinnedAt)
  const recent = chatSessions.filter((session) => !session.pinnedAt)
  /** 勾选模式下「全选」的范围：当前未归档的全部会话（含项目内的）。 */
  const selectableIds = filteredAll.map((session) => session.id)

  function projectSessions(projectId: string) {
    return filteredAll
      .filter((session) => session.spaceId === projectId)
      .sort((a, b) => {
        if (Boolean(a.pinnedAt) !== Boolean(b.pinnedAt)) return a.pinnedAt ? -1 : 1
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      })
  }

  function toggleProject(projectId: string) {
    setExpandedProjects((current) => {
      const next = new Set(current)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }

  // ---- 居中命令面板（点左栏搜索图标打开）----
  const paletteWord = query.trim().toLowerCase()
  const quickActions: Array<{ key: string; label: string; icon: string; run: () => void }> = [
    { key: 'new-task', label: '新工作任务', icon: 'compose', run: props.onNewTask },
    { key: 'new-chat', label: '新对话', icon: 'plus', run: props.onNewChat },
    { key: 'workbench', label: '打开工作台', icon: 'grid', run: props.onOpenWorkbench },
    { key: 'cloud', label: '打开云空间', icon: 'cloud', run: props.onOpenCloud },
  ]
  const paletteRecent = [...activeSessions]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 12)
  const paletteRows = paletteWord
    ? activeSessions
      .map((session) => ({
        session,
        hit: searchHits[session.id] || null,
        titleHit: session.title.toLowerCase().includes(paletteWord),
      }))
      .filter((row) => {
        if (paletteFilter === 'message') return Boolean(row.hit && row.hit.matchedIn === 'message')
        if (paletteFilter === 'chat') return row.titleHit
        return row.titleHit || Boolean(row.hit)
      })
      .sort((a, b) => Number(b.titleHit) - Number(a.titleHit))
    : []
  const paletteItems: Array<{ kind: 'action' | 'session'; run: () => void }> = paletteWord
    ? paletteRows.map((row) => ({ kind: 'session' as const, run: () => props.onSelectSession(row.session.id) }))
    : [
      ...quickActions.map((action) => ({ kind: 'action' as const, run: action.run })),
      ...paletteRecent.map((session) => ({ kind: 'session' as const, run: () => props.onSelectSession(session.id) })),
    ]

  function runPaletteItem(index: number) {
    // 键盘还没移动过光标时直接回车，按惯例执行第一条。
    const item = paletteItems[index < 0 ? 0 : index]
    if (!item) return
    closePalette()
    item.run()
  }

  function paletteKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closePalette()
      return
    }
    if (event.key === 'Tab') {
      trapOverlayTab(event, event.currentTarget)
      return
    }
    const total = paletteItems.length
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setPaletteIndex((index) => (total ? index < 0 ? 0 : (index + 1) % total : 0))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setPaletteIndex((index) => (total ? index < 0 ? total - 1 : (index - 1 + total) % total : 0))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      runPaletteItem(paletteIndex)
    }
  }

  // 项目操作菜单贴着该行弹出，但不像豆包那样锁在侧栏里：菜单从行右侧往外伸，可以盖到中间对话区，
  // 只要不越出窗口。位置同时按「行 + 三点按钮」两种触发对齐。
  function openProjectMenu(projectId: string, anchorElement: HTMLElement) {
    const row = anchorElement.closest<HTMLElement>('.side-project-row') ?? anchorElement
    const anchor = row.getBoundingClientRect()
    projectMenuAnchorRef.current = anchorElement
    setSessionMenu(null)
    setMoreOpen(false)
    setProjectMenu((current) => {
      if (current?.id === projectId) return null
      const width = 208
      const height = 232
      const left = Math.max(8, Math.min(anchor.right - 48, window.innerWidth - width - 8))
      const below = anchor.bottom + 4
      const top = below + height > window.innerHeight - 8 ? Math.max(8, anchor.top - height - 4) : below
      return { id: projectId, left, top }
    })
  }

  function closeProjectMenu() {
    setProjectMenu(null)
  }

  /** 会话操作菜单同理：选完一项收起，焦点回到该行的「操作」按钮。 */
  function closeSessionMenu(restoreFocus = true) {
    setSessionMenu(null)
    if (restoreFocus) restoreOverlayTrigger(renameTriggerRef.current)
  }

  /** 会话操作菜单贴着行尾「操作」按钮弹出；下方放不下就翻到上方，始终留在窗口内。 */
  function openSessionMenu(sessionId: string, anchorElement: HTMLElement) {
    const rect = anchorElement.getBoundingClientRect()
    renameTriggerRef.current = anchorElement
    setMoreOpen(false)
    setProjectMenu(null)
    setSessionMenu((current) => {
      if (current?.id === sessionId) return null
      const width = 168
      const height = 180
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))
      const below = rect.bottom + 4
      const top = below + height > window.innerHeight - 8 ? Math.max(8, rect.top - height - 4) : below
      return { id: sessionId, left, top }
    })
  }

  function beginRename(session: SessionSummary) {
    setSessionMenu(null)
    // 触发控件已经在打开菜单时记下（菜单项自己会随菜单一起消失，不能拿它当回焦目标）。
    if (!renameTriggerRef.current) renameTriggerRef.current = captureOverlayTrigger()
    setRenameId(session.id)
    setRenameText(session.title)
  }

  function closeRename() {
    setRenameId('')
    restoreOverlayTrigger(renameTriggerRef.current)
  }

  function submitRename() {
    const title = renameText.trim()
    if (!title) return closeRename()
    props.onRenameSession(renameId, title)
    closeRename()
  }

  if (props.collapsed) return null

  return (
    <aside className="sidebar" aria-label="EAB 主导航">
      <div className="side-fixed">
        {/* 顶部品牌行：产品名 + 搜索。后退/前进已上移到顶栏左段，这里不再重复。 */}
        <div className="side-brand-row">
          <button ref={brandRef} type="button" className="side-brand" title="打开工作台" onClick={props.onOpenWorkbench}>
            <span className="side-brand-logo" aria-hidden="true">EAB</span>
            <span className="side-brand-name">企业AI智能体基座</span>
            <span className="side-brand-chevron" aria-hidden="true">›</span>
          </button>
          <div className="side-brand-actions">
            <button type="button" className="icon-button" title="搜索对话" onClick={(event) => openPalette(event.currentTarget)}>
              <Icon name="search" />
            </button>
          </div>
        </div>

        {/* 用户卡跟网页版一样贴在顶部品牌行下面：头像 + 姓名/角色 + 在线点，点进设置。 */}
        <div className="side-user-top">
          <div className="side-user-card" role="button" tabIndex={0} onClick={props.onOpenSettings}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') props.onOpenSettings() }}>
            <UserAvatar className="avatar lg" name={props.person?.name} src={props.personAvatarUrl} />
            <span className="side-user-meta">
              <strong>{props.person?.name || '已登录'}</strong>
              {props.person?.deptName && <small>{props.person.deptName}</small>}
            </span>
            <span className="side-user-status" title="当前在线" />
          </div>
        </div>

        {/* 一级入口与桌面端工作台同构：常驻入口平铺成图标行，平台入口与账号动作留在「更多」。 */}
        <nav className="side-nav">
          <button type="button" className="side-nav-item" onClick={props.onNewTask}>
            <span className="side-nav-icon"><Icon name="compose" /></span>
            <span className="side-nav-label">新工作任务</span>
          </button>
          <button type="button" className="side-nav-item" onClick={props.onNewChat}>
            <span className="side-nav-icon"><Icon name="plus" /></span>
            <span className="side-nav-label">新对话</span>
          </button>
          <button type="button" className={`side-nav-item${props.view === 'workbench' ? ' is-active' : ''}`} onClick={props.onOpenWorkbench}>
            <span className="side-nav-icon"><Icon name="grid" /></span>
            <span className="side-nav-label">工作台</span>
          </button>
          <button type="button" className={`side-nav-item${props.view === 'schedules' ? ' is-active' : ''}`} onClick={props.onOpenSchedules}>
            <span className="side-nav-icon"><Icon name="clock" /></span>
            <span className="side-nav-label">定时任务</span>
          </button>
          <button type="button" className={`side-nav-item${props.view === 'library' ? ' is-active' : ''}`} onClick={props.onOpenPlugins}>
            <span className="side-nav-icon"><Icon name="layers" /></span>
            <span className="side-nav-label">插件·技能·伙伴</span>
          </button>
          <div className="side-more-wrap" ref={moreRef}>
            <button
              type="button"
              className="side-nav-item side-nav-more"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            >
              <span className="side-nav-icon"><Icon name="more" /></span>
              <span className="side-nav-label">更多</span>
              <span className="side-nav-chevron" aria-hidden="true">›</span>
            </button>
            {moreOpen && (
              <div className="side-more-menu" role="menu" aria-label="更多操作">
                <button type="button" role="menuitem" onClick={() => { closeMore(); props.onExternal('/projects') }}>
                  <span><Icon name="grid" /></span>新建项目
                </button>
                <button type="button" role="menuitem" onClick={() => { closeMore(); props.onOpenTeam() }}>
                  <span><Icon name="layers" /></span>打开 Agent 团队
                </button>
                <button type="button" role="menuitem" className={props.view === 'cloud' ? 'is-active' : ''} onClick={() => { closeMore(); props.onOpenCloud() }}>
                  <span><Icon name="cloud" /></span>打开云空间
                </button>
                {props.workspaceEntryVisible && (
                  <button type="button" role="menuitem" title="在当前任务的工作台标签里打开项目目录" onClick={() => { closeMore(); props.onOpenWorkspace?.() }}>
                    <span><Icon name="monitor" /></span>打开工作空间
                  </button>
                )}
                <button type="button" role="menuitem" className={props.view === 'approvals' ? 'is-active' : ''} onClick={() => { closeMore(); props.onOpenApprovals() }}>
                  <span><Icon name="check" /></span>打开审批
                </button>
                {props.canOpenConsole && (
                  <button type="button" role="menuitem" onClick={() => { closeMore(); props.onOpenConsole ? props.onOpenConsole() : props.onExternal('/admin') }}>
                    <span><Icon name="grid" /></span>管理后台
                  </button>
                )}
                <button type="button" role="menuitem" onClick={() => { closeMore(); props.onExternal('/observe.html') }}>
                  <span><Icon name="share" /></span>共享画面
                </button>
                <i className="side-menu-sep" aria-hidden="true" />
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); props.onOpenSettings() }}>
                  <span><Icon name="gear" /></span>设置
                </button>

              </div>
            )}
          </div>
        </nav>
      </div>

      <div className="side-scroll">
        {bulkMode && (
          <div className="side-bulk-bar" role="region" aria-label="批量操作">
            <span className="side-bulk-count">已选 {picked.size}</span>
            <div className="side-bulk-actions">
              <button
                type="button"
                onClick={() => setPicked(picked.size >= selectableIds.length && selectableIds.length > 0 ? new Set() : new Set(selectableIds))}
              >
                {picked.size >= selectableIds.length && selectableIds.length > 0 ? '清空' : '全选'}
              </button>
              <button
                type="button"
                disabled={picked.size === 0}
                onClick={() => {
                  const ids = [...picked]
                  exitBulk()
                  props.onBulkArchive(ids, true)
                }}
              >
                归档
              </button>
              <button
                type="button"
                className="is-danger"
                disabled={picked.size === 0}
                onClick={() => {
                  const ids = [...picked]
                  exitBulk()
                  props.onBulkDelete(ids)
                }}
              >
                删除
              </button>
              <button type="button" className="side-bulk-exit" title="退出勾选" aria-label="退出勾选" onClick={exitBulk}>
                <Icon name="close" />
              </button>
            </div>
          </div>
        )}
        {props.projects.length > 0 && (
          <div className="side-section side-projects-section">
            <div className="side-section-title-row">
              <span className="side-section-title">项目</span>
            </div>
            {props.projects.map((project) => {
              const linked = projectSessions(project.id)
              const expanded = expandedProjects.has(project.id)
              const active = project.id === props.activeProjectId || linked.some((session) => session.id === props.activeId)
              return (
                <div className={`side-project-group${expanded ? ' is-open' : ''}${active ? ' is-active' : ''}`} key={project.id}>
                  <div className={`side-project-shell${active ? ' is-active' : ''}${projectMenu?.id === project.id ? ' is-menu-open' : ''}`}>
                    <button
                      type="button"
                      className={`side-project-row${active ? ' is-active' : ''}`}
                      onClick={() => toggleProject(project.id)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        openProjectMenu(project.id, event.currentTarget)
                      }}
                      title={project.rootPath || project.name}
                      aria-expanded={expanded}
                      aria-haspopup="menu"
                    >
                      <span className="side-project-icon"><Icon name="folder" /></span>
                      <span className="side-project-name">{project.name}</span>
                    </button>
                    {/* 行尾三点：与右键同一份菜单，鼠标停到行上才出现。 */}
                    <button
                      type="button"
                      className="side-project-more"
                      title="项目操作"
                      aria-label={`${project.name} 操作`}
                      aria-haspopup="menu"
                      onClick={(event) => {
                        event.stopPropagation()
                        openProjectMenu(project.id, event.currentTarget)
                      }}
                    >
                      <Icon name="more" />
                    </button>
                  </div>
                  {expanded && linked.length > 0 && (
                    <div className="side-project-children">
                      {linked.map((session) => renderSession(session, Boolean(session.pinnedAt), true))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        <div className="side-section">
          <div className="side-section-title-row">
            <span className="side-section-title">最近</span>
            <button type="button" className="side-search-toggle" title="搜索对话" onClick={(event) => openPalette(event.currentTarget)}>
              <Icon name="search" />
            </button>
          </div>
          {props.sessionsLoading && props.sessions.length === 0 && <SidebarLoadingRows />}
          {!props.sessionsLoading && chatSessions.length === 0 && (
            <div className="side-empty">
              {archivedSessions.length > 0 ? '对话已全部归档' : '还没有对话'}
            </div>
          )}
          {[...pinned, ...recent].map((session) => renderSession(session, Boolean(session.pinnedAt)))}

          {archivedSessions.length > 0 && (
            <div className="side-section side-archived-section">
              <button
                type="button"
                className="side-archived-toggle"
                aria-expanded={showArchived}
                onClick={() => setShowArchived((open) => !open)}
              >
                <span className="side-section-title">已归档</span>
                <span className="side-archived-count">{archivedSessions.length}</span>
                <span className={`side-archived-chevron${showArchived ? ' is-open' : ''}`} aria-hidden="true">›</span>
              </button>
              {showArchived && archivedSessions.map((session) => renderSession(session, false, false, true))}
            </div>
          )}
        </div>
      </div>

      {projectMenu && (() => {
        const project = props.projects.find((item) => item.id === projectMenu.id)
        if (!project) return null
        return (
          <div
            className="side-project-menu"
            ref={projectMenuRef}
            role="menu"
            aria-label={`${project.name} 项目操作`}
            style={{ left: projectMenu.left, top: projectMenu.top }}
          >
            <button type="button" role="menuitem" onClick={() => { closeProjectMenu(); props.onNewProjectChat(project) }}>
              <Icon name="plus" />新建对话
            </button>
            <button type="button" role="menuitem" onClick={() => { closeProjectMenu(); props.onOpenProject(project) }}>
              <Icon name="home" />项目主页
            </button>
            {project.origin === 'local' && (
              <>
                <button type="button" role="menuitem" onClick={() => { closeProjectMenu(); props.onOpenProjectWorkspace(project) }}>
                  <Icon name="directory" />文件工作区
                </button>
                <button type="button" role="menuitem" onClick={() => { closeProjectMenu(); props.onOpenProjectFolder(project) }}>
                  <Icon name="folder" />打开文件夹
                </button>
              </>
            )}
            <button type="button" role="menuitem" onClick={() => { closeProjectMenu(); props.onRenameProject(project) }}>
              <Icon name="rename" />重命名
            </button>
            <button type="button" role="menuitem" className="is-danger" onClick={() => { closeProjectMenu(); props.onDeleteProject(project) }}>
              <Icon name="trash" />{project.origin === 'cloud' ? '删除项目' : '移除项目'}
            </button>
          </div>
        )
      })()}

      {sessionMenu && (
        <div
          className="side-session-menu"
          ref={menuRef}
          role="menu"
          aria-label="对话操作"
          style={{ left: sessionMenu.left, top: sessionMenu.top }}
        >
          {(() => {
            const session = props.sessions.find((item) => item.id === sessionMenu.id)
            if (!session) return null
            return (
              <>
                <button type="button" role="menuitem" onClick={() => { closeSessionMenu(); props.onPinSession(session.id, !session.pinnedAt) }}>
                  <Icon name="pin" />{session.pinnedAt ? '取消置顶' : '置顶对话'}
                </button>
                <button type="button" role="menuitem" onClick={() => beginRename(session)}>
                  <Icon name="rename" />重命名
                </button>
                <button type="button" role="menuitem" onClick={() => { closeSessionMenu(); props.onExportSession(session.id) }}>
                  <Icon name="download" />导出 Markdown
                </button>
                <button type="button" role="menuitem" onClick={() => { closeSessionMenu(); props.onArchiveSession(session.id, !session.archivedAt) }}>
                  <Icon name="archive" />{session.archivedAt ? '取消归档' : '归档对话'}
                </button>
                <button type="button" role="menuitem" className="is-danger" onClick={() => { closeSessionMenu(); props.onDeleteSession(session.id) }}>
                  <Icon name="trash" />删除对话
                </button>
              </>
            )
          })()}
        </div>
      )}

      {paletteOpen && (
        <div
          className="search-layer"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget) closePalette() }}
        >
          <div className="search-panel" role="dialog" aria-modal="true" aria-label="搜索对话与消息" ref={paletteRef} onKeyDown={paletteKeyDown}>
            <div className="search-panel-bar">
              <span className="search-panel-icon" aria-hidden="true"><Icon name="search" /></span>
              <input
                ref={paletteInputRef}
                className="search-panel-input"
                value={query}
                aria-label="搜索对话与消息"
                placeholder="搜索对话与消息"
                onChange={(event) => {
                  setQuery(event.target.value)
                  setPaletteIndex(-1)
                }}
              />
              <button type="button" className="icon-button" title="关闭搜索" aria-label="关闭搜索" onClick={closePalette}>
                <Icon name="close" />
              </button>
            </div>

            <div className="search-panel-chips" role="group" aria-label="搜索范围">
              {([['all', '全部'], ['chat', '对话'], ['message', '消息']] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`search-chip${paletteFilter === key ? ' is-active' : ''}`}
                  aria-pressed={paletteFilter === key}
                  onClick={() => {
                    setPaletteFilter(key)
                    setPaletteIndex(-1)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="search-panel-body">
              {!paletteWord && (
                <>
                  <div className="search-group-title">快速操作</div>
                  {quickActions.map((action, index) => (
                    <button
                      key={action.key}
                      type="button"
                      className={`search-row${paletteIndex === index ? ' is-active' : ''}`}
                      onMouseEnter={() => setPaletteIndex(index)}
                      onClick={() => { closePalette(); action.run() }}
                    >
                      <Icon name={action.icon} />
                      <span className="search-row-title">{action.label}</span>
                    </button>
                  ))}
                  <div className="search-group-title">最近对话</div>
                  {paletteRecent.map((session, offset) => {
                    const index = quickActions.length + offset
                    return (
                      <button
                        key={session.id}
                        type="button"
                        className={`search-row${paletteIndex === index ? ' is-active' : ''}`}
                        onMouseEnter={() => setPaletteIndex(index)}
                        onClick={() => { closePalette(); props.onSelectSession(session.id) }}
                      >
                        <Icon name={session.projectMode === 'task' ? 'compose' : 'chat'} />
                        <span className="search-row-title">{session.title}</span>
                        <span className="search-row-meta">{paletteTime(session.updatedAt)}</span>
                      </button>
                    )
                  })}
                  {paletteRecent.length === 0 && <div className="search-empty">还没有对话</div>}
                </>
              )}

              {paletteWord && (
                <>
                  <div className="search-group-title">
                    {searching ? '正在检索…' : paletteRows.length > 0 ? `${paletteRows.length} 条结果` : '结果'}
                  </div>
                  {paletteRows.map((row, index) => (
                    <button
                      key={row.session.id}
                      type="button"
                      className={`search-row${paletteIndex === index ? ' is-active' : ''}${row.hit && !row.titleHit ? ' is-snippet' : ''}`}
                      onMouseEnter={() => setPaletteIndex(index)}
                      onClick={() => { closePalette(); props.onSelectSession(row.session.id) }}
                    >
                      <Icon name={row.session.projectMode === 'task' ? 'compose' : 'chat'} />
                      <span className="search-row-main">
                        <span className="search-row-title">{row.session.title}</span>
                        {row.hit && <span className="search-row-snippet">{row.hit.snippet}</span>}
                      </span>
                      <span className="search-row-meta">{row.hit ? paletteTime(new Date(row.hit.at).toISOString()) : paletteTime(row.session.updatedAt)}</span>
                    </button>
                  ))}
                  {!searching && paletteRows.length === 0 && (
                    <div className="search-empty">没有匹配「{query.trim()}」的对话</div>
                  )}
                </>
              )}
            </div>

            <div className="search-panel-foot">
              <span>退出搜索 <kbd>esc</kbd></span>
              <span>移动光标 <kbd>↑</kbd><kbd>↓</kbd></span>
              <span>选择条目 <kbd>↵</kbd></span>
            </div>
          </div>
        </div>
      )}

      {renameId && (
        <div className="side-rename-layer" role="dialog" aria-modal="true" aria-label="重命名对话" onKeyDown={(event) => { if (closeOverlayOnEscape(event, closeRename, renameTriggerRef.current)) return; trapOverlayTab(event, event.currentTarget) }}>
          <form className="side-rename-card" onSubmit={(event) => { event.preventDefault(); submitRename() }}>
            <strong>重命名对话</strong>
            <input autoFocus value={renameText} maxLength={60} onChange={(event) => setRenameText(event.target.value)} />
            <div>
              <button type="button" onClick={closeRename}>取消</button>
              <button type="submit" className="primary">保存</button>
            </div>
          </form>
        </div>
      )}

    </aside>
  )

  function renderSession(session: SessionSummary, isPinned: boolean, nested = false, archived = false) {
    const active = session.id === props.activeId
    const pickedOn = picked.has(session.id)
    const taskStatus = session.workTask?.aggregateStatus
    const taskTone = taskDotTone(taskStatus)
    const taskMeta = taskStatusMeta(taskStatus)
    const alreadyRead = Boolean(session.lastReadAt && session.lastReadAt >= (session.workTask?.latestUpdatedAt || 0))
    const showTaskDot = Boolean(taskTone) && !alreadyRead
    const hit = searchHits[session.id]
    const snippet = hit?.matchedIn === 'message' ? hit.snippet : ''
    return (
      <div
        className={`side-session${active ? ' active' : ''}${nested ? ' is-nested' : ''}${snippet ? ' is-hit' : ''}${archived ? ' is-archived' : ''}${bulkMode ? ' is-bulk' : ''}${pickedOn ? ' is-picked' : ''}`}
        key={session.id}
        onContextMenu={(event) => {
          event.preventDefault()
          if (bulkMode) return
          // 右键等价于点行尾的「操作」：同一份菜单、同一个落点，位置仍贴着这一行。
          const row = event.currentTarget
          const anchor = row.querySelector<HTMLElement>('.side-session-more') ?? row.querySelector<HTMLElement>('.side-session-main')
          if (anchor) openSessionMenu(session.id, anchor)
        }}
      >
        <button
          type="button"
          className="side-session-main"
          onClick={() => {
            if (bulkMode) {
              togglePick(session.id)
              return
            }
            props.onSelectSession(session.id)
          }}
          title={session.title}
        >
          {bulkMode ? (
            <span className={`side-pick${pickedOn ? ' is-on' : ''}`} aria-hidden="true">
              {pickedOn && <Icon name="check" />}
            </span>
          ) : (
            <span className={`side-session-icon${session.projectMode === 'task' ? ' is-task' : ''}`} aria-hidden="true">
              <Icon name={archived ? 'archive' : session.projectMode === 'task' ? 'compose' : 'chat'} />
            </span>
          )}
          {showTaskDot && <span className={`side-task-dot is-${taskTone}`} title={`任务${taskMeta.label}`} aria-label={`任务${taskMeta.label}`} />}
          {isPinned && <span className="side-session-pin" aria-hidden="true"><Icon name="pin" /></span>}
          <span className="side-session-copy">
            <SessionTitle title={session.title || '新对话'} />
            {snippet && <span className="side-session-snippet">{snippet}</span>}
          </span>
          {session.unread && <span className="side-session-unread" aria-label="未读" />}
        </button>
        {bulkMode ? null : archived ? (
          <button
            type="button"
            className="side-session-restore"
            title="取消归档"
            onClick={(event) => {
              event.stopPropagation()
              props.onArchiveSession(session.id, false)
            }}
          >
            恢复
          </button>
        ) : (
          <span className="side-session-actions">
            <button
              type="button"
              className="side-session-pick-trigger"
              title="选择对话"
              aria-label={`选择 ${session.title || '新对话'}`}
              onClick={(event) => {
                event.stopPropagation()
                enterBulk(session.id, event.currentTarget)
              }}
            >
              <Icon name="check" />
            </button>
            <button
              type="button"
              className="side-session-more"
              title="对话操作"
              aria-label={`${session.title} 操作`}
              onClick={(event) => {
                event.stopPropagation()
                openSessionMenu(session.id, event.currentTarget)
              }}
            >
              <Icon name="more" />
            </button>
          </span>
        )}
      </div>
    )
  }
}

/** 命令面板里的时间：当天只给时分，更早给月日。 */
function paletteTime(value?: string) {
  const at = value ? Date.parse(value) : 0
  if (!at) return ''
  const date = new Date(at)
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  const pad = (value: number) => String(value).padStart(2, '0')
  if (sameDay) return `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 只有标题真的超宽才复制一份做悬停循环滚动，短标题保持单份，避免视觉上重复。 */
function SessionTitle({ title }: { title: string }) {
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const textRef = useRef<HTMLSpanElement | null>(null)
  const [overflow, setOverflow] = useState(false)
  const [duration, setDuration] = useState(12)

  useEffect(() => {
    const measure = () => {
      const wrap = wrapRef.current
      const text = textRef.current
      if (!wrap || !text) return
      const width = text.offsetWidth
      setOverflow(width > wrap.clientWidth - 4)
      setDuration(Math.min(24, Math.max(8, Math.round(width / 26))))
    }
    measure()
    const observer = new ResizeObserver(measure)
    if (wrapRef.current) observer.observe(wrapRef.current)
    return () => observer.disconnect()
  }, [title])

  return (
    <span ref={wrapRef} className={`side-session-title${overflow ? ' can-scroll' : ''}`}>
      <span
        className="session-title-track"
        style={{ '--title-marquee-duration': `${duration}s` } as CSSProperties}
      >
        <span ref={textRef} className="session-title-copy">
          {title}
        </span>
        {overflow && (
          <span className="session-title-copy session-title-copy-dup" aria-hidden="true">
            {title}
          </span>
        )}
      </span>
    </span>
  )
}


