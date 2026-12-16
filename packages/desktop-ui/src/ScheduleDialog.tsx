import { useRef, useState } from 'react'
import { tablistKeyDown } from './tablist'
import { trapOverlayTab } from './overlayTrap'
import type { ScheduleDraft, ScheduleIntervalUnit, ScheduleMode, ScheduleView, SessionSummary } from './api'
import { Icon } from './Icons'

interface ScheduleDialogProps {
  schedule: ScheduleView | null
  sessions: SessionSummary[]
  activeSessionId?: string
  busy: boolean
  error: string
  onClose: () => void
  onSubmit: (draft: ScheduleDraft) => void
}

const MODES: Array<{ id: ScheduleMode; label: string; hint: string }> = [
  { id: 'once', label: '单次', hint: '只在指定时刻执行一次' },
  { id: 'daily', label: '每天', hint: '每天固定时刻执行' },
  { id: 'weekly', label: '每周', hint: '每周指定几天执行' },
  { id: 'interval', label: '固定间隔', hint: '从创建后开始按间隔重复' },
]

const WEEKDAYS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
]

const INTERVAL_UNITS: Array<{ id: ScheduleIntervalUnit; label: string }> = [
  { id: 'minute', label: '分钟' },
  { id: 'hour', label: '小时' },
  { id: 'day', label: '天' },
]

