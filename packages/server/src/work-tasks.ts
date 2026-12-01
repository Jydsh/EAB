/**
 * 工作任务（WorkTask）P0 存储与状态机。
 *
 * 这里只负责“任务是什么状态、跑到哪一步、产出了什么、验收有没有证据”；
 * 模型调用、SSE、暂停运行时分别在 chat.ts / work-task-runtime.ts / 前端处理。
 * 关键约束：任务完成只看服务端规则与证据，模型正文不能直接把任务改成 completed。
 */
import { createHash, randomUUID } from 'node:crypto'
import { EabError, EC } from '@eab/domain'
import { withTransaction, type Db } from '@eab/storage'

export type WorkTaskStatus =
  | 'draft'
  | 'planning'
  | 'waiting_plan_confirm'
  | 'running'
  | 'waiting_user'
  | 'waiting_approval'
  | 'paused'
  | 'partial'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type WorkTaskAcceptanceStatus = 'pending' | 'passed' | 'unmet'
export type WorkTaskRunStatus =
  | 'running'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'paused'
  | 'waiting_user'

export type WorkTaskEnvironment = 'cloud' | 'local' | 'none'
export type WorkTaskPermissionMode = 'smart' | 'always' | 'allow'

export interface WorkTask {
  readonly id: string
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string
  readonly projectId: string | null
  readonly deviceId: string | null
  readonly parentTaskId: string | null
  readonly taskSeq: number
  readonly sortOrder: number
  readonly priority: number
  readonly taskRole: string
  readonly dependsOn: ReadonlyArray<string>
  readonly title: string
  readonly goal: string
  readonly status: WorkTaskStatus
  readonly environment: WorkTaskEnvironment
  readonly permissionMode: WorkTaskPermissionMode
  readonly planId: string | null
  readonly activeRunId: string | null
  readonly activeChatRunId: string | null
  readonly acceptanceStatus: WorkTaskAcceptanceStatus
  readonly acceptance: ReadonlyArray<WorkTaskAcceptanceItem>
  readonly resultSummary: string
  readonly result: Record<string, unknown>
  readonly eventSeq: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly completedAt: number | null
}

export interface WorkTaskRun {
  readonly id: string
  readonly taskId: string
  readonly attempt: number
  readonly status: WorkTaskRunStatus
  readonly chatRunId: string | null
  readonly chatMessageId: string | null
  readonly modelId: string | null
  readonly startedAt: number
  readonly finishedAt: number | null
  readonly stopReason: string
  readonly budget: Record<string, unknown>
  readonly checkpoint: Record<string, unknown>
}

export interface WorkTaskEvent {
  readonly id: string
  readonly taskId: string
  readonly runId: string | null
  readonly seq: number
  readonly type: string
  readonly payload: Record<string, unknown>
  readonly createdAt: number
}

export interface WorkTaskArtifact {
  readonly id: string
  readonly taskId: string
  readonly stepSeq: number | null
  readonly kind: string
  readonly fileId: string | null
  readonly relPath: string
  readonly name: string
  readonly mime: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly preview: Record<string, unknown>
  readonly status: 'active' | 'superseded' | 'missing'
  readonly sourceTool: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** 从工具轨迹还原出的候选产物；登记前可能还会用 workspace_files 补全 path/mime/size。 */
interface ExtractedArtifact {
  kind: string
  fileId: string | null
  relPath: string
  name: string
  mime: string
  sizeBytes: number
  sha256: string
  preview: Record<string, unknown>
  sourceTool: string
  stepSeq: number | null
}

export interface WorkTaskAcceptanceItem {
  readonly key: string
  readonly label: string
  readonly status: 'passed' | 'unmet' | 'pending'
  readonly evidence: ReadonlyArray<string>
}

export interface WorkTaskPlanStep {
  readonly id: string
  readonly seq: number
  readonly title: string
  readonly detail: string
  readonly owner: string
  readonly status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  readonly phase: string
  readonly note: string
  readonly acceptance: string
  readonly artifactIds: ReadonlyArray<string>
  readonly updatedAt: number
}

export interface WorkTaskPlan {
  readonly id: string
  readonly planKey: string
  readonly title: string
  readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  readonly version: number
  readonly taskId: string | null
  readonly steps: ReadonlyArray<WorkTaskPlanStep>
}

export interface WorkTaskDetail {
  readonly task: WorkTask
  readonly plan: WorkTaskPlan | null
  readonly runs: ReadonlyArray<WorkTaskRun>
  readonly events: ReadonlyArray<WorkTaskEvent>
  readonly artifacts: ReadonlyArray<WorkTaskArtifact>
  readonly progress: { stepDone: number; stepTotal: number; artifactCount: number }
}

/**
 * 会话列表只需要任务的“身份 + 状态 + 进度”，不把计划、事件、产物整包塞进历史列表。
 * 这样最近列表和项目树可以只请求一个接口，任务详情再单独拉。
 */
export interface WorkTaskSessionSummary {
  readonly id: string
  readonly sessionId: string
  readonly title: string
  readonly status: WorkTaskStatus
  readonly acceptanceStatus: WorkTaskAcceptanceStatus
  readonly stepDone: number
  readonly stepTotal: number
  readonly artifactCount: number
  readonly taskCount: number
  readonly updatedAt: number
}


interface TaskRow {
  id: string
  company_id: string
  user_id: string
  session_id: string
  project_id: string | null
  device_id: string | null
  parent_task_id: string | null
  task_seq: number
  sort_order: number
  priority: number
  task_role: string
  depends_on_json: string
  title: string
  goal: string
  status: WorkTaskStatus
  environment: WorkTaskEnvironment
  permission_mode: WorkTaskPermissionMode
  plan_id: string | null
  active_run_id: string | null
  active_chat_run_id: string | null
  acceptance_status: WorkTaskAcceptanceStatus
  acceptance_json: string
  result_summary: string
  result_json: string
  event_seq: number
  created_at: number
  updated_at: number
  completed_at: number | null
}

interface RunRow {
  id: string
  task_id: string
  attempt: number
  status: WorkTaskRunStatus
  chat_run_id: string | null
  chat_message_id: string | null
  model_id: string | null
  started_at: number
  finished_at: number | null
  stop_reason: string
  budget_json: string
  checkpoint_json: string
}

interface EventRow {
  id: string
  task_id: string
  run_id: string | null
  seq: number
  type: string
  payload_json: string
  created_at: number
}

interface ArtifactRow {
  id: string
  task_id: string
  step_seq: number | null
  kind: string
  file_id: string | null
  rel_path: string
  name: string
  mime: string
  size_bytes: number
  sha256: string
  preview_json: string
  status: 'active' | 'superseded' | 'missing'
  source_tool: string
  created_at: number
  updated_at: number
}

interface PlanRow {
  id: string
  plan_key: string
  title: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  version: number
  task_id: string | null
}

interface PlanStepRow {
  id: string
  seq: number
  title: string
  detail: string
  owner: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  phase: string
  note: string
  acceptance: string
  artifact_ids_json: string
  updated_at: number
}

export interface AgentToolTraceLike {
  readonly id: string
  readonly name: string
  readonly toolId: string
  readonly args: Record<string, unknown>
  readonly status: 'running' | 'done' | 'error'
  readonly summary: string
}

const WRITE_TOOL_IDS = new Set([
  'workspace.write',
  'workspace.edit',
  'project.write',
  'project.edit',
  'office.replace',
  'office.rewrite',
  'office.insert',
  'office.format',
  'office.export',
])

/** 只有这些状态允许继续跑；completed/cancelled 再收到消息会重新开一轮，但不会伪造计划完成。 */
const TERMINAL_STATUSES = new Set<WorkTaskStatus>(['completed', 'failed', 'cancelled'])

/** 仍在占用执行电脑的状态；切换执行位置前要先暂停或停止。 */
export const WORK_TASK_BUSY_STATUSES = new Set<WorkTaskStatus>([
  'planning',
  'waiting_plan_confirm',
  'running',
  'waiting_user',
  'waiting_approval',
])

export function isWorkTaskBusyStatus(status: string | null | undefined): boolean {
  return WORK_TASK_BUSY_STATUSES.has(String(status ?? '') as WorkTaskStatus)
}

function text(value: unknown, max: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const value = JSON.parse(raw || 'null')
    return (value ?? fallback) as T
  } catch {
    return fallback
  }
}

function parseStringArray(raw: string): string[] {
  const value = parseJson<unknown>(raw, [])
  return Array.isArray(value) ? value.map((item) => String(item || '').trim()).filter(Boolean) : []
}

function taskFromRow(row: TaskRow): WorkTask {
  return {
    id: row.id,
    companyId: row.company_id,
    userId: row.user_id,
    sessionId: row.session_id,
    projectId: row.project_id,
    deviceId: row.device_id,
    parentTaskId: row.parent_task_id,
    taskSeq: Number(row.task_seq) || 0,
    sortOrder: Number(row.sort_order) || 0,
    priority: Number(row.priority) || 0,
    taskRole: row.task_role || 'work',
    dependsOn: parseStringArray(row.depends_on_json || '[]'),
    title: row.title,
    goal: row.goal,
    status: row.status,
    environment: row.environment,
    permissionMode: row.permission_mode,
    planId: row.plan_id,
    activeRunId: row.active_run_id,
    activeChatRunId: row.active_chat_run_id,
    acceptanceStatus: row.acceptance_status,
    acceptance: parseJson<WorkTaskAcceptanceItem[]>(row.acceptance_json, []),
    resultSummary: row.result_summary,
    result: parseJson<Record<string, unknown>>(row.result_json, {}),
    eventSeq: Number(row.event_seq) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  }
}

