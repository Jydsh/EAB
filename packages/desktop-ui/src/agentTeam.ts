export type AgentRunStatus = 'running' | 'waiting' | 'done' | 'failed' | 'cancelled'

export interface AgentRunStep {
  id: string
  name: string
  toolId: string
  status: 'running' | 'done' | 'error'
  summary: string
  durationMs: number
}

export interface AgentRunArtifact {
  id?: string
  name?: string
  size?: number
  checksum?: string
  fileId?: string
}

export interface AgentRunEntry {
  id: string
  kind: 'assign' | 'answer' | 'reasoning' | 'content' | 'report' | 'question' | 'guidance' | 'done' | 'tool'
  text: string
  at: number
  status?: string
  summary?: string
  durationMs?: number
  error?: string
  final?: boolean
  stepId?: string
}

export interface AgentRun {
  childId: string
  key: string
  parentRunId: string
  parentKey: string | null
  depth: number
  index: number
  title: string
  modelId: string
  modelName: string
  modelReason: string
  role: string
  acceptance: string
  status: AgentRunStatus
  assign: string
  text: string
  thread: AgentRunEntry[]
  steps: AgentRunStep[]
  artifacts: AgentRunArtifact[]
  error: string
  durationMs: number
  toolCount: number
  updatedAt: number
}

const MAX_THREAD = 200
const MAX_TEXT = 4000

function normalizeStatus(value: unknown, fallback: AgentRunStatus): AgentRunStatus {
  if (value === 'unregistered') return 'done'
  if (value === 'succeeded' || value === 'done' || value === 'complete' || value === 'completed') return 'done'
  if (value === 'running' || value === 'waiting' || value === 'failed' || value === 'cancelled') return value
  return fallback
}

function pushEntry(thread: AgentRunEntry[], entry: AgentRunEntry) {
  const last = thread[thread.length - 1]
  if (entry.kind === 'content' && last?.kind === 'content') {
    last.text += entry.text
    last.at = entry.at
    return
  }
  if (entry.kind === 'reasoning' && last?.kind === 'reasoning') {
    last.text += entry.text
    last.at = entry.at
    return
  }
  thread.push(entry)
  if (thread.length > MAX_THREAD) thread.splice(0, thread.length - MAX_THREAD)
}

function plain(value: unknown) {
  return String(value || '').replace(/\s+/g, '').trim()
}

/** 工具结果是结构化 JSON 时只保留可读结论，避免把原始报文塞进子 Agent 对话。 */
function toolSummary(value: unknown) {
  const raw = String(value || '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.total === 'number') return `返回 ${parsed.total} 项结果`
      if (typeof parsed.error === 'string') return `失败：${parsed.error.slice(0, 80)}`
      if (typeof parsed.message === 'string') return parsed.message.slice(0, 100)
    } catch {
      // 不是完整 JSON，继续按文本截断。
    }
    return '已返回结构化结果'
  }
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw
}