export function ScheduleDialog(props: ScheduleDialogProps) {
  const cardRef = useRef<HTMLElement | null>(null)

  const existing = props.schedule
  const rule = existing?.rule || {}
  const [title, setTitle] = useState(existing?.title || '')
  const [prompt, setPrompt] = useState(existing?.prompt || '')
  const [mode, setMode] = useState<ScheduleMode>(existing?.mode || 'daily')
  const modeTabsRef = useRef<HTMLDivElement | null>(null)
  const [onceAt, setOnceAt] = useState(initialOnceAt(existing))
  const [time, setTime] = useState(typeof rule.time === 'string' && rule.time ? rule.time : '09:00')
  const [days, setDays] = useState<number[]>(existingDays(existing))
  const [intervalValue, setIntervalValue] = useState(String(rule.intervalValue ?? rule.intervalMinutes ?? 30))
  const [intervalUnit, setIntervalUnit] = useState<ScheduleIntervalUnit>(existingIntervalUnit(existing))
  const [channel, setChannel] = useState<'web' | 'dingtalk'>(existing?.channel === 'dingtalk' ? 'dingtalk' : 'web')
  const [webTarget, setWebTarget] = useState(existing?.sessionId || 'new')
  const [formError, setFormError] = useState('')

  const activeSession = props.sessions.find((item) => item.id === props.activeSessionId)
  const listedSessions = activeSession
    ? [activeSession, ...props.sessions.filter((item) => item.id !== activeSession.id)]
    : props.sessions
  const detachedTarget = webTarget !== 'new' && !props.sessions.some((item) => item.id === webTarget)

  const terminal = existing ? ['done', 'error', 'cancelled'].includes(existing.status) : false
  const submitLabel = existing ? (terminal ? '保存并重新启用' : '保存修改') : '创建定时任务'

  function toggleDay(value: number) {
    setFormError('')
    setDays((current) => (current.includes(value) ? current.filter((day) => day !== value) : [...current, value]))
  }

  function submit() {
    setFormError('')
    const cleanPrompt = prompt.trim()
    if (!cleanPrompt) {
      setFormError('请填写到点要执行的任务描述')
      return
    }
    if (cleanPrompt.length > 4000) {
      setFormError('执行内容最多 4000 字')
      return
    }
    if (mode === 'weekly' && days.length === 0) {
      setFormError('每周任务至少选择一天')
      return
    }
    if (mode === 'interval') {
      const value = Number(intervalValue)
      if (!Number.isInteger(value) || value <= 0) {
        setFormError('间隔必须是大于 0 的整数')
        return
      }
    }
    if (mode === 'once' && !onceAt) {
      setFormError('请选择单次任务的执行时间')
      return
    }

    const draft: ScheduleDraft = {
      title: title.trim(),
      prompt: cleanPrompt,
      mode,
      timezone: existing?.timezone || browserTimeZone(),
      channel,
      sessionId: channel === 'web' && webTarget !== 'new' ? webTarget : null,
      activate: terminal,
    }
    if (mode === 'once') draft.at = onceAt.replace('T', ' ')
    if (mode === 'daily' || mode === 'weekly') draft.time = time
    if (mode === 'weekly') draft.days = [...days].sort((left, right) => left - right)
    if (mode === 'interval') {
      draft.intervalValue = Number(intervalValue)
      draft.intervalUnit = intervalUnit
    }
    props.onSubmit(draft)
  }

  return (
    <div
      className="eab-dialog-layer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-dialog-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !props.busy) props.onClose()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !props.busy) {
          props.onClose()
          return
        }
        // aria-modal 的对话框把 Tab 关在层里；层内没有可用控件（提交中全部禁用）时不接管。
        trapOverlayTab(event, cardRef.current)
      }}
    >
      <section className="eab-dialog schedule-dialog" ref={cardRef}>
        <header className="eab-dialog-head">
          <div>
            <span className="eab-dialog-kicker">SCHEDULE</span>
            <h2 id="schedule-dialog-title">{existing ? '编辑定时任务' : '新建定时任务'}</h2>
            <p>任务会按规则触发 Agent，结果写入所选网页会话或发送到钉钉。</p>
          </div>
          <button type="button" className="icon-button" aria-label="关闭" disabled={props.busy} onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </header>

        <div className="eab-dialog-body">
          <label className="schedule-field">
            <span>标题 <em>可选</em></span>
            <input
              value={title}
              maxLength={40}
              placeholder="例如：每早汇总待办"
              autoFocus
              onChange={(event) => { setFormError(''); setTitle(event.target.value) }}
            />
            <small>{title.length}/40</small>
          </label>

          <label className="schedule-field">
            <span>执行内容</span>
            <textarea
              value={prompt}
              rows={5}
              maxLength={4000}
              placeholder="执行目标、范围与输出格式"
              onChange={(event) => { setFormError(''); setPrompt(event.target.value) }}
            />
            <small>{prompt.length}/4000</small>
          </label>

          <div className="schedule-field">
            <span>定时方式</span>
            <div className="schedule-mode-switch" role="tablist" aria-label="定时方式" ref={modeTabsRef} onKeyDown={(event) => tablistKeyDown(event, modeTabsRef.current)}>
              {MODES.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  role="tab"
                  aria-selected={mode === item.id}
                  tabIndex={mode === item.id ? 0 : -1}
                  className={mode === item.id ? 'is-active' : ''}
                  onClick={() => { setFormError(''); setMode(item.id) }}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <small>{MODES.find((item) => item.id === mode)?.hint}</small>
          </div>

          {mode === 'once' && (
            <label className="schedule-field">
              <span>执行时间</span>
              <input type="datetime-local" value={onceAt} min={nextMinuteValue()} onChange={(event) => { setFormError(''); setOnceAt(event.target.value) }} />
              <small>按 {existing?.timezone || browserTimeZone()} 时间执行，必须晚于当前时间。</small>
            </label>
          )}

          {(mode === 'daily' || mode === 'weekly') && (
            <label className="schedule-field schedule-time-field">
              <span>执行时刻</span>
              <input type="time" value={time} onChange={(event) => { setFormError(''); setTime(event.target.value) }} />
              <small>按 {existing?.timezone || browserTimeZone()} 时间执行。</small>
            </label>
          )}

          {mode === 'weekly' && (
            <div className="schedule-field">
              <span>每周执行日</span>
              <div className="schedule-day-row" role="group" aria-label="每周执行日">
                {WEEKDAYS.map((item) => (
                  <button
                    type="button"
                    key={item.value}
                    className={days.includes(item.value) ? 'is-active' : ''}
                    aria-pressed={days.includes(item.value)}
                    onClick={() => toggleDay(item.value)}
                  >
                    周{item.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {mode === 'interval' && (
            <div className="schedule-field">
              <span>执行间隔</span>
              <div className="schedule-interval-row">
                <span>每</span>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={intervalValue}
                  aria-label="间隔数值"
                  onChange={(event) => { setFormError(''); setIntervalValue(event.target.value) }}
                />
                <select value={intervalUnit} aria-label="间隔单位" onChange={(event) => { setFormError(''); setIntervalUnit(event.target.value as ScheduleIntervalUnit) }}>
                  {INTERVAL_UNITS.map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
                <span>执行一次</span>
              </div>
              <small>创建后按间隔自动顺延；秒级任务调度精度为 15 秒。</small>
            </div>
          )}

          <div className="schedule-field">
            <span>投递位置</span>
            <div className="schedule-delivery-switch" role="radiogroup" aria-label="投递位置">
              <button
                type="button"
                role="radio"
                aria-checked={channel === 'web'}
                className={channel === 'web' ? 'is-active' : ''}
                onClick={() => { setFormError(''); setChannel('web') }}
              >
                网页对话
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={channel === 'dingtalk'}
                className={channel === 'dingtalk' ? 'is-active' : ''}
                onClick={() => { setFormError(''); setChannel('dingtalk') }}
              >
                钉钉
              </button>
            </div>
            <small>{channel === 'web' ? '执行结果会写进网页会话，网页、手机和桌面端都能继续对话。' : '执行结果会发送到已绑定的钉钉机器人或接收人。'}</small>
          </div>

          {channel === 'web' ? (
            <label className="schedule-field">
              <span>投递到哪个对话 <em>可选</em></span>
              <select value={webTarget} onChange={(event) => { setFormError(''); setWebTarget(event.target.value) }}>
                <option value="new">每次执行新建对话</option>
                {listedSessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    {session.id === props.activeSessionId ? '当前对话：' : ''}{session.title || '未命名对话'}
                  </option>
                ))}
                {detachedTarget && <option value={webTarget}>原会话（不在最近列表）</option>}
              </select>
              <small>{webTarget === 'new' ? '每次到点都会创建一条新对话，再插入本次结果。' : '后续每次执行都追加到这个对话，手机和网页端同步可见。'}</small>
            </label>
          ) : (
            <div className="schedule-target-note">
              <Icon name="share" />
              <div>
                <strong>发送到钉钉</strong>
                <span>沿用企业已配置的钉钉通道；任务结果不会新建网页对话。</span>
              </div>
            </div>
          )}

          {(formError || props.error) && <div className="schedule-form-error" role="alert">{formError || props.error}</div>}
        </div>

        <footer className="eab-dialog-foot">
          <button type="button" disabled={props.busy} onClick={props.onClose}>取消</button>
          <button type="button" className="primary" disabled={props.busy} onClick={submit}>
            {props.busy && <span className="spinner small" />}
            {props.busy ? '保存中…' : submitLabel}
          </button>
        </footer>
      </section>
    </div>
  )
}

function initialOnceAt(schedule: ScheduleView | null): string {
  const raw = typeof schedule?.rule.at === 'string' ? schedule.rule.at : ''
  if (raw) {
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(raw)) return raw.slice(0, 16).replace(' ', 'T')
    const date = new Date(raw)
    if (!Number.isNaN(date.getTime())) return localDateTimeValue(date)
  }
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  tomorrow.setHours(9, 0, 0, 0)
  return localDateTimeValue(tomorrow)
}

function existingDays(schedule: ScheduleView | null): number[] {
  const value = schedule?.rule.days
  if (Array.isArray(value)) {
    const days = value.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item >= 0 && item <= 6)
    if (days.length) return days
  }
  return [1]
}

function existingIntervalUnit(schedule: ScheduleView | null): ScheduleIntervalUnit {
  const value = String(schedule?.rule.intervalUnit || 'minute')
  return ['second', 'minute', 'hour', 'day'].includes(value) ? value as ScheduleIntervalUnit : 'minute'
}

function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
}

function nextMinuteValue(): string {
  const date = new Date(Date.now() + 60_000)
  date.setSeconds(0, 0)
  return localDateTimeValue(date)
}

function localDateTimeValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