function runFromRow(row: RunRow): WorkTaskRun {
  return {
    id: row.id,
    taskId: row.task_id,
    attempt: row.attempt,
    status: row.status,
    chatRunId: row.chat_run_id,
    chatMessageId: row.chat_message_id,
    modelId: row.model_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    stopReason: row.stop_reason,
    budget: parseJson<Record<string, unknown>>(row.budget_json, {}),
    checkpoint: parseJson<Record<string, unknown>>(row.checkpoint_json, {}),
  }
}

function eventFromRow(row: EventRow): WorkTaskEvent {
  return {
    id: row.id,
    taskId: row.task_id,
    runId: row.run_id,
    seq: row.seq,
    type: row.type,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    createdAt: row.created_at,
  }
}

function artifactFromRow(row: ArtifactRow): WorkTaskArtifact {
  return {
    id: row.id,
    taskId: row.task_id,
    stepSeq: row.step_seq,
    kind: row.kind,
    fileId: row.file_id,
    relPath: row.rel_path,
    name: row.name,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes) || 0,
    sha256: row.sha256,
    preview: parseJson<Record<string, unknown>>(row.preview_json, {}),
    status: row.status,
    sourceTool: row.source_tool,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function planFromRows(plan: PlanRow, steps: PlanStepRow[]): WorkTaskPlan {
  return {
    id: plan.id,
    planKey: plan.plan_key,
    title: plan.title,
    status: plan.status,
    version: plan.version,
    taskId: plan.task_id,
    steps: steps.map((step) => ({
      id: step.id,
      seq: step.seq,
      title: step.title,
      detail: step.detail,
      owner: step.owner,
      status: step.status,
      phase: step.phase,
      note: step.note,
      acceptance: step.acceptance || '',
      artifactIds: parseStringArray(step.artifact_ids_json),
      updatedAt: step.updated_at,
    })),
  }
}

function readPlan(db: Db, planId: string | null): WorkTaskPlan | null {
  if (!planId) return null
  const row = db.prepare('SELECT * FROM agent_plans WHERE id = ?').get(planId) as unknown as PlanRow | undefined
  if (!row) return null
  const steps = db.prepare('SELECT * FROM agent_plan_steps WHERE plan_id = ? ORDER BY seq')
    .all(planId) as unknown as PlanStepRow[]
  return planFromRows(row, steps)
}

function readTaskRow(db: Db, companyId: string, userId: string, taskId: string): TaskRow {
  const row = db.prepare(
    `SELECT * FROM work_tasks
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
  ).get(taskId, companyId, userId) as unknown as TaskRow | undefined
  if (!row) throw new EabError(EC.NOT_FOUND, '工作任务不存在或不属于当前成员')
  return row
}

function insertEvent(
  db: Db,
  taskId: string,
  type: string,
  payload: Record<string, unknown>,
  runId: string | null,
  now: number,
): WorkTaskEvent {
  const row = db.prepare(
    'UPDATE work_tasks SET event_seq = event_seq + 1, updated_at = ? WHERE id = ? RETURNING event_seq',
  ).get(now, taskId) as unknown as { event_seq: number } | undefined
  const seq = Number(row?.event_seq) || 0
  const id = `wte_${randomUUID()}`
  db.prepare(
    `INSERT INTO work_task_events (id, task_id, run_id, seq, type, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, taskId, runId, seq, type, JSON.stringify(payload), now)
  return eventFromRow({
    id,
    task_id: taskId,
    run_id: runId,
    seq,
    type,
    payload_json: JSON.stringify(payload),
    created_at: now,
  })
}

function taskStatusLabel(status: WorkTaskStatus): string {
  const labels: Record<WorkTaskStatus, string> = {
    draft: '草稿',
    planning: '拆解计划',
    waiting_plan_confirm: '等确认计划',
    running: '执行中',
    waiting_user: '等你补充',
    waiting_approval: '等待审批',
    paused: '已暂停',
    partial: '部分完成',
    completed: '已完成',
    failed: '未完成',
    cancelled: '已取消',
  }
  return labels[status]
}

function activeStepSeq(plan: WorkTaskPlan | null): number | null {
  if (!plan) return null
  const running = plan.steps.find((step) => step.status === 'running')
  if (running) return running.seq
  const lastDone = [...plan.steps].reverse().find((step) => step.status === 'done' || step.status === 'skipped')
  return lastDone?.seq ?? null
}

function hasMissingApproval(db: Db, taskId: string): boolean {
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM approvals
      WHERE work_task_id = ? AND status IN ('pending', 'deferred')`,
  ).get(taskId) as unknown as { n: number } | undefined
  return Number(row?.n) > 0
}

function goalNeedsDeliverable(goal: string): boolean {
  return /生成|制作|产出|导出|交付|报告|文档|表格|PPT|演示|代码|文件|图表|方案|清单|整理成|写成|画|设计|实现|搭建|部署|测试/.test(goal)
}

/**
 * 规则验收：步骤状态 + 产物 + 验收标准证据 + 阻塞审批。
 * 这一步是“完成门禁”的唯一裁决点；模型说完成不算，必须在这里逐条过。
 */
export function evaluateWorkTaskAcceptance(input: {
  task: Pick<WorkTask, 'goal' | 'title'>
  plan: WorkTaskPlan | null
  artifacts: ReadonlyArray<WorkTaskArtifact>
  answerText?: string
  missingApproval?: boolean
}): { status: WorkTaskAcceptanceStatus; items: WorkTaskAcceptanceItem[] } {
  const items: WorkTaskAcceptanceItem[] = []
  const plan = input.plan
  if (!plan || plan.steps.length === 0) {
    const hasAnswer = Boolean(String(input.answerText || '').trim())
    items.push({
      key: 'answer',
      label: '给出可用结果',
      status: hasAnswer ? 'passed' : 'pending',
      evidence: hasAnswer ? ['已生成最终答复'] : [],
    })
  } else {
    for (const step of plan.steps) {
      const label = step.acceptance || `完成「${step.title}」`
      if (step.status === 'failed') {
        items.push({
          key: `step-${step.seq}`,
          label,
          status: 'unmet',
          evidence: [step.note || '步骤失败'],
        })
        continue
      }
      if (step.status === 'pending' || step.status === 'running') {
        items.push({
          key: `step-${step.seq}`,
          label,
          status: 'pending',
          evidence: [step.note || '步骤尚未完成'],
        })
        continue
      }
      const evidence: string[] = []
      if (step.note) evidence.push(step.note)
      const stepArtifacts = input.artifacts.filter((artifact) => artifact.stepSeq === step.seq)
      if (stepArtifacts.length > 0) {
        evidence.push(`产物：${stepArtifacts.map((artifact) => artifact.name).join('、')}`)
      }
      if (step.status === 'skipped' && !step.note) evidence.push('按计划跳过该步骤')
      if (evidence.length === 0) evidence.push(`步骤状态：${step.status}`)
      items.push({
        key: `step-${step.seq}`,
        label,
        status: 'passed',
        evidence,
      })
    }
  }
  if (goalNeedsDeliverable(`${input.task.title}\n${input.task.goal}`)) {
    items.push({
      key: 'artifact',
      label: '至少一个可打开产物',
      status: input.artifacts.length > 0 ? 'passed' : 'unmet',
      evidence: input.artifacts.length > 0
        ? input.artifacts.map((artifact) => artifact.name)
        : ['还没有登记任何可打开产物'],
    })
  }
  if (input.missingApproval) {
    items.push({
      key: 'approval',
      label: '没有阻塞审批',
      status: 'unmet',
      evidence: ['还有待处理审批，任务不能标记完成'],
    })
  }
  const status = items.every((item) => item.status === 'passed')
    ? 'passed'
    : 'unmet'
  return { status, items }
}

/** 所有步骤完成（done / skipped），且没有失败步骤。 */
function planAllSettled(plan: WorkTaskPlan | null): boolean {
  return Boolean(plan && plan.steps.length > 0 && plan.steps.every(
    (step) => step.status === 'done' || step.status === 'skipped',
  ))
}

function planHasFailure(plan: WorkTaskPlan | null): boolean {
  return Boolean(plan?.steps.some((step) => step.status === 'failed'))
}

function nextAttempt(db: Db, taskId: string): number {
  const row = db.prepare('SELECT MAX(attempt) AS n FROM work_task_runs WHERE task_id = ?')
    .get(taskId) as unknown as { n: number | null } | undefined
  return (Number(row?.n) || 0) + 1
}

export interface CreateWorkTaskInput {
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string
  readonly title: string
  readonly goal: string
  readonly environment: WorkTaskEnvironment
  readonly permissionMode: WorkTaskPermissionMode
  readonly projectId?: string | null
  readonly deviceId?: string | null
  readonly parentTaskId?: string | null
  readonly dependsOn?: ReadonlyArray<string>
  readonly priority?: number
  readonly sortOrder?: number
  readonly taskRole?: string
  /** 显式新建任务时默认切为当前任务；ensure 创建首条任务时也切为当前任务。 */
  readonly activate?: boolean
}

function nextTaskSeq(db: Db, companyId: string, userId: string, sessionId: string): number {
  const row = db.prepare(
    `SELECT MAX(task_seq) AS n FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ?`,
  ).get(companyId, userId, sessionId) as unknown as { n: number | null } | undefined
  return (Number(row?.n) || 0) + 1
}

/** 未显式传项目时，从会话的本地项目空间推导，避免新任务再次写成 project_id = null。 */
function sessionProjectId(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
): string | null {
  const row = db.prepare(
    `SELECT space_kind, space_id FROM chat_sessions
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
  ).get(sessionId, companyId, userId) as
    { space_kind: string | null; space_id: string | null } | undefined
  return row?.space_kind === 'local' && row.space_id ? row.space_id : null
}

function setSessionActiveTask(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
  taskId: string | null,
  now = Date.now(),
): void {
  db.prepare(
    `UPDATE chat_sessions SET active_task_id = ?, updated_at = ?
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
  ).run(taskId, now, sessionId, companyId, userId)
}

/**
 * 一个会话可以有多个任务；当前任务只是“默认接收下一条消息”的那一个。
 * 只有显式新建 / 首次 ensure 才切当前，普通旧消息重试不会把用户正在看的任务切走。
 */
export function createWorkTask(db: Db, input: CreateWorkTaskInput): WorkTask {
  const now = Date.now()
  const id = `wt_${randomUUID()}`
  const activate = input.activate !== false
  return withTransaction(db, () => {
    const seq = nextTaskSeq(db, input.companyId, input.userId, input.sessionId)
    const projectId = input.projectId === undefined
      ? sessionProjectId(db, input.companyId, input.userId, input.sessionId)
      : input.projectId
    const dependsOn = [...new Set((input.dependsOn || []).map((item) => text(item, 120)).filter(Boolean))].slice(0, 50)
    db.prepare(
      `INSERT INTO work_tasks
        (id, company_id, user_id, session_id, project_id, device_id, parent_task_id,
         task_seq, sort_order, priority, task_role, depends_on_json,
         title, goal, status, environment, permission_mode, acceptance_status,
         acceptance_json, result_summary, result_json, event_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planning', ?, ?, 'pending', '[]', '', '{}', 0, ?, ?)`,
    ).run(
      id,
      input.companyId,
      input.userId,
      input.sessionId,
      projectId,
      input.deviceId ?? null,
      input.parentTaskId ?? null,
      seq,
      Number.isFinite(Number(input.sortOrder)) ? Number(input.sortOrder) : seq,
      Number.isFinite(Number(input.priority)) ? Number(input.priority) : 0,
      text(input.taskRole, 32) || 'work',
      JSON.stringify(dependsOn),
      text(input.title, 120) || '新工作任务',
      text(input.goal, 2_000),
      input.environment,
      input.permissionMode,
      now,
      now,
    )
    insertEvent(db, id, 'task.created', {
      title: text(input.title, 120) || '新工作任务',
      environment: input.environment,
      permissionMode: input.permissionMode,
      parentTaskId: input.parentTaskId ?? null,
      dependsOn,
      taskSeq: seq,
    }, null, now)
    if (activate) setSessionActiveTask(db, input.companyId, input.userId, input.sessionId, id, now)
    return taskFromRow(readTaskRow(db, input.companyId, input.userId, id))
  })
}

