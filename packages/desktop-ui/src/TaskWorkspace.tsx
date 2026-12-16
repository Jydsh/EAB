import { useEffect, useMemo, useRef, useState } from 'react'
import { tablistKeyDown } from './tablist'
import type { WorkTask, WorkTaskArtifact, WorkTaskChange, WorkTaskDetail, WorkTaskEvent, WorkTaskFileEntry, WorkTaskFilesResult, WorkTaskSessionSummary, WorkTaskStatus } from './api'
import { ConfirmLayer } from './ConfirmLayer'
import { Icon } from './Icons'

const STATUS: Record<WorkTaskStatus, { label: string; tone: string }> = {
  draft: { label: '准备中', tone: 'idle' },
  planning: { label: '拆解任务', tone: 'running' },
  waiting_plan_confirm: { label: '待确认计划', tone: 'wait' },
  running: { label: '执行中', tone: 'running' },
  waiting_user: { label: '待你补充', tone: 'wait' },
  waiting_approval: { label: '待审批', tone: 'wait' },
  paused: { label: '已暂停', tone: 'paused' },
  partial: { label: '部分完成', tone: 'warn' },
  completed: { label: '已完成', tone: 'done' },
  failed: { label: '未完成', tone: 'bad' },
  cancelled: { label: '已取消', tone: 'idle' },
}

const TERMINAL = new Set<WorkTaskStatus>(['completed', 'cancelled'])
const RUNNING = new Set<WorkTaskStatus>(['draft', 'planning', 'waiting_plan_confirm', 'running', 'waiting_user', 'waiting_approval'])
const RESUMABLE = new Set<WorkTaskStatus>(['paused', 'partial', 'failed', 'waiting_user', 'waiting_plan_confirm'])

const EVENT_LABEL: Record<string, string> = {
  'task.created': '任务创建',
  'task.status.changed': '状态更新',
  'task.plan.created': '计划生成',
  'task.plan.updated': '计划更新',
  'task.step.changed': '步骤更新',
  'task.tool': '工具执行',
  'task.approval.pending': '等待审批',
  'task.artifact.added': '产物登记',
  'task.run.started': '开始执行',
  'task.run.finished': '本轮结束',
  'task.acceptance.checked': '验收检查',
  'task.renamed': '重命名',
  'task.deleted': '任务删除',
}

export function taskStatusMeta(status?: WorkTaskStatus | null) {
  return STATUS[(status || 'draft') as WorkTaskStatus] || STATUS.draft
}

/** 侧栏状态点只表达「这条会话还要不要看」：全完成或已取消不画点。 */
export function taskDotTone(status?: WorkTaskStatus | null) {
  if (!status) return ''
  if (status === 'running' || status === 'planning') return 'run'
  if (status === 'waiting_user' || status === 'waiting_approval' || status === 'waiting_plan_confirm') return 'wait'
  if (status === 'failed' || status === 'partial') return 'bad'
  if (status === 'paused') return 'pause'
  if (status === 'draft') return 'idle'
  return ''
}