/** 合并服务端 subagent SSE 事件；乱序或重复到达时保持已有内容不回退。 */
export function applyAgentEvent(
  previous: AgentRun[],
  data: Record<string, unknown>,
): AgentRun[] {
  const childId = String(data.childId || '')
  if (!childId) return previous
  const existing = previous.find((run) => run.childId === childId) || null
  const thread = existing ? existing.thread.map((entry) => ({ ...entry })) : []
  const steps = existing ? existing.steps.map((step) => ({ ...step })) : []
  const status = normalizeStatus(data.status, existing?.status || 'running')
  const action = String(data.action || '')
  const now = Date.now()
  const next: AgentRun = {
    childId,
    key: String(data.key || existing?.key || ''),
    parentRunId: String(data.parentRunId || existing?.parentRunId || ''),
    parentKey: data.parentKey !== undefined ? (data.parentKey === null ? null : String(data.parentKey)) : existing?.parentKey ?? null,
    depth: Number(data.depth) || existing?.depth || 1,
    index: Number(data.index) || existing?.index || previous.length + 1,
    title: String(data.title || existing?.title || '子 Agent'),
    modelId: String(data.modelId || existing?.modelId || ''),
    modelName: String(data.modelName || existing?.modelName || ''),
    modelReason: String(data.modelReason || existing?.modelReason || ''),
    role: String(data.role || existing?.role || 'worker'),
    acceptance: String(data.acceptance || existing?.acceptance || ''),
    status,
    assign: String(existing?.assign || ''),
    text: String(existing?.text || ''),
    thread,
    steps,
    artifacts: Array.isArray(data.artifacts) ? data.artifacts as AgentRunArtifact[] : (existing?.artifacts || []),
    error: String(data.error || existing?.error || ''),
    durationMs: Number(data.durationMs) || existing?.durationMs || 0,
    toolCount: Number.isFinite(Number(data.toolCount)) ? Number(data.toolCount) : (existing?.toolCount || 0),
    updatedAt: now,
  }

  const add = (kind: AgentRunEntry['kind'], text: unknown, extra: Partial<AgentRunEntry> = {}) => {
    const value = String(text || '')
    if (!value) return
    pushEntry(next.thread, {
      id: `${childId}:${next.thread.length}:${kind}`,
      kind,
      text: value,
      at: now,
      ...extra,
    })
  }

  if (action === 'assign') {
    next.assign = String(data.text || '').slice(0, 1200)
    if (existing?.status === 'waiting') add('answer', data.text || '（主 Agent 答复）')
    next.status = 'running'
    next.error = ''
  } else if (action === 'reasoning') {
    add('reasoning', data.text)
  } else if (action === 'content') {
    next.text = `${next.text}${String(data.text || '')}`.slice(-MAX_TEXT)
    add('content', data.text)
  } else if (action === 'report') {
    next.text = `${next.text}${next.text ? '\n' : ''}${String(data.text || '')}`.slice(-MAX_TEXT)
    add('report', data.text)
  } else if (action === 'question') {
    next.status = 'waiting'
    next.text = String(data.text || '').slice(0, 2400)
    add('question', data.text || '（需要主 Agent 回答）')
  } else if (action === 'guidance') {
    add('guidance', data.text || '（主 Agent 追加指示）')
  } else if (action === 'done') {
    next.status = normalizeStatus(data.status, 'done')
    if (data.text) next.text = String(data.text).slice(0, 2400)
    const last = next.thread[next.thread.length - 1]
    if (last?.kind === 'content' && data.text && plain(last.text) === plain(data.text)) {
      last.final = true
      last.status = next.status
    } else {
      add('done', data.text || data.error || (next.status === 'failed' ? '执行失败' : '任务完成'), {
        status: next.status,
        error: next.status === 'failed' ? String(data.error || '') : '',
      })
    }
    next.durationMs = Number(data.durationMs) || next.durationMs
  }

  if (action === 'tool' && data.tool && typeof data.tool === 'object') {
    const tool = data.tool as Record<string, unknown>
    const stepId = String(tool.id || '')
    if (stepId && !next.steps.some((step) => step.id === stepId)) {
      next.steps.push({
        id: stepId,
        name: String(data.name || tool.name || tool.toolId || '工具调用'),
        toolId: String(tool.toolId || ''),
        status: 'running',
        summary: '',
        durationMs: 0,
      })
      add('tool', data.name || tool.name || tool.toolId || '工具调用', { status: 'running', stepId })
      next.toolCount = Math.max(next.toolCount, next.steps.length)
    }
  }

  if (action === 'tool_result' && data.tool && typeof data.tool === 'object') {
    const tool = data.tool as Record<string, unknown>
    const stepId = String(tool.id || '')
    const step = next.steps.find((item) => item.id === stepId)
    if (step) {
      step.status = data.status === 'failed' ? 'error' : 'done'
      step.summary = toolSummary(data.summary)
      step.durationMs = Number(data.durationMs) || 0
    }
    const entry = next.thread.find((item) => item.kind === 'tool' && item.stepId === stepId)
    if (entry) {
      entry.status = data.status === 'failed' ? 'error' : 'done'
      entry.summary = toolSummary(data.summary)
      entry.durationMs = Number(data.durationMs) || 0
    }
  }

  if (existing && (existing.status === 'failed' || existing.status === 'cancelled') && action !== 'assign' && action !== 'done') {
    next.status = existing.status
  }
  return existing
    ? previous.map((run) => (run.childId === childId ? next : run))
    : [...previous, next]
}

/** 按 parentKey 做层序排序；父节点缺失时按根节点处理，避免子 Agent 被隐藏。 */
export function sortAgentRuns(runs: AgentRun[]): AgentRun[] {
  const ids = new Set(runs.map((run) => run.childId))
  const children = new Map<string, AgentRun[]>()
  const roots: AgentRun[] = []
  for (const run of runs) {
    if (run.parentKey && ids.has(run.parentKey) && run.parentKey !== run.childId) {
      const list = children.get(run.parentKey) || []
      list.push(run)
      children.set(run.parentKey, list)
    } else {
      roots.push(run)
    }
  }
  const ordered: AgentRun[] = []
  const visit = (run: AgentRun) => {
    ordered.push(run)
    for (const child of (children.get(run.childId) || []).sort((a, b) => a.index - b.index)) visit(child)
  }
  for (const root of roots.sort((a, b) => a.index - b.index)) visit(root)
  return ordered
}

export function teamSummary(runs: AgentRun[]) {
  if (runs.length === 0) return '等待派发'
  const active = runs.filter((run) => run.status === 'running').length
  const waiting = runs.filter((run) => run.status === 'waiting').length
  if (waiting > 0) return `${active} 工作中 · ${waiting} 待回答 · 共 ${runs.length}`
  if (active > 0) return `${active} 工作中 · 共 ${runs.length}`
  return `${runs.length} · 已全部完成`
}

export function agentStatusLabel(status: AgentRunStatus) {
  if (status === 'running') return '工作中'
  if (status === 'waiting') return '待回答'
  if (status === 'failed') return '失败'
  if (status === 'cancelled') return '已取消'
  return '已完成'
}

export function agentRoleLabel(role: string) {
  if (role === 'manager' || role === 'parent') return '主 Agent'
  if (role === 'reviewer') return '验收'
  if (role === 'researcher') return '检索'
  return '执行'
}