/** 首条任务消息落库后创建任务；同一会话重复调用返回当前任务。 */
export function ensureWorkTask(db: Db, input: CreateWorkTaskInput): WorkTask {
  const active = getActiveWorkTaskBySession(db, input.companyId, input.userId, input.sessionId)
  if (active && !TERMINAL_STATUSES.has(active.status)) {
    if (!active.goal && input.goal) {
      // 「+ 新任务」先建空目标任务，用户下一条消息才真正定义它：补目标，顺手把占位标题换成首行需求。
      const nextTitle = (!active.title || active.title === '新工作任务')
        ? text(input.title, 120) || active.title
        : active.title
      db.prepare('UPDATE work_tasks SET goal = ?, title = ?, updated_at = ? WHERE id = ?')
        .run(text(input.goal, 2_000), nextTitle, Date.now(), active.id)
      return taskFromRow(readTaskRow(db, input.companyId, input.userId, active.id))
    }
    return active
  }
  // 已完成 / 失败 / 取消的任务不承接新需求；下一次任务消息新建任务。
  // 旧库可能没有 active_task_id 或任务是手工创建的：取最近一个未结束任务承接当前消息。
  const latest = db.prepare(
    `SELECT * FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
        AND status NOT IN ('completed', 'failed', 'cancelled')
      ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
  ).get(input.companyId, input.userId, input.sessionId) as unknown as TaskRow | undefined
  if (latest) {
    setSessionActiveTask(db, input.companyId, input.userId, input.sessionId, latest.id)
    return taskFromRow(latest)
  }
  return createWorkTask(db, { ...input, activate: true })
}

/**
 * 切换执行位置时只改仍在运行中的当前任务；已完成任务保留原环境作为历史。
 * 返回被更新的任务，没有可更新任务时返回 null。
 */
export function updateActiveWorkTaskRuntime(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
  input: {
    environment: WorkTaskEnvironment
    deviceId?: string | null
    projectId?: string | null
  },
): WorkTask | null {
  const active = getActiveWorkTaskBySession(db, companyId, userId, sessionId)
  if (!active || TERMINAL_STATUSES.has(active.status)) return null
  const now = Date.now()
  withTransaction(db, () => {
    db.prepare(
      `UPDATE work_tasks
          SET environment = ?, device_id = ?, project_id = ?, updated_at = ?
        WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    ).run(
      input.environment,
      input.deviceId ?? null,
      input.projectId ?? null,
      now,
      active.id,
      companyId,
      userId,
    )
    insertEvent(db, active.id, 'task.runtime', {
      environment: input.environment,
      deviceId: input.deviceId ?? null,
      projectId: input.projectId ?? null,
    }, null, now)
  })
  return taskFromRow(readTaskRow(db, companyId, userId, active.id))
}

export function getWorkTask(
  db: Db,
  companyId: string,
  userId: string,
  taskId: string,
): WorkTask {
  return taskFromRow(readTaskRow(db, companyId, userId, taskId))
}

export function getActiveWorkTaskBySession(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
): WorkTask | null {
  const session = db.prepare(
    `SELECT active_task_id FROM chat_sessions
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
  ).get(sessionId, companyId, userId) as { active_task_id: string | null } | undefined
  if (session?.active_task_id) {
    const active = db.prepare(
      `SELECT * FROM work_tasks
        WHERE id = ? AND company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL`,
    ).get(session.active_task_id, companyId, userId, sessionId) as unknown as TaskRow | undefined
    if (active) return taskFromRow(active)
  }
  const row = db.prepare(
    `SELECT * FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
  ).get(companyId, userId, sessionId) as unknown as TaskRow | undefined
  return row ? taskFromRow(row) : null
}

/** 兼容旧调用：按会话取当前任务，不再假设一个会话只有一个任务。 */
export function getWorkTaskBySession(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
): WorkTask | null {
  return getActiveWorkTaskBySession(db, companyId, userId, sessionId)
}

/** 切换会话当前任务；只改 active_task_id，不触碰任务状态和运行。 */
export function activateWorkTask(
  db: Db,
  companyId: string,
  userId: string,
  taskId: string,
): WorkTask {
  const task = getWorkTask(db, companyId, userId, taskId)
  setSessionActiveTask(db, companyId, userId, task.sessionId, taskId)
  return task
}

export type WorkTaskListItem = WorkTask & {
  stepDone: number
  stepTotal: number
  artifactCount: number
  sessionTitle?: string
}

/** 会话内任务清单。按 sort_order / task_seq 排，保证同一项目的任务顺序稳定。 */
export function listWorkTasksBySession(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
  options: { limit?: number; offset?: number; query?: string } = {},
): WorkTaskListItem[] {
  const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500)
  const offset = Math.max(Number(options.offset) || 0, 0)
  const queryText = String(options.query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = db.prepare(
    `SELECT t.*,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id), 0) AS step_total,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id AND s.status IN ('done','skipped')), 0) AS step_done,
       COALESCE((SELECT COUNT(*) FROM work_task_artifacts a WHERE a.task_id = t.id AND a.status = 'active'), 0) AS artifact_count
     FROM work_tasks t
     WHERE t.company_id = ? AND t.user_id = ? AND t.session_id = ? AND t.deleted_at IS NULL
       ${search}
     ORDER BY t.sort_order ASC, t.task_seq ASC, t.created_at ASC
     LIMIT ? OFFSET ?`,
  ).all(
    ...([companyId, userId, sessionId, ...searchParams, limit, offset] as Array<string | number>),
  ) as unknown as Array<TaskRow & {
    step_total: number
    step_done: number
    artifact_count: number
  }>
  return rows.map((row) => ({
    ...taskFromRow(row),
    stepDone: Number(row.step_done) || 0,
    stepTotal: Number(row.step_total) || 0,
    artifactCount: Number(row.artifact_count) || 0,
  }))
}

