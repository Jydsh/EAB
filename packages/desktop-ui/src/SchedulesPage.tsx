import { useEffect, useMemo, useRef, useState } from 'react'
import type { ScheduleDraft, ScheduleStatus, ScheduleView, SessionSummary } from './api'
import { createClient } from './api'
import { Icon } from './Icons'
import { ScheduleDialog } from './ScheduleDialog'
import { ConfirmLayer } from './ConfirmLayer'
import { PageSkeleton, useDelayedLoading } from './Skeleton'

type Client = ReturnType<typeof createClient>

interface SchedulesPageProps {
  client: Client
  onClose: () => void
  onOpenSession: (sessionId: string) => void
  onNewChat: () => void
  sessions: SessionSummary[]
  activeSessionId?: string
}

const FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '运行中' },
  { id: 'paused', label: '已暂停' },
  { id: 'done', label: '已完成' },
  { id: 'error', label: '异常' },
]

export function SchedulesPage(props: SchedulesPageProps) {
  const [schedules, setSchedules] = useState<ScheduleView[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [filter, setFilter] = useState('all')
  const [loading, setLoading] = useState(true)
  const showSkeleton = useDelayedLoading(loading)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<ScheduleView | null>(null)
  const [formError, setFormError] = useState('')
  const [cancelTarget, setCancelTarget] = useState<ScheduleView | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ScheduleView | null>(null)
  const createRef = useRef<HTMLButtonElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const detailActionsRef = useRef<HTMLDivElement | null>(null)

  // 确认层关闭 / 动作完成后，把焦点交回一个仍然存在的落点：
  // 先按动作名找详情里的同名按钮（Esc 取消时它还在），再退到列表当前项，最后退到「新建定时任务」。
  function restoreFocus(labels: string[]) {
    window.setTimeout(() => {
      const buttons = detailActionsRef.current
        ? Array.from(detailActionsRef.current.querySelectorAll<HTMLButtonElement>('button'))
        : []
      const byLabel = buttons.find((button) => labels.includes(button.textContent?.trim() || ''))
      const activeItem = listRef.current?.querySelector<HTMLButtonElement>('.schedule-item.is-active')
      const target = byLabel || activeItem || createRef.current
      if (target && target.isConnected && !target.disabled) target.focus()
    }, 0)
  }

  async function load(preferredId = '') {
    try {
      const data = await props.client.listSchedules()
      setSchedules(data.schedules || [])
      setError('')
      setSelectedId((current) => {
        if (preferredId) return preferredId
        if (current && data.schedules?.some((item) => item.id === current)) return current
        return data.schedules?.[0]?.id || ''
      })
    } catch (failed) {
      setError((failed as Error).message || '加载定时任务失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 15_000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const visible = useMemo(() => {
    if (filter === 'all') return schedules
    if (filter === 'active') return schedules.filter((item) => item.status === 'active' || item.status === 'running')
    return schedules.filter((item) => item.status === filter)
  }, [schedules, filter])

  // 详情只跟随当前筛选口径：切换筛选后，已选任务若不在可见列表里就退回第一条可见任务，
  // 避免列表只显示 1 条、右侧却还挂着另一条不在列表里的任务。
  const selected = visible.find((item) => item.id === selectedId) || visible[0] || null

  // 兜底选中同样要回写到 selectedId，否则切回上一个筛选时会跳回更早点过的那条，
  // 而不是用户刚刚看到的这一条。
  useEffect(() => {
    if (visible.length > 0 && !visible.some((item) => item.id === selectedId)) {
      setSelectedId(visible[0].id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, selectedId])

  async function act(kind: 'pause' | 'resume') {
    if (!selected || busy) return
    setBusy(kind)
    setNotice('')
    try {
      if (kind === 'pause') await props.client.pauseSchedule(selected.id)
      else await props.client.resumeSchedule(selected.id)
      await load(selected.id)
      setNotice(kind === 'pause' ? '已暂停' : '已恢复')
    } catch (failed) {
      setError((failed as Error).message || '操作失败')
    } finally {
      setBusy('')
    }
  }

  async function confirmCancel() {
    const target = cancelTarget
    if (!target || busy) return
    setBusy('cancel')
    setNotice('')
    try {
      await props.client.cancelSchedule(target.id)
      setCancelTarget(null)
      await load(target.id)
      setNotice('已取消')
      restoreFocus(['取消', '删除'])
    } catch (failed) {
      setError((failed as Error).message || '操作失败')
    } finally {
      setBusy('')
    }
  }

  async function confirmDelete() {
    const target = deleteTarget
    if (!target || busy) return
    setBusy('delete')
    setNotice('')
    try {
      await props.client.deleteSchedule(target.id)
      setDeleteTarget(null)
      await load('')
      setNotice('已删除')
      restoreFocus([])
    } catch (failed) {
      setError((failed as Error).message || '删除失败')
    } finally {
      setBusy('')
    }
  }

  function openCreate() {
    setEditing(null)
    setFormError('')
    setDialogOpen(true)
  }

  function openEdit(schedule: ScheduleView) {
    setEditing(schedule)
    setFormError('')
    setDialogOpen(true)
  }

  async function saveSchedule(draft: ScheduleDraft) {
    if (busy) return
    setBusy('save')
    setFormError('')
    try {
      const result = editing
        ? await props.client.updateSchedule(editing.id, draft)
        : await props.client.createSchedule(draft)
      await load(result.schedule.id)
      setDialogOpen(false)
      setEditing(null)
      setNotice(editing ? '已保存修改' : '定时任务已创建')
      restoreFocus(['编辑', '编辑执行规则'])
    } catch (failed) {
      setFormError((failed as Error).message || '保存失败')
    } finally {
      setBusy('')
    }
  }

  if (loading) {
    return showSkeleton
      ? <PageSkeleton kind="schedules" />
      : <section className="workbench-page page-hold" aria-busy="true" aria-label="正在加载定时任务" />
  }

  return (
    <section className="workbench-page schedule-page" aria-label="定时任务">
      <header className="wb-head">
        <div className="wb-head-left">
          <button type="button" className="icon-button" title="返回对话" onClick={props.onClose}>
            <Icon name="back" />
          </button>
          <div>
            <h1>定时任务</h1>
          </div>
        </div>
        <div className="wb-head-right">
          {(error || notice) && (
            <span className={`wb-banner${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>
              {error || notice}
            </span>
          )}
          <button type="button" className="wb-text-button" onClick={() => void load(selected?.id || '')}>
            <Icon name="refresh" />刷新
          </button>
          <button type="button" className="wb-text-button is-primary" ref={createRef} onClick={openCreate}>
            <Icon name="plus" />新建定时任务
          </button>
        </div>
      </header>

      <div className={`wb-body${visible.length === 0 ? ' is-empty' : ''}`}>
        <aside className={`wb-list${visible.length === 0 ? ' is-empty' : ''}`} aria-label="定时任务列表">
          {schedules.length > 0 && (
            <div className="wb-filters schedule-filters">
              {FILTERS.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={filter === item.id ? 'is-active' : ''}
                  aria-pressed={filter === item.id}
                  onClick={() => setFilter(item.id)}
                >
                  {item.label}
                  {item.id !== 'all' && <em>{countStatus(item.id, schedules)}</em>}
                </button>
              ))}
            </div>
          )}
          {visible.length === 0 ? (
            <div className="wb-empty">
              <Icon name="clock" />
              <strong>{schedules.length ? '没有匹配的定时任务' : '还没有定时任务'}</strong>
            </div>
          ) : (
            <div className="wb-task-list" ref={listRef}>
              {visible.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`wb-task schedule-item${item.id === selected?.id ? ' is-active' : ''}`}
                  aria-current={item.id === selected?.id ? 'true' : undefined}
                  onClick={() => setSelectedId(item.id)}
                >
                  <span className={`wb-status-dot is-${scheduleTone(item.status)}`} />
                  <span className="wb-task-main">
                    <span className="wb-task-title">{item.title || '未命名任务'}</span>
                    <span className="wb-task-goal">{describeRule(item)}</span>
                    <span className="wb-task-meta">
                      <span className={`wb-status is-${scheduleTone(item.status)}`}>{scheduleLabel(item.status)}</span>
                      <span>{item.nextRunLocal || item.nextRunAt || '无下次执行'}</span>
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </aside>

        {visible.length > 0 && (
          <section className="wb-detail schedule-detail" aria-label="定时任务详情">
          {!selected ? (
            <div className="wb-empty wb-empty-detail">
              <Icon name="clock" />
              <strong>选择左侧任务</strong>
            </div>
          ) : (
            <>
              <header className="wb-detail-head">
                <div className="wb-detail-title">
                  <span className={`wb-status is-${scheduleTone(selected.status)}`}>{scheduleLabel(selected.status)}</span>
                  <h2>{selected.title || '未命名任务'}</h2>
                  <p>{selected.prompt || '没有填写执行内容'}</p>
                  <div className="wb-detail-facts">
                    <span><Icon name="clock" />{describeRule(selected)}</span>
                    <span><Icon name="layers" />{selected.channel === 'dingtalk' ? '钉钉回推' : '网页会话'}</span>
                    <span>
                      {selected.channel === 'dingtalk'
                        ? <><Icon name="share" />钉钉</>
                        : <><Icon name="chat" />{selected.sessionId ? sessionTitle(selected.sessionId, props.sessions) : '每次新建对话'}</>}
                    </span>
                  </div>
                </div>
                <div className="wb-detail-actions" ref={detailActionsRef}>
                  {selected.channel === 'web' && (
                    <button
                      type="button"
                      className="primary"
                      onClick={() => (selected.sessionId ? props.onOpenSession(selected.sessionId) : props.onNewChat())}
                    >
                      <Icon name="chat" />{selected.sessionId ? '打开来源会话' : '新建对话'}
                    </button>
                  )}
                  <button type="button" disabled={Boolean(busy) || selected.status === 'running'} onClick={() => openEdit(selected)}>
                    <Icon name="compose" />编辑
                  </button>
                  {(selected.status === 'active' || selected.status === 'running') && (
                    <button type="button" disabled={Boolean(busy)} onClick={() => void act('pause')}>暂停</button>
                  )}
                  {selected.status === 'paused' && (
                    <button type="button" disabled={Boolean(busy)} onClick={() => void act('resume')}>继续</button>
                  )}
                  {!['done', 'cancelled'].includes(selected.status) && (
                    <button type="button" className="danger-ghost" disabled={Boolean(busy)} onClick={() => setCancelTarget(selected)}>取消</button>
                  )}
                  {!['running', 'active'].includes(selected.status) && (
                    <button type="button" className="is-danger" disabled={Boolean(busy)} onClick={() => setDeleteTarget(selected)}>
                      <Icon name="trash" />删除
                    </button>
                  )}
                </div>
              </header>

              <div className="wb-progress-row schedule-kpis">
                <div>
                  <strong>{selected.nextRunLocal ? formatShort(selected.nextRunLocal) : '—'}</strong>
                  <span>下次执行</span>
                </div>
                <div>
                  <strong>{selected.lastRunAt ? formatShort(selected.lastRunAt) : '—'}</strong>
                  <span>最近执行</span>
                </div>
                <div>
                  <strong>{selected.attempts || 0}</strong>
                  <span>执行次数</span>
                </div>
                <div>
                  <strong>{selected.timezone || 'Asia/Shanghai'}</strong>
                  <span>时区</span>
                </div>
              </div>

              <div className="wb-tabs schedule-tabs">
                <span className="schedule-tab-label">执行规则</span>
              </div>

              <div className="wb-tab-body">
                <div className="schedule-fact-grid">
                  <div><span>模式</span><strong>{modeLabel(selected.mode)}</strong></div>
                  <div><span>规则</span><strong>{describeRule(selected)}</strong></div>
                  <div><span>下次执行</span><strong>{selected.nextRunLocal || selected.nextRunAt || '—'}</strong></div>
                  <div><span>投递位置</span><strong>{describeTarget(selected, props.sessions)}</strong></div>
                  <div><span>绑定会话</span><strong>{selected.channel === 'dingtalk' ? '不绑定网页会话' : selected.sessionId ? sessionTitle(selected.sessionId, props.sessions) : '每次新建对话'}</strong></div>
                </div>

                <div className="schedule-prompt">
                  <div className="schedule-block-head">
                    <strong>执行内容</strong>
                    <span>{selected.prompt.length} 字</span>
                  </div>
                  <p>{selected.prompt || '没有填写执行内容'}</p>
                </div>

                {(selected.lastError || selected.status === 'error') && (
                  <div className="schedule-alert">
                    <Icon name="alert" />
                    <div>
                      <strong>上次执行异常</strong>
                      <p>{selected.lastError || '调度器没有记录具体错误。'}</p>
                    </div>
                  </div>
                )}

                <div className="schedule-actions-foot">
                  <button type="button" disabled={Boolean(busy) || selected.status === 'running'} onClick={() => openEdit(selected)}>
                    <Icon name="compose" />编辑执行规则
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
        )}
      </div>

      {dialogOpen && (
        <ScheduleDialog
          schedule={editing}
          sessions={props.sessions}
          activeSessionId={props.activeSessionId}
          busy={busy === 'save'}
          error={formError}
          onClose={() => {
            if (busy === 'save') return
            setDialogOpen(false)
            setEditing(null)
            restoreFocus(['编辑', '编辑执行规则', '新建定时任务'])
          }}
          onSubmit={(draft) => void saveSchedule(draft)}
        />
      )}

      <ConfirmLayer
        open={Boolean(cancelTarget)}
        tone="danger"
        title="取消这个定时任务？"
        message={cancelTarget ? `「${cancelTarget.title || '未命名任务'}」将停止后续调度，已产生的会话和消息仍会保留。` : ''}
        confirmLabel="取消任务"
        cancelLabel="保留"
        busy={busy === 'cancel'}
        onCancel={() => {
          if (busy === 'cancel') return
          setCancelTarget(null)
          restoreFocus(['取消'])
        }}
        onConfirm={() => void confirmCancel()}
      />

      <ConfirmLayer
        open={Boolean(deleteTarget)}
        tone="danger"
        title="删除这个定时任务？"
        message={deleteTarget ? `「${deleteTarget.title || '未命名任务'}」及其执行记录、事件日志会被永久删除；已产生的会话和消息仍会保留，此操作不可撤销。` : ''}
        confirmLabel="删除任务"
        cancelLabel="保留"
        busy={busy === 'delete'}
        onCancel={() => {
          if (busy === 'delete') return
          setDeleteTarget(null)
          restoreFocus(['删除'])
        }}
        onConfirm={() => void confirmDelete()}
      />
    </section>
  )
}

function describeRule(item: ScheduleView) {
  const rule = item.rule || {}
  const time = typeof rule.time === 'string' ? rule.time : ''
  if (item.mode === 'once') {
    const at = typeof rule.at === 'string' ? rule.at : ''
    return at ? `单次 · ${formatDateTimeText(at)}` : '单次任务'
  }
  if (item.mode === 'daily') return time ? `每天 ${time}` : '每天'
  if (item.mode === 'weekly') {
    const days = Array.isArray(rule.days) ? rule.days.map((day) => `周${'日一二三四五六'[Number(day)] || day}`).join('、') : ''
    return `每${days || '周'}${time ? ` ${time}` : ''}`
  }
  if (item.mode === 'interval') {
    const value = rule.intervalValue ?? rule.intervalMinutes
    const unit = rule.intervalUnit || 'minute'
    return value ? `每 ${value} ${unitLabel(String(unit))}` : item.nextRunLocal || '按间隔执行'
  }
  return item.nextRunLocal || '按规则执行'
}

function modeLabel(mode: string) {
  return { once: '单次', daily: '每天', weekly: '每周', interval: '固定间隔' }[mode] || mode
}

function describeTarget(schedule: ScheduleView, sessions: SessionSummary[]) {
  if (schedule.channel === 'dingtalk') return '钉钉'
  if (!schedule.sessionId) return '网页会话 · 每次新建'
  return `网页会话 · ${sessionTitle(schedule.sessionId, sessions)}`
}

function sessionTitle(sessionId: string, sessions: SessionSummary[]) {
  const found = sessions.find((item) => item.id === sessionId)
  if (found?.title) return found.title.length > 18 ? `${found.title.slice(0, 18)}…` : found.title
  return `会话 ${sessionId.slice(0, 10)}`
}

function unitLabel(unit: string) {
  return { second: '秒', minute: '分钟', hour: '小时', day: '天', month: '个月', year: '年' }[unit] || unit
}

function scheduleTone(status: ScheduleStatus) {
  if (status === 'active' || status === 'running') return 'running'
  if (status === 'done') return 'done'
  if (status === 'error') return 'bad'
  if (status === 'cancelled') return 'bad'
  return 'warn'
}

function scheduleLabel(status: ScheduleStatus) {
  return { active: '运行中', running: '执行中', paused: '已暂停', done: '已完成', error: '异常', cancelled: '已取消' }[status] || status
}

function countStatus(id: string, schedules: ScheduleView[]) {
  if (id === 'active') return schedules.filter((item) => item.status === 'active' || item.status === 'running').length
  return schedules.filter((item) => item.status === id).length
}

function formatShort(value: string) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function formatDateTimeText(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