export function TaskDock(props: {
  summary?: WorkTaskSessionSummary | null
  detail: WorkTaskDetail | null
  busy: boolean
  onDetails: () => void
  onPause: () => void
  onResume: () => void
  onCancel: () => void
}) {
  const task = props.detail?.task
  const status = task?.status || props.summary?.status
  if (!status) return null
  const meta = taskStatusMeta(status)
  const progress = props.detail?.progress
  const total = Math.max(0, Number(progress?.stepTotal ?? props.summary?.stepTotal) || 0)
  const done = Math.max(0, Math.min(total, Number(progress?.stepDone ?? props.summary?.stepDone) || 0))
  const artifacts = Math.max(0, Number(progress?.artifactCount ?? props.summary?.artifactCount) || 0)
  const segmentCount = total > 0 ? Math.min(total, 8) : 1

  return (
    <div className="task-dock" role="group" aria-label="当前工作任务">
      <div className={`task-dock-head is-${meta.tone}`}>
        <span className="task-dock-mark"><Icon name="compose" /></span>
        <span className="task-dock-kicker">任务</span>
        <span className={`task-status is-${meta.tone}`}><i aria-hidden="true" />{meta.label}</span>
        <span className="task-dock-rule" aria-hidden="true" />
        <span
          className="task-progress-segments"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={Math.max(total, 1)}
          aria-valuenow={total ? done : 0}
          aria-valuetext={total ? `${done}/${total} 步完成` : '尚未生成计划'}
        >
          {Array.from({ length: segmentCount }, (_, index) => (
            <span
              className={`task-progress-segment${total === 0 ? ' is-empty' : index < done ? ' is-done' : RUNNING.has(status) && index === done ? ' is-current' : ' is-pending'}`}
              key={index}
            />
          ))}
        </span>
        <span className="task-dock-progress">{total > 0 ? `${done}/${total} 步` : status === 'planning' ? '正在拆解' : '准备开始'}</span>
        {artifacts > 0 && <span className="task-dock-artifacts"><Icon name="file" />{artifacts} 个产物</span>}
        <div className="task-dock-actions">
          <button type="button" className="task-action is-details" onClick={props.onDetails}>
            任务详情<Icon name="forward" />
          </button>
          {RUNNING.has(status) && (
            <button type="button" className="task-action" disabled={props.busy} onClick={props.onPause}>暂停</button>
          )}
          {RESUMABLE.has(status) && (
            <button type="button" className="task-action is-primary" disabled={props.busy} onClick={props.onResume}>继续</button>
          )}
          {!TERMINAL.has(status) && (
            <button type="button" className="task-action is-danger" disabled={props.busy} onClick={props.onCancel}>取消</button>
          )}
        </div>
      </div>
    </div>
  )
}