/** 会话任务按状态计数；任务板用它显示全量分组数，而不是只统计当前页。 */
export function getWorkTaskSessionStats(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
  query = '',
): { total: number; counts: Record<string, number> } {
  const queryText = String(query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = db.prepare(
    `SELECT t.status, COUNT(*) AS n
       FROM work_tasks t
      WHERE t.company_id = ? AND t.user_id = ? AND t.session_id = ? AND t.deleted_at IS NULL
        ${search}
      GROUP BY t.status`,
  ).all(
    ...([companyId, userId, sessionId, ...searchParams] as Array<string | number>),
  ) as Array<{ status: string | null; n: number }>
  const counts: Record<string, number> = {}
  let total = 0
  for (const row of rows) {
    const count = Number(row.n) || 0
    total += count
    if (row.status) counts[String(row.status)] = count
  }
  return { total, counts }
}

/** 项目内任务清单：跨该项目的所有会话汇总，按最近活动排序。 */
export function listWorkTasksByProject(
  db: Db,
  companyId: string,
  userId: string,
  projectId: string,
  options: { limit?: number; offset?: number; query?: string } = {},
): WorkTaskListItem[] {
  const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500)
  const offset = Math.max(Number(options.offset) || 0, 0)
  const queryText = String(options.query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = db.prepare(
    `SELECT t.*, s.title AS session_title,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps p WHERE p.plan_id = t.plan_id), 0) AS step_total,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps p WHERE p.plan_id = t.plan_id AND p.status IN ('done','skipped')), 0) AS step_done,
       COALESCE((SELECT COUNT(*) FROM work_task_artifacts a WHERE a.task_id = t.id AND a.status = 'active'), 0) AS artifact_count
     FROM work_tasks t
     LEFT JOIN chat_sessions s ON s.id = t.session_id
     WHERE t.company_id = ? AND t.user_id = ?
       AND (t.project_id = ? OR (t.project_id IS NULL AND s.space_kind = 'local' AND s.space_id = ?))
       AND t.deleted_at IS NULL
       ${search}
     ORDER BY t.updated_at DESC, t.created_at DESC
     LIMIT ? OFFSET ?`,
  ).all(
    ...([companyId, userId, projectId, projectId, ...searchParams, limit, offset] as Array<string | number>),
  ) as unknown as Array<TaskRow & {
    session_title: string | null
    step_total: number
    step_done: number
    artifact_count: number
  }>
  return rows.map((row) => ({
    ...taskFromRow(row),
    stepDone: Number(row.step_done) || 0,
    stepTotal: Number(row.step_total) || 0,
    artifactCount: Number(row.artifact_count) || 0,
    sessionTitle: row.session_title || '',
  }))
}

/** 项目任务按状态计数，用于项目任务板的全量分组头。 */
export function getWorkTaskProjectStats(
  db: Db,
  companyId: string,
  userId: string,
  projectId: string,
  query = '',
): { total: number; counts: Record<string, number> } {
  const queryText = String(query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = db.prepare(
    `SELECT t.status, COUNT(*) AS n
       FROM work_tasks t
       LEFT JOIN chat_sessions s ON s.id = t.session_id
      WHERE t.company_id = ? AND t.user_id = ?
        AND (t.project_id = ? OR (t.project_id IS NULL AND s.space_kind = 'local' AND s.space_id = ?))
        AND t.deleted_at IS NULL
        ${search}
      GROUP BY t.status`,
  ).all(
    ...([companyId, userId, projectId, projectId, ...searchParams] as Array<string | number>),
  ) as Array<{ status: string | null; n: number }>
  const counts: Record<string, number> = {}
  let total = 0
  for (const row of rows) {
    const count = Number(row.n) || 0
    total += count
    if (row.status) counts[String(row.status)] = count
  }
  return { total, counts }
}

export function listWorkTasks(
  db: Db,
  companyId: string,
  userId: string,
  options: { status?: string | null; limit?: number } = {},
): Array<WorkTask & { stepDone: number; stepTotal: number; artifactCount: number }> {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200)
  const filter = options.status && options.status !== 'all'
    ? 'AND t.status = ?'
    : ''
  const rows = db.prepare(
    `SELECT t.*,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id), 0) AS step_total,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id AND s.status IN ('done','skipped')), 0) AS step_done,
       COALESCE((SELECT COUNT(*) FROM work_task_artifacts a WHERE a.task_id = t.id), 0) AS artifact_count
     FROM work_tasks t
     WHERE t.company_id = ? AND t.user_id = ? AND t.deleted_at IS NULL ${filter}
     ORDER BY t.updated_at DESC
     LIMIT ?`,
  ).all(
    ...(filter
      ? [companyId, userId, String(options.status), limit]
      : [companyId, userId, limit]),
  ) as unknown as Array<TaskRow & {
    step_total: number
    step_done: number
    artifact_count: number
  }>
  return rows.map((row) => ({
    ...taskFromRow(row),
    stepDone: Number(row.step_done) || 0,
    stepTotal: Number(row.step_total) || 0,
    artifactCount: Number(row.artifact_count) || 0,
  }))
}

/**
 * 会话列表的任务摘要。按 session_id 一次批量查询，避免历史列表按行 N+1。
 * 不返回 deleted_at 非空的任务：删除任务后它不应再出现在任何历史里。
 */
export function getWorkTaskSessionSummaries(
  db: Db,
  companyId: string,
  userId: string,
  sessionIds: ReadonlyArray<string>,
): Map<string, WorkTaskSessionSummary> {
  const ids = [...new Set(sessionIds.map((id) => String(id || '')).filter(Boolean))]
  const result = new Map<string, WorkTaskSessionSummary>()
  if (ids.length === 0) return result
  const placeholders = ids.map(() => '?').join(', ')
  const rows = db.prepare(
    `WITH ranked AS (
       SELECT t.id, t.session_id, t.title, t.status, t.acceptance_status, t.updated_at,
         COUNT(*) OVER (PARTITION BY t.session_id) AS task_count,
         ROW_NUMBER() OVER (
           PARTITION BY t.session_id
           ORDER BY
             CASE WHEN t.id = (
               SELECT cs.active_task_id FROM chat_sessions cs
                WHERE cs.id = t.session_id AND cs.company_id = t.company_id AND cs.user_id = t.user_id
             ) THEN 0 ELSE 1 END,
             t.updated_at DESC,
             t.created_at DESC
         ) AS rn,
         COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id), 0) AS step_total,
         COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id AND s.status IN ('done','skipped')), 0) AS step_done,
         COALESCE((SELECT COUNT(*) FROM work_task_artifacts a WHERE a.task_id = t.id AND a.status = 'active'), 0) AS artifact_count
       FROM work_tasks t
       WHERE t.company_id = ? AND t.user_id = ? AND t.deleted_at IS NULL
         AND t.session_id IN (${placeholders})
     )
     SELECT * FROM ranked WHERE rn = 1`,
  ).all(companyId, userId, ...ids) as unknown as Array<{
    id: string
    session_id: string
    title: string
    status: WorkTaskStatus
    acceptance_status: WorkTaskAcceptanceStatus
    updated_at: number
    task_count: number
    step_total: number
    step_done: number
    artifact_count: number
  }>
  for (const row of rows) {
    result.set(String(row.session_id), {
      id: row.id,
      sessionId: row.session_id,
      title: row.title,
      status: row.status,
      acceptanceStatus: row.acceptance_status,
      stepDone: Number(row.step_done) || 0,
      stepTotal: Number(row.step_total) || 0,
      artifactCount: Number(row.artifact_count) || 0,
      taskCount: Number(row.task_count) || 1,
      updatedAt: Number(row.updated_at) || 0,
    })
  }
  return result
}


export function getWorkTaskDetail(
  db: Db,
  companyId: string,
  userId: string,
  taskId: string,
  options: { eventsLimit?: number; runsLimit?: number } = {},
): WorkTaskDetail {
  const task = getWorkTask(db, companyId, userId, taskId)
  const plan = readPlan(db, task.planId)
  const runs = db.prepare(
    `SELECT * FROM work_task_runs WHERE task_id = ? ORDER BY attempt DESC LIMIT ?`,
  ).all(taskId, Math.min(Math.max(Number(options.runsLimit) || 20, 1), 100))
    .map((row) => runFromRow(row as unknown as RunRow))
  const events = db.prepare(
    `SELECT * FROM work_task_events WHERE task_id = ? ORDER BY seq DESC LIMIT ?`,
  ).all(taskId, Math.min(Math.max(Number(options.eventsLimit) || 60, 1), 300))
    .map((row) => eventFromRow(row as unknown as EventRow))
    .reverse()
  const artifacts = db.prepare(
    `SELECT * FROM work_task_artifacts WHERE task_id = ? AND status <> 'missing' ORDER BY created_at DESC`,
  ).all(taskId).map((row) => artifactFromRow(row as unknown as ArtifactRow))
  const stepDone = plan?.steps.filter((step) => step.status === 'done' || step.status === 'skipped').length ?? 0
  return {
    task,
    plan,
    runs,
    events,
    artifacts,
    progress: {
      stepDone,
      stepTotal: plan?.steps.length ?? 0,
      artifactCount: artifacts.length,
    },
  }
}

export function appendWorkTaskEvent(
  db: Db,
  taskId: string,
  type: string,
  payload: Record<string, unknown> = {},
  runId: string | null = null,
): WorkTaskEvent {
  const now = Date.now()
  return withTransaction(db, () => insertEvent(db, taskId, type, payload, runId, now))
}

/** 状态切换只走这里；每次切换都留一条事件，前端不靠猜测推导状态。 */
export function setWorkTaskStatus(
  db: Db,
  taskId: string,
  next: WorkTaskStatus,
  options: { reason?: string; runId?: string | null; patch?: Record<string, unknown> } = {},
): WorkTask {
  const now = Date.now()
  return withTransaction(db, () => {
    const current = db.prepare('SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL')
      .get(taskId) as unknown as TaskRow | undefined
    if (!current) throw new EabError(EC.NOT_FOUND, '工作任务不存在')
    const from = current.status
    const fields = options.patch ?? {}
    const sets = ['status = ?', 'updated_at = ?']
    const values: unknown[] = [next, now]
    for (const [key, value] of Object.entries(fields)) {
      sets.push(`${key} = ?`)
      values.push(value)
    }
    if (next === 'completed') {
      sets.push('completed_at = ?')
      values.push(now)
    }
    values.push(taskId)
    db.prepare(`UPDATE work_tasks SET ${sets.join(', ')} WHERE id = ?`)
      .run(...(values as Array<string | number | null | Uint8Array>))
    if (from !== next) {
      insertEvent(db, taskId, 'task.status.changed', {
        from,
        to: next,
        fromLabel: taskStatusLabel(from),
        toLabel: taskStatusLabel(next),
        reason: text(options.reason, 300),
      }, options.runId ?? null, now)
    }
    return taskFromRow(readTaskRow(db, current.company_id, current.user_id, taskId))
  })
}

export function beginWorkTaskRun(
  db: Db,
  taskId: string,
  input: {
    chatRunId?: string | null
    chatMessageId?: string | null
    modelId?: string | null
    budget?: Record<string, unknown>
  } = {},
): { task: WorkTask; run: WorkTaskRun } {
  const now = Date.now()
  return withTransaction(db, () => {
    const task = taskFromRow(
      db.prepare('SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL')
        .get(taskId) as unknown as TaskRow,
    )
    const attempt = nextAttempt(db, taskId)
    const runId = `wtr_${randomUUID()}`
    db.prepare(
      `INSERT INTO work_task_runs
        (id, task_id, attempt, status, chat_run_id, chat_message_id, model_id,
         started_at, finished_at, stop_reason, budget_json, checkpoint_json, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?, ?, NULL, '', ?, '{}', ?, ?)`,
    ).run(
      runId,
      taskId,
      attempt,
      input.chatRunId ?? null,
      input.chatMessageId ?? null,
      input.modelId ?? null,
      now,
      JSON.stringify(input.budget ?? {}),
      now,
      now,
    )
    const reopen = task.status === 'completed' || task.status === 'partial'
    db.prepare(
      `UPDATE work_tasks
          SET status = 'running', active_run_id = ?, active_chat_run_id = ?,
              acceptance_status = ?, updated_at = ?, completed_at = ?
        WHERE id = ?`,
    ).run(
      runId,
      input.chatRunId ?? null,
      task.acceptanceStatus === 'passed' && !reopen ? 'passed' : 'pending',
      now,
      reopen ? null : task.completedAt,
      taskId,
    )
    if (task.status !== 'running') {
      insertEvent(db, taskId, 'task.status.changed', {
        from: task.status,
        to: 'running',
        fromLabel: taskStatusLabel(task.status),
        toLabel: taskStatusLabel('running'),
        reason: attempt > 1 ? `第 ${attempt} 次执行` : '开始执行',
      }, runId, now)
    }
    insertEvent(db, taskId, 'task.run.started', {
      attempt,
      modelId: input.modelId ?? null,
      chatRunId: input.chatRunId ?? null,
    }, runId, now)
    const run = runFromRow(db.prepare('SELECT * FROM work_task_runs WHERE id = ?')
      .get(runId) as unknown as RunRow)
    return {
      task: taskFromRow(readTaskRow(db, task.companyId, task.userId, taskId)),
      run,
    }
  })
}

/**
 * 工具事件只记“发生了什么”，不复制工具完整结果。
 * 前端事件流据此显示“读文件 / 写文件 / 跑测试 / 派子 Agent / 等审批”。
 */
export function recordWorkTaskTool(
  db: Db,
  taskId: string,
  runId: string | null,
  event: { toolId: string; name: string; status: 'done' | 'error' | 'running'; summary: string },
): void {
  // 任务可能已经被删除；正在收尾的回合仍会送 tool_result，这里必须静默丢弃。
  if (!db.prepare('SELECT id FROM work_tasks WHERE id = ? AND deleted_at IS NULL').get(taskId)) return
  appendWorkTaskEvent(db, taskId, 'task.tool', {
    toolId: text(event.toolId, 80),
    name: text(event.name, 80),
    status: event.status,
    summary: text(event.summary, 500),
  }, runId)
}

/**
 * 计划快照兜底：任务事件可能先到，而 agent_plans 还没被 plan.write 落库。
 * 用 INSERT OR IGNORE 保留真实计划；只在缺失时补一份同 id 的快照。
 */
function ensurePlanPersisted(
  db: Db,
  task: Pick<WorkTask, 'id' | 'companyId' | 'userId' | 'sessionId'>,
  plan: WorkTaskPlan,
  now: number,
): void {
  const exists = db.prepare('SELECT id FROM agent_plans WHERE id = ?').get(plan.id)
  if (!exists) {
    db.prepare(
      `INSERT OR IGNORE INTO agent_plans
        (id, plan_key, company_id, user_id, session_id, trace_id, title, status,
         version, supersedes_id, task_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      plan.id,
      plan.planKey || plan.id,
      task.companyId,
      task.userId,
      task.sessionId,
      plan.title || '任务计划',
      plan.status,
      plan.version,
      task.id,
      now,
      now,
    )
  }
  const insertStep = db.prepare(
    `INSERT OR IGNORE INTO agent_plan_steps
      (id, plan_id, seq, title, detail, owner, status, phase, note,
       acceptance, artifact_ids_json, run_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  )
  for (const step of plan.steps) {
    insertStep.run(
      step.id,
      plan.id,
      step.seq,
      step.title,
      step.detail,
      step.owner,
      step.status,
      step.phase,
      step.note,
      step.acceptance,
      JSON.stringify(step.artifactIds ?? []),
      step.updatedAt || now,
    )
  }
}

/**
 * 计划同步：任务只保留最新版本；每次步骤状态变化都留事件。
 * 计划对象已经在 agent_plan_steps 里，任务层不复制步骤，避免双写漂移。
 */
export function syncWorkTaskPlan(
  db: Db,
  taskId: string,
  plan: WorkTaskPlan | { id: string; planKey: string; title: string; status: string; version: number; steps: ReadonlyArray<WorkTaskPlanStep> },
  runId: string | null = null,
): WorkTask {
  const now = Date.now()
  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL')
      .get(taskId) as unknown as TaskRow | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '工作任务已删除，忽略计划同步')
    const task = taskFromRow(row)
    const previous = readPlan(db, task.planId)
    const nextPlan: WorkTaskPlan = {
      id: plan.id,
      planKey: plan.planKey,
      title: plan.title,
      status: plan.status as WorkTaskPlan['status'],
      version: plan.version,
      taskId,
      steps: plan.steps.map((step) => ({
        id: step.id,
        seq: step.seq,
        title: step.title,
        detail: step.detail,
        owner: step.owner,
        status: step.status,
        phase: step.phase,
        note: step.note,
        acceptance: step.acceptance || '',
        artifactIds: step.artifactIds ?? [],
        updatedAt: step.updatedAt,
      })),
    }
    // 计划可能由旧版本写入时没有 task_id；任务成为权威归属后补上。
    // 事件流可能先于计划落库到达（例如模型刚发 plan 事件），这里按快照补一条，
    // 后续 UPDATE 不会覆盖已经存在的真实计划。
    ensurePlanPersisted(db, task, nextPlan, now)
    db.prepare('UPDATE agent_plans SET task_id = ?, updated_at = ? WHERE id = ? AND (task_id IS NULL OR task_id = ?)')
      .run(taskId, now, plan.id, taskId)
    const acceptance: WorkTaskAcceptanceItem[] = nextPlan.steps.map((step) => ({
      key: `step-${step.seq}`,
      label: step.acceptance || `完成「${step.title}」`,
      status: step.status === 'failed'
        ? 'unmet'
        : step.status === 'pending' || step.status === 'running'
          ? 'pending'
          : 'passed',
      evidence: [step.note || (step.status === 'done' ? '步骤已标记完成' : '')].filter(Boolean),
    }))
    db.prepare(
      `UPDATE work_tasks
          SET plan_id = ?, acceptance_json = ?, status = CASE
            WHEN status IN ('draft','planning') THEN 'running'
            ELSE status END,
              updated_at = ?
        WHERE id = ?`,
    ).run(plan.id, JSON.stringify(acceptance), now, taskId)
    if (task.planId !== plan.id) {
      insertEvent(db, taskId, 'task.plan.updated', {
        planId: plan.id,
        planKey: plan.planKey,
        title: plan.title,
        version: plan.version,
        stepCount: nextPlan.steps.length,
        created: !previous,
      }, runId, now)
    }
    for (const step of nextPlan.steps) {
      const old = previous?.steps.find((item) => item.seq === step.seq)
      if (!old || old.status !== step.status || old.note !== step.note) {
        insertEvent(db, taskId, 'task.step.changed', {
          planId: plan.id,
          seq: step.seq,
          title: step.title,
          status: step.status,
          note: step.note,
          acceptance: step.acceptance,
          previousStatus: old?.status ?? null,
        }, runId, now)
      }
    }
    return taskFromRow(readTaskRow(db, task.companyId, task.userId, taskId))
  })
}

