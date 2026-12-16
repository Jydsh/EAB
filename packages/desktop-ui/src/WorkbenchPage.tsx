import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import type {
  LocalProjectView,
  WorkTask,
  WorkTaskArtifact,
  WorkTaskChange,
  WorkTaskDetail,
  WorkTaskEvent,
  WorkTaskRun,
  WorkTaskStatus,
} from './api'
import { createClient } from './api'
import { desktopBridge } from './desktop'
import { Icon } from './Icons'
import { ConfirmLayer } from './ConfirmLayer'
import { PageSkeleton, useDelayedLoading } from './Skeleton'
import { tablistKeyDown } from './tablist'
import { trapOverlayTab } from './overlayTrap'

type Client = ReturnType<typeof createClient>

interface WorkbenchPageProps {
  client: Client
  onClose: () => void
  onOpenSession: (sessionId: string) => void
  onOpenChangeFile?: (change: WorkTaskChange, task: WorkTask) => void
  onRevealChangeFile?: (change: WorkTaskChange, task: WorkTask) => void
  /** 只判断本机目标文件是否还在；返回 null 表示这里判断不了，仍允许打开。 */
  checkChangeFile?: (change: WorkTaskChange, task: WorkTask) => Promise<boolean | null>
  onOpenArtifact?: (artifact: WorkTaskArtifact, task: WorkTask) => void
  onRevealArtifact?: (artifact: WorkTaskArtifact, task: WorkTask) => void
  checkArtifactFile?: (artifact: WorkTaskArtifact, task: WorkTask) => Promise<boolean | null>
  title?: string
  onCloseLabel?: string
}

const TASK_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'running', label: '进行中' },
  { id: 'waiting', label: '待处理' },
  { id: 'completed', label: '已完成' },
  { id: 'failed', label: '异常' },
]

const DETAIL_TABS = [
  { id: 'plan', label: '计划' },
  { id: 'events', label: '事件' },
  { id: 'files', label: '文件' },
  { id: 'artifacts', label: '产物' },
  { id: 'acceptance', label: '验收' },
] as const

type DetailTab = typeof DETAIL_TABS[number]['id']

const BUSY_STATUSES: WorkTaskStatus[] = ['draft', 'planning', 'waiting_plan_confirm', 'running', 'waiting_user', 'waiting_approval']
const WAITING_STATUSES: WorkTaskStatus[] = ['draft', 'waiting_plan_confirm', 'waiting_user', 'waiting_approval', 'paused', 'partial']
const BAD_STATUSES: WorkTaskStatus[] = ['failed', 'cancelled']
const PAGE_SIZE = 50

