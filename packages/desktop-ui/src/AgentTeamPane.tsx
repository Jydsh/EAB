import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { AgentRun, AgentRunEntry } from './agentTeam'
import { agentRoleLabel, agentStatusLabel, sortAgentRuns, teamSummary } from './agentTeam'
import { Icon } from './Icons'
import { Markdown } from './Markdown'
import { SplitResizer } from './SplitResizer'

interface AgentTeamPaneProps {
  runs: AgentRun[]
  parentName?: string
}

const LIST_WIDTH_KEY = 'eab.desktop.agent-team-list-width'
const LIST_MIN_WIDTH = 128
const LIST_DEFAULT_WIDTH = 196
const LIST_FALLBACK_MAX = 420

/** 团队列表/详情分界线：默认 196px，最小 128px，详情至少留 260px 且列表不超过 55%。 */
function readListWidth() {
  try {
    const saved = Number(localStorage.getItem(LIST_WIDTH_KEY))
    if (Number.isFinite(saved) && saved >= 120 && saved <= 480) return saved
  } catch {
    // 本地存储不可用时按默认宽度显示。
  }
  return LIST_DEFAULT_WIDTH
}

function listMaxWidth(total: number) {
  if (total <= 0) return LIST_FALLBACK_MAX
  return Math.max(LIST_MIN_WIDTH, Math.min(total - 260, total * 0.55))
}

export function AgentTeamPane(props: AgentTeamPaneProps) {
  const runs = useMemo(() => sortAgentRuns(props.runs), [props.runs])
  const [selectedId, setSelectedId] = useState('')
  const [listWidth, setListWidth] = useState(readListWidth)
  const [bodyWidth, setBodyWidth] = useState(0)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const selected = runs.find((run) => run.childId === selectedId) || null
  const maxListWidth = listMaxWidth(bodyWidth)
  const effectiveListWidth = Math.min(listWidth, maxListWidth)

  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const measure = () => setBodyWidth(el.getBoundingClientRect().width)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [runs.length])

  function saveListWidth(width: number) {
    try {
      localStorage.setItem(LIST_WIDTH_KEY, String(Math.round(width)))
    } catch {
      // 本地存储失败不影响本次拖拽。
    }
  }

  useEffect(() => {
    if (runs.length === 0) {
      if (selectedId) setSelectedId('')
      return
    }
    if (selected && (selected.status === 'running' || selected.status === 'waiting')) return
    const preferred = runs.find((run) => run.status === 'running')
      || runs.find((run) => run.status === 'waiting')
      || runs[0]
    if (preferred && preferred.childId !== selectedId) setSelectedId(preferred.childId)
  }, [runs, selected, selectedId])

  const active = runs.filter((run) => run.status === 'running').length
  const waiting = runs.filter((run) => run.status === 'waiting').length

  return (
    <div className="agent-team-pane">
      <header className="agent-team-head">
        <div className="agent-team-id">
          <span className="agent-team-kicker">AGENT TEAM</span>
          <strong>主 Agent · {props.parentName || '当前对话'}</strong>
        </div>
        <div className="agent-team-meta">
          <span className="agent-team-rule">主派发 · 子汇报 · 主转达</span>
          <span className={`agent-team-summary${active ? ' is-live' : ''}`}>
            {teamSummary(runs)}
          </span>
        </div>
      </header>

      {runs.length === 0 ? (
        <div className="agent-team-empty">
          <span className="agent-team-empty-icon"><Icon name="layers" /></span>
          <strong>还没有子 Agent</strong>
          <p>当任务可以拆开并行做（同时查几份资料、分别改几个文件、多模型各出一版），主 Agent 会在这里注册子 Agent，每个子 Agent 有一个独立的对话窗口。</p>
        </div>
      ) : (
        <div className="agent-team-body" ref={bodyRef}>
          <div
            className="agent-team-list"
            role="list"
            aria-label="子 Agent 列表"
            style={{ '--agent-team-list-width': `${effectiveListWidth}px` } as CSSProperties}
          >
            {runs.map((run) => (
              <button
                type="button"
                role="listitem"
                className={`agent-row is-${run.status}${run.childId === selectedId ? ' is-selected' : ''}`}
                style={{ paddingLeft: `${8 + Math.max(0, run.depth - 1) * 10}px` }}
                aria-current={run.childId === selectedId ? 'true' : 'false'}
                onClick={() => setSelectedId(run.childId)}
                key={run.childId}
              >
                <span className="agent-row-index">{String(run.index).padStart(2, '0')}</span>
                <span className="agent-row-body">
                  <span className="agent-row-line">
                    <strong className="agent-row-title">{run.title}</strong>
                    <span className="agent-row-state">{agentStatusLabel(run.status)}</span>
                  </span>
                  <span className="agent-row-meta">
                    {run.modelName || run.modelId || '默认模型'} · {run.toolCount || run.steps.length} 工具
                  </span>
                  {run.thread.length > 0 && (
                    <span className="agent-row-preview">{entryPreview(run.thread[run.thread.length - 1])}</span>
                  )}
                </span>
              </button>
            ))}
          </div>

          <SplitResizer
            side="left"
            value={effectiveListWidth}
            min={LIST_MIN_WIDTH}
            max={maxListWidth}
            label="拖动调整子 Agent 列表与详情宽度"
            onChange={setListWidth}
            onCommit={saveListWidth}
          />

          <div className="agent-team-detail" role="region" aria-label="选中子 Agent 的工作详情" aria-live="polite">
            {selected && <AgentWindow run={selected} />}
          </div>
        </div>
      )}

      {(active > 0 || waiting > 0) && runs.length > 0 && (
        <footer className="agent-team-foot">
          <span className="agent-team-live-dot" aria-hidden="true" />
          {waiting > 0 ? `${waiting} 个子 Agent 等待主 Agent 答复` : `${active} 个子 Agent 正在并行工作`}
        </footer>
      )}
    </div>
  )
}