/** 从模型工具轨迹里推断产物；没有显式 artifact 事件时，这是主 Agent 唯一可靠的交付来源。 */
export function extractTaskArtifactsFromToolCalls(input: {
  companyId: string
  userId: string
  environment: WorkTaskEnvironment
  toolCalls: ReadonlyArray<AgentToolTraceLike>
  defaultStepSeq: number | null
}): ExtractedArtifact[] {
  const tasks: ExtractedArtifact[] = []
  for (const call of input.toolCalls) {
    if (call.status !== 'done') continue
    if (!WRITE_TOOL_IDS.has(call.toolId)) continue
    const fileId = text(call.args.fileId, 120)
    const relPath = text(
      call.args.path ?? call.args.relPath ?? call.args.outputPath ?? '',
      500,
    )
    const name = text(call.args.name, 200)
      || (relPath ? relPath.split(/[\\/]/).pop() || relPath : fileId ? '已生成文件' : '')
    if (!fileId && !relPath) continue
    tasks.push({
      kind: call.toolId.startsWith('project.') ? 'local_file' : 'file',
      fileId: fileId || null,
      relPath,
      name: name || '已生成文件',
      mime: '',
      sizeBytes: 0,
      sha256: '',
      preview: { summary: text(call.summary, 500) },
      sourceTool: call.toolId,
      stepSeq: input.defaultStepSeq,
    })
  }
  return tasks
}