export function TaskDetailPane(props: {
  detail: WorkTaskDetail | null
  summary?: WorkTaskSessionSummary | null
  loading: boolean
  error: string
  busy: boolean
  onRefresh: () => void
  onPause: () => void
  onResume: () => void
  onCancel: () => void
  loadFiles: (taskId: string) => Promise<WorkTaskFilesResult>
  onOpenWorkspace: (projectId: string) => void
  onOpenFile: (file: WorkTaskFileEntry, projectId: string) => void
  onOpenChange?: (path: string, projectId: string) => void
  onOpenArtifact?: (artifact: WorkTaskArtifact, projectId: string) => void
  onDownloadArtifact?: (artifact: WorkTaskArtifact) => void
  artifactBusyId?: string
  missingPaths?: Record<string, boolean>
  canOpenFiles?: boolean
  onUndoTaskFile?: (file: WorkTaskFileEntry) => Promise<{ restored: number; failed: number; allDone: boolean }>
}) {
  const [tab, setTab] = useState<'events' | 'files' | 'changes' | 'artifacts' | 'acceptance'>('events')
  const paneTabsRef = useRef<HTMLDivElement | null>(null)
  const taskId = props.detail?.task?.id || props.summary?.id || ''
  const [files, setFiles] = useState<WorkTaskFilesResult | null>(null)
  const [filesTaskId, setFilesTaskId] = useState('')
  const [filesLoading, setFilesLoading] = useState(false)
  const [filesError, setFilesError] = useState('')
  const [filesRefresh, setFilesRefresh] = useState(0)
  const filesRequestRef = useRef('')
  useEffect(() => {
    setTab('events')
    setFiles(null)
    setFilesTaskId('')
    setFilesError('')
    filesRequestRef.current = ''
  }, [taskId])
  useEffect(() => {
    if (tab !== 'files' || !taskId || filesTaskId === taskId) return
    if (filesRequestRef.current === taskId) return
    filesRequestRef.current = taskId
    setFilesLoading(true)
    setFilesError('')
    void props.loadFiles(taskId)
      .then((result) => {
        setFiles(result)
        setFilesTaskId(taskId)
      })
      .catch((failed) => {
        setFilesError((failed as Error).message || '文件清单读取失败')
      })
      .finally(() => {
        if (filesRequestRef.current === taskId) filesRequestRef.current = ''
        setFilesLoading(false)
      })
  }, [tab, taskId, filesTaskId, filesRefresh, props.loadFiles])

  const task: WorkTask | null = props.detail?.task || null
  const status = task?.status || props.summary?.status
  const meta = taskStatusMeta(status)
  const progress = props.detail?.progress
  const total = Math.max(0, Number(progress?.stepTotal ?? props.summary?.stepTotal) || 0)
  const done = Math.max(0, Number(progress?.stepDone ?? props.summary?.stepDone) || 0)
  const title = task?.title || props.summary?.title || '工作任务'
  const artifactCount = props.detail?.artifacts?.length ?? props.summary?.artifactCount ?? 0
  const events = props.detail?.events || []
  const changes = props.detail?.changes || []
  const artifacts = props.detail?.artifacts || []
  const acceptance = task?.acceptance || []
  const fileCount = filesTaskId === taskId ? files?.files.length || 0 : 0

  const tabs = useMemo(() => [
    { id: 'events' as const, label: '事件', count: events.length },
    { id: 'files' as const, label: '文件', count: fileCount },
    { id: 'changes' as const, label: '改动', count: changes.length },
    { id: 'artifacts' as const, label: '产物', count: artifactCount },
    { id: 'acceptance' as const, label: '验收', count: acceptance.length },
  ], [events.length, fileCount, changes.length, artifactCount, acceptance.length])

  return (
    <div className="task-pane">
      <header className="task-pane-head">
        <span className="task-pane-mark"><Icon name="compose" /></span>
        <div className="task-pane-title-wrap">
          <span className="task-pane-kicker">TASK DETAIL</span>
          <strong title={title}>{title}</strong>
          <div className="task-pane-meta">
            <span className={`task-status is-${meta.tone}`}><i aria-hidden="true" />{meta.label}</span>
            <small>{total > 0 ? `${done}/${total} 步` : '尚未生成计划'}{artifactCount > 0 ? ` · ${artifactCount} 个产物` : ''}</small>
          </div>
        </div>
        <button type="button" className="icon-button" title="刷新任务详情" onClick={props.onRefresh}><Icon name="refresh" /></button>
      </header>

      <div className="task-pane-actions">
        {status && RUNNING.has(status) && <button type="button" className="task-action" disabled={props.busy} onClick={props.onPause}>暂停</button>}
        {status && RESUMABLE.has(status) && <button type="button" className="task-action is-primary" disabled={props.busy} onClick={props.onResume}>继续</button>}
        {status && !TERMINAL.has(status) && <button type="button" className="task-action is-danger" disabled={props.busy} onClick={props.onCancel}>取消</button>}
      </div>

      <div className="task-pane-tabs" role="tablist" aria-label="任务详情分类" ref={paneTabsRef} onKeyDown={(event) => tablistKeyDown(event, paneTabsRef.current)}>
        {tabs.map((item) => (
          <button
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            className={tab === item.id ? 'is-active' : ''}
            key={item.id}
            onClick={() => setTab(item.id)}
          >
            {item.label}{item.count > 0 && <em>{item.count}</em>}
          </button>
        ))}
      </div>

      <div className="task-pane-body" role="tabpanel">
        {props.error && <div className="task-pane-banner is-error" role="alert">{props.error}</div>}
        {props.loading && !props.detail ? (
          <div className="task-pane-loading">正在读取任务详情</div>
        ) : !props.detail ? (
          <div className="task-pane-empty">还没有任务详情</div>
        ) : tab === 'events' ? (
          <TaskEvents events={events} />
        ) : tab === 'files' ? (
          <TaskFiles
            taskId={taskId}
            result={filesTaskId === taskId ? files : null}
            loading={filesLoading}
            error={filesError}
            projectId={String(task?.projectId || '')}
            canOpen={Boolean(props.canOpenFiles)}
            onOpenWorkspace={props.onOpenWorkspace}
            onOpenFile={(file) => props.onOpenFile(file, String(task?.projectId || ''))}
            onUndoFile={props.onUndoTaskFile}
            onUndone={() => {
              setFiles(null)
              setFilesTaskId('')
              setFilesRefresh((value) => value + 1)
            }}
          />
        ) : tab === 'changes' ? (
          <TaskChanges
            changes={changes}
            projectId={String(task?.projectId || '')}
            canOpen={Boolean(props.canOpenFiles)}
            missingPaths={props.missingPaths}
            onOpenChange={props.onOpenChange}
          />
        ) : tab === 'artifacts' ? (
          <TaskArtifacts
            artifacts={artifacts}
            projectId={String(task?.projectId || '')}
            canOpen={Boolean(props.canOpenFiles)}
            onOpenArtifact={props.onOpenArtifact}
            onDownloadArtifact={props.onDownloadArtifact}
            busyId={props.artifactBusyId}
          />
        ) : (
          <TaskAcceptance task={task} />
        )}
      </div>
    </div>
  )
}