export function WorkbenchPage(props: WorkbenchPageProps) {
  const [tasks, setTasks] = useState<WorkTask[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<WorkTaskDetail | null>(null)
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState('')
  const [projects, setProjects] = useState<LocalProjectView[]>([])
  const [projectIdsInTasks, setProjectIdsInTasks] = useState<string[]>([])
  const [tab, setTab] = useState<DetailTab>('plan')
  const detailTabsRef = useRef<HTMLDivElement | null>(null)

  const [eventRunFocus, setEventRunFocus] = useState('')
  const [eventTypeFocus, setEventTypeFocus] = useState('')
  const [artifactFocus, setArtifactFocus] = useState<string[]>([])
  const [artifactRunFocus, setArtifactRunFocus] = useState('')
  const [changeRunFocus, setChangeRunFocus] = useState('')
  const [acceptanceRunFocus, setAcceptanceRunFocus] = useState('')
  const [loading, setLoading] = useState(true)
  const showSkeleton = useDelayedLoading(loading)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [cancelTarget, setCancelTarget] = useState<WorkTask | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<WorkTask | null>(null)
  const [undoTarget, setUndoTarget] = useState<{
    task: WorkTask
    path: string
    changes: WorkTaskChange[]
    all: boolean
  } | null>(null)
  const [undoBusy, setUndoBusy] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const [dragId, setDragId] = useState('')
  const [dropHint, setDropHint] = useState<{ id: string; after: boolean } | null>(null)
  const [ordering, setOrdering] = useState(false)
  const [total, setTotal] = useState(0)
  const [statusCounts, setStatusCounts] = useState<Record<string, number>>({})
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const renameCancelRef = useRef(false)
  const loadSeqRef = useRef(0)
  const lastProjectRef = useRef('')
  const lastQueryRef = useRef('')
  const lastFilterRef = useRef('all')
  const loadedCountRef = useRef(0)
  loadedCountRef.current = tasks.length

  async function loadTasks(preferredId = '', projectId = projectFilter, queryText = query, pageSize = PAGE_SIZE, statusGroupText = filter === 'all' ? '' : filter) {
    const seq = ++loadSeqRef.current
    try {
      const result = await props.client.listWorkTasks({
        statusGroup: statusGroupText || undefined,
        projectId: projectId || undefined,
        q: queryText.trim() || undefined,
        limit: Math.min(Math.max(Number(pageSize) || PAGE_SIZE, 1), 200),
      })
      if (seq !== loadSeqRef.current) return
      const next = result.tasks || []
      setTasks(next)
      setError('')
      setTotal(Number(result.total) || next.length)
      setStatusCounts(result.statusCounts || {})
      setHasMore(Boolean(result.hasMore))
      setLoadingMore(false)
      if (!projectId && !queryText.trim()) {
        setProjectIdsInTasks([...new Set(next.map((task) => task.projectId).filter((id): id is string => Boolean(id)))])
      }
      if (preferredId) setSelectedId(preferredId)
      else setSelectedId((current) => current && next.some((task) => task.id === current) ? current : next[0]?.id || '')
    } catch (failed) {
      if (seq !== loadSeqRef.current) return
      setError((failed as Error).message || '加载任务失败')
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }

  async function loadMoreTasks() {
    if (loadingMore || !hasMore) return
    const seq = loadSeqRef.current
    setLoadingMore(true)
    try {
      const result = await props.client.listWorkTasks({
        statusGroup: filter === 'all' ? undefined : filter,
        projectId: projectFilter || undefined,
        q: query.trim() || undefined,
        limit: PAGE_SIZE,
        offset: tasks.length,
      })
      if (seq !== loadSeqRef.current) return
      const incoming = result.tasks || []
      setTasks((current) => {
        const seen = new Set(current.map((task) => task.id))
        return [...current, ...incoming.filter((task) => !seen.has(task.id))]
      })
      setError('')
      setTotal(Number(result.total) || tasks.length + incoming.length)
      setStatusCounts(result.statusCounts || {})
      setHasMore(Boolean(result.hasMore))
    } catch (failed) {
      if (seq === loadSeqRef.current) setError((failed as Error).message || '加载更多任务失败')
    } finally {
      setLoadingMore(false)
    }
  }

  async function loadProjects() {
    const [local, cloud] = await Promise.allSettled([
      props.client.listLocalProjects('local'),
      props.client.listLocalProjects('cloud'),
    ])
    const merged: LocalProjectView[] = []
    if (local.status === 'fulfilled') merged.push(...(local.value.projects || []))
    if (cloud.status === 'fulfilled') merged.push(...(cloud.value.projects || []))
    setProjects(merged)
  }

  async function changeProject(projectId: string) {
    if (projectId === projectFilter) return
    setProjectFilter(projectId)
    setFilter('all')
    setQuery('')
    setTasks([])
    setSelectedId('')
    setDetail(null)
    setTotal(0)
    setStatusCounts({})
    setHasMore(false)
    setLoadingMore(false)
    setLoading(true)
  }

  async function loadDetail(taskId: string) {
    if (!taskId) return
    try {
      const result = await props.client.getWorkTask(taskId, { eventsLimit: 500 })
      setDetail(result)
      setError('')
    } catch (failed) {
      setDetail(null)
      setError((failed as Error).message || '加载任务详情失败')
    }
  }

  useEffect(() => {
    void loadProjects()
    // 项目名称只拉一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const projectChanged = projectFilter !== lastProjectRef.current
    const queryChanged = query !== lastQueryRef.current
    const filterChanged = filter !== lastFilterRef.current
    if (queryChanged || filterChanged) loadSeqRef.current += 1
    lastProjectRef.current = projectFilter
    lastQueryRef.current = query
    lastFilterRef.current = filter
    const timer = window.setTimeout(() => {
      void loadTasks('', projectFilter, query, PAGE_SIZE, filter === 'all' ? '' : filter)
    }, queryChanged && !projectChanged && !filterChanged ? 220 : 0)
    return () => window.clearTimeout(timer)
    // 项目与状态切换立即请求；搜索输入防抖 220ms，旧结果由 loadSeqRef 丢弃。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectFilter, query, filter])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      return
    }
    setTab('plan')
    setEventRunFocus('')
    setEventTypeFocus('')
    setArtifactFocus([])
    setArtifactRunFocus('')
    setChangeRunFocus('')
    setAcceptanceRunFocus('')
    setRenaming(false)
    void loadDetail(selectedId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  const selectedTask = detail?.task || tasks.find((task) => task.id === selectedId) || null
  useEffect(() => {
    if (!renaming) return
    const frame = requestAnimationFrame(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [renaming])
  useEffect(() => {
    if (!selectedTask || !BUSY_STATUSES.includes(selectedTask.status)) return
    const timer = setInterval(() => {
      void loadDetail(selectedTask.id)
      void loadTasks(selectedTask.id, projectFilter, query, Math.min(200, Math.max(PAGE_SIZE, loadedCountRef.current)), filter === 'all' ? '' : filter)
    }, 5000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTask?.id, selectedTask?.status])

  const visibleTasks = useMemo(() => {
    const text = query.trim().toLowerCase()
    return tasks.filter((task) => {
      if (filter === 'running' && !BUSY_STATUSES.includes(task.status)) return false
      if (filter === 'waiting' && !WAITING_STATUSES.includes(task.status)) return false
      if (filter === 'completed' && task.status !== 'completed') return false
      if (filter === 'failed' && !BAD_STATUSES.includes(task.status)) return false
      if (!text) return true
      return `${task.title} ${task.goal}`.toLowerCase().includes(text)
    })
  }, [tasks, filter, query])

  const projectOptions = useMemo(() => {
    const byId = new Map(projects.map((project) => [project.id, project]))
    return projectIdsInTasks
      .map((id) => ({ id, name: byId.get(id)?.name || '未命名项目' }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }, [projects, projectIdsInTasks])

  const reorderMode = filter === 'all' && !query.trim() && !projectFilter && tasks.length > 1 && !hasMore
  const canReorder = reorderMode && !ordering
  const hasListControls = tasks.length > 0 || Boolean(projectFilter || query.trim() || filter !== 'all')
  const emptyBoard = visibleTasks.length === 0 && !hasListControls

  /** 排序只调整本机列表顺序；失败时回到拖拽前的快照，不留在错误顺序。 */
  async function applyReorder(orderedIds: string[]) {
    if (ordering) return
    const snapshot = tasks
    const byId = new Map(tasks.map((task) => [task.id, task]))
    const next = orderedIds
      .map((id) => byId.get(id))
      .filter((task): task is WorkTask => Boolean(task))
    if (next.length !== tasks.length) return
    setTasks(next)
    setOrdering(true)
    setError('')
    setNotice('')
    try {
      await props.client.reorderWorkTasks(orderedIds)
      setNotice('已调整任务顺序')
    } catch (failed) {
      setTasks(snapshot)
      setError((failed as Error).message || '调整任务顺序失败')
    } finally {
      setOrdering(false)
    }
  }

  function moveTask(taskId: string, delta: number) {
    if (!canReorder) return
    const ids = tasks.map((task) => task.id)
    const from = ids.indexOf(taskId)
    const to = from + delta
    if (from < 0 || to < 0 || to >= ids.length) return
    ids.splice(from, 1)
    ids.splice(to, 0, taskId)
    void applyReorder(ids)
  }

  function handleDragStart(event: ReactDragEvent, taskId: string) {
    if (!canReorder) {
      event.preventDefault()
      return
    }
    setDragId(taskId)
    setDropHint(null)
    event.dataTransfer.setData('text/plain', taskId)
    event.dataTransfer.effectAllowed = 'move'
  }

  function handleDragOver(event: ReactDragEvent, task: WorkTask) {
    if (!canReorder || !dragId) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const after = event.clientY >= rect.top + rect.height / 2
    setDropHint((current) => current?.id === task.id && current.after === after ? current : { id: task.id, after })
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }

  function handleDrop(event: ReactDragEvent, task: WorkTask) {
    if (!canReorder || !dragId) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const after = event.clientY >= rect.top + rect.height / 2
    const ids = tasks.map((item) => item.id)
    const from = ids.indexOf(dragId)
    setDragId('')
    setDropHint(null)
    if (from < 0 || task.id === dragId) return
    ids.splice(from, 1)
    const insertAt = ids.indexOf(task.id)
    if (insertAt < 0) return
    ids.splice(after ? insertAt + 1 : insertAt, 0, dragId)
    void applyReorder(ids)
  }

  async function act(kind: 'pause' | 'resume') {
    if (!selectedTask || busy) return
    setBusy(true)
    setNotice('')
    try {
      if (kind === 'pause') await props.client.pauseWorkTask(selectedTask.id)
      else await props.client.resumeWorkTask(selectedTask.id)
      await loadTasks(selectedTask.id)
      await loadDetail(selectedTask.id)
      setNotice(kind === 'pause' ? '已暂停任务' : '已继续任务')
    } catch (failed) {
      setError((failed as Error).message || '操作失败')
    } finally {
      setBusy(false)
    }
  }

  /** 每次只撤当前生效的那一条；撤完后同一路径的上一条会自动变成新的可撤记录。 */
  function requestUndoChange(change: WorkTaskChange, task: WorkTask) {
    if (!change.opId || undoBusy) return
    setError('')
    setUndoTarget({
      task,
      path: change.relPath || change.path || change.name || '这次改动',
      changes: [change],
      all: false,
    })
  }

  /** 仅在历史展开后提供整组撤回；先撤最新一条，再逐条向前，避免跳步还原。 */
  function requestUndoAllChange(changes: WorkTaskChange[], path: string, task: WorkTask) {
    if (undoBusy) return
    const active = [...changes]
      .filter((change) => change.status !== 'undone' && Boolean(change.opId))
      .reverse()
    if (active.length < 2) return
    setError('')
    setUndoTarget({ task, path, changes: active, all: true })
  }

  async function confirmUndoChange() {
    const target = undoTarget
    if (!target || undoBusy || !target.changes.length) return
    setUndoBusy(true)
    setError('')
    setNotice('')
    let undone = 0
    let failure = ''
    try {
      for (const change of target.changes) {
        const result = await props.client.rollbackWorkTaskChange(target.task.id, change.opId!)
        if (Number(result.failed) > 0) {
          failure = result.items?.find((item) => item.status === 'failed')?.reason || '有文件没能还原'
          break
        }
        undone += 1
      }
      setUndoTarget(null)
      if (failure) {
        setError(`已撤回 ${undone} / ${target.changes.length} 次：${failure}`)
      } else {
        setNotice(target.all
          ? `已撤回「${target.path}」的 ${undone} 次改动`
          : `已撤回「${target.path}」`)
      }
      await loadDetail(target.task.id)
      await loadTasks(target.task.id, projectFilter, query, Math.min(200, Math.max(PAGE_SIZE, loadedCountRef.current)), filter === 'all' ? '' : filter)
    } catch (failed) {
      setUndoTarget(null)
      setError((failed as Error).message || '撤回失败')
    } finally {
      setUndoBusy(false)
    }
  }

  async function confirmCancel() {
    const target = cancelTarget
    if (!target || busy) return
    setBusy(true)
    setNotice('')
    try {
      await props.client.cancelWorkTask(target.id)
      setCancelTarget(null)
      await loadTasks(target.id)
      await loadDetail(target.id)
      setNotice('已取消任务')
    } catch (failed) {
      setError((failed as Error).message || '操作失败')
    } finally {
      setBusy(false)
    }
  }

  function beginRename(task: WorkTask) {
    renameCancelRef.current = false
    setRenaming(true)
    setRenameDraft(task.title || '')
    setNotice('')
  }

  function cancelRename() {
    renameCancelRef.current = true
    setRenaming(false)
    setRenameDraft('')
  }

  async function commitRename() {
    const task = selectedTask
    if (!task || busy) return
    const title = renameDraft.trim()
    if (!title) {
      setError('任务标题不能为空')
      renameInputRef.current?.focus()
      return
    }
    if (title === (task.title || '')) {
      setRenaming(false)
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await props.client.renameWorkTask(task.id, title)
      setRenaming(false)
      setTasks((current) => current.map((item) => item.id === task.id ? { ...item, title: result.task.title } : item))
      setDetail((current) => current ? { ...current, task: { ...current.task, title: result.task.title } } : current)
      setNotice('已重命名任务')
    } catch (failed) {
      setError((failed as Error).message || '重命名失败')
      renameInputRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  async function confirmDelete() {
    const target = deleteTarget
    if (!target || busy) return
    setBusy(true)
    setNotice('')
    try {
      const result = await props.client.deleteWorkTask(target.id)
      setDeleteTarget(null)
      const nextId = result.activeTaskId || result.task?.id || ''
      setSelectedId(nextId)
      await loadTasks(nextId)
      if (!nextId) setDetail(null)
      setNotice('已删除任务')
    } catch (failed) {
      setError((failed as Error).message || '删除任务失败')
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return showSkeleton
      ? <PageSkeleton kind="workbench" />
      : <section className="workbench-page page-hold" aria-busy="true" aria-label="正在加载工作任务" />
  }

  return (
    <section className="workbench-page" aria-label="工作台">
      <header className="wb-head">
        <div className="wb-head-left">
          <button type="button" className="icon-button" title={props.onCloseLabel || '返回对话'} onClick={props.onClose}>
            <Icon name="back" />
          </button>
          <div>
            <h1>{props.title || '工作台'}</h1>
          </div>
        </div>
        <div className="wb-head-right">
          {(error || notice) && (
            <span className={`wb-banner${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>
              {error || notice}
            </span>
          )}
          <button type="button" className="wb-text-button" onClick={() => void loadTasks(selectedId)}>
            <Icon name="refresh" />刷新
          </button>
        </div>
      </header>

      <div className={`wb-body${emptyBoard ? ' is-empty' : ''}`}>
        <aside className={`wb-list${emptyBoard ? ' is-empty' : ''}`} aria-label="任务列表">
          {hasListControls && (
            <>
              <div className="wb-search">
                <Icon name="search" />
                <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索任务" />
              </div>
              {projectOptions.length > 1 && (
                <div className="wb-project-filter">
                  <select
                    value={projectFilter}
                    aria-label="按项目筛选任务"
                    onChange={(event) => void changeProject(event.target.value)}
                  >
                    <option value="">全部项目</option>
                    {projectOptions.map((project) => (
                      <option key={project.id} value={project.id}>{project.name}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="wb-filters">
                {TASK_FILTERS.map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className={filter === item.id ? 'is-active' : ''}
                    onClick={() => setFilter(item.id)}
                  >
                    {item.label}
                    {item.id !== 'all' && <em>{filterCount(item.id, statusCounts)}</em>}
                  </button>
                ))}
              </div>
            </>
          )}
          {visibleTasks.length === 0 ? (
            <div className="wb-empty">
              <Icon name="grid" />
              <strong>{query.trim() || filter !== 'all' ? '没有匹配的任务' : projectFilter ? '这个项目还没有任务' : '还没有工作任务'}</strong>
            </div>
          ) : (
            <div className="wb-task-list">
              {visibleTasks.map((task) => (
                <button
                  type="button"
                  key={task.id}
                  className={`wb-task${task.id === selectedId ? ' is-active' : ''}${dragId === task.id ? ' is-dragging' : ''}${dropHint?.id === task.id ? dropHint.after ? ' is-drop-after' : ' is-drop-before' : ''}`}
                  onClick={() => setSelectedId(task.id)}
                  onDragOver={(event) => handleDragOver(event, task)}
                  onDrop={(event) => handleDrop(event, task)}
                  onKeyDown={(event) => {
                    if (!canReorder) return
                    if (event.altKey && event.key === 'ArrowUp') {
                      event.preventDefault()
                      moveTask(task.id, -1)
                    } else if (event.altKey && event.key === 'ArrowDown') {
                      event.preventDefault()
                      moveTask(task.id, 1)
                    }
                  }}
                  aria-keyshortcuts={canReorder ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                >
                  {reorderMode && (
                    <span
                      className={`wb-task-grip${canReorder ? '' : ' is-disabled'}`}
                      draggable={canReorder}
                      title={ordering ? '正在保存顺序' : canReorder ? '拖拽排序；键盘 Alt+↑ / Alt+↓' : '清空筛选后可调整顺序'}
                      aria-hidden="true"
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                      onDragStart={(event) => handleDragStart(event, task.id)}
                      onDragEnd={() => {
                        setDragId('')
                        setDropHint(null)
                      }}
                    >
                      <svg viewBox="0 0 16 16">
                        <circle cx="5.5" cy="3.2" r="1.1" />
                        <circle cx="10.5" cy="3.2" r="1.1" />
                        <circle cx="5.5" cy="8" r="1.1" />
                        <circle cx="10.5" cy="8" r="1.1" />
                        <circle cx="5.5" cy="12.8" r="1.1" />
                        <circle cx="10.5" cy="12.8" r="1.1" />
                      </svg>
                    </span>
                  )}
                  <span className={`wb-status-dot is-${statusTone(task.status)}`} />
                  <span className="wb-task-main">
                    <span className="wb-task-title">{task.title || '未命名任务'}</span>
                    <span className="wb-task-goal">{task.goal || '没有填写任务目标'}</span>
                    <span className="wb-task-meta">
                      <span className={`wb-status is-${statusTone(task.status)}`}>{statusLabel(task.status)}</span>
                      {Number(task.stepTotal) > 0 && <span>{task.stepDone || 0}/{task.stepTotal} 步</span>}
                      {Number(task.artifactCount) > 0 && <span>{task.artifactCount} 产物</span>}
                      <span>{formatRelative(task.updatedAt)}</span>
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {hasListControls && (
            <div className="wb-task-footer">
              <span>{query.trim() || filter !== 'all' ? `${total} 个匹配` : `${total} 个任务`}</span>
              {hasMore && (
                <button type="button" disabled={loadingMore} onClick={() => void loadMoreTasks()}>
                  {loadingMore ? '加载中…' : `加载更多（${tasks.length} / ${total}）`}
                </button>
              )}
            </div>
          )}
        </aside>

        {visibleTasks.length > 0 && (
          <section className="wb-detail" aria-label="任务详情">
          {!selectedTask ? (
            <div className="wb-empty wb-empty-detail">
              <Icon name="layers" />
              <strong>选择左侧任务</strong>
            </div>
          ) : (
            <>
              <header className="wb-detail-head">
                <div className="wb-detail-title">
                  <span className={`wb-status is-${statusTone(selectedTask.status)}`}>{statusLabel(selectedTask.status)}</span>
                  {renaming ? (
                    <div className="wb-title-row is-editing">
                      <input
                        ref={renameInputRef}
                        className="wb-title-input"
                        value={renameDraft}
                        maxLength={200}
                        aria-label="任务标题"
                        onChange={(event) => setRenameDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            void commitRename()
                          } else if (event.key === 'Escape') {
                            event.preventDefault()
                            cancelRename()
                          }
                        }}
                        onBlur={() => {
                          if (renameCancelRef.current) {
                            renameCancelRef.current = false
                            return
                          }
                          void commitRename()
                        }}
                      />
                      <button type="button" className="wb-title-save" disabled={busy} onMouseDown={(event) => event.preventDefault()} onClick={() => void commitRename()}>保存</button>
                    </div>
                  ) : (
                    <div className="wb-title-row">
                      <h2>{selectedTask.title || '未命名任务'}</h2>
                      <button type="button" className="wb-title-edit" title="重命名任务" aria-label="重命名任务" onClick={() => beginRename(selectedTask)}>
                        <Icon name="rename" />
                      </button>
                    </div>
                  )}
                  <p>{selectedTask.goal || '没有填写任务目标'}</p>
                  <div className="wb-detail-facts">
                    <span><Icon name="clock" />{formatDateTime(selectedTask.updatedAt)}</span>
                    <span><Icon name="chat" />会话 {selectedTask.sessionId.slice(0, 12)}</span>
                    <span><Icon name="layers" />{selectedTask.environment === 'local' ? '本机执行' : selectedTask.environment === 'cloud' ? '云主机执行' : '未指定环境'}</span>
                  </div>
                </div>
                <div className="wb-detail-actions">
                  <button type="button" className="primary" onClick={() => props.onOpenSession(selectedTask.sessionId)}>
                    <Icon name="chat" />回到会话
                  </button>
                  {BUSY_STATUSES.includes(selectedTask.status) && (
                    <button type="button" disabled={busy} onClick={() => void act('pause')}>暂停</button>
                  )}
                  {(selectedTask.status === 'paused' || selectedTask.status === 'partial') && (
                    <button type="button" disabled={busy} onClick={() => void act('resume')}>继续</button>
                  )}
                  {!['completed', 'failed', 'cancelled'].includes(selectedTask.status) && (
                    <button type="button" className="danger-ghost" disabled={busy} onClick={() => setCancelTarget(selectedTask)}>取消</button>
                  )}
                  <button type="button" className="danger-ghost" disabled={busy} onClick={() => setDeleteTarget(selectedTask)}>删除</button>
                </div>
              </header>

              <div className="wb-progress-row">
                <div>
                  <strong>{detail?.progress?.stepDone ?? selectedTask.stepDone ?? 0}</strong>
                  <span>已完成步骤</span>
                </div>
                <div>
                  <strong>{detail?.progress?.stepTotal ?? selectedTask.stepTotal ?? 0}</strong>
                  <span>计划步骤</span>
                </div>
                <div>
                  <strong>{detail?.progress?.artifactCount ?? selectedTask.artifactCount ?? 0}</strong>
                  <span>产物</span>
                </div>
                <div>
                  <strong>{detail?.runs?.length ?? 0}</strong>
                  <span>执行回合</span>
                </div>
                <div>
                  <strong>{detail?.events?.length ?? 0}</strong>
                  <span>事件</span>
                </div>
              </div>

              <div className="wb-tabs" role="tablist" aria-label="任务详情分类" ref={detailTabsRef} onKeyDown={(event) => tablistKeyDown(event, detailTabsRef.current)}>
                {DETAIL_TABS.map((item) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === item.id}
                    tabIndex={tab === item.id ? 0 : -1}
                    className={tab === item.id ? 'is-active' : ''}
                    key={item.id}
                    onClick={() => setTab(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="wb-tab-body">
                {tab === 'plan' && <PlanPane detail={detail} />}
                {tab === 'events' && <EventsPane events={detail?.events || []} taskTitle={selectedTask.title} focusRun={eventRunFocus} focusType={eventTypeFocus} onFocusRun={() => setEventRunFocus('')} onFocusType={() => setEventTypeFocus('')} recordRunIds={detail?.runs?.map((run) => run.id) || []} onOpenRunRecord={(runId) => { setAcceptanceRunFocus(runId); setTab('acceptance') }} />}
                {tab === 'files' && (
                  <FilesPane
                    changes={detail?.changes || []}
                    runs={detail?.runs || []}
                    events={detail?.events || []}
                    task={selectedTask}
                    onOpenChangeFile={props.onOpenChangeFile}
                    onRevealChangeFile={props.onRevealChangeFile}
                    checkChangeFile={props.checkChangeFile}
                    onRequestUndoChange={requestUndoChange}
                    onRequestUndoAllChange={requestUndoAllChange}
                    focusRunId={changeRunFocus}
                    onFocusRunId={() => setChangeRunFocus('')}
                  />
                )}
                {tab === 'artifacts' && (
                  <ArtifactsPane
                    artifacts={detail?.artifacts || []}
                    runs={detail?.runs || []}
                    events={detail?.events || []}
                    client={props.client}
                    task={selectedTask}
                    onOpenArtifact={props.onOpenArtifact}
                    onRevealArtifact={props.onRevealArtifact}
                    checkArtifactFile={props.checkArtifactFile}
                    focusIds={artifactFocus}
                    focusRunId={artifactRunFocus}
                    onFocusIds={() => setArtifactFocus([])}
                    onFocusRunId={() => setArtifactRunFocus('')}
                  />
                )}
                {tab === 'acceptance' && <AcceptancePane detail={detail} task={selectedTask} onOpenSession={props.onOpenSession} onOpenRunEvents={(runId) => { setEventRunFocus(runId); setEventTypeFocus(''); setTab('events') }} onOpenRunTools={(runId) => { setEventRunFocus(runId); setEventTypeFocus('task.tool'); setTab('events') }} onOpenRunArtifacts={(ids, runId) => { setArtifactFocus(ids); setArtifactRunFocus(runId); setTab('artifacts') }} onOpenRunFiles={(runId) => { setChangeRunFocus(runId); setTab('files') }} focusRun={acceptanceRunFocus} onFocusRun={() => setAcceptanceRunFocus('')} />}
              </div>
            </>
          )}
        </section>
        )}
      </div>

      <ConfirmLayer
        open={Boolean(cancelTarget)}
        tone="danger"
        title="取消这个工作任务？"
        message={cancelTarget ? `「${cancelTarget.title || '未命名任务'}」会停止继续执行，已经产生的文件和过程记录仍会保留。` : ''}
        confirmLabel="取消任务"
        cancelLabel="保留"
        busy={busy}
        onCancel={() => {
          if (busy) return
          setCancelTarget(null)
        }}
        onConfirm={() => void confirmCancel()}
      />

      <ConfirmLayer
        open={Boolean(deleteTarget)}
        tone="danger"
        title="删除这个工作任务？"
        message={deleteTarget ? `「${deleteTarget.title || '未命名任务'}」会从工作台移除${BUSY_STATUSES.includes(deleteTarget.status) ? '，正在执行的回合会先取消' : ''}；已经产生的文件和过程记录仍会保留，同一会话的其他任务不受影响。` : ''}
        confirmLabel="删除任务"
        cancelLabel="保留"
        busy={busy}
        onCancel={() => {
          if (busy) return
          setDeleteTarget(null)
        }}
        onConfirm={() => void confirmDelete()}
      />

      <ConfirmLayer
        open={Boolean(undoTarget)}
        tone="danger"
        title={undoTarget?.all ? '撤回这个文件的全部改动？' : '撤回这次文件改动？'}
        message={undoTarget?.all
          ? `「${undoTarget.path}」的 ${undoTarget.changes.length} 次生效改动会全部撤回，文件回到第一次改动前；如果最早一次是新建，文件会从项目目录移除。同一任务其他文件不受影响。`
          : undoTarget
            ? undoTarget.changes[0].changeType === 'create' || undoTarget.changes[0].kind === 'create'
              ? `「${undoTarget.path}」会从项目目录移除；同一路径的上一条改动仍可继续撤回。`
              : `「${undoTarget.path}」会恢复到这次改动前；同一路径的上一条改动仍可继续撤回。`
            : ''}
        confirmLabel={undoTarget?.all ? '全部撤回' : '撤回改动'}
        cancelLabel="保留"
        busy={undoBusy}
        onCancel={() => {
          if (undoBusy) return
          setUndoTarget(null)
        }}
        onConfirm={() => void confirmUndoChange()}
      />
    </section>
  )
}

function PlanPane({ detail }: { detail: WorkTaskDetail | null }) {
  if (!detail?.plan?.steps?.length) {
    return <EmptyBlock icon="layers" title="还没有执行计划" />
  }
  const steps = detail.plan.steps
  const done = steps.filter((step) => planTone(step.status) === 'done').length
  return (
    <div className="wb-plan">
      <div className="wb-plan-head">
        <strong>{detail.plan.title}</strong>
        <span>{planStatusLabel(detail.plan.status)} · {done}/{steps.length} 步 · v{detail.plan.version || 1}</span>
      </div>
      {steps.map((step) => {
        const tone = planTone(step.status)
        const stepClass = tone === 'bad' ? 'failed' : tone
        return (
          <div className={`wb-plan-step is-${stepClass}`} key={step.id}>
            <span className="wb-plan-index">{tone === 'done' ? <Icon name="check" /> : step.seq}</span>
            <div>
              <div className="wb-plan-step-title">
                <strong>{step.title}</strong>
                <span className={`wb-status is-${tone}`}>{planStepStatusLabel(step.status)}</span>
              </div>
              {step.detail && <p>{step.detail}</p>}
              {step.note && <small>{step.note}</small>}
              {step.acceptance && <em>验收：{step.acceptance}</em>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function EventsPane({ events, taskTitle = '', focusRun = '', focusType = '', onFocusRun, onFocusType, recordRunIds = [], onOpenRunRecord }: { events: WorkTaskEvent[]; taskTitle?: string; focusRun?: string; focusType?: string; onFocusRun?: () => void; onFocusType?: () => void; recordRunIds?: string[]; onOpenRunRecord?: (runId: string) => void }) {
  const [type, setType] = useState('all')
  const [query, setQuery] = useState('')
  const [runFilter, setRunFilter] = useState(focusRun || 'all')
  const [expanded, setExpanded] = useState<Record<number, boolean>>({})
  const [copyFeedback, setCopyFeedback] = useState<{ seq: number; state: 'copied' | 'failed' } | null>(null)
  const copySeq = useRef(0)
  useEffect(() => {
    if (!focusRun && !focusType) return
    if (focusRun) setRunFilter(focusRun)
    setType(focusType || 'all')
    setQuery('')
    onFocusRun?.()
    onFocusType?.()
  }, [focusRun, focusType, onFocusRun, onFocusType])
  useEffect(() => {
    if (!copyFeedback) return
    const timer = window.setTimeout(() => setCopyFeedback(null), 1400)
    return () => window.clearTimeout(timer)
  }, [copyFeedback])

  const scoped = useMemo(() => runFilter === 'all'
    ? events
    : events.filter((event) => (event.runId || 'no-run') === runFilter), [events, runFilter])

  const runs = useMemo(() => {
    const items = new Map<string, { key: string; count: number; attempt: number; firstSeq: number }>()
    events.forEach((event) => {
      const key = event.runId || 'no-run'
      const item = items.get(key) || { key, count: 0, attempt: 0, firstSeq: event.seq }
      item.count += 1
      item.firstSeq = Math.min(item.firstSeq, event.seq)
      if (event.type === 'task.run.started' && Number(event.payload?.attempt) > 0) {
        item.attempt = Number(event.payload?.attempt)
      } else if (!item.attempt) {
        const match = String(event.payload?.reason || '').match(/第\s*(\d+)\s*次执行/)
        if (match) item.attempt = Number(match[1])
      }
      items.set(key, item)
    })
    return [...items.values()].sort((a, b) => a.firstSeq - b.firstSeq)
  }, [events])

  const firstRunKey = useMemo(() => runs.find((run) => run.key !== 'no-run')?.key || '', [runs])
  const runCount = useMemo(() => runs.filter((run) => run.key !== 'no-run').length, [runs])
  const runLabels = useMemo(() => new Map(runs.map((run) => [run.key, runOptionLabel(run, firstRunKey)])), [runs, firstRunKey])

  const types = useMemo(() => {
    const counts = new Map<string, number>()
    scoped.forEach((event) => counts.set(event.type, (counts.get(event.type) || 0) + 1))
    return [...counts.entries()].map(([id, count]) => ({ id, label: eventLabel(id), count }))
  }, [scoped])

  const issueCount = useMemo(() => scoped.reduce((count, event) => count + (eventIssue(event) ? 1 : 0), 0), [scoped])

  const visible = useMemo(() => {
    const text = query.trim().toLowerCase()
    return [...scoped].reverse().filter((event) => {
      if (type === 'issues') {
        if (!eventIssue(event)) return false
      } else if (type !== 'all' && event.type !== type) {
        return false
      }
      if (!text) return true
      const haystack = `${eventLabel(event.type)} ${JSON.stringify(event.payload || {})}`.toLowerCase()
      return haystack.includes(text)
    })
  }, [scoped, type, query])

  async function copyEvent(event: WorkTaskEvent) {
    const seq = ++copySeq.current
    let ok = false
    const runLabel = runLabels.get(event.runId || 'no-run') || ''
    try {
      const bridge = desktopBridge()
      if (bridge?.terminalCopy) {
        const result = await bridge.terminalCopy(eventReport(event, taskTitle, runLabel))
        ok = !(result && typeof result === 'object' && (result as { ok?: boolean }).ok === false)
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(eventReport(event, taskTitle, runLabel))
        ok = true
      }
    } catch {
      ok = false
    }
    if (seq !== copySeq.current) return
    setCopyFeedback({ seq: event.seq, state: ok ? 'copied' : 'failed' })
  }

  if (!events.length) return <EmptyBlock icon="clock" title="还没有执行事件" />

  return (
    <div className="wb-events-pane">
      <div className="wb-events-toolbar">
        <div className="wb-event-filters" role="group" aria-label="事件类型筛选">
          <button type="button" className={type === 'all' ? 'is-active' : ''} onClick={() => setType('all')}>
            全部<em>{scoped.length}</em>
          </button>
          {issueCount > 0 && (
            <button type="button" className={type === 'issues' ? 'is-active' : ''} onClick={() => setType('issues')}>
              异常<em>{issueCount}</em>
            </button>
          )}
          {types.map((item) => (
            <button type="button" key={item.id} className={type === item.id ? 'is-active' : ''} onClick={() => setType(item.id)}>
              {item.label}<em>{item.count}</em>
            </button>
          ))}
        </div>
        <div className="wb-event-tools">
          <label className="wb-event-run">
            <select
              value={runFilter}
              aria-label="按执行回合筛选"
              onChange={(event) => {
                setRunFilter(event.target.value)
                setType('all')
              }}
            >
              <option value="all">全部回合</option>
              {runs.map((run) => (
                <option key={run.key} value={run.key}>{runOptionLabel(run, firstRunKey)}（{run.count}）</option>
              ))}
            </select>
          </label>
          {runFilter !== 'all' && recordRunIds.includes(runFilter) && onOpenRunRecord && (
            <button
              type="button"
              className="wb-event-record"
              title="在验收页定位这次执行"
              aria-label={`在验收页定位${runLabels.get(runFilter) || '这次执行'}的记录`}
              onClick={() => onOpenRunRecord(runFilter)}
            >
              执行记录
            </button>
          )}
          <label className="wb-events-search">
            <Icon name="search" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索事件内容" />
            {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}><Icon name="close" /></button>}
          </label>
        </div>
      </div>

      {visible.length === 0 ? (
        <EmptyBlock
          icon="search"
          title="没有匹配的事件"
          action={{ label: '查看全部事件', onClick: () => { setType('all'); setQuery(''); setRunFilter('all') } }}
        />
      ) : (
        <div className="wb-events">
          {visible.map((event) => {
            const payload = event.payload || {}
            const hasPayload = Object.keys(payload).length > 0
            const open = Boolean(expanded[event.seq])
            const state = eventState(event)
            const runKey = event.runId || 'no-run'
            const runLabel = runLabels.get(runKey) || ''
            return (
              <div className="wb-event" key={event.seq}>
                <span className="wb-event-seq">{event.seq}</span>
                <div className="wb-event-main">
                  <div className="wb-event-title">
                    <strong>{eventLabel(event.type)}</strong>
                    {state && <span className={`wb-event-state is-${state.tone}`}>{state.label}</span>}
                    <small>
                      {formatDateTime(event.createdAt)}
                      {runLabel && (
                        <> · {runCount > 1 ? (
                          <button
                            type="button"
                            className={`wb-event-run-tag${runFilter === runKey ? ' is-active' : ''}`}
                            title={runFilter === runKey ? '取消这一回合的筛选，回到全部回合' : '只看这一回合的事件'}
                            aria-label={runFilter === runKey ? `取消${runLabel}的事件筛选，回到全部回合` : `只看${runLabel}的事件`}
                            aria-pressed={runFilter === runKey}
                            onClick={() => {
                              setQuery('')
                              setType('all')
                              setRunFilter((current) => current === runKey ? 'all' : runKey)
                            }}
                          >{runLabel}</button>
                        ) : (
                          <span className="wb-event-run-tag is-static" title="只有一个执行回合">{runLabel}</span>
                        )}</>
                      )}
                    </small>
                    {hasPayload && (
                      <div className="wb-event-actions">
                        {open && (
                          <button
                            type="button"
                            className={`wb-event-copy${copyFeedback?.seq === event.seq ? ` is-${copyFeedback.state}` : ''}`}
                            title={copyFeedback?.seq === event.seq && copyFeedback.state === 'failed' ? '写入剪贴板失败' : '复制这条事件的诊断信息'}
                            aria-label={copyFeedback?.seq === event.seq && copyFeedback.state === 'failed' ? '复制事件失败' : copyFeedback?.seq === event.seq && copyFeedback.state === 'copied' ? '已复制事件' : '复制事件'}
                            onClick={() => void copyEvent(event)}
                          >
                            {copyFeedback?.seq === event.seq ? (copyFeedback.state === 'copied' ? '已复制' : '未复制') : '复制事件'}
                          </button>
                        )}
                        <button type="button" className="wb-event-toggle" aria-expanded={open} onClick={() => setExpanded((current) => ({ ...current, [event.seq]: !current[event.seq] }))}>
                          {open ? '收起' : '展开'}
                        </button>
                      </div>
                    )}
                  </div>
                  {hasPayload && <p>{payloadSummary(payload, event.type)}</p>}
                  {hasPayload && open && <EventDetail event={event} />}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function FilesPane({
  changes,
  runs,
  events,
  task,
  onOpenChangeFile,
  onRevealChangeFile,
  checkChangeFile,
  onRequestUndoChange,
  onRequestUndoAllChange,
  focusRunId = '',
  onFocusRunId,
}: {
  changes: WorkTaskChange[]
  runs: WorkTaskRun[]
  events: WorkTaskEvent[]
  task?: WorkTask | null
  onOpenChangeFile?: (change: WorkTaskChange, task: WorkTask) => void
  onRevealChangeFile?: (change: WorkTaskChange, task: WorkTask) => void
  checkChangeFile?: (change: WorkTaskChange, task: WorkTask) => Promise<boolean | null>
  onRequestUndoChange?: (change: WorkTaskChange, task: WorkTask) => void
  onRequestUndoAllChange?: (changes: WorkTaskChange[], path: string, task: WorkTask) => void
  focusRunId?: string
  onFocusRunId?: () => void
}) {
  const [openId, setOpenId] = useState('')
  const [openDiffKey, setOpenDiffKey] = useState('')
  const [historyStatus, setHistoryStatus] = useState<'all' | 'effective' | 'undone'>('all')
  const [groupStatus, setGroupStatus] = useState<'all' | 'effective' | 'undone'>('all')
  const [pathQuery, setPathQuery] = useState('')
  const [kindFilter, setKindFilter] = useState('')
  const [changeRunFilter, setChangeRunFilter] = useState('')
  const [fileSort, setFileSort] = useState<'recent' | 'path'>('recent')
  const [groupByDirectory, setGroupByDirectory] = useState(false)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set())
  const [missingPaths, setMissingPaths] = useState<Record<string, boolean>>({})
  const [copyFeedback, setCopyFeedback] = useState<{ key: string; state: 'copied' | 'failed'; seq: number } | null>(null)
  const copySeq = useRef(0)
  useEffect(() => {
    if (!copyFeedback) return
    const timer = window.setTimeout(() => setCopyFeedback(null), 1400)
    return () => window.clearTimeout(timer)
  }, [copyFeedback])
  useEffect(() => {
    const probe = checkChangeFile
    if (!task || !probe) {
      setMissingPaths({})
      return
    }
    let cancelled = false
    const unique = new Map<string, WorkTaskChange>()
    for (const item of changes) {
      const path = item.relPath || item.path || ''
      if (path && !unique.has(path)) unique.set(path, item)
    }
    if (!unique.size) {
      setMissingPaths({})
      return
    }
    void Promise.all(Array.from(unique.values()).map(async (item) => {
      const path = item.relPath || item.path || ''
      try {
        return [path, (await probe(item, task)) === false] as const
      } catch {
        return [path, false] as const
      }
    })).then((entries) => {
      if (!cancelled) setMissingPaths(Object.fromEntries(entries))
    })
    return () => { cancelled = true }
  }, [changes, task?.id, checkChangeFile])
  useEffect(() => {
    setOpenId('')
    setOpenDiffKey('')
    setHistoryStatus('all')
    setGroupStatus('all')
    setPathQuery('')
    setKindFilter('')
    setChangeRunFilter('')
  }, [task?.id])
  useEffect(() => {
    setOpenDiffKey('')
    setHistoryStatus('all')
  }, [openId])
  useEffect(() => {
    setOpenDiffKey('')
  }, [historyStatus])
  const groups = useMemo(() => {
    const map = new Map<string, WorkTaskChange[]>()
    for (const item of changes) {
      const path = item.relPath || item.path || ''
      const key = path || `__${item.id}`
      const list = map.get(key)
      if (list) list.push(item)
      else map.set(key, [item])
    }
    return Array.from(map, ([key, list]) => {
      const effective = [...list].reverse().find((item) => item.status !== 'undone') || null
      return {
        key,
        path: list[0].relPath || list[0].path || '',
        changes: list,
        latest: list[list.length - 1],
        effective,
        effectiveKind: effective ? normalizeChangeKind(effective.changeType || effective.kind) : '',
        hasUndone: list.some((item) => item.status === 'undone'),
        count: list.length,
      }
    })
  }, [changes])
  const runAttemptById = useMemo(() => new Map(runs.map((run) => [run.id, run.attempt])), [runs])
  const runByUndoId = useMemo(() => {
    const map = new Map<string, string>()
    for (const event of events) {
      if (event.type !== 'task.tool') continue
      const payload = event.payload || {}
      let summary: unknown = payload.summary
      if (typeof summary === 'string') {
        try {
          summary = JSON.parse(summary)
        } catch {
          summary = null
        }
      }
      const undoId = String((summary && typeof summary === 'object' ? (summary as { undoId?: unknown }).undoId : '') || payload.undoId || '')
      if (undoId) map.set(undoId, String(event.runId || ''))
    }
    return map
  }, [events])
  const groupRunIds = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const group of groups) {
      const ids = new Set<string>()
      for (const item of group.changes) ids.add(runByUndoId.get(String(item.opId || '')) || '')
      map.set(group.key, [...ids])
    }
    return map
  }, [groups, runByUndoId])
  const changeRunOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const group of groups) {
      for (const runId of groupRunIds.get(group.key) || []) {
        const key = runId || 'no-run'
        counts.set(key, (counts.get(key) || 0) + 1)
      }
    }
    return [...counts.entries()]
      .map(([key, count]) => ({ key, count, attempt: key === 'no-run' ? null : runAttemptById.get(key) ?? null }))
      .sort((a, b) => (a.attempt ?? Number.MAX_SAFE_INTEGER) - (b.attempt ?? Number.MAX_SAFE_INTEGER) || a.key.localeCompare(b.key))
  }, [groups, groupRunIds, runAttemptById])
  useEffect(() => {
    if (!focusRunId) return
    const filterable = groups.length > 1 && changeRunOptions.length > 1 && changeRunOptions.some((option) => option.key === focusRunId)
    setOpenId('')
    setOpenDiffKey('')
    setHistoryStatus('all')
    setGroupStatus('all')
    setPathQuery('')
    setKindFilter('')
    setChangeRunFilter(filterable ? focusRunId : '')
    onFocusRunId?.()
  }, [focusRunId, onFocusRunId, groups.length, changeRunOptions])
  const kindOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const group of groups) {
      if (group.effectiveKind) counts.set(group.effectiveKind, (counts.get(group.effectiveKind) || 0) + 1)
    }
    return Array.from(counts, ([kind, count]) => ({ kind, count }))
  }, [groups])
  useEffect(() => {
    if (kindFilter && !kindOptions.some((option) => option.kind === kindFilter)) setKindFilter('')
  }, [kindFilter, kindOptions])
  const hasFullyUndoneGroup = groups.some((group) => !group.effective)
  useEffect(() => {
    if (!hasFullyUndoneGroup && groupStatus !== 'all') setGroupStatus('all')
  }, [groupStatus, hasFullyUndoneGroup])
  const visibleGroups = useMemo(() => {
    const query = pathQueryTerms(pathQuery)
    const filtered = groups.filter((group) => {
      if (groupStatus === 'effective' && !group.effective) return false
      if (groupStatus === 'undone' && group.effective) return false
      if (kindFilter && group.effectiveKind !== kindFilter) return false
      if (changeRunFilter) {
        const runId = changeRunFilter === 'no-run' ? '' : changeRunFilter
        if (!(groupRunIds.get(group.key) || []).includes(runId)) return false
      }
      if (!query.length) return true
      const haystack = `${group.path} ${basename(group.path)}`.toLowerCase()
      return query.every((term) => haystack.includes(term))
    })
    return filtered.sort((a, b) => {
      if (fileSort === 'path') return a.path.localeCompare(b.path, 'zh-CN', { numeric: true })
      const delta = (Number(b.latest.createdAt) || 0) - (Number(a.latest.createdAt) || 0)
      return delta || a.path.localeCompare(b.path, 'zh-CN', { numeric: true })
    })
  }, [groups, groupStatus, kindFilter, changeRunFilter, groupRunIds, pathQuery, fileSort])
  const displayGroups = useMemo(() => {
    if (!groupByDirectory) return visibleGroups
    const sections = new Map<string, { directory: string; groups: typeof visibleGroups; recentAt: number }>()
    for (const group of visibleGroups) {
      const directory = dirnameOf(group.path)
      const section = sections.get(directory)
      if (section) {
        section.groups.push(group)
        section.recentAt = Math.max(section.recentAt, Number(group.latest.createdAt) || 0)
      } else {
        sections.set(directory, { directory, groups: [group], recentAt: Number(group.latest.createdAt) || 0 })
      }
    }
    const ordered = Array.from(sections.values()).sort((a, b) => {
      if (fileSort === 'path') return a.directory.localeCompare(b.directory, 'zh-CN', { numeric: true })
      const delta = b.recentAt - a.recentAt
      return delta || a.directory.localeCompare(b.directory, 'zh-CN', { numeric: true })
    })
    return ordered.flatMap((section) => section.groups)
  }, [visibleGroups, groupByDirectory, fileSort])
  const directoryCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const group of displayGroups) {
      const directory = dirnameOf(group.path)
      counts.set(directory, (counts.get(directory) || 0) + 1)
    }
    return counts
  }, [displayGroups])
  const directoryStats = useMemo(() => {
    const stats = new Map<string, { added: number; removed: number }>()
    for (const group of displayGroups) {
      const diff = group.effective?.diff
      if (!diff || !diff.lines.length) continue
      const directory = dirnameOf(group.path)
      const current = stats.get(directory) || { added: 0, removed: 0 }
      current.added += diff.added
      current.removed += diff.removed
      stats.set(directory, current)
    }
    return stats
  }, [displayGroups])
  const shownGroups = useMemo(() => {
    if (!groupByDirectory) return displayGroups
    return displayGroups.filter((group) => !collapsedDirs.has(dirnameOf(group.path)))
  }, [displayGroups, groupByDirectory, collapsedDirs])
  const directoryNames = useMemo(() => Array.from(directoryCounts.keys()), [directoryCounts])
  const allDirsCollapsed = directoryNames.length > 0 && directoryNames.every((directory) => collapsedDirs.has(directory))
  const fileFiltersActive = Boolean(pathQuery.trim() || kindFilter || groupStatus !== 'all' || changeRunFilter)
  function resetFileFilters() {
    setPathQuery('')
    setKindFilter('')
    setGroupStatus('all')
    setChangeRunFilter('')
  }
  async function copyPathText(key: string, text: string) {
    const seq = ++copySeq.current
    let ok = false
    try {
      const bridge = desktopBridge()
      if (bridge?.terminalCopy) {
        const result = await bridge.terminalCopy(text)
        ok = !(result && typeof result === 'object' && (result as { ok?: boolean }).ok === false)
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        ok = true
      }
    } catch {
      ok = false
    }
    if (seq !== copySeq.current) return
    setCopyFeedback({ key, state: ok ? 'copied' : 'failed', seq })
  }
  if (!changes.length) return <EmptyBlock icon="book" title="还没有文件改动" />
  return (
    <div className="wb-file-pane">
      <div className="wb-file-toolbar">
        <div className="wb-file-filter">
          <Icon name="search" />
          <input
            value={pathQuery}
            onChange={(event) => setPathQuery(event.target.value)}
            placeholder="筛选文件路径"
            aria-label="筛选文件路径"
          />
          {pathQuery && (
            <button type="button" aria-label="清空文件筛选" onClick={() => setPathQuery('')}>
              <Icon name="close" />
            </button>
          )}
        </div>
        <select
          className="wb-file-kind"
          value={kindFilter}
          onChange={(event) => setKindFilter(event.target.value)}
          aria-label="按改动类型筛选"
          title="按当前改动类型筛选"
        >
          <option value="">全部类型</option>
          {kindOptions.map((option) => (
            <option key={option.kind} value={option.kind}>{changeLabel(option.kind)}（{option.count}）</option>
          ))}
        </select>
        {hasFullyUndoneGroup && (
          <select
            className="wb-file-state"
            value={groupStatus}
            onChange={(event) => setGroupStatus(event.target.value as 'all' | 'effective' | 'undone')}
            aria-label="按生效状态筛选"
            title="按当前生效状态筛选"
          >
            <option value="all">全部状态</option>
            <option value="effective">有生效</option>
            <option value="undone">全部撤回</option>
          </select>
        )}
        {changeRunOptions.length > 1 && groups.length > 1 && (
          <select
            className="wb-file-run"
            value={changeRunFilter}
            onChange={(event) => setChangeRunFilter(event.target.value)}
            aria-label="按文件改动来源回合筛选"
            title="按文件改动来源回合筛选"
          >
            <option value="">全部回合</option>
            {changeRunOptions.map((option) => (
              <option key={option.key} value={option.key}>
                {option.key === 'no-run' ? '未记录回合' : option.attempt ? `第 ${option.attempt} 次` : '未记录回合'}（{option.count}）
              </option>
            ))}
          </select>
        )}
        <select
          className="wb-file-sort"
          value={fileSort}
          onChange={(event) => setFileSort(event.target.value as 'recent' | 'path')}
          aria-label="文件改动排序"
          title="按最近改动或路径排序"
        >
          <option value="recent">最近改动</option>
          <option value="path">路径顺序</option>
        </select>
        <button
          type="button"
          className={`wb-file-group-toggle${groupByDirectory ? ' is-active' : ''}`}
          aria-pressed={groupByDirectory}
          aria-label={groupByDirectory ? '取消按目录分组' : '按目录分组'}
          title={groupByDirectory ? '取消按目录分组' : '按目录分组'}
          onClick={() => {
            if (groupByDirectory) setCollapsedDirs(new Set())
            setGroupByDirectory((current) => !current)
          }}
        >
          <Icon name="directory" />
        </button>
        {groupByDirectory && directoryNames.length > 1 && (
          <button
            type="button"
            className="wb-file-collapse-all"
            title={allDirsCollapsed ? '展开当前所有目录' : '折叠当前所有目录'}
            aria-label={allDirsCollapsed ? '展开当前所有目录' : '折叠当前所有目录'}
            onClick={() => {
              setCollapsedDirs(allDirsCollapsed ? new Set() : new Set(directoryNames))
            }}
          >
            {allDirsCollapsed ? '全部展开' : '全部折叠'}
          </button>
        )}
        {shownGroups.length > 1 && (
          <button
            type="button"
            className={`wb-file-copy-all${copyFeedback?.key === '__all__' ? ` is-${copyFeedback.state}` : ''}`}
            title={copyFeedback?.key === '__all__' && copyFeedback.state === 'failed' ? '写入剪贴板失败' : '复制当前展开文件的相对路径，每行一个'}
            aria-label={copyFeedback?.key === '__all__' && copyFeedback.state === 'failed' ? '复制全部展开路径失败' : copyFeedback?.key === '__all__' ? '已复制全部展开路径' : '复制当前展开文件的相对路径'}
            onClick={() => void copyPathText('__all__', shownGroups.map((group) => group.path).filter(Boolean).join('\n'))}
          >
            <Icon name="copy" />
            {copyFeedback?.key === '__all__' ? (copyFeedback.state === 'copied' ? '已复制' : '未复制') : '复制全部'}
          </button>
        )}
      </div>
      {!visibleGroups.length ? (
        <EmptyBlock
          icon="search"
          title="没有匹配的文件改动"
          action={fileFiltersActive ? { label: '清空筛选', onClick: resetFileFilters } : undefined}
        />
      ) : (
        <>
        <div className="wb-file-list">
          {displayGroups.map((group, index) => {
        const latest = group.latest
        const openRecord = group.effective ?? { ...latest, line: 0 }
        const currentLine = Number(openRecord.line) > 0 ? Number(openRecord.line) : 0
        const path = group.path
        const kind = group.effectiveKind
        // 主行状态跟当前生效记录走：撤掉最新一条后仍显示“生效”，不会整组误标成已撤回。
        const status = (group.effective || latest).status || ''
        const currentDiff = group.effective?.diff && group.effective.diff.lines.length ? group.effective.diff : null
        const singleDiff = group.count === 1 ? currentDiff : null
        const open = openId === group.key && (group.count > 1 || Boolean(singleDiff))
        const statusLabel = changeStatusLabel(status)
        const missing = Boolean(path && missingPaths[path])
        const canOpen = Boolean(path && task && onOpenChangeFile && !missing)
        const canReveal = Boolean(path && task && onRevealChangeFile && !missing)
        const canUndo = Boolean(group.effective?.opId && task && onRequestUndoChange)
        const detailId = `wb-file-diff-${index}`
        const directory = dirnameOf(path)
        const directoryStat = directoryStats.get(directory)
        const dirCopyKey = `dir:${directory}`
        const dirCopyState = copyFeedback?.key === dirCopyKey ? copyFeedback.state : ''
        const dirCollapsed = groupByDirectory && collapsedDirs.has(directory)
        const previousDirectory = index > 0 ? dirnameOf(displayGroups[index - 1].path) : ''
        const showDirectoryHeader = groupByDirectory && directory !== previousDirectory
        const effectiveHistoryCount = group.changes.reduce((count, item) => count + (item.status === 'undone' ? 0 : 1), 0)
        const undoneHistoryCount = group.count - effectiveHistoryCount
        const undoableCount = group.changes.filter((item) => item.status !== 'undone' && Boolean(item.opId)).length
        const canUndoAll = undoableCount > 1 && Boolean(task && onRequestUndoAllChange)
        const sourceRunIds = groupRunIds.get(group.key) || []
        const sourceChips = [...new Set(sourceRunIds)].map((runId) => {
          const attempt = runAttemptById.get(runId)
          return { key: runId || 'no-run', label: attempt ? `第 ${attempt} 次` : '未记录', attempt: attempt ?? null }
        }).sort((a, b) => (a.attempt ?? Number.MAX_SAFE_INTEGER) - (b.attempt ?? Number.MAX_SAFE_INTEGER) || a.key.localeCompare(b.key))
        const sourceUnknown = sourceChips.some((chip) => !chip.attempt)
        const sourceTitle = sourceChips.some((chip) => chip.attempt)
          ? `来源执行回合：${sourceChips.filter((chip) => chip.attempt).map((chip) => `第 ${chip.attempt} 次`).join('、')}${sourceUnknown ? '；另有未记录回合' : ''}`
          : '来源执行回合未记录'
        const historyEntries = group.changes
          .map((item, changeIndex) => ({ item, changeIndex }))
          .filter(({ item }) => historyStatus === 'all' || (historyStatus === 'effective' ? item.status !== 'undone' : item.status === 'undone'))
        const content = (
          <>
            <span className="wb-file-icon"><Icon name="book" /></span>
            <div className="wb-file-text">
              <div className="wb-file-title-row">
                <strong>{highlightQuery(latest.name || basename(path) || `文件 ${index + 1}`, pathQuery)}</strong>
                {kind && (
                  <span className={`wb-file-change is-${kind}`}>{changeLabel(kind)}</span>
                )}
                {statusLabel && (
                  <span className={`wb-file-status is-${status}`}>{statusLabel}</span>
                )}
                {group.count > 1 && (
                  <span className="wb-file-count" title={`同一路径共 ${group.count} 次改动`}>{group.count} 次</span>
                )}
                {sourceChips.length > 0 && (
                  <span className="wb-file-source" title={sourceTitle}>
                    {groups.length > 1 && changeRunOptions.length > 1 ? sourceChips.map((chip) => {
                      const active = changeRunFilter === chip.key
                      return (
                        <button
                          key={chip.key}
                          type="button"
                          className={`wb-file-source-chip${active ? ' is-active' : ''}`}
                          aria-pressed={active}
                          title={active ? '取消来源回合筛选' : `只看${chip.attempt ? `第 ${chip.attempt} 次执行` : '未记录回合'}的文件`}
                          onClick={() => setChangeRunFilter((current) => current === chip.key ? '' : chip.key)}
                        >
                          {chip.label}
                        </button>
                      )
                    }) : sourceChips.map((chip) => <span key={chip.key}>{chip.label}</span>)}
                  </span>
                )}
                {currentDiff && (
                  <span className="wb-file-diffstat" title={group.count > 1 ? '当前生效改动的增删行数' : undefined}>
                    <em>+{currentDiff.added}</em>
                    <b>-{currentDiff.removed}</b>
                  </span>
                )}
              </div>
              <small title={group.hasUndone ? '当前文件按最后一次生效改动定位' : undefined}>
                {highlightQuery(path || '未记录路径', pathQuery)}
                {currentLine > 0 ? ` · 第 ${currentLine} 行` : ''}
              </small>
            </div>
          </>
        )
        return (
          <Fragment key={group.key}>
          {showDirectoryHeader && (
            <div className="wb-file-dir-head" title={directory}>
              <button
                type="button"
                className={`wb-file-dir-toggle${dirCollapsed ? ' is-collapsed' : ''}`}
                aria-expanded={!dirCollapsed}
                title={dirCollapsed ? '展开目录' : '折叠目录'}
                aria-label={`${dirCollapsed ? '展开' : '折叠'}目录 ${directory}`}
                onClick={() => setCollapsedDirs((current) => {
                  const next = new Set(current)
                  if (next.has(directory)) next.delete(directory)
                  else next.add(directory)
                  return next
                })}
              >
                <Icon name="chevron" />
              </button>
              <Icon name="directory" />
              {directory === '根目录' ? (
                <strong>{highlightQuery(directory, pathQuery)}</strong>
              ) : (
                <button
                  type="button"
                  className="wb-file-dir-filter"
                  title="筛选此目录"
                  aria-label={`筛选目录 ${directory}`}
                  onClick={() => {
                    setCollapsedDirs((current) => {
                      if (!current.has(directory)) return current
                      const next = new Set(current)
                      next.delete(directory)
                      return next
                    })
                    setPathQuery(directory)
                  }}
                >
                  {highlightQuery(directory, pathQuery)}
                </button>
              )}
              {(directoryCounts.get(directory) || 0) > 1 && (
                <span className="wb-file-dir-count">{directoryCounts.get(directory)}</span>
              )}
              {directoryStat && (
                <span className="wb-file-diffstat" title="该目录当前生效改动的增删行数合计">
                  <em>+{directoryStat.added}</em>
                  <b>-{directoryStat.removed}</b>
                </span>
              )}
              {directory !== '根目录' && (
                <button
                  type="button"
                  className={`wb-file-dir-copy${dirCopyState ? ` is-${dirCopyState}` : ''}`}
                  title={dirCopyState === 'copied' ? '已复制目录路径' : dirCopyState === 'failed' ? '写入剪贴板失败' : '复制目录路径'}
                  aria-label={dirCopyState === 'copied' ? '已复制目录路径' : dirCopyState === 'failed' ? '复制目录路径失败' : `复制目录 ${directory} 的相对路径`}
                  onClick={() => void copyPathText(dirCopyKey, directory)}
                >
                  <Icon name={dirCopyState === 'copied' ? 'check' : dirCopyState === 'failed' ? 'close' : 'copy'} />
                </button>
              )}
            </div>
          )}
          {!dirCollapsed && (
          <div className={`wb-file-item${open ? ' is-open' : ''}`} key={group.key}>
            <div className="wb-file">
              {group.count > 1 || singleDiff ? (
                <button
                  type="button"
                  className="wb-file-main is-button"
                  aria-expanded={open}
                  aria-controls={detailId}
                  onClick={() => setOpenId((current) => current === group.key ? '' : group.key)}
                >
                  {content}
                </button>
              ) : (
                <div className="wb-file-main">{content}</div>
              )}
              <div className="wb-file-actions">
                {path && (
                  <button
                    type="button"
                    className={`wb-file-copy${copyFeedback?.key === group.key ? ` is-${copyFeedback.state}` : ''}`}
                    title={copyFeedback?.key === group.key && copyFeedback.state === 'failed' ? '写入剪贴板失败' : '复制相对路径'}
                    aria-label={copyFeedback?.key === group.key && copyFeedback.state === 'failed' ? '复制相对路径失败' : copyFeedback?.key === group.key ? '已复制相对路径' : `复制 ${path} 的相对路径`}
                    onClick={() => void copyPathText(group.key, path)}
                  >
                    {copyFeedback?.key === group.key ? (copyFeedback.state === 'copied' ? '已复制' : '未复制') : '复制'}
                  </button>
                )}
                {canReveal && (
                  <button
                    type="button"
                    className="wb-file-reveal"
                    title="在文件夹中显示"
                    aria-label={`在文件夹中显示 ${path}`}
                    onClick={() => onRevealChangeFile?.(latest, task!)}
                  >
                    <Icon name="folder" />
                  </button>
                )}
                {canUndo && (
                  <button
                    type="button"
                    className="wb-file-undo"
                    title={group.count > 1 ? '撤回当前生效的这次改动；上一条仍可继续撤回' : '撤回这次改动'}
                    aria-label={`撤回 ${path || '这条改动'}`}
                    onClick={() => onRequestUndoChange?.(group.effective!, task!)}
                  >
                    撤回
                  </button>
                )}
                {missing ? (
                  <button
                    type="button"
                    className="wb-file-open is-missing"
                    disabled
                    title="文件已不在本机项目目录"
                  >
                    已删除
                  </button>
                ) : canOpen ? (
                  <button
                    type="button"
                    className="wb-file-open"
                    title={group.hasUndone ? '按最后一次生效改动打开当前文件' : undefined}
                    onClick={() => onOpenChangeFile?.(openRecord, task!)}
                  >
                    打开
                  </button>
                ) : null}
              </div>
            </div>
            {open && group.count > 1 && (
              <div className="wb-file-diff wb-file-history" id={detailId}>
                <div className="wb-file-diff-head">
                  <span>{historyEntries.length < group.count ? `${historyEntries.length} / ${group.count} 次改动` : `${group.count} 次改动`}</span>
                  {group.hasUndone && (
                    <div className="wb-file-history-filter" role="group" aria-label="筛选改动历史状态">
                      <button
                        type="button"
                        className={historyStatus === 'all' ? 'is-active' : ''}
                        aria-pressed={historyStatus === 'all'}
                        onClick={() => setHistoryStatus('all')}
                      >
                        全部
                      </button>
                      <button
                        type="button"
                        className={historyStatus === 'effective' ? 'is-active' : ''}
                        aria-pressed={historyStatus === 'effective'}
                        disabled={effectiveHistoryCount === 0}
                        onClick={() => setHistoryStatus('effective')}
                      >
                        生效
                      </button>
                      <button
                        type="button"
                        className={historyStatus === 'undone' ? 'is-active' : ''}
                        aria-pressed={historyStatus === 'undone'}
                        disabled={undoneHistoryCount === 0}
                        onClick={() => setHistoryStatus('undone')}
                      >
                        已撤回
                      </button>
                    </div>
                  )}
                  {canUndoAll && (
                    <button
                      type="button"
                      className="wb-file-undo-all"
                      title={`按从新到旧撤回这个文件的 ${undoableCount} 次生效改动`}
                      aria-label={`全部撤回 ${path} 的 ${undoableCount} 次生效改动`}
                      onClick={() => onRequestUndoAllChange?.(group.changes, path, task!)}
                    >
                      全部撤回
                    </button>
                  )}
                  <em>{formatRelative(Number(latest.createdAt) || 0)}</em>
                </div>
                <div className="wb-file-history-list">
                  {historyEntries.map(({ item, changeIndex }) => {
                    const itemKind = item.changeType || item.kind || ''
                    const itemStatus = changeStatusLabel(item.status)
                    const itemDiff = item.diff && item.diff.lines.length ? item.diff : null
                    const canLocate = Number(item.line) > 0 && item.status !== 'undone' && !missing && Boolean(task && onOpenChangeFile)
                    const diffKey = `${group.key}:${item.id || changeIndex}`
                    const diffOpen = Boolean(itemDiff) && openDiffKey === diffKey
                    return (
                      <div className="wb-file-history-entry" key={item.id || changeIndex}>
                        <div className="wb-file-history-row">
                          <span className="wb-file-history-index">{changeIndex + 1}</span>
                          {itemKind ? (
                            <span className={`wb-file-change is-${itemKind}`}>{changeLabel(itemKind)}</span>
                          ) : <span className="wb-file-history-muted">变更</span>}
                          {itemStatus && (
                            <span className={`wb-file-status is-${item.status}`}>{itemStatus}</span>
                          )}
                          {item === group.effective && group.hasUndone && (
                            <span className="wb-file-history-current" title="当前文件状态对应的最后一次生效改动">当前</span>
                          )}
                          {Number(item.line) > 0 && <span className="wb-file-history-muted">第 {item.line} 行</span>}
                          {itemDiff && (
                            <button
                              type="button"
                              className={`wb-file-history-diffstat${diffOpen ? ' is-open' : ''}`}
                              aria-expanded={diffOpen}
                              aria-controls={`${detailId}-diff-${changeIndex}`}
                              title={`${diffOpen ? '收起' : '展开'}这次改动的差异`}
                              aria-label={`${diffOpen ? '收起' : '展开'}第 ${changeIndex + 1} 次改动的差异`}
                              onClick={() => setOpenDiffKey((current) => current === diffKey ? '' : diffKey)}
                            >
                              <span className="wb-file-diffstat">
                                <em>+{itemDiff.added}</em>
                                <b>-{itemDiff.removed}</b>
                              </span>
                              <Icon name="chevron" />
                            </button>
                          )}
                          {canLocate && (
                            <button
                              type="button"
                              className="wb-file-history-open"
                              title={`按这次记录的第 ${item.line} 行定位当前文件`}
                              aria-label={`定位第 ${item.line} 行`}
                              onClick={() => onOpenChangeFile?.(item, task!)}
                            >
                              定位
                            </button>
                          )}
                          <span className="wb-file-history-time">{formatRelative(Number(item.createdAt) || 0)}</span>
                        </div>
                        {diffOpen && itemDiff && (
                          <div className="wb-file-history-diff" id={`${detailId}-diff-${changeIndex}`}>
                            <div className="wb-file-diff-head">
                              <span className="is-add">+{itemDiff.added}</span>
                              <span className="is-del">-{itemDiff.removed}</span>
                              {itemDiff.truncated && <em>只显示前 80 行</em>}
                            </div>
                            <div className="wb-file-diff-lines">
                              {itemDiff.lines.map((line, lineIndex) => (
                                <div className={`wb-file-diff-line is-${line.type}`} key={lineIndex}>
                                  <span>{line.type === 'add' ? '+' : '-'}</span>
                                  <strong>{line.text || ' '}</strong>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
            {open && singleDiff && (
              <div className="wb-file-diff" id={detailId}>
                <div className="wb-file-diff-head">
                  <span className="is-add">+{singleDiff.added}</span>
                  <span className="is-del">-{singleDiff.removed}</span>
                  {singleDiff.truncated && <em>只显示前 80 行</em>}
                </div>
                <div className="wb-file-diff-lines">
                  {singleDiff.lines.map((line, lineIndex) => (
                    <div className={`wb-file-diff-line is-${line.type}`} key={lineIndex}>
                      <span>{line.type === 'add' ? '+' : '-'}</span>
                      <strong>{line.text || ' '}</strong>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          )}
          </Fragment>
        )
          })}
        </div>
        {fileFiltersActive && (
          <div className="wb-file-foot">
            <span>{visibleGroups.length} / {groups.length} 个文件</span>
            <button type="button" className="wb-file-clear" onClick={resetFileFilters}>清空筛选</button>
          </div>
        )}
        </>
      )}
    </div>
  )
}

function ArtifactsPane({
  artifacts, runs, events, client, task, focusIds = [], focusRunId = '', onFocusIds, onFocusRunId, onOpenArtifact, onRevealArtifact, checkArtifactFile,
}: {
  artifacts: WorkTaskArtifact[]
  runs: WorkTaskRun[]
  events: WorkTaskEvent[]
  client: Client
  task: WorkTask
  focusIds?: string[]
  focusRunId?: string
  onFocusIds?: () => void
  onFocusRunId?: () => void
  onOpenArtifact?: (artifact: WorkTaskArtifact, task: WorkTask) => void
  onRevealArtifact?: (artifact: WorkTaskArtifact, task: WorkTask) => void
  checkArtifactFile?: (artifact: WorkTaskArtifact, task: WorkTask) => Promise<boolean | null>
}) {
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [missingIds, setMissingIds] = useState<Set<string>>(new Set())
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; state: 'copied' | 'failed' } | null>(null)
  const [artifactQuery, setArtifactQuery] = useState('')
  const [artifactTypeFilter, setArtifactTypeFilter] = useState('')
  const [artifactStateFilter, setArtifactStateFilter] = useState('')
  const [artifactRunFilter, setArtifactRunFilter] = useState('')
  const [artifactSort, setArtifactSort] = useState('')
  const [activeArtifactIds, setActiveArtifactIds] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<{ name: string; kind: 'image' | 'text'; url?: string; text?: string } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const focusTimerRef = useRef<number | null>(null)
  const focusScrollRef = useRef<number | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setArtifactQuery('')
    setArtifactTypeFilter('')
    setArtifactStateFilter('')
    setArtifactRunFilter('')
    setArtifactSort('')
  }, [task.id])

  useEffect(() => {
    if (!focusIds.length) return
    setArtifactQuery('')
    setArtifactTypeFilter('')
    setArtifactStateFilter('')
    setArtifactRunFilter(artifacts.length > 1 ? focusRunId : '')
    setActiveArtifactIds(new Set(focusIds))
    onFocusIds?.()
    onFocusRunId?.()
    if (focusScrollRef.current) cancelAnimationFrame(focusScrollRef.current)
    focusScrollRef.current = requestAnimationFrame(() => {
      const rows = Array.from(paneRef.current?.querySelectorAll<HTMLElement>('.wb-artifact') || [])
      rows.find((row) => focusIds.includes(row.dataset.artifactId || ''))?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(() => setActiveArtifactIds(new Set()), 1800)
  }, [focusIds, focusRunId, artifacts.length, onFocusIds, onFocusRunId])

  useEffect(() => () => {
    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current)
    if (focusScrollRef.current) cancelAnimationFrame(focusScrollRef.current)
  }, [])

  const runAttemptById = useMemo(() => new Map(runs.map((run) => [run.id, run.attempt])), [runs])

  const artifactRunSources = useMemo(() => {
    const aliases = new Map<string, string>()
    for (const artifact of artifacts) {
      for (const value of [artifact.id, artifact.relPath, artifact.name]) {
        if (value) aliases.set(String(value), artifact.id)
      }
    }
    const sources = new Map<string, { runIds: string[]; count: number }>()
    for (const event of events) {
      if (event.type !== 'task.artifact.added') continue
      const payload = event.payload || {}
      let artifactId = ''
      for (const value of [payload.artifactId, payload.artifact_id, payload.relPath, payload.name]) {
        if (value && aliases.has(String(value))) {
          artifactId = aliases.get(String(value)) || ''
          break
        }
      }
      if (!artifactId) continue
      const source = sources.get(artifactId) || { runIds: [], count: 0 }
      const runId = event.runId || ''
      if (!source.runIds.includes(runId)) source.runIds.push(runId)
      source.count += 1
      sources.set(artifactId, source)
    }
    return sources
  }, [artifacts, events])

  const artifactRunOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const artifact of artifacts) {
      const source = artifactRunSources.get(artifact.id)
      if (!source) continue
      for (const runId of source.runIds) {
        const key = runId || 'no-run'
        counts.set(key, (counts.get(key) || 0) + 1)
      }
    }
    return [...counts.entries()]
      .map(([key, count]) => ({ key, count, attempt: key === 'no-run' ? null : runAttemptById.get(key) ?? null }))
      .sort((a, b) => (a.attempt ?? Number.MAX_SAFE_INTEGER) - (b.attempt ?? Number.MAX_SAFE_INTEGER) || a.key.localeCompare(b.key))
  }, [artifacts, artifactRunSources, runAttemptById])

  const artifactTypeOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of artifacts) {
      const type = artifactTypeOf(item)
      counts.set(type, (counts.get(type) || 0) + 1)
    }
    return Array.from(counts, ([type, count]) => ({ type, count }))
  }, [artifacts])

  const artifactStateOptions = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of artifacts) {
      const state = artifactAvailability(item, missingIds)
      counts.set(state, (counts.get(state) || 0) + 1)
    }
    return Array.from(counts, ([state, count]) => ({ state, count }))
  }, [artifacts, missingIds])

  useEffect(() => {
    if (artifactStateFilter && !artifactStateOptions.some((option) => option.state === artifactStateFilter)) {
      setArtifactStateFilter('')
    }
  }, [artifactStateFilter, artifactStateOptions])

  const visibleArtifacts = useMemo(() => {
    const query = pathQueryTerms(artifactQuery)
    const filtered = artifacts.filter((item) => {
      if (artifactTypeFilter && artifactTypeOf(item) !== artifactTypeFilter) return false
      if (artifactStateFilter && artifactAvailability(item, missingIds) !== artifactStateFilter) return false
      if (artifactRunFilter) {
        const source = artifactRunSources.get(item.id)
        const runId = artifactRunFilter === 'no-run' ? '' : artifactRunFilter
        if (!source?.runIds.includes(runId)) return false
      }
      if (!query.length) return true
      const haystack = `${item.name || ''} ${item.relPath || ''} ${item.kind || ''} ${item.mime || ''}`.toLowerCase()
      return query.every((term) => haystack.includes(term))
    })
    if (artifactSort === 'name') {
      return [...filtered].sort((a, b) => artifactTitleOf(a).localeCompare(artifactTitleOf(b), 'zh-CN', { numeric: true }) || a.id.localeCompare(b.id))
    }
    if (artifactSort === 'size') {
      return [...filtered].sort((a, b) => Number(b.sizeBytes || 0) - Number(a.sizeBytes || 0) || artifactTitleOf(a).localeCompare(artifactTitleOf(b), 'zh-CN', { numeric: true }) || a.id.localeCompare(b.id))
    }
    return filtered
  }, [artifacts, artifactQuery, artifactTypeFilter, artifactStateFilter, artifactRunFilter, artifactRunSources, artifactSort, missingIds])

  const copyableArtifacts = useMemo(
    () => visibleArtifacts.filter((item) => String(item.relPath || '').trim()),
    [visibleArtifacts],
  )
  const copyAllState = copyFeedback?.id === '__all__' ? copyFeedback.state : ''
  const artifactFiltersActive = Boolean(artifactQuery.trim() || artifactTypeFilter || artifactStateFilter || artifactRunFilter)
  function resetArtifactFilters() {
    setArtifactQuery('')
    setArtifactTypeFilter('')
    setArtifactStateFilter('')
    setArtifactRunFilter('')
  }

  useEffect(() => {
    let cancelled = false
    const local = artifacts.filter((item) => !item.fileId && String(item.relPath || '').trim())
    if (!local.length || !checkArtifactFile) {
      setMissingIds(new Set())
      return
    }
    void Promise.all(local.map(async (item) => {
      try {
        const exists = await checkArtifactFile(item, task)
        return { id: item.id, missing: exists === false }
      } catch {
        return { id: item.id, missing: false }
      }
    })).then((results) => {
      if (cancelled) return
      setMissingIds(new Set(results.filter((item) => item.missing).map((item) => item.id)))
    })
    return () => { cancelled = true }
  }, [artifacts, task, checkArtifactFile])

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
  }, [])

  useEffect(() => {
    if (!preview) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setPreview(null)
      window.requestAnimationFrame(() => triggerRef.current?.focus())
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [preview])

  useEffect(() => {
    if (!preview?.url) return
    return () => URL.revokeObjectURL(preview.url!)
  }, [preview?.url])

  if (!artifacts.length) return <EmptyBlock icon="download" title="还没有产物" />

  async function openPreview(item: WorkTaskArtifact, trigger: HTMLButtonElement) {
    if (busyId || !item.fileId) return
    triggerRef.current = trigger
    setBusyId(item.id)
    setError('')
    setNotice('')
    try {
      const mime = String(item.mime || '')
      const data = await client.workspaceFileBlob(item.fileId, mime.startsWith('image/') ? 'preview' : 'download')
      if (mime.startsWith('image/')) {
        setPreview({ name: item.name, kind: 'image', url: URL.createObjectURL(data.blob) })
      } else if (isTextMime(mime) || /\.(md|txt|json|csv|log)$/i.test(item.name)) {
        const text = await data.blob.text()
        setPreview({ name: item.name, kind: 'text', text: text.length > 20000 ? `${text.slice(0, 20000)}\n\n…仅显示前 20000 个字符` : text })
      } else {
        setNotice(`「${item.name}」暂不支持内联预览，可以直接下载查看`)
      }
    } catch (failed) {
      setError((failed as Error).message || '读取产物失败')
    } finally {
      setBusyId('')
    }
  }

  async function download(item: WorkTaskArtifact) {
    if (busyId || !item.fileId) return
    setBusyId(item.id)
    setError('')
    setNotice('')
    try {
      const data = await client.workspaceFileBlob(item.fileId, 'download')
      saveBlob(data.blob, data.filename || item.name)
      setNotice(`正在下载「${data.filename || item.name}」`)
    } catch (failed) {
      setError((failed as Error).message || '下载产物失败')
    } finally {
      setBusyId('')
    }
  }

  async function copyArtifactText(id: string, text: string) {
    if (!text) return
    let ok = false
    try {
      const bridge = desktopBridge()
      if (bridge?.terminalCopy) {
        const result = await bridge.terminalCopy(text)
        ok = !(result && typeof result === 'object' && (result as { ok?: boolean }).ok === false)
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        ok = true
      }
    } catch {
      ok = false
    }
    setCopyFeedback({ id, state: ok ? 'copied' : 'failed' })
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopyFeedback(null), 1400)
  }

  async function copyArtifactPath(item: WorkTaskArtifact) {
    await copyArtifactText(item.id, String(item.relPath || '').trim())
  }

  function closePreview() {
    setPreview(null)
    window.requestAnimationFrame(() => triggerRef.current?.focus())
  }

  return (
    <div className="wb-artifacts-pane" ref={paneRef}>
      {(error || notice) && <div className={`wb-inline-banner${error ? ' is-error' : ''}`} role="status">{error || notice}</div>}
      {artifacts.length > 1 && (
        <div className="wb-artifact-toolbar">
          <div className="wb-file-filter">
            <Icon name="search" />
            <input
              value={artifactQuery}
              onChange={(event) => setArtifactQuery(event.target.value)}
              placeholder="搜索产物名称或路径"
              aria-label="搜索产物名称或路径"
            />
            {artifactQuery && (
              <button type="button" aria-label="清空产物搜索" onClick={() => setArtifactQuery('')}>
                <Icon name="close" />
              </button>
            )}
          </div>
          <select
            className="wb-file-kind"
            value={artifactTypeFilter}
            onChange={(event) => setArtifactTypeFilter(event.target.value)}
            aria-label="按产物类型筛选"
            title="按产物类型筛选"
          >
            <option value="">全部类型</option>
            {artifactTypeOptions.map((option) => (
              <option key={option.type} value={option.type}>{artifactTypeLabel(option.type)}（{option.count}）</option>
            ))}
          </select>
          {artifactStateOptions.length > 1 && (
            <select
              className="wb-file-state"
              value={artifactStateFilter}
              onChange={(event) => setArtifactStateFilter(event.target.value)}
              aria-label="按产物状态筛选"
              title="按产物状态筛选"
            >
              <option value="">全部状态</option>
              {artifactStateOptions.map((option) => (
                <option key={option.state} value={option.state}>{artifactStateLabel(option.state)}（{option.count}）</option>
              ))}
            </select>
          )}
          {artifactRunOptions.length > 1 && (
            <select
              className="wb-file-run"
              value={artifactRunFilter}
              onChange={(event) => setArtifactRunFilter(event.target.value)}
              aria-label="按产物来源回合筛选"
              title="按产物来源回合筛选"
            >
              <option value="">全部回合</option>
              {artifactRunOptions.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.key === 'no-run' ? '未记录回合' : option.attempt ? `第 ${option.attempt} 次` : '未记录回合'}（{option.count}）
                </option>
              ))}
            </select>
          )}
          <select
            className="wb-file-sort"
            value={artifactSort}
            onChange={(event) => setArtifactSort(event.target.value)}
            aria-label="产物排序"
            title="产物排序"
          >
            <option value="">记录顺序</option>
            <option value="name">名称顺序</option>
            <option value="size">体积顺序</option>
          </select>
          {copyableArtifacts.length > 1 && (
            <button
              type="button"
              className={`wb-file-copy-all${copyAllState ? ` is-${copyAllState}` : ''}`}
              title={copyAllState === 'failed' ? '写入剪贴板失败' : '复制当前可见产物的相对路径，每行一个'}
              aria-label={copyAllState === 'failed' ? '复制全部可见产物路径失败' : copyAllState === 'copied' ? '已复制全部可见产物路径' : '复制当前可见产物的相对路径'}
              onClick={() => void copyArtifactText('__all__', copyableArtifacts.map((item) => String(item.relPath || '').trim()).join('\n'))}
            >
              <Icon name="copy" />
              {copyAllState === 'copied' ? '已复制' : copyAllState === 'failed' ? '未复制' : '复制全部'}
            </button>
          )}
        </div>
      )}
      {!visibleArtifacts.length ? (
        <EmptyBlock
          icon="search"
          title="没有匹配的产物"
          action={artifactFiltersActive ? { label: '清空筛选', onClick: resetArtifactFilters } : undefined}
        />
      ) : (
        <>
        <div className="wb-artifact-list">
        {visibleArtifacts.map((item) => {
          const mime = String(item.mime || '')
          const canRead = Boolean(item.fileId)
          const canPreview = canRead && (mime.startsWith('image/') || isTextMime(mime) || /\.(md|txt|json|csv|log)$/i.test(item.name))
          const local = !item.fileId && Boolean(String(item.relPath || '').trim())
          const artifactState = artifactAvailability(item, missingIds)
          const missing = local && artifactState === 'missing'
          const copyState = copyFeedback?.id === item.id ? copyFeedback.state : ''
          const source = artifactRunSources.get(item.id)
          const sourceChips = source ? [...new Set(source.runIds)].map((runId) => {
            const attempt = runAttemptById.get(runId)
            return { key: runId || 'no-run', label: attempt ? `第 ${attempt} 次` : '未记录', attempt: attempt ?? null }
          }).sort((a, b) => (a.attempt ?? Number.MAX_SAFE_INTEGER) - (b.attempt ?? Number.MAX_SAFE_INTEGER) || a.key.localeCompare(b.key)) : []
          const sourceFilterable = artifacts.length > 1 && artifactRunOptions.length > 1
          const sourceTitle = source
            ? `来源执行回合：${sourceChips.map((chip) => chip.attempt ? `第 ${chip.attempt} 次` : '未记录回合').join('、')}；共 ${source.count} 次产物写入`
            : ''
          return (
            <div className={`wb-artifact${activeArtifactIds.has(item.id) ? ' is-focused' : ''}`} key={item.id} data-artifact-id={item.id}>
              <span className="wb-file-icon"><Icon name={item.kind === 'image' ? 'image' : item.kind === 'sheet' ? 'grid' : 'book'} /></span>
              <div className="wb-artifact-main">
                <strong>{artifactTitleOf(item)}</strong>
                <small>{item.kind}{item.sizeBytes ? ` · ${formatBytes(item.sizeBytes)}` : ''}{item.relPath ? ` · ${item.relPath}` : ''}</small>
              </div>
              {sourceChips.length > 0 && (
                <span className="wb-artifact-source" title={sourceTitle}>
                  {sourceFilterable ? sourceChips.map((chip) => {
                    const active = artifactRunFilter === chip.key
                    return (
                      <button
                        key={chip.key}
                        type="button"
                        className={`wb-artifact-source-chip${active ? ' is-active' : ''}`}
                        aria-pressed={active}
                        title={active ? '取消来源回合筛选' : `只看${chip.attempt ? `第 ${chip.attempt} 次执行` : '未记录回合'}的产物`}
                        onClick={() => setArtifactRunFilter((current) => current === chip.key ? '' : chip.key)}
                      >
                        {chip.label}
                      </button>
                    )
                  }) : sourceChips.map((chip) => <span key={chip.key}>{chip.label}</span>)}
                </span>
              )}
              <span className={`wb-file-status is-${artifactState}`}>{artifactStateLabel(artifactState)}</span>
              {local ? (
                <div className="wb-artifact-actions">
                  <button
                    type="button"
                    className={`wb-artifact-copy${copyState ? ` is-${copyState}` : ''}`}
                    title={copyState === 'failed' ? '写入剪贴板失败' : '复制相对路径'}
                    aria-label={copyState === 'failed' ? '复制相对路径失败' : copyState === 'copied' ? '已复制相对路径' : `复制 ${item.relPath} 的相对路径`}
                    onClick={() => void copyArtifactPath(item)}
                  >
                    {copyState ? (copyState === 'copied' ? '已复制' : '未复制') : '复制'}
                  </button>
                  {!missing && onRevealArtifact && (
                    <button
                      type="button"
                      className="wb-artifact-reveal"
                      title="在文件夹中显示"
                      aria-label={`在文件夹中显示 ${item.relPath}`}
                      onClick={() => onRevealArtifact(item, task)}
                    >
                      <Icon name="folder" />
                    </button>
                  )}
                  {missing ? (
                    <button type="button" className="wb-artifact-open is-missing" disabled title="产物文件已不在本机项目目录">已删除</button>
                  ) : onOpenArtifact ? (
                    <button type="button" className="wb-artifact-open" onClick={() => onOpenArtifact(item, task)}>打开</button>
                  ) : null}
                </div>
              ) : canRead ? (
                <div className="wb-artifact-actions">
                  {canPreview && (
                    <button type="button" disabled={Boolean(busyId)} onClick={(event) => void openPreview(item, event.currentTarget)}>
                      <Icon name="eye" />{busyId === item.id ? '读取中' : '预览'}
                    </button>
                  )}
                  <button type="button" disabled={Boolean(busyId)} onClick={() => void download(item)}>
                    <Icon name="download" />下载
                  </button>
                </div>
              ) : (
                <span className="wb-artifact-local" title="这个产物只登记了路径，没有绑定云空间文件">仅路径</span>
              )}
            </div>
          )
        })}
        </div>
        {artifactFiltersActive && (
          <div className="wb-file-foot">
            <span>{visibleArtifacts.length} / {artifacts.length} 个产物</span>
            <button type="button" className="wb-file-clear" onClick={resetArtifactFilters}>清空筛选</button>
          </div>
        )}
        </>
      )}

      {preview && (
        <div className="wb-preview-layer" role="dialog" aria-modal="true" aria-label={`预览 ${preview.name}`} onClick={closePreview} onKeyDown={(event) => { trapOverlayTab(event, event.currentTarget) }}>
          <div className="wb-preview-card" onClick={(event) => event.stopPropagation()}>
            <header>
              <div>
                <strong>{preview.name}</strong>
                <small>{preview.kind === 'image' ? '图片预览' : '文本预览 · 只读'}</small>
              </div>
              <button type="button" className="icon-button" aria-label="关闭预览" autoFocus onClick={closePreview}><Icon name="close" /></button>
            </header>
            <ArtifactPreview preview={preview} />
          </div>
        </div>
      )}
    </div>
  )
}

function ArtifactPreview({ preview }: { preview: { name: string; kind: 'image' | 'text'; url?: string; text?: string } }) {
  if (preview.kind === 'image') return <img className="wb-preview-image" src={preview.url} alt={preview.name} />
  return <pre className="wb-preview-text">{preview.text || '（空文件）'}</pre>
}


function AcceptancePane({ detail, task, onOpenSession, onOpenRunEvents, onOpenRunTools, onOpenRunArtifacts, onOpenRunFiles, focusRun = '', onFocusRun }: { detail: WorkTaskDetail | null; task: WorkTask; onOpenSession: (sessionId: string) => void; onOpenRunEvents?: (runId: string) => void; onOpenRunTools?: (runId: string) => void; onOpenRunArtifacts?: (artifactIds: string[], runId: string) => void; onOpenRunFiles?: (runId: string) => void; focusRun?: string; onFocusRun?: () => void }) {
  const items = task.acceptance || []
  const passed = items.filter((item) => item.status === 'passed').length
  const unmet = items.filter((item) => item.status === 'unmet').length
  const overall = task.acceptanceStatus === 'passed'
    ? { tone: 'done', label: '验收通过' }
    : task.acceptanceStatus === 'unmet'
      ? { tone: 'bad', label: '验收未通过' }
      : { tone: 'waiting', label: '等待验收' }
  const [copyState, setCopyState] = useState('')
  const copyTimerRef = useRef<number | null>(null)
  const [activeRun, setActiveRun] = useState('')
  const paneRef = useRef<HTMLDivElement>(null)
  const runTimerRef = useRef<number | null>(null)
  const runScrollRef = useRef<number | null>(null)
  useEffect(() => {
    if (!focusRun) return
    setActiveRun(focusRun)
    onFocusRun?.()
    if (runScrollRef.current) cancelAnimationFrame(runScrollRef.current)
    runScrollRef.current = requestAnimationFrame(() => {
      const rows = Array.from(paneRef.current?.querySelectorAll<HTMLElement>('.wb-run') || [])
      rows.find((row) => row.dataset.runId === focusRun)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    if (runTimerRef.current) window.clearTimeout(runTimerRef.current)
    runTimerRef.current = window.setTimeout(() => setActiveRun(''), 1800)
  }, [focusRun, onFocusRun])
  useEffect(() => () => {
    if (runTimerRef.current) window.clearTimeout(runTimerRef.current)
    if (runScrollRef.current) cancelAnimationFrame(runScrollRef.current)
  }, [])
  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
  }, [])

  const runFileCounts = useMemo(() => {
    const counts = new Map<string, number>()
    if (!detail?.changes?.length || !detail.events?.length) return counts
    const runByUndoId = new Map<string, string>()
    for (const event of detail.events) {
      if (event.type !== 'task.tool') continue
      const payload = event.payload || {}
      let summary: unknown = payload.summary
      if (typeof summary === 'string') {
        try {
          summary = JSON.parse(summary)
        } catch {
          summary = null
        }
      }
      const undoId = String((summary && typeof summary === 'object' ? (summary as { undoId?: unknown }).undoId : '') || payload.undoId || '')
      if (undoId) runByUndoId.set(undoId, String(event.runId || ''))
    }
    const pathsByRun = new Map<string, Set<string>>()
    for (const change of detail.changes) {
      const runId = runByUndoId.get(String(change.opId || '')) || ''
      const path = String(change.relPath || change.path || '')
      if (!runId || !path) continue
      const paths = pathsByRun.get(runId) || new Set<string>()
      paths.add(path)
      pathsByRun.set(runId, paths)
    }
    for (const [runId, paths] of pathsByRun) counts.set(runId, paths.size)
    return counts
  }, [detail])

  function acceptanceReport() {
    const clean = (value: string | undefined) => String(value || '').replace(/\s+/g, ' ').trim()
    const lines = [
      clean(task.title),
      `${overall.label} · ${passed}/${items.length} 项通过${unmet ? ` · ${unmet} 项未通过` : ''}`,
    ]
    if (task.resultSummary) {
      lines.push('', `结果摘要：${clean(task.resultSummary)}`)
    }
    const itemLines = items.flatMap((item, index) => {
      const label = item.status === 'passed' ? '已通过' : item.status === 'unmet' ? '未通过' : '待验证'
      return [
        `${index + 1}. [${label}] ${clean(item.label)}`,
        ...(item.evidence || []).map((evidence) => clean(evidence)).filter(Boolean).map((evidence) => `   - ${evidence}`),
      ]
    })
    if (itemLines.length) lines.push('', ...itemLines)
    return lines.join('\n')
  }

  async function copyAcceptanceReport() {
    let ok = false
    try {
      const bridge = desktopBridge()
      if (bridge?.terminalCopy) {
        const result = await bridge.terminalCopy(acceptanceReport())
        ok = !(result && typeof result === 'object' && (result as { ok?: boolean }).ok === false)
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(acceptanceReport())
        ok = true
      }
    } catch {
      ok = false
    }
    setCopyState(ok ? 'copied' : 'failed')
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopyState(''), 1400)
  }

  if (!items.length) {
    return <EmptyBlock icon="check" title="还没有验收条件" text={task.resultSummary || undefined} />
  }

  return (
    <div className="wb-acceptance" ref={paneRef}>
      <div className="wb-acceptance-head">
        <div>
          <span className={`wb-status is-${overall.tone}`}>{overall.label}</span>
          <strong>{passed}/{items.length} 项通过{unmet ? ` · ${unmet} 项未通过` : ''}</strong>
        </div>
        {task.completedAt ? <small>完成于 {formatDateTime(task.completedAt)}</small> : null}
        <div className="wb-acceptance-actions">
          <button type="button" className="wb-text-button" onClick={() => void copyAcceptanceReport()} aria-label="复制验收结论" title="复制验收结论">
            <Icon name="copy" />{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '未复制' : '复制验收'}
          </button>
          <button type="button" className="wb-text-button" onClick={() => onOpenSession(task.sessionId)}>
            在会话里追溯<Icon name="chat" />
          </button>
        </div>
      </div>

      {task.resultSummary && (
        <section className="wb-result">
          <span>结果摘要</span>
          <p>{task.resultSummary}</p>
        </section>
      )}

      <div className="wb-acceptance-list">
        {items.map((item) => (
          <div className={`wb-acceptance-item is-${item.status}`} key={item.key}>
            <span className="wb-acceptance-icon">{item.status === 'passed' ? <Icon name="check" /> : item.status === 'unmet' ? <Icon name="close" /> : <Icon name="clock" />}</span>
            <div className="wb-acceptance-main">
              <div className="wb-acceptance-title">
                <strong>{item.label}</strong>
                <em>{item.status === 'passed' ? '已通过' : item.status === 'unmet' ? '未通过' : '待验证'}</em>
              </div>
              {item.evidence?.length ? (
                <ul className="wb-evidence-list">
                  {item.evidence.map((evidence, index) => <li key={`${item.key}-${index}`}>{evidence}</li>)}
                </ul>
              ) : <small>还没有证据</small>}
            </div>
          </div>
        ))}
      </div>

      {detail?.runs?.length ? (
        <section className="wb-runs">
          <header><strong>执行记录</strong><span>{detail.runs.length} 次</span></header>
          {detail.runs.map((run) => {
            const runEvents = detail.events?.filter((event) => event.runId === run.id) || []
            const eventCount = runEvents.length
            const kindOf = (event: WorkTaskEvent) => event.type.replace(/^task\./, '')
            const toolCount = runEvents.filter((event) => kindOf(event) === 'tool').length
            const artifactKeys = [...new Set(
              runEvents
                .filter((event) => kindOf(event) === 'artifact.added')
                .map((event) => String(event.payload?.artifactId || event.payload?.artifact_id || event.payload?.relPath || event.payload?.name || event.id || event.seq)),
            )]
            const artifactCount = artifactKeys.length
            const artifactIds = artifactKeys.flatMap((key) => {
              const item = detail.artifacts?.find((artifact) => artifact.id === key || artifact.relPath === key || artifact.name === key)
              return item ? [item.id] : []
            })
            const artifactIdsOfRun = [...new Set(artifactIds)]
            const fileCount = runFileCounts.get(run.id) || 0
            return (
              <div className={`wb-run${activeRun === run.id ? ' is-focused' : ''}`} key={run.id} data-run-id={run.id}>
                <span className={`wb-status is-${runTone(run.status)}`}>{runLabel(run.status)}</span>
                <div>
                  <strong>第 {run.attempt} 次执行</strong>
                  <small>{formatDateTime(run.startedAt)}{run.finishedAt ? ` → ${formatDateTime(run.finishedAt)} · 耗时 ${formatDuration(run.finishedAt - run.startedAt)}` : ' · 仍在执行'}{run.modelId ? ` · ${run.modelId}` : ''}</small>
                </div>
                {(toolCount > 0 || artifactCount > 0 || fileCount > 0) && (
                  <span className="wb-run-stats">
                    {toolCount > 0 && (onOpenRunTools ? (
                      <button
                        type="button"
                        className="wb-run-stat"
                        title={`查看第 ${run.attempt} 次执行的工具调用`}
                        aria-label={`查看第 ${run.attempt} 次执行的 ${toolCount} 条工具调用`}
                        onClick={() => onOpenRunTools(run.id)}
                      >
                        工具 {toolCount}
                      </button>
                    ) : <span>工具 {toolCount}</span>)}
                    {toolCount > 0 && artifactCount > 0 && <span className="wb-run-stat-sep">·</span>}
                    {artifactCount > 0 && (artifactIdsOfRun.length > 0 && onOpenRunArtifacts ? (
                      <button
                        type="button"
                        className="wb-run-stat"
                        title={`在产物页定位第 ${run.attempt} 次执行的产物`}
                        aria-label={`在产物页定位第 ${run.attempt} 次执行的 ${artifactCount} 个产物`}
                        onClick={() => onOpenRunArtifacts(artifactIdsOfRun, run.id)}
                      >
                        产物 {artifactCount}
                      </button>
                    ) : <span>产物 {artifactCount}</span>)}
                    {(toolCount > 0 || artifactCount > 0) && fileCount > 0 && <span className="wb-run-stat-sep">·</span>}
                    {fileCount > 0 && (onOpenRunFiles ? (
                      <button
                        type="button"
                        className="wb-run-stat"
                        title={`在文件页定位第 ${run.attempt} 次执行的改动`}
                        aria-label={`在文件页定位第 ${run.attempt} 次执行的 ${fileCount} 个文件改动`}
                        onClick={() => onOpenRunFiles(run.id)}
                      >
                        文件 {fileCount}
                      </button>
                    ) : <span>文件 {fileCount}</span>)}
                  </span>
                )}
                {eventCount > 0 && (
                  <button
                    type="button"
                    className="wb-run-events"
                    title="查看这一回合的事件"
                    aria-label={`查看第 ${run.attempt} 次执行的 ${eventCount} 条事件`}
                    onClick={() => onOpenRunEvents?.(run.id)}
                  >
                    事件 {eventCount}
                  </button>
                )}
              </div>
            )
          })}
        </section>
      ) : null}
    </div>
  )
}

function EmptyBlock({ icon, title, text, action }: {
  icon: string
  title: string
  text?: string
  action?: { label: string; onClick: () => void }
}) {
  return (
    <div className="wb-empty-block">
      <Icon name={icon} />
      <strong>{title}</strong>
      {text && <p>{text}</p>}
      {action && (
        <button type="button" className="wb-empty-action" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  )
}

function filterCount(id: string, counts: Record<string, number>) {
  const sum = (statuses: WorkTaskStatus[]) => statuses.reduce((value, status) => value + (Number(counts[status]) || 0), 0)
  if (id === 'running') return sum(BUSY_STATUSES)
  if (id === 'waiting') return sum(WAITING_STATUSES)
  if (id === 'completed') return Number(counts.completed) || 0
  if (id === 'failed') return sum(BAD_STATUSES)
  return 0
}

function statusTone(status: WorkTaskStatus) {
  if (status === 'completed') return 'done'
  if (status === 'failed' || status === 'cancelled') return 'bad'
  if (status === 'paused' || status === 'partial') return 'warn'
  if (status === 'waiting_user' || status === 'waiting_approval' || status === 'waiting_plan_confirm') return 'waiting'
  return 'running'
}

function statusLabel(status: WorkTaskStatus) {
  const labels: Record<WorkTaskStatus, string> = {
    draft: '草稿',
    planning: '规划中',
    waiting_plan_confirm: '待确认计划',
    running: '执行中',
    waiting_user: '待你回复',
    waiting_approval: '待审批',
    paused: '已暂停',
    partial: '部分完成',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
  }
  return labels[status] || status
}

function eventLabel(type: string) {
  const kind = type.replace(/^task\./, '')
  const labels: Record<string, string> = {
    created: '任务创建',
    'status.changed': '状态变化',
    'plan.created': '制定计划',
    'plan.updated': '更新计划',
    'step.changed': '步骤进展',
    tool: '工具调用',
    'file.changed': '文件改动',
    'artifact.added': '生成产物',
    'run.started': '开始执行',
    'run.finished': '结束执行',
    'acceptance.checked': '验收结论',
    'approval.pending': '等待审批',
    'approval.decided': '审批结果',
    renamed: '任务改名',
    deleted: '任务删除',
  }
  return labels[kind] || kind
}

/** 只给异常、暂停和执行中的事件加状态，正常完成不重复刷标签。 */
function eventState(event: WorkTaskEvent): { label: string; tone: 'bad' | 'warn' | 'running' | 'muted' } | null {
  const kind = event.type.replace(/^task\./, '')
  const payload = event.payload || {}
  const status = String(payload.status || '').toLowerCase()
  if (kind === 'tool') {
    if (status === 'error') return { label: '失败', tone: 'bad' }
    if (status === 'running') return { label: '执行中', tone: 'running' }
  }
  if (kind === 'step.changed') {
    if (status === 'failed') return { label: '失败', tone: 'bad' }
    if (status === 'running') return { label: '执行中', tone: 'running' }
  }
  if (kind === 'run.finished') {
    if (status === 'failed' || status === 'error') return { label: '失败', tone: 'bad' }
    if (status === 'partial') return { label: '部分完成', tone: 'warn' }
    if (status === 'paused') return { label: '已暂停', tone: 'warn' }
  }
  if (kind === 'acceptance.checked') {
    if (status === 'unmet') return { label: '未通过', tone: 'bad' }
  }
  if (kind === 'status.changed') {
    const next = String(payload.to || '').toLowerCase()
    if (next === 'failed') return { label: statusLabel(next as WorkTaskStatus), tone: 'bad' }
    if (next === 'cancelled') return { label: statusLabel(next as WorkTaskStatus), tone: 'muted' }
    if (next === 'partial' || next === 'paused') return { label: statusLabel(next as WorkTaskStatus), tone: 'warn' }
    if (next === 'waiting_user' || next === 'waiting_approval') return { label: statusLabel(next as WorkTaskStatus), tone: 'warn' }
  }
  return null
}

/** “异常”只收失败、部分完成和验收未通过；暂停、等待回复和主动取消不算异常。 */
function eventIssue(event: WorkTaskEvent) {
  const kind = event.type.replace(/^task\./, '')
  const payload = event.payload || {}
  const status = String(payload.status || '').toLowerCase()
  if (kind === 'tool') return status === 'error'
  if (kind === 'step.changed') return status === 'failed'
  if (kind === 'run.finished') return status === 'failed' || status === 'error' || status === 'partial'
  if (kind === 'acceptance.checked') return status === 'unmet'
  if (kind === 'status.changed') {
    const next = String(payload.to || '').toLowerCase()
    return next === 'failed' || next === 'partial'
  }
  return false
}

function EventDetail({ event }: { event: WorkTaskEvent }) {
  const fields = eventDetailFields(event)
  const checks = eventChecks(event)
  const hasTyped = fields.length > 0 || checks.length > 0
  return (
    <div className="wb-event-detail">
      {fields.length > 0 && (
        <dl className="wb-event-fields">
          {fields.map((field) => (
            <div key={field.label}>
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {checks.length > 0 && (
        <div className="wb-event-checks">
          {checks.map((check) => (
            <div key={check.label} className={`wb-event-check is-${check.tone}`}>
              <span className="wb-event-check-label">{check.label}</span>
              <span className="wb-event-check-state">{check.status}</span>
              {check.evidence && <p>{check.evidence}</p>}
            </div>
          ))}
        </div>
      )}
      {!hasTyped && <pre className="wb-event-payload">{prettyPayload(event.payload || {})}</pre>}
    </div>
  )
}

function eventDetailFields(event: WorkTaskEvent) {
  const kind = event.type.replace(/^task\./, '')
  const payload = event.payload || {}
  const fields: Array<{ label: string; value: string }> = []
  const add = (label: string, value: unknown) => {
    const text = typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value)
    if (text) fields.push({ label, value: text })
  }
  const status = String(payload.status || '').toLowerCase()
  if (kind === 'status.changed') {
    add('从', payload.fromLabel || eventStatusLabel(String(payload.from || '').toLowerCase()))
    add('到', payload.toLabel || eventStatusLabel(String(payload.to || '').toLowerCase()))
    add('原因', payload.reason)
  } else if (kind === 'tool') {
    add('工具', payload.name)
    add('工具 ID', payload.toolId)
    add('状态', eventStatusLabel(status))
  } else if (kind === 'run.started') {
    add('第几次执行', payload.attempt ? `第 ${payload.attempt} 次` : '')
    add('模型', payload.modelId)
    add('对话回合', payload.chatRunId)
  } else if (kind === 'run.finished') {
    add('执行结果', eventStatusLabel(status))
    add('任务状态', eventStatusLabel(String(payload.taskStatus || '').toLowerCase()))
    add('停止原因', payload.stopReason)
  } else if (kind === 'acceptance.checked') {
    add('结论', status === 'passed' ? '通过' : status === 'unmet' ? '未通过' : eventStatusLabel(status))
    add('产物', payload.artifactCount !== undefined ? `${payload.artifactCount} 个` : '')
    add('阻塞审批', payload.missingApproval ? '有' : '无')
  } else if (kind === 'approval.pending' || kind === 'approval.decided') {
    add('审批单', payload.approvalId)
    add('工具', payload.toolName)
    add('工具 ID', payload.toolId)
    add('风险', approvalRiskLabel(String(payload.risk || '')))
    add('参数', payload.argsSummary)
  } else if (kind === 'plan.created') {
    add('步骤', payload.stepCount !== undefined ? `${payload.stepCount} 步` : '')
    add('备用计划', payload.fallback ? '是' : '')
  } else if (kind === 'plan.updated') {
    add('版本', payload.version !== undefined ? `v${payload.version}` : '')
    add('步骤', payload.stepCount !== undefined ? `${payload.stepCount} 步` : '')
    add('新建', payload.created ? '是' : '')
  } else if (kind === 'step.changed') {
    add('步骤', payload.title)
    add('状态', planStepStatusLabel(status))
    add('验收', payload.acceptance)
    add('备注', payload.note)
  } else if (kind === 'artifact.added') {
    add('产物', payload.name)
    add('路径', payload.relPath)
    add('类型', artifactKindLabel(String(payload.kind || '')))
    add('来源工具', payload.sourceTool)
    add('文件 ID', payload.fileId)
  } else if (kind === 'runtime') {
    add('环境', payload.environment === 'local' ? '本机' : payload.environment === 'cloud' ? '云端' : payload.environment)
    add('设备', payload.deviceId)
    add('项目', payload.projectId)
  } else if (kind === 'deleted') {
    add('原因', payload.reason)
    add('删除前状态', statusLabel(String(payload.statusBefore || '').toLowerCase() as WorkTaskStatus))
    add('会话已删除', payload.sessionDeleted ? '是' : '')
  } else if (kind === 'renamed') {
    add('原名', payload.from)
    add('新名', payload.to)
  } else if (kind === 'created') {
    add('环境', payload.environment === 'local' ? '本机' : payload.environment === 'cloud' ? '云端' : payload.environment)
    add('权限', payload.permissionMode)
  }
  return fields
}

function eventChecks(event: WorkTaskEvent) {
  if (event.type !== 'task.acceptance.checked') return []
  const items = Array.isArray(event.payload?.items)
    ? event.payload.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : []
  return items.map((item) => {
    const status = String(item.status || '').toLowerCase()
    const evidence = Array.isArray(item.evidence)
      ? item.evidence.filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()))
      : []
    return {
      label: String(item.label || item.key || '未命名条件'),
      status: status === 'passed' ? '通过' : status === 'unmet' ? '未通过' : status || '未知',
      tone: status === 'passed' ? 'done' : status === 'unmet' ? 'bad' : 'muted',
      evidence: status === 'unmet' ? evidence.join('\n') : '',
    }
  })
}

function eventReport(event: WorkTaskEvent, taskTitle: string, runLabel = '') {
  const state = eventState(event)
  const fields = eventDetailFields(event)
  const checks = eventChecks(event)
  const lines = [
    `#${event.seq} ${eventLabel(event.type)}${state ? ` · ${state.label}` : ''}`,
    [formatDateTime(event.createdAt), runLabel ? `回合：${runLabel}` : '', event.runId || ''].filter(Boolean).join(' · '),
  ]
  if (taskTitle) lines.push(`任务：${taskTitle}`)
  const summary = payloadSummary(event.payload || {}, event.type)
  if (summary) lines.push(`摘要：${summary}`)
  fields.forEach((field) => lines.push(`${field.label}：${field.value}`))
  if (checks.length) {
    lines.push('验收条件：')
    checks.forEach((check) => {
      lines.push(`- ${check.label}：${check.status}`)
      if (check.evidence) lines.push(`  ${check.evidence.replace(/\n/g, '\n  ')}`)
    })
  }
  lines.push('原始数据：', prettyPayload(event.payload || {}))
  return lines.join('\n')
}

function runOptionLabel(run: { key: string; attempt: number }, firstKey: string) {
  if (run.key === 'no-run') return '未记录回合'
  if (run.attempt) return `第 ${run.attempt} 次`
  return run.key === firstKey ? '首次执行' : '未标次数'
}

function eventStatusLabel(value: string) {
  const labels: Record<string, string> = {
    done: '完成',
    succeeded: '完成',
    success: '完成',
    completed: '完成',
    running: '执行中',
    executing: '执行中',
    in_progress: '执行中',
    waiting_user: '等待回复',
    waiting_approval: '等待审批',
    paused: '已暂停',
    partial: '部分完成',
    failed: '失败',
    error: '失败',
    cancelled: '已取消',
    pending: '未开始',
  }
  return labels[value] || value || '未知'
}

function approvalRiskLabel(value: string) {
  if (value === 'write') return '写入'
  if (value === 'read') return '读取'
  return value
}

function artifactKindLabel(value: string) {
  if (value === 'local_file') return '本机文件'
  if (value === 'cloud_file') return '云端文件'
  if (value === 'web') return '网页'
  return value
}

function normalizeChangeKind(value?: string) {
  if (!value) return ''
  if (value === 'created' || value === 'add' || value === 'added' || value === 'create') return 'create'
  if (value === 'updated' || value === 'modify' || value === 'modified' || value === 'edit') return 'edit'
  if (value === 'deleted' || value === 'remove' || value === 'removed' || value === 'delete') return 'delete'
  return value
}

function changeLabel(value?: string) {
  if (!value) return '变更'
  if (value === 'created' || value === 'add' || value === 'added' || value === 'create') return '新增'
  if (value === 'updated' || value === 'modify' || value === 'modified' || value === 'edit') return '修改'
  if (value === 'write') return '写入'
  if (value === 'overwrite') return '覆盖'
  if (value === 'deleted' || value === 'remove' || value === 'removed' || value === 'delete') return '删除'
  return value
}

function changeStatusLabel(value?: string) {
  if (value === 'undone') return '已撤回'
  if (value === 'expired') return '已过期'
  if (value === 'failed') return '失败'
  return ''
}

function payloadSummary(payload: Record<string, unknown>, type = '') {
  if (type === 'task.acceptance.checked') {
    const items = Array.isArray(payload.items)
      ? payload.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      : []
    if (items.length) {
      const failed = items.filter((item) => String(item.status || '').toLowerCase() !== 'passed')
      if (failed.length) {
        const first = String(failed[0].label || failed[0].key || '').trim()
        return `未通过 ${failed.length} / ${items.length} 项${first ? `：${first}` : ''}`
      }
      return `全部通过 ${items.length} 项`
    }
    const status = String(payload.status || '').toLowerCase()
    if (status === 'passed') return '验收通过'
    if (status === 'unmet') return '验收未通过'
  }
  const keys = ['summary', 'message', 'title', 'name', 'note', 'reason', 'status', 'text']
  const text = keys.map((key) => payload[key]).find((value) => typeof value === 'string' && value.trim())
  if (typeof text === 'string') return text.slice(0, 220)
  try {
    const raw = JSON.stringify(payload)
    return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw
  } catch {
    return ''
  }
}

function formatRelative(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return formatDateTime(ms).slice(0, 10)
}

function formatDateTime(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function isTextMime(mime: string) {
  return mime.startsWith('text/') || mime === 'application/json' || mime === 'text/markdown'
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename || 'EAB-产物'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

function planTone(status: string) {
  if (status === 'done' || status === 'succeeded' || status === 'success' || status === 'completed') return 'done'
  if (status === 'failed') return 'bad'
  if (status === 'running' || status === 'executing' || status === 'in_progress') return 'running'
  return 'waiting'
}

function planStatusLabel(status: string) {
  const labels: Record<string, string> = {
    succeeded: '已完成', success: '已完成', completed: '已完成', done: '已完成',
    running: '执行中', executing: '执行中', in_progress: '执行中',
    failed: '失败', cancelled: '已取消', planning: '规划中', paused: '已暂停',
    pending: '未开始', draft: '草稿',
  }
  return labels[status] || status || '未知'
}

function planStepStatusLabel(status: string) {
  const labels: Record<string, string> = {
    done: '已完成', succeeded: '已完成', success: '已完成', completed: '已完成',
    running: '进行中', executing: '进行中', in_progress: '进行中',
    failed: '失败', cancelled: '已取消', skipped: '已跳过',
    pending: '等待中', waiting: '等待中', draft: '等待中',
  }
  return labels[status] || status || '等待中'
}

function runLabel(status: string) {
  if (status === 'succeeded' || status === 'success') return '成功'
  if (status === 'failed') return '失败'
  if (status === 'running') return '执行中'
  if (status === 'cancelled') return '已取消'
  return status || '未知'
}

function runTone(status: string) {
  if (status === 'succeeded' || status === 'success') return 'done'
  if (status === 'failed') return 'bad'
  if (status === 'running') return 'running'
  return 'waiting'
}

function formatDuration(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return '不到 1 秒'
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

function prettyPayload(payload: Record<string, unknown>) {
  try {
    const raw = JSON.stringify(payload, null, 2)
    return raw.length > 4000 ? `${raw.slice(0, 4000)}\n…` : raw
  } catch {
    return '{}'
  }
}

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

function basename(path: string) {
  return path.split(/[\\/]/).pop() || ''
}

function dirnameOf(path: string) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : '根目录'
}

function pathQueryTerms(query: string) {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function artifactAvailability(item: WorkTaskArtifact, missingIds: ReadonlySet<string>) {
  const local = !item.fileId && Boolean(String(item.relPath || '').trim())
  if (local && missingIds.has(item.id)) return 'missing'
  if (item.status === 'active') return 'available'
  if (item.status === 'superseded') return 'superseded'
  return 'missing'
}

function artifactStateLabel(state: string) {
  if (state === 'available') return '可用'
  if (state === 'superseded') return '已替代'
  return '缺失'
}

function artifactTitleOf(item: WorkTaskArtifact) {
  return item.name || basename(item.relPath) || '未命名产物'
}

function artifactTypeOf(item: WorkTaskArtifact) {
  const name = String(item.name || item.relPath || '').toLowerCase()
  const mime = String(item.mime || '').toLowerCase()
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(name)) return 'image'
  if (/\.(html?)$/.test(name)) return 'web'
  if (/\.(css|scss|less)$/.test(name)) return 'style'
  if (/\.(js|mjs|cjs|ts|tsx|jsx|py|sh|ps1)$/.test(name)) return 'script'
  if (/\.(xls|xlsx|ods)$/.test(name)) return 'sheet'
  if (/\.(md|txt|json|csv|log|pdf|doc|docx|ppt|pptx)$/.test(name)) return 'doc'
  return 'other'
}

function artifactTypeLabel(type: string) {
  if (type === 'image') return '图片'
  if (type === 'web') return '网页'
  if (type === 'style') return '样式'
  if (type === 'script') return '脚本'
  if (type === 'sheet') return '表格'
  if (type === 'doc') return '文档'
  return '其他'
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function highlightQuery(text: string, query: string): ReactNode {
  const terms = Array.from(new Set(pathQueryTerms(query))).sort((a, b) => b.length - a.length)
  if (!terms.length) return text
  const pattern = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'ig')
  const parts = text.split(pattern)
  return parts.map((part, index) => (
    index % 2 === 1 ? <mark className="wb-file-hit" key={index}>{part}</mark> : part
  ))
}