function AgentWindow({ run }: { run: AgentRun }) {
  return (
    <article className={`agent-window is-${run.status}`}>
      <header className="agent-window-head">
        <span className="agent-window-index">{String(run.index).padStart(2, '0')}</span>
        <div className="agent-window-title">
          <strong>{run.title}</strong>
          <small>{run.key || run.childId}</small>
        </div>
        <span className="agent-window-state">{agentStatusLabel(run.status)}</span>
      </header>

      <div className="agent-window-facts">
        <Fact label="模型" value={run.modelName || run.modelId || '默认'} />
        <Fact label="角色" value={agentRoleLabel(run.role)} />
        <Fact label="工具" value={`${run.toolCount || run.steps.length}`} />
        <Fact label="用时" value={run.durationMs ? formatDuration(run.durationMs) : '—'} />
      </div>
      {run.modelReason && <p className="agent-window-reason">{run.modelReason}</p>}
      {run.acceptance && <p className="agent-window-acceptance">验收：{run.acceptance}</p>}

      {run.assign && (
        <div className="agent-window-assign">
          <span>派发任务</span>
          <p>{run.assign}</p>
        </div>
      )}

      {run.artifacts.length > 0 && (
        <div className="agent-window-artifacts">
          <span className="agent-window-block-title">产物 · {run.artifacts.length}</span>
          <div className="agent-window-artifact-list">
            {run.artifacts.slice(0, 8).map((artifact, index) => (
              <span className="agent-window-artifact" key={artifact.id || `${artifact.name}-${index}`}>
                <Icon name="file" />
                <span>{artifact.name || artifact.id || `产物 ${index + 1}`}</span>
                {artifact.size ? <small>{formatSize(artifact.size)}</small> : null}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="agent-window-thread" role="log" aria-live="polite">
        {run.thread.length === 0 && (
          <p className="agent-window-placeholder">
            {run.status === 'running' ? '等待子 Agent 的第一条消息…' : '还没有对话记录。'}
          </p>
        )}
        {run.thread.map((entry) => <ThreadEntry entry={entry} key={entry.id} />)}
        {run.error && <p className="agent-window-error">{run.error}</p>}
      </div>
    </article>
  )
}

function ThreadEntry({ entry }: { entry: AgentRunEntry }) {
  if (entry.kind === 'reasoning') {
    return (
      <details className="agent-thread-note is-reasoning">
        <summary>
          <span>思考</span>
          <small>{formatTime(entry.at)}</small>
        </summary>
        <p>{entry.text}</p>
      </details>
    )
  }
  if (entry.kind === 'tool') {
    return (
      <div className={`agent-thread-tool is-${entry.status || 'done'}`}>
        <span className="agent-thread-tool-dot" />
        <div>
          <strong>{entry.text}</strong>
          <small>{entry.summary || (entry.status === 'error' ? '执行失败' : entry.status === 'done' ? '执行完成' : '执行中')}</small>
        </div>
      </div>
    )
  }
  if (entry.kind === 'assign' || entry.kind === 'guidance' || entry.kind === 'answer') {
    const label = entry.kind === 'assign' ? '派发' : entry.kind === 'guidance' ? '追加指示' : '主 Agent 答复'
    return (
      <div className={`agent-thread-command is-${entry.kind}`}>
        <span>{label}</span>
        <p>{entry.text}</p>
      </div>
    )
  }
  if (entry.kind === 'question') {
    return (
      <div className="agent-thread-question">
        <span>子 Agent 提问</span>
        <p>{entry.text}</p>
        <small>{formatTime(entry.at)}</small>
      </div>
    )
  }
  if (entry.kind === 'content' || entry.kind === 'done' || entry.kind === 'report') {
    const label = entry.kind === 'done' ? '结果' : entry.kind === 'report' ? '汇报' : ''
    return (
      <div className={`agent-thread-message is-${entry.kind}${entry.status === 'failed' ? ' is-error' : ''}`}>
        {label && <span className="agent-thread-label">{label}</span>}
        <Markdown text={entry.text} />
        <small>{formatTime(entry.at)}</small>
      </div>
    )
  }
  return <p className="agent-thread-plain">{entry.text}</p>
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div className="agent-window-fact"><span>{label}</span><strong>{value}</strong></div>
}

function entryPreview(entry: AgentRunEntry) {
  const clean = entry.text.replace(/```[\s\S]*?```/g, ' [代码] ').replace(/[#*_`>|]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return entry.kind === 'tool' ? '调用工具' : ''
  return clean.length > 46 ? `${clean.slice(0, 46)}…` : clean
}

function formatDuration(ms: number) {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

function formatSize(size: number) {
  if (size < 1024) return `${size}B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`
  return `${(size / 1024 / 1024).toFixed(1)}MB`
}

function formatTime(value: number) {
  if (!value) return ''
  const date = new Date(value)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