function TaskEvents({ events }: { events: WorkTaskEvent[] }) {
  const [open, setOpen] = useState<Record<number, boolean>>({})
  if (!events.length) return <div className="task-pane-empty">还没有执行事件。任务开始后，计划、步骤、工具和产物会按时间出现在这里。</div>
  return (
    <div className="task-events">
      {[...events].slice(-80).map((event) => {
        const payload = event.payload || {}
        const hasPayload = Object.keys(payload).length > 0
        return (
          <div className="task-event" key={event.id || event.seq}>
            <span className="task-event-seq">{event.seq}</span>
            <div className="task-event-main">
              <div className="task-event-title">
                <strong>{EVENT_LABEL[event.type] || event.type}</strong>
                <small>{formatTime(event.createdAt)}</small>
              </div>
              {hasPayload && <p>{payloadSummary(payload)}</p>}
              {hasPayload && (
                <button type="button" className="task-event-toggle" onClick={() => setOpen((current) => ({ ...current, [event.seq]: !current[event.seq] }))}>
                  {open[event.seq] ? '收起' : '详情'}
                </button>
              )}
              {hasPayload && open[event.seq] && <pre>{prettyPayload(payload)}</pre>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

const TASK_UNDO_KEY = 'eab.desktop.taskUndoDone'

function TaskFiles(props: {
  taskId: string
  result: WorkTaskFilesResult | null
  loading: boolean
  error: string
  projectId: string
  canOpen: boolean
  onOpenWorkspace: (projectId: string) => void
  onOpenFile: (file: WorkTaskFileEntry) => void
  onUndoFile?: (file: WorkTaskFileEntry) => Promise<{ restored: number; failed: number; allDone: boolean }>
  onUndone?: () => void
}) {
  const files = props.result?.files || []
  const [undoTarget, setUndoTarget] = useState<WorkTaskFileEntry | null>(null)
  const [undoBusy, setUndoBusy] = useState(false)
  const [undoNotice, setUndoNotice] = useState('')
  const [undoDone, setUndoDone] = useState<Record<string, boolean>>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(TASK_UNDO_KEY) || '{}')
      return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
    } catch {
      return {}
    }
  })
  useEffect(() => {
    setUndoNotice('')
  }, [props.taskId])
  useEffect(() => {
    if (!undoNotice) return
    const timer = window.setTimeout(() => setUndoNotice(''), 6000)
    return () => window.clearTimeout(timer)
  }, [undoNotice])
  async function applyUndo() {
    const target = undoTarget
    if (!target || !props.onUndoFile || undoBusy) return
    setUndoBusy(true)
    try {
      const result = await props.onUndoFile(target)
      setUndoNotice(result.failed > 0
        ? `已恢复 ${result.restored} 项，${result.failed} 项没撤成`
        : `已撤回「${target.path || '这个文件'}」`)
      if (result.failed === 0) {
        setUndoDone((current) => {
          const next = { ...current, [taskUndoKey(props.taskId, target)]: true }
          try {
            localStorage.setItem(TASK_UNDO_KEY, JSON.stringify(next))
          } catch {
            // 本机存储不可用时只保留当前页面状态。
          }
          return next
        })
        props.onUndone?.()
      }
      setUndoTarget(null)
    } catch (error) {
      setUndoNotice(`撤回失败：${(error as Error)?.message || '请稍后重试'}`)
    } finally {
      setUndoBusy(false)
    }
  }
  return (
    <div className="task-files">
      <div className="task-files-head">
        <span>这个任务碰过的文件</span>
        {props.projectId && (
          <button type="button" className="task-files-browser" onClick={() => props.onOpenWorkspace(props.projectId)}>
            打开工作空间
          </button>
        )}
      </div>
      {undoNotice && <div className="task-undo-note" role="status">{undoNotice}</div>}
      {props.error && <div className="task-pane-banner is-error" role="alert">{props.error}</div>}
      {props.loading && !props.result ? (
        <div className="task-pane-loading">正在整理这个任务碰过的文件…</div>
      ) : !props.result ? (
        <div className="task-pane-empty">还没有文件清单。</div>
      ) : files.length === 0 ? (
        <div className="task-pane-empty">这个任务还没有碰过文件。读过、写过、删过的文件都会列在这里。</div>
      ) : (
        <div className="task-file-list" aria-label="本任务碰过的文件">
          {files.map((file, index) => {
            const undone = Boolean(undoDone[taskUndoKey(props.taskId, file)])
            const canOpen = !undone && Boolean(props.canOpen) && file.kind !== 'dir' && file.scope === 'project' && Boolean(props.projectId)
            const undoable = !undone && Boolean(props.onUndoFile && file.undoOpId && file.kind !== 'dir' && file.scope === 'project')
            return (
              <div
                className={`task-file${canOpen ? ' is-openable' : ''}${file.kind === 'dir' ? ' is-dir' : ''}${undone ? ' is-undone' : ''}`}
                key={`${file.path}-${index}`}
                role={canOpen ? 'button' : undefined}
                tabIndex={canOpen ? 0 : undefined}
                title={file.path}
                onClick={() => { if (canOpen) props.onOpenFile(file) }}
                onKeyDown={(event) => {
                  if (!canOpen) return
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    props.onOpenFile(file)
                  }
                }}
              >
                <span className={`task-file-badge is-${file.access}${file.kind === 'dir' ? ' is-dir' : ''}`} aria-hidden="true">
                  {file.kind === 'dir' ? '目录' : file.access === 'delete' ? '删' : file.access === 'write' ? '写' : '读'}
                </span>
                <span className="task-file-main">
                  <strong>{filePathText(file)}</strong>
                  <small>{fileMetaText(file)}</small>
                </span>
                <span className="task-file-actions">
                  {undone ? (
                    <span className="task-file-done">已撤回</span>
                  ) : (
                    <>
                      {undoable && (
                        <button
                          type="button"
                          className="task-file-undo"
                          title="撤回这处文件改动"
                          onClick={(event) => {
                            event.stopPropagation()
                            setUndoTarget(file)
                          }}
                        >撤回</button>
                      )}
                      <span className="task-file-open" aria-hidden="true">
                        {canOpen ? '打开' : file.scope === 'machine' ? '本机' : file.scope === 'cloud' ? '云端' : '目录'}
                      </span>
                    </>
                  )}
                </span>
              </div>
            )
          })}
        </div>
      )}
      {props.result?.truncated && (
        <div className="task-files-note">只显示最近 {files.length} 个文件，共 {props.result.total} 个。</div>
      )}
      <ConfirmLayer
        open={Boolean(undoTarget)}
        title="撤回文件改动"
        message={undoTarget
          ? `撤回任务对「${filePathText(undoTarget)}」的这处改动，文件恢复到这次写入前。撤回后不能再恢复。`
          : ''}
        confirmLabel="撤回"
        tone="danger"
        busy={undoBusy}
        onCancel={() => { if (!undoBusy) setUndoTarget(null) }}
        onConfirm={() => void applyUndo()}
      />
    </div>
  )
}

function scopeLabel(scope: string) {
  if (scope === 'machine') return '本机'
  if (scope === 'cloud') return '云空间'
  return '项目'
}

function taskUndoKey(taskId: string, file: WorkTaskFileEntry) {
  return `${taskId}:${fileUndoKey(file)}`
}

function fileUndoKey(file: WorkTaskFileEntry) {
  return file.undoOpId || `${file.scope}:${file.path}`
}

function filePathText(file: WorkTaskFileEntry) {
  if (file.kind === 'dir' && (!file.path || file.path === '.')) return '项目根目录'
  return file.path || '未知路径'
}

function fileMetaText(file: WorkTaskFileEntry) {
  const bits = [scopeLabel(file.scope)]
  if (file.kind === 'dir') bits.push('看过目录')
  else if (file.access === 'delete') bits.push(changeLabel(file.status || '') || '删除')
  else if (file.access === 'write') {
    bits.push(file.status === 'undone' ? '已撤回' : file.status === 'superseded' ? '已替代' : '写入')
  }
  if (file.kind !== 'dir' && file.reads > 0) bits.push(file.reads > 1 ? `读 ${file.reads} 次` : '读过')
  if (file.lastAt) bits.push(formatTime(file.lastAt))
  if (file.note) bits.push(file.note.slice(0, 80))
  return bits.join(' · ')
}

function TaskChanges(props: {
  changes: WorkTaskChange[]
  projectId: string
  canOpen: boolean
  missingPaths?: Record<string, boolean>
  onOpenChange?: (path: string, projectId: string) => void
}) {
  if (!props.changes.length) return <div className="task-pane-empty">还没有文件改动</div>
  return (
    <div className="task-change-list">
      {props.changes.map((item, index) => {
        const path = item.relPath || item.path || ''
        const missing = Boolean(path && props.missingPaths?.[path])
        const openable = Boolean(props.canOpen && props.onOpenChange && props.projectId && path && !missing)
        return (
          <div
            className={`task-change${openable ? ' is-openable' : ''}${missing ? ' is-missing' : ''}`}
            key={item.id || index}
            role={openable ? 'button' : undefined}
            tabIndex={openable ? 0 : undefined}
            title={path || undefined}
            onClick={() => { if (openable) props.onOpenChange?.(path, props.projectId) }}
            onKeyDown={(event) => {
              if (!openable) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                props.onOpenChange?.(path, props.projectId)
              }
            }}
          >
            <span className="task-change-icon"><Icon name={missing ? 'close' : 'file'} /></span>
            <div>
              <strong>{item.name || basename(path) || `文件 ${index + 1}`}</strong>
              <small>{path || '未记录路径'}</small>
            </div>
            <em className={missing ? 'is-missing' : undefined}>{missing ? '已删除' : changeLabel(item.changeType || item.status)}</em>
            {openable && <span className="task-row-open">打开</span>}
          </div>
        )
      })}
    </div>
  )
}

function TaskArtifacts(props: {
  artifacts: WorkTaskArtifact[]
  projectId: string
  canOpen: boolean
  onOpenArtifact?: (artifact: WorkTaskArtifact, projectId: string) => void
  onDownloadArtifact?: (artifact: WorkTaskArtifact) => void
  busyId?: string
}) {
  if (!props.artifacts.length) return <div className="task-pane-empty">还没有产物</div>
  return (
    <div className="task-artifact-list">
      {props.artifacts.map((item) => {
        const canOpen = Boolean(props.canOpen && props.onOpenArtifact && props.projectId && item.relPath)
        const canDownload = Boolean(props.onDownloadArtifact && item.fileId)
        const busy = props.busyId === item.id
        return (
          <div
            className={`task-artifact${canOpen ? ' is-openable' : ''}`}
            key={item.id}
            role={canOpen ? 'button' : undefined}
            tabIndex={canOpen ? 0 : undefined}
            title={item.relPath || item.name}
            onClick={() => { if (canOpen) props.onOpenArtifact?.(item, props.projectId) }}
            onKeyDown={(event) => {
              if (!canOpen) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                props.onOpenArtifact?.(item, props.projectId)
              }
            }}
          >
            <span className="task-change-icon"><Icon name={item.kind === 'image' ? 'image' : item.kind === 'sheet' ? 'grid' : 'file'} /></span>
            <div>
              <strong>{item.name || basename(item.relPath) || '未命名产物'}</strong>
              <small>{item.kind}{item.sizeBytes ? ` · ${formatBytes(item.sizeBytes)}` : ''}{item.relPath ? ` · ${item.relPath}` : ''}</small>
            </div>
            <em className={`is-${item.status}`}>{item.status === 'active' ? '可用' : item.status === 'superseded' ? '已替代' : '缺失'}</em>
            {canDownload && (
              <button
                type="button"
                className="task-row-action"
                disabled={busy}
                title="下载这个产物"
                onClick={(event) => {
                  event.stopPropagation()
                  props.onDownloadArtifact?.(item)
                }}
              >
                {busy ? '下载中…' : '下载'}
              </button>
            )}
            {canOpen && <span className="task-row-open">打开</span>}
          </div>
        )
      })}
    </div>
  )
}