/** 补云端文件元数据；查不到就保留工具参数里的引用，不阻断交付。 */
function enrichArtifactFromWorkspace(
  db: Db,
  companyId: string,
  userId: string,
  artifact: ExtractedArtifact,
): ExtractedArtifact {
  const row = artifact.fileId
    ? db.prepare(
        `SELECT id, name, rel_path, mime, size, updated_at FROM workspace_files
          WHERE company_id = ? AND owner_user_id = ? AND id = ? AND deleted_at IS NULL`,
      ).get(companyId, userId, artifact.fileId) as unknown as
        | { id: string; name: string; rel_path: string; mime: string | null; size: number; updated_at: number }
        | undefined
    : artifact.relPath
      ? db.prepare(
          `SELECT id, name, rel_path, mime, size, updated_at FROM workspace_files
            WHERE company_id = ? AND owner_user_id = ? AND scope_type = 'user' AND scope_id = ?
              AND rel_path = ? AND deleted_at IS NULL`,
        ).get(companyId, userId, userId, artifact.relPath) as unknown as
          | { id: string; name: string; rel_path: string; mime: string | null; size: number; updated_at: number }
          | undefined
      : undefined
  if (!row) return artifact
  return {
    ...artifact,
    fileId: row.id,
    relPath: row.rel_path,
    name: row.name || artifact.name,
    mime: row.mime || artifact.mime,
    sizeBytes: Number(row.size) || artifact.sizeBytes,
  }
}

