import { useEffect, useMemo, useState } from 'react'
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

// 与网页版一致：四张统计卡——全部任务 / 进行中 / 已暂停 / 已结束（已结束含完成、异常、取消）。
const FILTERS = [
  { id: 'all', label: '全部任务' },
  { id: 'active', label: '进行中' },
  { id: 'paused', label: '已暂停' },
  { id: 'ended', label: '已结束' },
]

/**
 * 定时任务页照网页版分区：左边一列是 hero + 统计筛选 + 任务卡片，
 * 右边一列是常驻的「新建定时任务」表单——不是弹窗，也不是详情面板。
 * 任务卡上的「编辑 / 复制」只是把字段填进右边表单。
 */
export function SchedulesPage(props: SchedulesPageProps) {
  const [schedules, setSchedules] = useState<ScheduleView[]>([])
  const [filter, setFilter] = useState('all')
  const [loading, setLoading] = useState(true)
  const showSkeleton = useDelayedLoading(loading)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [compose, setCompose] = useState<{ mode: 'create' | 'edit' | 'copy'; target: ScheduleView | null }>({
    mode: 'create',
    target: null,
  })
  /** 表单重挂计数器：新建提交完 / 取消编辑后要把字段清空，靠换 key 让表单重新初始化。 */
  const [composeSeq, setComposeSeq] = useState(0)
  const [formError, setFormError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<ScheduleView | null>(null)

  function composePrompt() {
    window.setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>('.schedules-compose textarea')?.focus({ preventScroll: true })
    }, 0)
  }

  // 确认层关闭 / 动作完成后把焦点交回一个仍然存在的落点：先找同名行内动作，再退回第一枚动作，最后落到表单正文。
  function restoreFocus(labels: string[]) {
    window.setTimeout(() => {
      const actions = Array.from(document.querySelectorAll<HTMLButtonElement>('.schedule-action'))
      const byLabel = actions.find((button) => labels.includes(button.textContent?.trim() || ''))
      const target = byLabel || actions[0] || document.querySelector<HTMLTextAreaElement>('.schedules-compose textarea')
      if (target && target.isConnected && !target.disabled) target.focus()
    }, 0)
  }

  async function load(preferredId = '') {
    try {
      const data = await props.client.listSchedules()
      setSchedules(data.schedules || [])
      setError('')
      if (preferredId) {
        const found = (data.schedules || []).find((item) => item.id === preferredId)
        if (found) setCompose((current) => (current.target ? { ...current, target: found } : current))
      }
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
    if (filter === 'ended') return schedules.filter((item) => item.status === 'done' || item.status === 'error' || item.status === 'cancelled')
    return schedules.filter((item) => item.status === filter)
  }, [schedules, filter])

  const listTitle = FILTERS.find((item) => item.id === filter)?.label || '全部任务'

  async function act(item: ScheduleView, kind: 'pause' | 'resume') {
    if (busy) return
    setBusy(kind)
    setNotice('')
    try {
      if (kind === 'pause') await props.client.pauseSchedule(item.id)
      else await props.client.resumeSchedule(item.id)
      await load(item.id)
      setNotice(kind === 'pause' ? '已暂停' : '已启用')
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
      if (compose.target?.id === target.id) {
        setCompose({ mode: 'create', target: null })
        setComposeSeq((value) => value + 1)
      }
      await load('')
      setNotice('已删除')
      restoreFocus([])
    } catch (failed) {
      setError((failed as Error).message || '删除失败')
    } finally {
      setBusy('')
    }
  }

  async function saveSchedule(draft: ScheduleDraft) {
    if (busy) return
    setBusy('save')
    setFormError('')
    try {
      const editingId = compose.mode === 'edit' ? compose.target?.id || '' : ''
      const result = editingId
        ? await props.client.updateSchedule(editingId, draft)
        : await props.client.createSchedule(draft)
      await load(result.schedule.id)
      if (editingId) {
        setCompose({ mode: 'edit', target: result.schedule })
        setNotice('已保存修改')
        restoreFocus(['编辑'])
      } else {
        setCompose({ mode: 'create', target: null })
        setComposeSeq((value) => value + 1)
        setNotice('定时任务已创建')
        restoreFocus([])
      }
    } catch (failed) {
      setFormError((failed as Error).message || '保存失败')
    } finally {
      setBusy('')
    }
  }

  function closeCompose() {
    if (busy === 'save') return
    setCompose({ mode: 'create', target: null })
    setComposeSeq((value) => value + 1)
    setFormError('')
  }

  if (loading) {
    return showSkeleton
      ? <PageSkeleton kind="schedules" />
      : <section className="workbench-page page-hold" aria-busy="true" aria-label="正在加载定时任务" />
  }

  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'

  return (
    <section className="workbench-page schedule-page" aria-label="定时任务">
      <header className="page-stage-head">
        <button type="button" className="page-stage-back" onClick={props.onClose}>
          <Icon name="back" />返回
        </button>
        <div className="page-stage-copy">
          <span className="page-stage-title">定时任务</span>
        </div>
        <span className="page-stage-spacer" />
        {(error || notice) && (
          <span className={`wb-banner${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>
            {error || notice}
          </span>
        )}
        <button type="button" className="page-stage-refresh" onClick={() => void load(compose.target?.id || '')}>
          <Icon name="refresh" />刷新
        </button>
      </header>

      <div className="schedules-main">
        <section className="schedules-left" aria-label="我的定时任务">
          <div className="schedule-stats" role="group" aria-label="按状态筛选定时任务">
            {FILTERS.map((item) => (
              <button
                type="button"
                key={item.id}
                className={`schedule-stat${filter === item.id ? ' is-active' : ''}`}
                aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)}
              >
                <span>{item.label}</span>
                <strong>{item.id === 'all' ? schedules.length : countStatus(item.id, schedules)}</strong>
              </button>
            ))}
          </div>

          <div className="schedules-list-head">
            <span className="schedules-list-title">{listTitle}</span>
            <span className="schedules-list-tz">{timezone}</span>
          </div>

          <div className="schedule-list">
            {visible.length === 0 ? (
              <div className="schedule-list-empty">
                <strong>{schedules.length ? '没有匹配的定时任务' : '还没有定时任务'}</strong>
              </div>
            ) : (
              visible.map((item) => {
                const isEditing = compose.mode !== 'create' && compose.target?.id === item.id
                const canToggle = item.status === 'active' || item.status === 'paused'
                const canManage = item.status !== 'running'
                return (
                  <article
                    key={item.id}
                    className={`schedule-task-card${isEditing ? ' is-editing' : ''}`}
                    data-status={item.status}
                    data-schedule-id={item.id}
                  >
                    <div className="schedule-task-top">
                      <div className="schedule-task-heading">
                        <strong title={item.title || item.prompt}>{item.title || '未命名任务'}</strong>
                        <span className={`schedule-status is-${scheduleTone(item.status)}`}>{scheduleLabel(item.status)}</span>
                      </div>
                      <span className="schedule-channel" title={describeTarget(item, props.sessions)}>
                        {describeTarget(item, props.sessions)}
                      </span>
                    </div>

                    <p className="schedule-task-prompt" title={item.prompt}>{item.prompt || '没有填写执行内容'}</p>

                    <div className="schedule-task-rule">
                      <span className="is-rule">{describeRule(item)}</span>
                      <span className="is-next">{item.nextRunLocal || '无下次执行'}</span>
                    </div>

                    {item.lastError && (
                      <div className="schedule-task-error">
                        <Icon name="alert" />
                        <span>{item.lastError}</span>
                      </div>
                    )}

                    <div className="schedule-task-bottom">
                      <span className="schedule-task-time">创建于 {formatShort(item.createdAt)}</span>
                      <div className="schedule-task-actions">
                        {canToggle && (
                          <button
                            type="button"
                            className="schedule-action"
                            disabled={Boolean(busy)}
                            onClick={() => void act(item, item.status === 'active' ? 'pause' : 'resume')}
                          >
                            {item.status === 'active' ? '暂停' : '启用'}
                          </button>
                        )}
                        {canManage && (
                          <button
                            type="button"
                            className="schedule-action"
                            disabled={Boolean(busy)}
                            onClick={() => { setCompose({ mode: 'edit', target: item }); setFormError(''); composePrompt() }}
                          >
                            编辑
                          </button>
                        )}
                        <button
                          type="button"
                          className="schedule-action"
                          disabled={Boolean(busy)}
                          onClick={() => { setCompose({ mode: 'copy', target: item }); setFormError(''); composePrompt() }}
                        >
                          复制
                        </button>
                        {canManage && (
                          <button
                            type="button"
                            className="schedule-action is-danger"
                            disabled={Boolean(busy)}
                            onClick={() => setDeleteTarget(item)}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                )
              })
            )}
          </div>
        </section>

        <ScheduleDialog
          key={`${compose.mode}:${compose.target?.id || ''}:${composeSeq}`}
          variant="inline"
          mode={compose.mode}
          schedule={compose.target}
          sessions={props.sessions}
          activeSessionId={props.activeSessionId}
          busy={busy === 'save'}
          error={formError}
          onClose={closeCompose}
          onSubmit={(draft) => void saveSchedule(draft)}
        />
      </div>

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
  if (status === 'error') return 'error'
  if (status === 'cancelled') return 'cancelled'
  return 'paused'
}

function scheduleLabel(status: ScheduleStatus) {
  return { active: '运行中', running: '执行中', paused: '已暂停', done: '已完成', error: '异常', cancelled: '已取消' }[status] || status
}

function countStatus(id: string, schedules: ScheduleView[]) {
  if (id === 'active') return schedules.filter((item) => item.status === 'active' || item.status === 'running').length
  if (id === 'ended') return schedules.filter((item) => item.status === 'done' || item.status === 'error' || item.status === 'cancelled').length
  return schedules.filter((item) => item.status === id).length
}

function formatShort(value?: string) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

function formatDateTimeText(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