function TaskAcceptance({ task }: { task: WorkTask | null }) {
  const items = task?.acceptance || []
  if (!items.length) {
    return (
      <div className="task-pane-empty">
        <strong>{task?.acceptanceStatus === 'passed' ? '验收通过' : '还没有验收条件'}</strong>
        {task?.resultSummary && <p>{task.resultSummary}</p>}
      </div>
    )
  }
  const passed = items.filter((item) => item.status === 'passed').length
  return (
    <div className="task-acceptance">
      <div className="task-acceptance-sum">
        <strong>{passed}/{items.length} 项通过</strong>
        {task?.completedAt ? <small>完成于 {formatTime(task.completedAt)}</small> : null}
      </div>
      {task?.resultSummary && <p className="task-result-summary">{task.resultSummary}</p>}
      {items.map((item) => (
        <div className={`task-acceptance-item is-${item.status}`} key={item.key}>
          <span>{item.status === 'passed' ? <Icon name="check" /> : item.status === 'unmet' ? <Icon name="close" /> : <Icon name="clock" />}</span>
          <div>
            <strong>{item.label}</strong>
            <small>{item.status === 'passed' ? '已通过' : item.status === 'unmet' ? '未通过' : '待验证'}</small>
            {item.evidence?.length ? <ul>{item.evidence.map((line, index) => <li key={index}>{line}</li>)}</ul> : null}
          </div>
        </div>
      ))}
    </div>
  )
}

function basename(path: string) {
  return path.split(/[\\/]/).pop() || ''
}

function changeLabel(value?: string) {
  if (value === 'added' || value === 'create' || value === 'created') return '新增'
  if (value === 'modified' || value === 'update' || value === 'updated') return '修改'
  if (value === 'deleted' || value === 'remove' || value === 'removed') return '删除'
  if (value === 'undone' || value === 'reverted') return '已撤回'
  if (value === 'failed') return '失败'
  return value || '改动'
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatTime(value?: number) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function payloadSummary(payload: Record<string, unknown>) {
  const preferred = ['title', 'message', 'summary', 'detail', 'note', 'tool', 'name', 'status', 'path', 'relPath']
  for (const key of preferred) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 220)
  }
  const entries = Object.entries(payload).filter(([, value]) => typeof value === 'string' || typeof value === 'number')
  return entries.slice(0, 3).map(([key, value]) => `${key}: ${String(value)}`).join(' · ') || '结构化执行信息'
}

function prettyPayload(payload: Record<string, unknown>) {
  const text = JSON.stringify(payload, null, 2)
  return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text
}