export function upsertWorkTaskArtifact(
  db: Db,
  taskId: string,
  artifact: {
    kind: string
    fileId: string | null
    relPath: string
    name: string
    mime: string
    sizeBytes: number
    sha256: string
    preview: Record<string, unknown>
    sourceTool: string
    stepSeq: number | null
  },
): WorkTaskArtifact {
  const now = Date.now()
  return withTransaction(db, () => {
    const existing = db.prepare(
      `SELECT * FROM work_task_artifacts
        WHERE task_id = ? AND kind = ? AND COALESCE(file_id, '') = ? AND rel_path = ?`,
    ).get(taskId, artifact.kind, artifact.fileId ?? '', artifact.relPath) as unknown as ArtifactRow | undefined
    const id = existing?.id ?? `wta_${randomUUID()}`
    const previewJson = JSON.stringify(artifact.preview ?? {})
    if (existing) {
      db.prepare(
        `UPDATE work_task_artifacts
            SET step_seq = COALESCE(?, step_seq), name = ?, mime = ?, size_bytes = ?,
                sha256 = ?, preview_json = ?, source_tool = ?, status = 'active', updated_at = ?
          WHERE id = ?`,
      ).run(
        artifact.stepSeq,
        text(artifact.name, 200),
        text(artifact.mime, 120),
        Math.max(0, Math.floor(Number(artifact.sizeBytes) || 0)),
        artifact.sha256,
        previewJson,
        text(artifact.sourceTool, 80),
        now,
        id,
      )
    } else {
      db.prepare(
        `INSERT INTO work_task_artifacts
          (id, task_id, step_seq, kind, file_id, rel_path, name, mime, size_bytes,
           sha256, preview_json, status, source_tool, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      ).run(
        id,
        taskId,
        artifact.stepSeq,
        text(artifact.kind, 40) || 'file',
        artifact.fileId,
        text(artifact.relPath, 500),
        text(artifact.name, 200) || '未命名产物',
        text(artifact.mime, 120),
        Math.max(0, Math.floor(Number(artifact.sizeBytes) || 0)),
        artifact.sha256,
        previewJson,
        text(artifact.sourceTool, 80),
        now,
        now,
      )
    }
    const row = db.prepare('SELECT * FROM work_task_artifacts WHERE id = ?').get(id) as unknown as ArtifactRow
    insertEvent(db, taskId, 'task.artifact.added', {
      artifactId: id,
      name: row.name,
      fileId: row.file_id,
      relPath: row.rel_path,
      kind: row.kind,
      sourceTool: row.source_tool,
      updated: Boolean(existing),
    }, null, now)
    return artifactFromRow(row)
  })
}

export function registerWorkTaskArtifacts(
  db: Db,
  taskId: string,
  input: {
    companyId: string
    userId: string
    environment: WorkTaskEnvironment
    toolCalls: ReadonlyArray<AgentToolTraceLike>
    stepSeq?: number | null
  },
): WorkTaskArtifact[] {
  const artifacts = extractTaskArtifactsFromToolCalls({
    companyId: input.companyId,
    userId: input.userId,
    environment: input.environment,
    toolCalls: input.toolCalls,
    defaultStepSeq: input.stepSeq ?? null,
  })
  return artifacts.map((artifact) => upsertWorkTaskArtifact(
    db,
    taskId,
    input.environment === 'cloud'
      ? enrichArtifactFromWorkspace(db, input.companyId, input.userId, artifact)
      : artifact,
  ))
}

/** 没有 plan_write 的短任务：补一份一步计划，让验收和事件流仍有共同落点。 */
function ensureFallbackPlan(db: Db, taskId: string, runId: string | null, answerText: string, now: number): void {
  const task = taskFromRow(
    db.prepare('SELECT * FROM work_tasks WHERE id = ?').get(taskId) as unknown as TaskRow,
  )
  if (task.planId) return
  const planId = `plan_${randomUUID().slice(0, 12)}`
  const stepId = randomUUID()
  db.prepare(
    `INSERT INTO agent_plans
      (id, plan_key, company_id, user_id, session_id, trace_id, title, status, version,
       supersedes_id, task_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, 'succeeded', 1, NULL, ?, ?, ?)`,
  ).run(
    planId,
    planId,
    task.companyId,
    task.userId,
    task.sessionId,
    text(task.title, 120) || '任务计划',
    taskId,
    now,
    now,
  )
  db.prepare(
    `INSERT INTO agent_plan_steps
      (id, plan_id, seq, title, detail, owner, status, phase, note, acceptance, artifact_ids_json, run_id, updated_at)
     VALUES (?, ?, 1, ?, '', 'main', 'done', '', ?, ?, '[]', ?, ?)`,
  ).run(
    stepId,
    planId,
    '交付结果',
    text(answerText, 500) || '已完成本轮处理',
    '结果可被用户直接使用',
    runId,
    now,
  )
  db.prepare('UPDATE work_tasks SET plan_id = ?, updated_at = ? WHERE id = ?').run(planId, now, taskId)
  insertEvent(db, taskId, 'task.plan.created', {
    planId,
    title: task.title,
    stepCount: 1,
    fallback: true,
  }, runId, now)
}

export interface FinishWorkTaskRunInput {
  readonly outcome: 'agent_done' | 'waiting_user' | 'stopped' | 'cancelled' | 'error'
  readonly answerText?: string
  readonly summary?: string
  readonly stopReason?: string
  readonly toolCalls?: ReadonlyArray<AgentToolTraceLike>
  readonly plan?: WorkTaskPlan | null
  readonly runId?: string | null
  readonly budget?: Record<string, unknown>
}

/**
 * 回合收尾：先登记产物、再算验收、最后决定任务状态。
 * 不能在正文里写“已完成”就跳到这里；所有 completed 都必须过 evaluateWorkTaskAcceptance。
 */
export function finishWorkTaskRun(
  db: Db,
  taskId: string,
  input: FinishWorkTaskRunInput,
): { task: WorkTask; run: WorkTaskRun | null; acceptance: WorkTaskAcceptanceItem[] } {
  const now = Date.now()
  return withTransaction(db, () => {
    const taskRow = db.prepare('SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL')
      .get(taskId) as unknown as TaskRow | undefined
    if (!taskRow) throw new EabError(EC.NOT_FOUND, '工作任务已删除，忽略回合收尾')
    const task = taskFromRow(taskRow)
    const runRow = task.activeRunId
      ? db.prepare('SELECT * FROM work_task_runs WHERE id = ?').get(task.activeRunId) as unknown as RunRow | undefined
      : input.runId
        ? db.prepare('SELECT * FROM work_task_runs WHERE id = ? AND task_id = ?')
          .get(input.runId, taskId) as unknown as RunRow | undefined
        : undefined
    const runId = input.runId ?? runRow?.id ?? null
    if (input.plan) {
      // plan 事件可能已经在 emit 中同步过；这里再同步一次是幂等的。
      // 不调用 syncWorkTaskPlan 是为了避免在事务里再套事务，直接走同事务内部更新。
      updatePlanSnapshot(db, taskId, input.plan, runId, now)
    }
    let plan = readPlan(db, task.planId)
    if (!plan && input.outcome === 'agent_done') {
      ensureFallbackPlan(db, taskId, runId, input.answerText ?? '', now)
      plan = readPlan(db, task.planId)
    }
    if (input.toolCalls?.length) {
      registerArtifactsInTransaction(
        db,
        task,
        runId,
        input.toolCalls,
        activeStepSeq(plan),
        now,
      )
    }
    const artifacts = db.prepare(
      `SELECT * FROM work_task_artifacts WHERE task_id = ? AND status <> 'missing' ORDER BY created_at DESC`,
    ).all(taskId).map((row) => artifactFromRow(row as unknown as ArtifactRow))
    const missingApproval = hasMissingApproval(db, taskId)
    const evaluation = evaluateWorkTaskAcceptance({
      task,
      plan,
      artifacts,
      answerText: input.answerText,
      missingApproval,
    })
    let next: WorkTaskStatus
    let runStatus: WorkTaskRunStatus
    let summary = text(input.summary || input.answerText, 1_000)
    if (input.outcome === 'waiting_user') {
      next = 'waiting_user'
      runStatus = 'waiting_user'
    } else if (input.outcome === 'agent_done' && missingApproval) {
      // 有敏感操作还没批，任务不能判 partial 更不能判 completed；等审批结果。
      next = 'waiting_approval'
      runStatus = 'waiting_user'
      if (!summary) summary = '本轮已执行到需要审批的步骤，批准后可继续。'
    } else if (input.outcome === 'stopped') {
      next = 'paused'
      runStatus = 'paused'
    } else if (input.outcome === 'cancelled') {
      next = 'cancelled'
      runStatus = 'cancelled'
      if (!summary) summary = '任务已取消。'
    } else if (input.outcome === 'error') {
      next = 'failed'
      runStatus = 'failed'
    } else if (planAllSettled(plan) && evaluation.status === 'passed' && !missingApproval) {
      next = 'completed'
      runStatus = 'succeeded'
      if (!summary) summary = '任务已完成，验收通过。'
    } else if (planHasFailure(plan) && (plan?.steps.every((step) => step.status === 'failed') ?? false)) {
      next = 'failed'
      runStatus = 'failed'
    } else {
      next = 'partial'
      runStatus = 'partial'
      if (!summary) summary = '本轮已结束，但计划或验收还没有全部通过。'
    }
    if (plan && planAllSettled(plan)) {
      db.prepare(`UPDATE agent_plans SET status = ?, updated_at = ? WHERE id = ?`)
        .run(planHasFailure(plan) ? 'failed' : 'succeeded', now, plan.id)
    } else if (plan) {
      db.prepare(`UPDATE agent_plans SET status = 'running', updated_at = ? WHERE id = ?`)
        .run(now, plan.id)
    }
    const result = {
      summary,
      acceptanceStatus: evaluation.status,
      stepDone: plan?.steps.filter((step) => step.status === 'done' || step.status === 'skipped').length ?? 0,
      stepTotal: plan?.steps.length ?? 0,
      artifactCount: artifacts.length,
      stopReason: input.stopReason ?? '',
    }
    db.prepare(
      `UPDATE work_tasks
          SET status = ?, acceptance_status = ?, acceptance_json = ?, result_summary = ?,
              result_json = ?, active_run_id = NULL, active_chat_run_id = NULL,
              updated_at = ?, completed_at = ?
        WHERE id = ?`,
    ).run(
      next,
      evaluation.status,
      JSON.stringify(evaluation.items),
      summary,
      JSON.stringify(result),
      now,
      next === 'completed' ? now : null,
      taskId,
    )
    if (runRow) {
      db.prepare(
        `UPDATE work_task_runs
            SET status = ?, finished_at = ?, stop_reason = ?, budget_json = ?, updated_at = ?
          WHERE id = ?`,
      ).run(
        runStatus,
        now,
        text(input.stopReason, 300),
        JSON.stringify(input.budget ?? parseJson(runRow.budget_json, {})),
        now,
        runRow.id,
      )
    }
    insertEvent(db, taskId, 'task.acceptance.checked', {
      status: evaluation.status,
      items: evaluation.items,
      artifactCount: artifacts.length,
      missingApproval,
    }, runId, now)
    insertEvent(db, taskId, 'task.run.finished', {
      status: runStatus,
      taskStatus: next,
      summary,
      stopReason: text(input.stopReason, 300),
    }, runId, now)
    if (task.status !== next) {
      insertEvent(db, taskId, 'task.status.changed', {
        from: task.status,
        to: next,
        fromLabel: taskStatusLabel(task.status),
        toLabel: taskStatusLabel(next),
        reason: summary,
      }, runId, now)
    }
    return {
      task: taskFromRow(readTaskRow(db, task.companyId, task.userId, taskId)),
      run: runRow
        ? runFromRow(db.prepare('SELECT * FROM work_task_runs WHERE id = ?').get(runRow.id) as unknown as RunRow)
        : null,
      acceptance: evaluation.items,
    }
  })
}

/** 事务内部的计划快照更新；和 syncWorkTaskPlan 保持同一口径，但不再开事务。 */
function updatePlanSnapshot(
  db: Db,
  taskId: string,
  plan: WorkTaskPlan,
  runId: string | null,
  now: number,
): void {
  const task = taskFromRow(
    db.prepare('SELECT * FROM work_tasks WHERE id = ?').get(taskId) as unknown as TaskRow,
  )
  const previous = readPlan(db, task.planId)
  const normalized: WorkTaskPlan = {
    ...plan,
    taskId,
  }
  ensurePlanPersisted(db, task, normalized, now)
  db.prepare('UPDATE agent_plans SET task_id = ?, updated_at = ? WHERE id = ? AND (task_id IS NULL OR task_id = ?)')
    .run(taskId, now, plan.id, taskId)
  const acceptance: WorkTaskAcceptanceItem[] = normalized.steps.map((step) => ({
    key: `step-${step.seq}`,
    label: step.acceptance || `完成「${step.title}」`,
    status: step.status === 'failed'
      ? 'unmet'
      : step.status === 'pending' || step.status === 'running'
        ? 'pending'
        : 'passed',
    evidence: [step.note || (step.status === 'done' ? '步骤已标记完成' : '')].filter(Boolean),
  }))
  db.prepare(
    `UPDATE work_tasks
        SET plan_id = ?, acceptance_json = ?, status = CASE
          WHEN status IN ('draft','planning') THEN 'running'
          ELSE status END,
            updated_at = ?
      WHERE id = ?`,
  ).run(normalized.id, JSON.stringify(acceptance), now, taskId)
  if (task.planId !== normalized.id) {
    insertEvent(db, taskId, 'task.plan.updated', {
      planId: normalized.id,
      planKey: normalized.planKey,
      title: normalized.title,
      version: normalized.version,
      stepCount: normalized.steps.length,
      created: !previous,
    }, runId, now)
  }
  for (const step of normalized.steps) {
    const old = previous?.steps.find((item) => item.seq === step.seq)
    if (!old || old.status !== step.status || old.note !== step.note) {
      insertEvent(db, taskId, 'task.step.changed', {
        planId: normalized.id,
        seq: step.seq,
        title: step.title,
        status: step.status,
        note: step.note,
        acceptance: step.acceptance,
        previousStatus: old?.status ?? null,
      }, runId, now)
    }
  }
}

function registerArtifactsInTransaction(
  db: Db,
  task: WorkTask,
  runId: string | null,
  toolCalls: ReadonlyArray<AgentToolTraceLike>,
  stepSeq: number | null,
  now: number,
): void {
  const extracted = extractTaskArtifactsFromToolCalls({
    companyId: task.companyId,
    userId: task.userId,
    environment: task.environment,
    toolCalls,
    defaultStepSeq: stepSeq,
  })
  for (const artifact of extracted) {
    const enriched = task.environment === 'cloud'
      ? enrichArtifactFromWorkspace(db, task.companyId, task.userId, artifact)
      : artifact
    const existing = db.prepare(
      `SELECT * FROM work_task_artifacts
        WHERE task_id = ? AND kind = ? AND COALESCE(file_id, '') = ? AND rel_path = ?`,
    ).get(task.id, enriched.kind, enriched.fileId ?? '', enriched.relPath) as unknown as ArtifactRow | undefined
    const id = existing?.id ?? `wta_${randomUUID()}`
    if (existing) {
      db.prepare(
        `UPDATE work_task_artifacts
            SET step_seq = COALESCE(?, step_seq), name = ?, mime = ?, size_bytes = ?,
                sha256 = ?, preview_json = ?, source_tool = ?, status = 'active', updated_at = ?
          WHERE id = ?`,
      ).run(
        enriched.stepSeq,
        text(enriched.name, 200),
        text(enriched.mime, 120),
        enriched.sizeBytes,
        enriched.sha256,
        JSON.stringify(enriched.preview ?? {}),
        text(enriched.sourceTool, 80),
        now,
        id,
      )
    } else {
      db.prepare(
        `INSERT INTO work_task_artifacts
          (id, task_id, step_seq, kind, file_id, rel_path, name, mime, size_bytes,
           sha256, preview_json, status, source_tool, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      ).run(
        id,
        task.id,
        enriched.stepSeq,
        text(enriched.kind, 40) || 'file',
        enriched.fileId,
        text(enriched.relPath, 500),
        text(enriched.name, 200) || '未命名产物',
        text(enriched.mime, 120),
        enriched.sizeBytes,
        enriched.sha256,
        JSON.stringify(enriched.preview ?? {}),
        text(enriched.sourceTool, 80),
        now,
        now,
      )
    }
    insertEvent(db, task.id, 'task.artifact.added', {
      artifactId: id,
      name: text(enriched.name, 200) || '未命名产物',
      fileId: enriched.fileId,
      relPath: enriched.relPath,
      kind: enriched.kind,
      sourceTool: enriched.sourceTool,
      updated: Boolean(existing),
    }, runId, now)
  }
}

/** 暂停/取消不是模型行为，必须由 API 或运行时显式调用。 */
export function markWorkTaskPaused(db: Db, taskId: string, reason: string): WorkTask {
  return setWorkTaskStatus(db, taskId, 'paused', { reason, patch: { active_run_id: null, active_chat_run_id: null } })
}

export function markWorkTaskCancelled(db: Db, taskId: string, reason: string): WorkTask {
  return setWorkTaskStatus(db, taskId, 'cancelled', { reason, patch: { active_run_id: null, active_chat_run_id: null } })
}

export function renameWorkTask(db: Db, taskId: string, title: string): WorkTask {
  const next = text(title, 60)
  if (!next) throw new EabError(EC.VALIDATION, '任务标题不能为空')
  const now = Date.now()
  return withTransaction(db, () => {
    const row = db.prepare('SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL')
      .get(taskId) as unknown as TaskRow | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '工作任务不存在')
    const from = row.title
    db.prepare('UPDATE work_tasks SET title = ?, updated_at = ? WHERE id = ?').run(next, now, taskId)
    const taskCount = db.prepare(
      `SELECT COUNT(*) AS n FROM work_tasks
        WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL`,
    ).get(row.company_id, row.user_id, row.session_id) as { n: number }
    // 多任务会话的会话标题是项目标题，不能被单个任务改名带走；单任务会话保持旧同步行为。
    if (Number(taskCount.n) <= 1) {
      db.prepare('UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
        .run(next, now, row.session_id)
    }
    insertEvent(db, taskId, 'task.renamed', { from, to: next }, null, now)
    return taskFromRow({ ...row, title: next, updated_at: now })
  })
}

/**
 * 会话改名：多任务会话只改项目会话标题；单任务会话继续双写任务标题。
 * 这样项目驾驶舱的名字和某个任务的标题不再互相绑架。
 */
export function renameConversationSession(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
  title: string,
): { renamed: boolean; taskId: string | null } {
  const next = text(title, 60)
  if (!next) throw new EabError(EC.VALIDATION, '标题不能为空')
  const now = Date.now()
  return withTransaction(db, () => {
    const changed = db.prepare(
      `UPDATE chat_sessions SET title = ?, updated_at = ?
        WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    ).run(next, now, sessionId, companyId, userId)
    if (Number(changed.changes) === 0) throw new EabError(EC.NOT_FOUND, '会话不存在或已删除')
    const tasks = db.prepare(
      `SELECT * FROM work_tasks
        WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
        ORDER BY updated_at DESC, created_at DESC`,
    ).all(companyId, userId, sessionId) as unknown as TaskRow[]
    if (tasks.length === 0) return { renamed: true, taskId: null }
    if (tasks.length > 1) return { renamed: true, taskId: null }
    const task = tasks[0]
    const from = task.title
    db.prepare('UPDATE work_tasks SET title = ?, updated_at = ? WHERE id = ?').run(next, now, task.id)
    insertEvent(db, task.id, 'task.renamed', { from, to: next }, null, now)
    return { renamed: true, taskId: task.id }
  })
}

function softDeleteTaskRow(
  db: Db,
  companyId: string,
  row: TaskRow,
  reason: string,
  now: number,
  sessionDeleted: boolean,
): number {
  // 事件先写，任务再打墓碑；事件表保留审计，但详情查询只认 deleted_at IS NULL。
  insertEvent(db, row.id, 'task.deleted', {
    reason: text(reason, 300) || '用户删除了任务',
    sessionDeleted,
    statusBefore: row.status,
  }, null, now)

  const runs = db.prepare(
    `UPDATE work_task_runs
        SET status = 'cancelled', finished_at = ?, stop_reason = ?, updated_at = ?
      WHERE task_id = ? AND status IN ('running', 'waiting_user')`,
  ).run(now, text(reason, 300) || '用户删除了任务', now, row.id)
  const cancelledRuns = Number(runs.changes) || 0

  db.prepare(
    `UPDATE approvals
        SET status = 'cancelled', reason = ?, decided_by = 'system:task-deleted', decided_at = ?
      WHERE company_id = ? AND work_task_id = ? AND status = 'pending'`,
  ).run(text(reason, 300) || '用户删除了任务', now, companyId, row.id)

  db.prepare(
    `UPDATE work_task_permissions
        SET revoked_at = COALESCE(revoked_at, ?)
      WHERE task_id = ?`,
  ).run(now, row.id)

  // 子 Agent 任务没有独立取消通道时先落 cancelled，避免删除后还在队列里继续派发。
  db.prepare(
    `UPDATE agent_tasks
        SET status = 'cancelled', finished_at = ?, error = ?, updated_at = ?
      WHERE work_task_id = ? AND status IN ('queued','running')`,
  ).run(now, '父任务已删除', now, row.id)

  db.prepare(
    `UPDATE work_tasks
        SET status = 'cancelled', active_run_id = NULL, active_chat_run_id = NULL,
            deleted_at = ?, updated_at = ?
      WHERE id = ?`,
  ).run(now, now, row.id)
  return cancelledRuns
}

/**
 * 删除单个任务：只删这一条，保留同一会话的其他任务；当前任务被删时把当前指针落到剩余任务上。
 * 调用方负责事务边界。
 */
export function softDeleteWorkTask(
  db: Db,
  companyId: string,
  userId: string,
  taskId: string,
  reason: string,
  now = Date.now(),
): { taskId: string; cancelledRuns: number; activeTaskId: string | null } {
  const row = db.prepare(
    `SELECT * FROM work_tasks
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
  ).get(taskId, companyId, userId) as unknown as TaskRow | undefined
  if (!row) throw new EabError(EC.NOT_FOUND, '任务不存在或已删除')
  const cancelledRuns = softDeleteTaskRow(db, companyId, row, reason, now, false)

  const active = db.prepare(
    `SELECT active_task_id FROM chat_sessions
      WHERE id = ? AND company_id = ? AND user_id = ?`,
  ).get(row.session_id, companyId, userId) as { active_task_id: string | null } | undefined
  let nextActiveTaskId = active?.active_task_id && active.active_task_id !== taskId
    ? active.active_task_id
    : null
  if (!nextActiveTaskId) {
    const remaining = db.prepare(
      `SELECT id FROM work_tasks
        WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
        ORDER BY sort_order ASC, task_seq DESC, updated_at DESC LIMIT 1`,
    ).get(companyId, userId, row.session_id) as { id: string } | undefined
    nextActiveTaskId = remaining?.id ?? null
  }
  setSessionActiveTask(db, companyId, userId, row.session_id, nextActiveTaskId)
  return { taskId, cancelledRuns, activeTaskId: nextActiveTaskId }
}

/**
 * 删除会话时软删该会话下的全部任务。调用方必须在同一个 BEGIN IMMEDIATE 事务里执行，
 * 这样会话、任务、运行、审批、权限要么一起成功，要么一起回滚。
 */
export function softDeleteWorkTaskForSession(
  db: Db,
  companyId: string,
  userId: string,
  sessionId: string,
  reason: string,
  now = Date.now(),
): { taskId: string | null; taskIds: string[]; cancelledRuns: number } {
  const rows = db.prepare(
    `SELECT * FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
      ORDER BY sort_order ASC, task_seq ASC, created_at ASC`,
  ).all(companyId, userId, sessionId) as unknown as TaskRow[]
  if (rows.length === 0) return { taskId: null, taskIds: [], cancelledRuns: 0 }

  let cancelledRuns = 0
  for (const row of rows) {
    cancelledRuns += softDeleteTaskRow(db, companyId, row, reason, now, true)
  }

  db.prepare(
    `UPDATE chat_sessions SET active_task_id = NULL
      WHERE id = ? AND company_id = ? AND user_id = ?`,
  ).run(sessionId, companyId, userId)

  return {
    taskId: rows[0]?.id ?? null,
    taskIds: rows.map((row) => row.id),
    cancelledRuns,
  }
}


/** 任务提示词：既有任务事实，也有硬规则；不要把这些规则散落到 spaceRule 的各分支。 */
export function workTaskPromptBlock(detail: WorkTaskDetail): string {
  const { task, plan, artifacts, progress } = detail
  const lines = [
    `【工作任务｜${text(task.title, 120)}】`,
    `目标：${text(task.goal, 2_000) || '（用户未补充目标）'}`,
    `当前状态：${taskStatusLabel(task.status)}；环境：${task.environment === 'local' ? '本地项目' : task.environment === 'cloud' ? '云空间' : '未选择文件空间'}；权限：${task.permissionMode === 'always' ? '敏感动作逐次确认' : task.permissionMode === 'allow' ? '任务内已授权' : '按需确认'}。`,
    '这是用户确认过的「工作任务」，不是普通问答。先 plan_write 写 1–7 步可验收计划，再按计划执行；每一步开始标 running，完成/失败立刻 plan_step 更新，不要全部做完才补。',
    '计划步骤的 acceptance 写可观察、可核对的结果；任务完成门禁会逐条核对步骤状态、产物、验收证据和阻塞审批。正文里说“完成了”不会让任务变成 completed。',
    '产物必须落到当前文件空间；能用 workspace_* / office_* / project_* 直接生成文件时，优先生成可打开产物，不要只在正文贴内容。任务层会自动登记产物，但正文仍要说明产物名称和位置。',
    '只有缺少必须由用户拍板的输入时才 ask_user；能从上下文推断的不要反问。遇到高风险动作按当前权限模式走审批，不要绕过。',
  ]
  if (plan && plan.steps.length > 0) {
    lines.push(`计划「${text(plan.title, 120)}」v${plan.version}（${progress.stepDone}/${progress.stepTotal} 步完成）：`)
    for (const step of plan.steps) {
      const note = step.note ? `；最近结果：${text(step.note, 160)}` : ''
      const acceptance = step.acceptance ? `；验收：${text(step.acceptance, 160)}` : ''
      lines.push(`${step.seq}. [${step.status}] ${text(step.title, 120)}${acceptance}${note}`)
    }
  } else {
    lines.push('当前还没有计划。本轮先调用 plan_write，再开始执行。')
  }
  if (artifacts.length > 0) {
    lines.push(`已登记产物（${artifacts.length} 个）：${artifacts.slice(0, 12).map((artifact) => text(artifact.name, 80)).join('、')}`)
  }
  if (task.acceptanceStatus === 'unmet' && task.acceptance.length > 0) {
    const unmet = task.acceptance.filter((item) => item.status !== 'passed')
    if (unmet.length > 0) {
      lines.push(`上次验收未通过：${unmet.map((item) => `${text(item.label, 100)}（${item.evidence.join('；') || '缺少证据'}）`).join(' / ')}`)
    }
  }
  return lines.join('\n')
}

/** 供前端展示的稳定性摘要；不是模型上下文，不包含内部 id。 */
export function workTaskPublicSummary(task: WorkTask): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    acceptanceStatus: task.acceptanceStatus,
    resultSummary: task.resultSummary,
    updatedAt: task.updatedAt,
  }
}

/** 把任意工具摘要限制在事件流可读长度，避免事件表被长日志撑大。 */
export function compactToolSummary(value: unknown): string {
  return text(value, 500)
}

/** 计算文件内容哈希；产物来自工具参数时没有文件句柄，只用于显式上传场景。 */
export function sha256Of(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 避免 TypeScript 把未使用的导出类型裁掉。 */
export type WorkTaskTerminal = boolean
export function isTerminalWorkTaskStatus(status: WorkTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}
