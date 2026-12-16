/**
 * 工作任务（WorkTask）P0 存储与状态机。
 *
 * 这里只负责“任务是什么状态、跑到哪一步、产出了什么、验收有没有证据”；
 * 模型调用、SSE、暂停运行时分别在 chat.ts / work-task-runtime.ts / 前端处理。
 * 关键约束：任务完成只看服务端规则与证据，模型正文不能直接把任务改成 completed。
 */
import { randomUUID } from 'node:crypto'
import { EabError, EC } from '@eab/domain'
import { type RelationalStore } from '../backends/relational-store.js'
import { publishWorkTaskSessionInvalidated } from '../chat/chat-events.js'

/**
 * 任务状态一变就告诉同账号的其它端「会话列表过期了」。
 * 只在事务提交之后调：事务回滚了不该发通知。
 */
function notifyTaskSession(task: { companyId?: string; userId?: string; sessionId?: string } | null | undefined): void {
  if (!task) return
  publishWorkTaskSessionInvalidated(String(task.companyId || ''), String(task.userId || ''), String(task.sessionId || ''))
}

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
  /** 本会话所有任务合起来的结论：只要还有在跑的就算 running，全完成才算 completed。 */
  readonly aggregateStatus: WorkTaskStatus
  readonly acceptanceStatus: WorkTaskAcceptanceStatus
  readonly stepDone: number
  readonly stepTotal: number
  readonly artifactCount: number
  readonly taskCount: number
  readonly updatedAt: number
  /** 本会话所有任务里最近一次状态变化时间；用于判断问题状态是否已被用户打开看过。 */
  readonly latestUpdatedAt: number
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


function text(value: unknown, max: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/** PG BIGINT 会以字符串返回，读模型统一在这里收口。 */
function num(value: unknown): number {
  return Number(value) || 0
}

function numOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}

async function firstRow<T>(
  store: RelationalStore,
  sql: string,
  params: readonly unknown[] = [],
): Promise<T | undefined> {
  const rows = await store.query<T>(sql, params)
  return rows[0]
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
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
    completedAt: numOrNull(row.completed_at),
  }
}

function runFromRow(row: RunRow): WorkTaskRun {
  return {
    id: row.id,
    taskId: row.task_id,
    attempt: num(row.attempt),
    status: row.status,
    chatRunId: row.chat_run_id,
    chatMessageId: row.chat_message_id,
    modelId: row.model_id,
    startedAt: num(row.started_at),
    finishedAt: numOrNull(row.finished_at),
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
    seq: num(row.seq),
    type: row.type,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    createdAt: num(row.created_at),
  }
}

function artifactFromRow(row: ArtifactRow): WorkTaskArtifact {
  return {
    id: row.id,
    taskId: row.task_id,
    stepSeq: numOrNull(row.step_seq),
    kind: row.kind,
    fileId: row.file_id,
    relPath: row.rel_path,
    name: row.name,
    mime: row.mime,
    sizeBytes: num(row.size_bytes),
    sha256: row.sha256,
    preview: parseJson<Record<string, unknown>>(row.preview_json, {}),
    status: row.status,
    sourceTool: row.source_tool,
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  }
}

function planFromRows(plan: PlanRow, steps: PlanStepRow[]): WorkTaskPlan {
  return {
    id: plan.id,
    planKey: plan.plan_key,
    title: plan.title,
    status: plan.status,
    version: num(plan.version),
    taskId: plan.task_id,
    steps: steps.map((step) => ({
      id: step.id,
      seq: num(step.seq),
      title: step.title,
      detail: step.detail,
      owner: step.owner,
      status: step.status,
      phase: step.phase,
      note: step.note,
      acceptance: step.acceptance || '',
      artifactIds: parseStringArray(step.artifact_ids_json),
      updatedAt: num(step.updated_at),
    })),
  }
}

async function readPlan(store: RelationalStore, planId: string | null): Promise<WorkTaskPlan | null> {
  if (!planId) return null
  const row = await firstRow<PlanRow>(store, 'SELECT * FROM agent_plans WHERE id = ?', [planId])
  if (!row) return null
  const steps = await store.query<PlanStepRow>(
    'SELECT * FROM agent_plan_steps WHERE plan_id = ? ORDER BY seq', [planId],
  )
  return planFromRows(row, steps)
}

async function readTaskRow(store: RelationalStore, companyId: string, userId: string, taskId: string): Promise<TaskRow> {
  const row = await firstRow<TaskRow>(
    store,
    `SELECT * FROM work_tasks
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    [taskId, companyId, userId],
  )
  if (!row) throw new EabError(EC.NOT_FOUND, '工作任务不存在或不属于当前成员')
  return row
}

async function insertEvent(
  store: RelationalStore,
  taskId: string,
  type: string,
  payload: Record<string, unknown>,
  runId: string | null,
  now: number,
): Promise<WorkTaskEvent> {
  const row = await firstRow<{ event_seq: number | string }>(
    store,
    'UPDATE work_tasks SET event_seq = event_seq + 1, updated_at = ? WHERE id = ? RETURNING event_seq',
    [now, taskId],
  )
  const seq = num(row?.event_seq)
  const id = `wte_${randomUUID()}`
  await store.execute(
    `INSERT INTO work_task_events (id, task_id, run_id, seq, type, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, taskId, runId, seq, type, JSON.stringify(payload), now],
  )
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

async function hasMissingApproval(store: RelationalStore, taskId: string): Promise<boolean> {
  const row = await firstRow<{ n: number | string }>(
    store,
    `SELECT COUNT(*) AS n FROM approvals
      WHERE work_task_id = ? AND status IN ('pending', 'deferred')`,
    [taskId],
  )
  return num(row?.n) > 0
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

async function nextAttempt(store: RelationalStore, taskId: string): Promise<number> {
  const row = await firstRow<{ n: number | string | null }>(
    store, 'SELECT MAX(attempt) AS n FROM work_task_runs WHERE task_id = ?', [taskId],
  )
  return num(row?.n) + 1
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

async function nextTaskSeq(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
): Promise<number> {
  const row = await firstRow<{ n: number | string | null }>(
    store,
    `SELECT MAX(task_seq) AS n FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ?`,
    [companyId, userId, sessionId],
  )
  return num(row?.n) + 1
}

/** 未显式传项目时，从会话的本地项目空间推导，避免新任务再次写成 project_id = null。 */
async function sessionProjectId(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
): Promise<string | null> {
  const row = await firstRow<{ space_kind: string | null; space_id: string | null }>(
    store,
    `SELECT space_kind, space_id FROM chat_sessions
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    [sessionId, companyId, userId],
  )
  return row?.space_kind === 'local' && row.space_id ? row.space_id : null
}

async function setSessionActiveTask(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
  taskId: string | null,
  now = Date.now(),
): Promise<void> {
  await store.execute(
    `UPDATE chat_sessions SET active_task_id = ?, updated_at = ?
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    [taskId, now, sessionId, companyId, userId],
  )
}

/**
 * 一个会话可以有多个任务；当前任务只是“默认接收下一条消息”的那一个。
 * 只有显式新建 / 首次 ensure 才切当前，普通旧消息重试不会把用户正在看的任务切走。
 */
export async function createWorkTask(
  store: RelationalStore,
  input: CreateWorkTaskInput,
): Promise<WorkTask> {
  const now = Date.now()
  const id = `wt_${randomUUID()}`
  const activate = input.activate !== false
  return store.transaction(async (tx) => {
    const seq = await nextTaskSeq(tx, input.companyId, input.userId, input.sessionId)
    const projectId = input.projectId === undefined
      ? await sessionProjectId(tx, input.companyId, input.userId, input.sessionId)
      : input.projectId
    const dependsOn = [...new Set((input.dependsOn || []).map((item) => text(item, 120)).filter(Boolean))].slice(0, 50)
    await tx.execute(
      `INSERT INTO work_tasks
        (id, company_id, user_id, session_id, project_id, device_id, parent_task_id,
         task_seq, sort_order, priority, task_role, depends_on_json,
         title, goal, status, environment, permission_mode, acceptance_status,
         acceptance_json, result_summary, result_json, event_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planning', ?, ?, 'pending', '[]', '', '{}', 0, ?, ?)`,
      [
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
      ],
    )
    await insertEvent(tx, id, 'task.created', {
      title: text(input.title, 120) || '新工作任务',
      environment: input.environment,
      permissionMode: input.permissionMode,
      parentTaskId: input.parentTaskId ?? null,
      dependsOn,
      taskSeq: seq,
    }, null, now)
    if (activate) {
      await setSessionActiveTask(tx, input.companyId, input.userId, input.sessionId, id, now)
    }
    return taskFromRow(await readTaskRow(tx, input.companyId, input.userId, id))
  })
}

/** 首条任务消息落库后创建任务；同一会话重复调用返回当前任务。 */
export async function ensureWorkTask(
  store: RelationalStore,
  input: CreateWorkTaskInput,
): Promise<WorkTask> {
  const active = await getActiveWorkTaskBySession(store, input.companyId, input.userId, input.sessionId)
  if (active && !TERMINAL_STATUSES.has(active.status)) {
    if (!active.goal && input.goal) {
      // 「+ 新任务」先建空目标任务，用户下一条消息才真正定义它：补目标，顺手把占位标题换成首行需求。
      const nextTitle = (!active.title || active.title === '新工作任务')
        ? text(input.title, 120) || active.title
        : active.title
      await store.execute(
        'UPDATE work_tasks SET goal = ?, title = ?, updated_at = ? WHERE id = ?',
        [text(input.goal, 2_000), nextTitle, Date.now(), active.id],
      )
      return taskFromRow(await readTaskRow(store, input.companyId, input.userId, active.id))
    }
    return active
  }
  // 已完成 / 失败 / 取消的任务不承接新需求；下一次任务消息新建任务。
  // 旧库可能没有 active_task_id 或任务是手工创建的：取最近一个未结束任务承接当前消息。
  const latest = await firstRow<TaskRow>(
    store,
    `SELECT * FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
        AND status NOT IN ('completed', 'failed', 'cancelled')
      ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
    [input.companyId, input.userId, input.sessionId],
  )
  if (latest) {
    await setSessionActiveTask(store, input.companyId, input.userId, input.sessionId, latest.id, Date.now())
    return taskFromRow(latest)
  }
  return createWorkTask(store, { ...input, activate: true })
}

/**
 * 切换执行位置时只改仍在运行中的当前任务；已完成任务保留原环境作为历史。
 * 返回被更新的任务，没有可更新任务时返回 null。
 */
export async function updateActiveWorkTaskRuntime(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
  input: {
    environment: WorkTaskEnvironment
    deviceId?: string | null
    projectId?: string | null
  },
): Promise<WorkTask | null> {
  const active = await getActiveWorkTaskBySession(store, companyId, userId, sessionId)
  if (!active || TERMINAL_STATUSES.has(active.status)) return null
  const now = Date.now()
  await store.transaction(async (tx) => {
    await tx.execute(
      `UPDATE work_tasks
          SET environment = ?, device_id = ?, project_id = ?, updated_at = ?
        WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
      [
        input.environment,
        input.deviceId ?? null,
        input.projectId ?? null,
        now,
        active.id,
        companyId,
        userId,
      ],
    )
    await insertEvent(tx, active.id, 'task.runtime', {
      environment: input.environment,
      deviceId: input.deviceId ?? null,
      projectId: input.projectId ?? null,
    }, null, now)
  })
  return taskFromRow(await readTaskRow(store, companyId, userId, active.id))
}

export async function getWorkTask(
  store: RelationalStore,
  companyId: string,
  userId: string,
  taskId: string,
): Promise<WorkTask> {
  return taskFromRow(await readTaskRow(store, companyId, userId, taskId))
}

export async function getActiveWorkTaskBySession(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
): Promise<WorkTask | null> {
  const session = await firstRow<{ active_task_id: string | null }>(
    store,
    `SELECT active_task_id FROM chat_sessions
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    [sessionId, companyId, userId],
  )
  if (session?.active_task_id) {
    const active = await firstRow<TaskRow>(
      store,
      `SELECT * FROM work_tasks
        WHERE id = ? AND company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL`,
      [session.active_task_id, companyId, userId, sessionId],
    )
    if (active) return taskFromRow(active)
  }
  const row = await firstRow<TaskRow>(
    store,
    `SELECT * FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
    [companyId, userId, sessionId],
  )
  return row ? taskFromRow(row) : null
}

/** 兼容旧调用：按会话取当前任务，不再假设一个会话只有一个任务。 */
export async function getWorkTaskBySession(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
): Promise<WorkTask | null> {
  return getActiveWorkTaskBySession(store, companyId, userId, sessionId)
}

/** 切换会话当前任务；只改 active_task_id，不触碰任务状态和运行。 */
export async function activateWorkTask(
  store: RelationalStore,
  companyId: string,
  userId: string,
  taskId: string,
): Promise<WorkTask> {
  const task = await getWorkTask(store, companyId, userId, taskId)
  await setSessionActiveTask(store, companyId, userId, task.sessionId, taskId, Date.now())
  return task
}

export type WorkTaskListItem = WorkTask & {
  stepDone: number
  stepTotal: number
  artifactCount: number
  sessionTitle?: string
}

/** 会话内任务清单。按 sort_order / task_seq 排，保证同一项目的任务顺序稳定。 */
export async function listWorkTasksBySession(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
  options: { limit?: number; offset?: number; query?: string } = {},
): Promise<WorkTaskListItem[]> {
  const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500)
  const offset = Math.max(Number(options.offset) || 0, 0)
  const queryText = String(options.query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = await store.query<TaskRow & {
    step_total: number
    step_done: number
    artifact_count: number
  }>(
    `SELECT t.*,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id), 0) AS step_total,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id AND s.status IN ('done','skipped')), 0) AS step_done,
       COALESCE((SELECT COUNT(*) FROM work_task_artifacts a WHERE a.task_id = t.id AND a.status = 'active'), 0) AS artifact_count
     FROM work_tasks t
     WHERE t.company_id = ? AND t.user_id = ? AND t.session_id = ? AND t.deleted_at IS NULL
       ${search}
     ORDER BY t.sort_order ASC, t.task_seq ASC, t.created_at ASC
     LIMIT ? OFFSET ?`,
    [companyId, userId, sessionId, ...searchParams, limit, offset],
  )
  return rows.map((row) => ({
    ...taskFromRow(row),
    stepDone: Number(row.step_done) || 0,
    stepTotal: Number(row.step_total) || 0,
    artifactCount: Number(row.artifact_count) || 0,
  }))
}

/** 会话任务按状态计数；任务板用它显示全量分组数，而不是只统计当前页。 */
export async function getWorkTaskSessionStats(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
  query = '',
): Promise<{ total: number; counts: Record<string, number> }> {
  const queryText = String(query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = await store.query<{ status: string | null; n: number }>(
    `SELECT t.status, COUNT(*) AS n
       FROM work_tasks t
      WHERE t.company_id = ? AND t.user_id = ? AND t.session_id = ? AND t.deleted_at IS NULL
        ${search}
      GROUP BY t.status`,
    [companyId, userId, sessionId, ...searchParams],
  )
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
export async function listWorkTasksByProject(
  store: RelationalStore,
  companyId: string,
  userId: string,
  projectId: string,
  options: { limit?: number; offset?: number; query?: string } = {},
): Promise<WorkTaskListItem[]> {
  const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500)
  const offset = Math.max(Number(options.offset) || 0, 0)
  const queryText = String(options.query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = await store.query<TaskRow & {
    session_title: string | null
    step_total: number
    step_done: number
    artifact_count: number
  }>(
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
     ORDER BY t.sort_order ASC, t.task_seq ASC, t.created_at ASC
     LIMIT ? OFFSET ?`,
    [companyId, userId, projectId, projectId, ...searchParams, limit, offset],
  )
  return rows.map((row) => ({
    ...taskFromRow(row),
    stepDone: Number(row.step_done) || 0,
    stepTotal: Number(row.step_total) || 0,
    artifactCount: Number(row.artifact_count) || 0,
    sessionTitle: row.session_title || '',
  }))
}

/** 项目任务按状态计数，用于项目任务板的全量分组头。 */
export async function getWorkTaskProjectStats(
  store: RelationalStore,
  companyId: string,
  userId: string,
  projectId: string,
  query = '',
): Promise<{ total: number; counts: Record<string, number> }> {
  const queryText = String(query ?? '').trim().slice(0, 120)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = await store.query<{ status: string | null; n: number }>(
    `SELECT t.status, COUNT(*) AS n
       FROM work_tasks t
       LEFT JOIN chat_sessions s ON s.id = t.session_id
      WHERE t.company_id = ? AND t.user_id = ?
        AND (t.project_id = ? OR (t.project_id IS NULL AND s.space_kind = 'local' AND s.space_id = ?))
        AND t.deleted_at IS NULL
        ${search}
      GROUP BY t.status`,
    [companyId, userId, projectId, projectId, ...searchParams],
  )
  const counts: Record<string, number> = {}
  let total = 0
  for (const row of rows) {
    const count = Number(row.n) || 0
    total += count
    if (row.status) counts[String(row.status)] = count
  }
  return { total, counts }
}

/** 全局任务板按状态计数，用于总数和五个状态筛选的全量计数。 */
export async function getWorkTaskBoardStats(
  store: RelationalStore,
  companyId: string,
  userId: string,
  query = '',
  statuses: string[] = [],
): Promise<{ total: number; counts: Record<string, number> }> {
  const queryText = String(query ?? '').trim().slice(0, 120)
  const statusList = statuses.map((status) => String(status ?? '').trim()).filter(Boolean)
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const searchParams = queryText ? [`%${queryText}%`, `%${queryText}%`] : []
  const rows = await store.query<{ status: string | null; n: number }>(
    `SELECT t.status, COUNT(*) AS n
       FROM work_tasks t
      WHERE t.company_id = ? AND t.user_id = ? AND t.deleted_at IS NULL
        ${search}
      GROUP BY t.status`,
    [companyId, userId, ...searchParams],
  )
  const counts: Record<string, number> = {}
  let total = 0
  for (const row of rows) {
    const count = Number(row.n) || 0
    if (row.status) counts[String(row.status)] = count
    if (statusList.length === 0 || (row.status && statusList.includes(String(row.status)))) total += count
  }
  return { total, counts }
}

export async function listWorkTasks(
  store: RelationalStore,
  companyId: string,
  userId: string,
  options: { status?: string | null; statuses?: string[]; limit?: number; offset?: number; query?: string } = {},
): Promise<Array<WorkTask & { stepDone: number; stepTotal: number; artifactCount: number }>> {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200)
  const offset = Math.max(Number(options.offset) || 0, 0)
  const queryText = String(options.query ?? '').trim().slice(0, 120)
  const statusList = (options.statuses ?? []).map((status) => String(status ?? '').trim()).filter(Boolean)
  const filter = statusList.length
    ? `AND t.status IN (${statusList.map(() => '?').join(', ')})`
    : options.status && options.status !== 'all'
      ? 'AND t.status = ?'
      : ''
  const search = queryText ? 'AND (t.title LIKE ? OR t.goal LIKE ?)' : ''
  const params: Array<string | number> = [companyId, userId]
  if (statusList.length) params.push(...statusList)
  else if (filter) params.push(String(options.status))
  if (search) params.push(`%${queryText}%`, `%${queryText}%`)
  params.push(limit, offset)
  const rows = await store.query<TaskRow & {
    step_total: number
    step_done: number
    artifact_count: number
  }>(
    `SELECT t.*,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id), 0) AS step_total,
       COALESCE((SELECT COUNT(*) FROM agent_plan_steps s WHERE s.plan_id = t.plan_id AND s.status IN ('done','skipped')), 0) AS step_done,
       COALESCE((SELECT COUNT(*) FROM work_task_artifacts a WHERE a.task_id = t.id), 0) AS artifact_count
     FROM work_tasks t
     WHERE t.company_id = ? AND t.user_id = ? AND t.deleted_at IS NULL ${filter} ${search}
     ORDER BY CASE WHEN t.board_sort_order > 0 THEN 1 ELSE 0 END ASC,
              t.board_sort_order ASC,
              t.updated_at DESC
     LIMIT ? OFFSET ?`,
    params,
  )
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
export async function getWorkTaskSessionSummaries(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionIds: ReadonlyArray<string>,
): Promise<Map<string, WorkTaskSessionSummary>> {
  const ids = [...new Set(sessionIds.map((id) => String(id || '')).filter(Boolean))]
  const result = new Map<string, WorkTaskSessionSummary>()
  if (ids.length === 0) return result
  const placeholders = ids.map(() => '?').join(', ')
  const rows = await store.query<{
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
    running_count: number
    waiting_count: number
    bad_count: number
    paused_count: number
    latest_updated_at: number
  }>(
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
         COALESCE((SELECT COUNT(*) FROM work_task_artifacts a WHERE a.task_id = t.id AND a.status = 'active'), 0) AS artifact_count,
         SUM(CASE WHEN t.status IN ('running','planning') THEN 1 ELSE 0 END) OVER (PARTITION BY t.session_id) AS running_count,
         SUM(CASE WHEN t.status IN ('waiting_user','waiting_approval','waiting_plan_confirm','draft') THEN 1 ELSE 0 END) OVER (PARTITION BY t.session_id) AS waiting_count,
         SUM(CASE WHEN t.status IN ('failed','partial') THEN 1 ELSE 0 END) OVER (PARTITION BY t.session_id) AS bad_count,
         SUM(CASE WHEN t.status = 'paused' THEN 1 ELSE 0 END) OVER (PARTITION BY t.session_id) AS paused_count,
         MAX(t.updated_at) OVER (PARTITION BY t.session_id) AS latest_updated_at
       FROM work_tasks t
       WHERE t.company_id = ? AND t.user_id = ? AND t.deleted_at IS NULL
         AND t.session_id IN (${placeholders})
     )
     SELECT * FROM ranked WHERE rn = 1`,
    [companyId, userId, ...ids],
  )
  for (const row of rows) {
    // 侧栏状态点表达「这条会话还要不要看」：有任何在跑就算在跑，其次待补充，
    // 再其次出过问题，最后才落到全部完成——全完成时前端不再画点。
    const aggregateStatus: WorkTaskStatus =
      Number(row.running_count) > 0
        ? 'running'
        : Number(row.waiting_count) > 0
          ? 'waiting_user'
          : Number(row.bad_count) > 0
            ? 'failed'
            : Number(row.paused_count) > 0
              ? 'paused'
              : 'completed'
    result.set(String(row.session_id), {
      id: row.id,
      sessionId: row.session_id,
      title: row.title,
      status: row.status,
      aggregateStatus,
      acceptanceStatus: row.acceptance_status,
      stepDone: Number(row.step_done) || 0,
      stepTotal: Number(row.step_total) || 0,
      artifactCount: Number(row.artifact_count) || 0,
      taskCount: Number(row.task_count) || 1,
      updatedAt: Number(row.updated_at) || 0,
      latestUpdatedAt: Number(row.latest_updated_at) || 0,
    })
  }
  return result
}


/**
 * 对话产物表保留历史元数据，但文件被删/回收后不应继续展示。
 * 这里只校验云空间产物（workspace/office 工具或带 fileId）；本地项目文件由桌面端自己校验。
 */
async function existingWorkspaceArtifacts(
  store: RelationalStore,
  companyId: string,
  userId: string,
  artifacts: readonly WorkTaskArtifact[],
): Promise<WorkTaskArtifact[]> {
  const result: WorkTaskArtifact[] = []
  for (const artifact of artifacts) {
    const sourceTool = String(artifact.sourceTool || '')
    const workspaceBacked = Boolean(artifact.fileId) || sourceTool.startsWith('workspace.')
    if (!workspaceBacked) {
      result.push(artifact)
      continue
    }
    if (!artifact.fileId && !artifact.relPath) {
      result.push(artifact)
      continue
    }
    if (artifact.fileId) {
      const byId = await firstRow(
        store,
        `SELECT id FROM workspace_files
          WHERE company_id = ? AND owner_user_id = ? AND id = ? AND deleted_at IS NULL`,
        [companyId, userId, artifact.fileId],
      )
      if (byId) {
        result.push(artifact)
        continue
      }
    }
    if (!artifact.relPath) continue
    const byPath = await firstRow(
      store,
      `SELECT id FROM workspace_files
        WHERE company_id = ? AND owner_user_id = ? AND rel_path = ? AND deleted_at IS NULL`,
      [companyId, userId, artifact.relPath],
    )
    if (byPath) result.push(artifact)
  }
  return result
}

/**
 * 历史产物可能只登记了 relPath，尤其本地任务里的 workspace.write。
 * 读取时补回云空间 fileId，避免摘要把云文件误当成本地项目文件去预览。
 */
async function hydrateWorkspaceArtifact(
  store: RelationalStore,
  companyId: string,
  userId: string,
  artifact: WorkTaskArtifact,
): Promise<WorkTaskArtifact> {
  if (artifact.fileId || !String(artifact.sourceTool || '').startsWith('workspace.')) return artifact
  const row = await firstRow<{ id: string; name: string; mime: string | null; size: number }>(
    store,
    `SELECT id, name, rel_path, mime, size FROM workspace_files
      WHERE company_id = ? AND owner_user_id = ? AND scope_type = 'user' AND scope_id = ?
        AND rel_path = ? AND deleted_at IS NULL`,
    [companyId, userId, userId, artifact.relPath],
  )
  if (!row) return artifact
  return {
    ...artifact,
    fileId: row.id,
    name: row.name || artifact.name,
    mime: row.mime || artifact.mime,
    sizeBytes: Number(row.size) || artifact.sizeBytes,
  }
}

export async function getWorkTaskDetail(
  store: RelationalStore,
  companyId: string,
  userId: string,
  taskId: string,
  options: { eventsLimit?: number; runsLimit?: number } = {},
): Promise<WorkTaskDetail> {
  const task = await getWorkTask(store, companyId, userId, taskId)
  const plan = await readPlan(store, task.planId)
  const runs = (await store.query<RunRow>(
    `SELECT * FROM work_task_runs WHERE task_id = ? ORDER BY attempt DESC LIMIT ?`,
    [taskId, Math.min(Math.max(Number(options.runsLimit) || 20, 1), 100)],
  )).map(runFromRow)
  const events = (await store.query<EventRow>(
    `SELECT * FROM work_task_events WHERE task_id = ? ORDER BY seq DESC LIMIT ?`,
    [taskId, Math.min(Math.max(Number(options.eventsLimit) || 60, 1), 300)],
  )).map(eventFromRow).reverse()
  const rawArtifacts = (await store.query<ArtifactRow>(
    `SELECT * FROM work_task_artifacts WHERE task_id = ? AND status <> 'missing' ORDER BY created_at DESC`,
    [taskId],
  )).map(artifactFromRow)
  const visibleArtifacts = await existingWorkspaceArtifacts(store, companyId, userId, rawArtifacts)
  const artifacts: WorkTaskArtifact[] = []
  for (const artifact of visibleArtifacts) {
    artifacts.push(await hydrateWorkspaceArtifact(store, companyId, userId, artifact))
  }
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

export async function appendWorkTaskEvent(
  store: RelationalStore,
  taskId: string,
  type: string,
  payload: Record<string, unknown> = {},
  runId: string | null = null,
): Promise<WorkTaskEvent> {
  const now = Date.now()
  return store.transaction((tx) => insertEvent(tx, taskId, type, payload, runId, now))
}

/** 状态切换只走这里；每次切换都留一条事件，前端不靠猜测推导状态。 */
export async function setWorkTaskStatus(
  store: RelationalStore,
  taskId: string,
  next: WorkTaskStatus,
  options: { reason?: string; runId?: string | null; patch?: Record<string, unknown> } = {},
): Promise<WorkTask> {
  const now = Date.now()
  let changed = false
  const task = await store.transaction(async (tx) => {
    const current = await firstRow<TaskRow>(
      tx, 'SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL', [taskId],
    )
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
    await tx.execute(`UPDATE work_tasks SET ${sets.join(', ')} WHERE id = ?`, values)
    if (from !== next) {
      changed = true
      await insertEvent(tx, taskId, 'task.status.changed', {
        from,
        to: next,
        fromLabel: taskStatusLabel(from),
        toLabel: taskStatusLabel(next),
        reason: text(options.reason, 300),
      }, options.runId ?? null, now)
    }
    return taskFromRow(await readTaskRow(tx, current.company_id, current.user_id, taskId))
  })
  if (changed) notifyTaskSession(task)
  return task
}

export async function beginWorkTaskRun(
  store: RelationalStore,
  taskId: string,
  input: {
    chatRunId?: string | null
    chatMessageId?: string | null
    modelId?: string | null
    budget?: Record<string, unknown>
  } = {},
): Promise<{ task: WorkTask; run: WorkTaskRun }> {
  const now = Date.now()
  const started = await store.transaction(async (tx) => {
    const taskRow = await firstRow<TaskRow>(
      tx, 'SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL', [taskId],
    )
    if (!taskRow) throw new EabError(EC.NOT_FOUND, '工作任务不存在')
    const task = taskFromRow(taskRow)
    const attempt = await nextAttempt(tx, taskId)
    const runId = `wtr_${randomUUID()}`
    await tx.execute(
      `INSERT INTO work_task_runs
        (id, task_id, attempt, status, chat_run_id, chat_message_id, model_id,
         started_at, finished_at, stop_reason, budget_json, checkpoint_json, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?, ?, NULL, '', ?, '{}', ?, ?)`,
      [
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
      ],
    )
    const reopen = task.status === 'completed' || task.status === 'partial'
    await tx.execute(
      `UPDATE work_tasks
          SET status = 'running', active_run_id = ?, active_chat_run_id = ?,
              acceptance_status = ?, updated_at = ?, completed_at = ?
        WHERE id = ?`,
      [
        runId,
        input.chatRunId ?? null,
        task.acceptanceStatus === 'passed' && !reopen ? 'passed' : 'pending',
        now,
        reopen ? null : task.completedAt,
        taskId,
      ],
    )
    if (task.status !== 'running') {
      await insertEvent(tx, taskId, 'task.status.changed', {
        from: task.status,
        to: 'running',
        fromLabel: taskStatusLabel(task.status),
        toLabel: taskStatusLabel('running'),
        reason: attempt > 1 ? `第 ${attempt} 次执行` : '开始执行',
      }, runId, now)
    }
    await insertEvent(tx, taskId, 'task.run.started', {
      attempt,
      modelId: input.modelId ?? null,
      chatRunId: input.chatRunId ?? null,
    }, runId, now)
    const runRow = await firstRow<RunRow>(tx, 'SELECT * FROM work_task_runs WHERE id = ?', [runId])
    return {
      task: taskFromRow(await readTaskRow(tx, task.companyId, task.userId, taskId)),
      run: runFromRow(runRow as RunRow),
    }
  })
  notifyTaskSession(started.task)
  return started
}

/**
 * 工具事件只记“发生了什么”，不复制工具完整结果。
 * 前端事件流据此显示“读文件 / 写文件 / 跑测试 / 派子 Agent / 等审批”。
 */
export async function recordWorkTaskTool(
  store: RelationalStore,
  taskId: string,
  runId: string | null,
  event: { toolId: string; name: string; status: 'done' | 'error' | 'running'; summary: string },
): Promise<void> {
  // 任务可能已经被删除；正在收尾的回合仍会送 tool_result，这里必须静默丢弃。
  const row = await firstRow(store, 'SELECT id FROM work_tasks WHERE id = ? AND deleted_at IS NULL', [taskId])
  if (!row) return
  await appendWorkTaskEvent(store, taskId, 'task.tool', {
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
async function ensurePlanPersisted(
  store: RelationalStore,
  task: Pick<WorkTask, 'id' | 'companyId' | 'userId' | 'sessionId'>,
  plan: WorkTaskPlan,
  now: number,
): Promise<void> {
  await store.execute(
    `INSERT INTO agent_plans
      (id, plan_key, company_id, user_id, session_id, trace_id, title, status,
       version, supersedes_id, task_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [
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
    ],
  )
  for (const step of plan.steps) {
    await store.execute(
      `INSERT INTO agent_plan_steps
        (id, plan_id, seq, title, detail, owner, status, phase, note,
         acceptance, artifact_ids_json, run_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT DO NOTHING`,
      [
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
      ],
    )
  }
}

/**
 * 计划同步：任务只保留最新版本；每次步骤状态变化都留事件。
 * 计划对象已经在 agent_plan_steps 里，任务层不复制步骤，避免双写漂移。
 */
export async function syncWorkTaskPlan(
  store: RelationalStore,
  taskId: string,
  plan: WorkTaskPlan | { id: string; planKey: string; title: string; status: string; version: number; steps: ReadonlyArray<WorkTaskPlanStep> },
  runId: string | null = null,
): Promise<WorkTask> {
  const now = Date.now()
  return store.transaction(async (tx) => {
    const row = await firstRow<TaskRow>(
      tx, 'SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL', [taskId],
    )
    if (!row) throw new EabError(EC.NOT_FOUND, '工作任务已删除，忽略计划同步')
    const task = taskFromRow(row)
    const previous = await readPlan(tx, task.planId)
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
    await ensurePlanPersisted(tx, task, nextPlan, now)
    await tx.execute(
      'UPDATE agent_plans SET task_id = ?, updated_at = ? WHERE id = ? AND (task_id IS NULL OR task_id = ?)',
      [taskId, now, plan.id, taskId],
    )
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
    await tx.execute(
      `UPDATE work_tasks
          SET plan_id = ?, acceptance_json = ?, status = CASE
            WHEN status IN ('draft','planning') THEN 'running'
            ELSE status END,
              updated_at = ?
        WHERE id = ?`,
      [plan.id, JSON.stringify(acceptance), now, taskId],
    )
    if (task.planId !== plan.id) {
      await insertEvent(tx, taskId, 'task.plan.updated', {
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
        await insertEvent(tx, taskId, 'task.step.changed', {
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
    return taskFromRow(await readTaskRow(tx, task.companyId, task.userId, taskId))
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
async function enrichArtifactFromWorkspace(
  store: RelationalStore,
  companyId: string,
  userId: string,
  artifact: ExtractedArtifact,
): Promise<ExtractedArtifact> {
  const row = artifact.fileId
    ? await firstRow<{ id: string; name: string; rel_path: string; mime: string | null; size: number; updated_at: number }>(
        store,
        `SELECT id, name, rel_path, mime, size, updated_at FROM workspace_files
          WHERE company_id = ? AND owner_user_id = ? AND id = ? AND deleted_at IS NULL`,
        [companyId, userId, artifact.fileId],
      )
    : artifact.relPath
      ? await firstRow<{ id: string; name: string; rel_path: string; mime: string | null; size: number; updated_at: number }>(
          store,
          `SELECT id, name, rel_path, mime, size, updated_at FROM workspace_files
            WHERE company_id = ? AND owner_user_id = ? AND scope_type = 'user' AND scope_id = ?
              AND rel_path = ? AND deleted_at IS NULL`,
          [companyId, userId, userId, artifact.relPath],
        )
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

export async function upsertWorkTaskArtifact(
  store: RelationalStore,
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
): Promise<WorkTaskArtifact> {
  const now = Date.now()
  return store.transaction(async (tx) => {
    const existing = await firstRow<ArtifactRow>(
      tx,
      `SELECT * FROM work_task_artifacts
        WHERE task_id = ? AND kind = ? AND COALESCE(file_id, '') = ? AND rel_path = ?`,
      [taskId, artifact.kind, artifact.fileId ?? '', artifact.relPath],
    )
    const id = existing?.id ?? `wta_${randomUUID()}`
    const previewJson = JSON.stringify(artifact.preview ?? {})
    if (existing) {
      await tx.execute(
        `UPDATE work_task_artifacts
            SET step_seq = COALESCE(?, step_seq), name = ?, mime = ?, size_bytes = ?,
                sha256 = ?, preview_json = ?, source_tool = ?, status = 'active', updated_at = ?
          WHERE id = ?`,
        [
          artifact.stepSeq,
          text(artifact.name, 200),
          text(artifact.mime, 120),
          Math.max(0, Math.floor(Number(artifact.sizeBytes) || 0)),
          artifact.sha256,
          previewJson,
          text(artifact.sourceTool, 80),
          now,
          id,
        ],
      )
    } else {
      await tx.execute(
        `INSERT INTO work_task_artifacts
          (id, task_id, step_seq, kind, file_id, rel_path, name, mime, size_bytes,
           sha256, preview_json, status, source_tool, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        [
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
        ],
      )
    }
    const row = await firstRow<ArtifactRow>(tx, 'SELECT * FROM work_task_artifacts WHERE id = ?', [id])
    if (!row) throw new EabError(EC.NOT_FOUND, '产物写入后未找到')
    await insertEvent(tx, taskId, 'task.artifact.added', {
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

export async function registerWorkTaskArtifacts(
  store: RelationalStore,
  taskId: string,
  input: {
    companyId: string
    userId: string
    environment: WorkTaskEnvironment
    toolCalls: ReadonlyArray<AgentToolTraceLike>
    stepSeq?: number | null
  },
): Promise<WorkTaskArtifact[]> {
  const artifacts = extractTaskArtifactsFromToolCalls({
    companyId: input.companyId,
    userId: input.userId,
    environment: input.environment,
    toolCalls: input.toolCalls,
    defaultStepSeq: input.stepSeq ?? null,
  })
  const result: WorkTaskArtifact[] = []
  for (const artifact of artifacts) {
    const enriched = input.environment === 'cloud' || artifact.sourceTool.startsWith('workspace.')
      ? await enrichArtifactFromWorkspace(store, input.companyId, input.userId, artifact)
      : artifact
    result.push(await upsertWorkTaskArtifact(store, taskId, enriched))
  }
  return result
}

/** 没有 plan_write 的短任务：补一份一步计划，让验收和事件流仍有共同落点。 */
async function ensureFallbackPlan(
  store: RelationalStore,
  taskId: string,
  runId: string | null,
  answerText: string,
  now: number,
): Promise<void> {
  const taskRow = await firstRow<TaskRow>(store, 'SELECT * FROM work_tasks WHERE id = ?', [taskId])
  if (!taskRow) throw new EabError(EC.NOT_FOUND, '工作任务不存在')
  const task = taskFromRow(taskRow)
  if (task.planId) return
  const planId = `plan_${randomUUID().slice(0, 12)}`
  const stepId = randomUUID()
  await store.execute(
    `INSERT INTO agent_plans
      (id, plan_key, company_id, user_id, session_id, trace_id, title, status, version,
       supersedes_id, task_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, 'succeeded', 1, NULL, ?, ?, ?)`,
    [
      planId,
      planId,
      task.companyId,
      task.userId,
      task.sessionId,
      text(task.title, 120) || '任务计划',
      taskId,
      now,
      now,
    ],
  )
  await store.execute(
    `INSERT INTO agent_plan_steps
      (id, plan_id, seq, title, detail, owner, status, phase, note, acceptance, artifact_ids_json, run_id, updated_at)
     VALUES (?, ?, 1, ?, '', 'main', 'done', '', ?, ?, '[]', ?, ?)`,
    [
      stepId,
      planId,
      '交付结果',
      text(answerText, 500) || '已完成本轮处理',
      '结果可被用户直接使用',
      runId,
      now,
    ],
  )
  await store.execute('UPDATE work_tasks SET plan_id = ?, updated_at = ? WHERE id = ?', [planId, now, taskId])
  await insertEvent(store, taskId, 'task.plan.created', {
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
export async function finishWorkTaskRun(
  store: RelationalStore,
  taskId: string,
  input: FinishWorkTaskRunInput,
): Promise<{ task: WorkTask; run: WorkTaskRun | null; acceptance: WorkTaskAcceptanceItem[] }> {
  const now = Date.now()
  const finished = await store.transaction(async (tx) => {
    const taskRow = await firstRow<TaskRow>(
      tx, 'SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL', [taskId],
    )
    if (!taskRow) throw new EabError(EC.NOT_FOUND, '工作任务已删除，忽略回合收尾')
    const task = taskFromRow(taskRow)
    const runRow = task.activeRunId
      ? await firstRow<RunRow>(tx, 'SELECT * FROM work_task_runs WHERE id = ?', [task.activeRunId])
      : input.runId
        ? await firstRow<RunRow>(
            tx, 'SELECT * FROM work_task_runs WHERE id = ? AND task_id = ?', [input.runId, taskId],
          )
        : undefined
    const runId = input.runId ?? runRow?.id ?? null
    if (input.plan) {
      // plan 事件可能已经在 emit 中同步过；这里再同步一次是幂等的。
      // 不调用 syncWorkTaskPlan 是为了避免在事务里再套事务，直接走同事务内部更新。
      await updatePlanSnapshot(tx, taskId, input.plan, runId, now)
    }
    let plan = await readPlan(tx, task.planId)
    if (!plan && input.outcome === 'agent_done') {
      await ensureFallbackPlan(tx, taskId, runId, input.answerText ?? '', now)
      plan = await readPlan(tx, task.planId)
    }
    if (input.toolCalls?.length) {
      await registerArtifactsInTransaction(
        tx,
        task,
        runId,
        input.toolCalls,
        activeStepSeq(plan),
        now,
      )
    }
    const artifacts = (await tx.query<ArtifactRow>(
      `SELECT * FROM work_task_artifacts WHERE task_id = ? AND status <> 'missing' ORDER BY created_at DESC`,
      [taskId],
    )).map(artifactFromRow)
    const missingApproval = await hasMissingApproval(tx, taskId)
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
      await tx.execute(
        `UPDATE agent_plans SET status = ?, updated_at = ? WHERE id = ?`,
        [planHasFailure(plan) ? 'failed' : 'succeeded', now, plan.id],
      )
    } else if (plan) {
      await tx.execute(
        `UPDATE agent_plans SET status = 'running', updated_at = ? WHERE id = ?`,
        [now, plan.id],
      )
    }
    const result = {
      summary,
      acceptanceStatus: evaluation.status,
      stepDone: plan?.steps.filter((step) => step.status === 'done' || step.status === 'skipped').length ?? 0,
      stepTotal: plan?.steps.length ?? 0,
      artifactCount: artifacts.length,
      stopReason: input.stopReason ?? '',
    }
    await tx.execute(
      `UPDATE work_tasks
          SET status = ?, acceptance_status = ?, acceptance_json = ?, result_summary = ?,
              result_json = ?, active_run_id = NULL, active_chat_run_id = NULL,
              updated_at = ?, completed_at = ?
        WHERE id = ?`,
      [
        next,
        evaluation.status,
        JSON.stringify(evaluation.items),
        summary,
        JSON.stringify(result),
        now,
        next === 'completed' ? now : null,
        taskId,
      ],
    )
    if (runRow) {
      await tx.execute(
        `UPDATE work_task_runs
            SET status = ?, finished_at = ?, stop_reason = ?, budget_json = ?, updated_at = ?
          WHERE id = ?`,
        [
          runStatus,
          now,
          text(input.stopReason, 300),
          JSON.stringify(input.budget ?? parseJson(runRow.budget_json, {})),
          now,
          runRow.id,
        ],
      )
    }
    await insertEvent(tx, taskId, 'task.acceptance.checked', {
      status: evaluation.status,
      items: evaluation.items,
      artifactCount: artifacts.length,
      missingApproval,
    }, runId, now)
    await insertEvent(tx, taskId, 'task.run.finished', {
      status: runStatus,
      taskStatus: next,
      summary,
      stopReason: text(input.stopReason, 300),
    }, runId, now)
    if (task.status !== next) {
      await insertEvent(tx, taskId, 'task.status.changed', {
        from: task.status,
        to: next,
        fromLabel: taskStatusLabel(task.status),
        toLabel: taskStatusLabel(next),
        reason: summary,
      }, runId, now)
    }
    return {
      task: taskFromRow(await readTaskRow(tx, task.companyId, task.userId, taskId)),
      run: runRow
        ? runFromRow(await firstRow<RunRow>(tx, 'SELECT * FROM work_task_runs WHERE id = ?', [runRow.id]) as RunRow)
        : null,
      acceptance: evaluation.items,
    }
  })
  notifyTaskSession(finished.task)
  return finished
}

/** 事务内部的计划快照更新；和 syncWorkTaskPlan 保持同一口径，但不再开事务。 */
async function updatePlanSnapshot(
  store: RelationalStore,
  taskId: string,
  plan: WorkTaskPlan,
  runId: string | null,
  now: number,
): Promise<void> {
  const taskRow = await firstRow<TaskRow>(store, 'SELECT * FROM work_tasks WHERE id = ?', [taskId])
  if (!taskRow) throw new EabError(EC.NOT_FOUND, '工作任务不存在')
  const task = taskFromRow(taskRow)
  const previous = await readPlan(store, task.planId)
  const normalized: WorkTaskPlan = {
    ...plan,
    taskId,
  }
  await ensurePlanPersisted(store, task, normalized, now)
  await store.execute(
    'UPDATE agent_plans SET task_id = ?, updated_at = ? WHERE id = ? AND (task_id IS NULL OR task_id = ?)',
    [taskId, now, plan.id, taskId],
  )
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
  await store.execute(
    `UPDATE work_tasks
        SET plan_id = ?, acceptance_json = ?, status = CASE
          WHEN status IN ('draft','planning') THEN 'running'
          ELSE status END,
            updated_at = ?
      WHERE id = ?`,
    [normalized.id, JSON.stringify(acceptance), now, taskId],
  )
  if (task.planId !== normalized.id) {
    await insertEvent(store, taskId, 'task.plan.updated', {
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
      await insertEvent(store, taskId, 'task.step.changed', {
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

async function registerArtifactsInTransaction(
  store: RelationalStore,
  task: WorkTask,
  runId: string | null,
  toolCalls: ReadonlyArray<AgentToolTraceLike>,
  stepSeq: number | null,
  now: number,
): Promise<void> {
  const extracted = extractTaskArtifactsFromToolCalls({
    companyId: task.companyId,
    userId: task.userId,
    environment: task.environment,
    toolCalls,
    defaultStepSeq: stepSeq,
  })
  for (const artifact of extracted) {
    const enriched = task.environment === 'cloud'
      ? await enrichArtifactFromWorkspace(store, task.companyId, task.userId, artifact)
      : artifact
    const existing = await firstRow<ArtifactRow>(
      store,
      `SELECT * FROM work_task_artifacts
        WHERE task_id = ? AND kind = ? AND COALESCE(file_id, '') = ? AND rel_path = ?`,
      [task.id, enriched.kind, enriched.fileId ?? '', enriched.relPath],
    )
    const id = existing?.id ?? `wta_${randomUUID()}`
    if (existing) {
      await store.execute(
        `UPDATE work_task_artifacts
            SET step_seq = COALESCE(?, step_seq), name = ?, mime = ?, size_bytes = ?,
                sha256 = ?, preview_json = ?, source_tool = ?, status = 'active', updated_at = ?
          WHERE id = ?`,
        [
          enriched.stepSeq,
          text(enriched.name, 200),
          text(enriched.mime, 120),
          enriched.sizeBytes,
          enriched.sha256,
          JSON.stringify(enriched.preview ?? {}),
          text(enriched.sourceTool, 80),
          now,
          id,
        ],
      )
    } else {
      await store.execute(
        `INSERT INTO work_task_artifacts
          (id, task_id, step_seq, kind, file_id, rel_path, name, mime, size_bytes,
           sha256, preview_json, status, source_tool, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        [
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
        ],
      )
    }
    await insertEvent(store, task.id, 'task.artifact.added', {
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
export async function markWorkTaskPaused(store: RelationalStore, taskId: string, reason: string): Promise<WorkTask> {
  return setWorkTaskStatus(store, taskId, 'paused', { reason, patch: { active_run_id: null, active_chat_run_id: null } })
}

export async function markWorkTaskCancelled(store: RelationalStore, taskId: string, reason: string): Promise<WorkTask> {
  return setWorkTaskStatus(store, taskId, 'cancelled', { reason, patch: { active_run_id: null, active_chat_run_id: null } })
}

/**
 * 批量调整任务手动顺序。前端把当前视图里任务的目标 id 顺序整包回传，
 * 服务端逐一校验归属当前公司/成员后，事务内按下标重写 sort_order（步长 100，便于后续相邻插入）。
 * 作用域隔离由前端保证（同一会话或同一项目内），这里不做跨会话限制。
 */
export async function reorderWorkTasks(
  store: RelationalStore,
  companyId: string,
  userId: string,
  orderedIds: readonly string[],
): Promise<WorkTask[]> {
  const ids = [...new Set(orderedIds.map((id) => String(id || '').trim()).filter(Boolean))]
  if (ids.length === 0) throw new EabError(EC.VALIDATION, '缺少任务顺序')
  if (ids.length > 500) throw new EabError(EC.VALIDATION, '单次排序任务过多')
  const now = Date.now()
  return store.transaction(async (tx) => {
    const rows = await Promise.all(ids.map((id) => readTaskRow(tx, companyId, userId, id)))
    const ordered: TaskRow[] = ids.map((id) => rows.find((row) => row.id === id)!)
    for (let index = 0; index < ordered.length; index += 1) {
      const sortOrder = index * 100 + 1
      await tx.execute(
        'UPDATE work_tasks SET sort_order = ?, updated_at = ? WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL',
        [sortOrder, now, ordered[index].id, companyId, userId],
      )
    }
    return ordered.map((row, index) =>
      taskFromRow({ ...row, sort_order: index * 100 + 1, updated_at: now } as TaskRow),
    )
  })
}

/**
 * 桌面端“全部任务”总览的跨会话手动顺序。
 *
 * 与项目内 reorderWorkTasks 分开存 board_sort_order：项目任务板仍按原 sort_order，
 * 这里只改全局看板顺序，也不更新 updated_at，任务时间保持真实活动时间。
 */
export async function reorderWorkTaskBoard(
  store: RelationalStore,
  companyId: string,
  userId: string,
  orderedIds: readonly string[],
): Promise<WorkTask[]> {
  const ids = [...new Set(orderedIds.map((id) => String(id || '').trim()).filter(Boolean))]
  if (ids.length === 0) throw new EabError(EC.VALIDATION, '缺少任务顺序')
  if (ids.length > 200) throw new EabError(EC.VALIDATION, '单次排序任务过多')
  return store.transaction(async (tx) => {
    const rows = await Promise.all(ids.map((id) => readTaskRow(tx, companyId, userId, id)))
    const ordered: TaskRow[] = ids.map((id) => rows.find((row) => row.id === id)!)
    for (let index = 0; index < ordered.length; index += 1) {
      await tx.execute(
        'UPDATE work_tasks SET board_sort_order = ? WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL',
        [index * 100 + 1, ordered[index].id, companyId, userId],
      )
    }
    return ordered.map((row) => taskFromRow(row))
  })
}

export async function renameWorkTask(
  store: RelationalStore,
  taskId: string,
  title: string,
): Promise<WorkTask> {
  const next = text(title, 60)
  if (!next) throw new EabError(EC.VALIDATION, '任务标题不能为空')
  const now = Date.now()
  return store.transaction(async (tx) => {
    const row = await firstRow<TaskRow>(
      tx, 'SELECT * FROM work_tasks WHERE id = ? AND deleted_at IS NULL', [taskId],
    )
    if (!row) throw new EabError(EC.NOT_FOUND, '工作任务不存在')
    const from = row.title
    await tx.execute('UPDATE work_tasks SET title = ?, updated_at = ? WHERE id = ?', [next, now, taskId])
    const countRow = await firstRow<{ n: number | string }>(
      tx,
      `SELECT COUNT(*) AS n FROM work_tasks
        WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL`,
      [row.company_id, row.user_id, row.session_id],
    )
    // 多任务会话的会话标题是项目标题，不能被单个任务改名带走；单任务会话保持旧同步行为。
    if (num(countRow?.n) <= 1) {
      await tx.execute(
        `UPDATE chat_sessions SET title = ?, updated_at = ?
          WHERE id = ? AND deleted_at IS NULL`,
        [next, now, row.session_id],
      )
    }
    await insertEvent(tx, taskId, 'task.renamed', { from, to: next }, null, now)
    return taskFromRow({ ...row, title: next, updated_at: now } as TaskRow)
  })
}

/**
 * 会话改名：多任务会话只改项目会话标题；单任务会话继续双写任务标题。
 * 这样项目驾驶舱的名字和某个任务的标题不再互相绑架。
 */
export async function renameConversationSession(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
  title: string,
): Promise<{ renamed: boolean; taskId: string | null }> {
  const next = text(title, 60)
  if (!next) throw new EabError(EC.VALIDATION, '标题不能为空')
  const now = Date.now()
  return store.transaction(async (tx) => {
    const changed = await tx.execute(
      `UPDATE chat_sessions SET title = ?, updated_at = ?
        WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
      [next, now, sessionId, companyId, userId],
    )
    if (changed.changes === 0) throw new EabError(EC.NOT_FOUND, '会话不存在或已删除')
    const tasks = await tx.query<TaskRow>(
      `SELECT * FROM work_tasks
        WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
        ORDER BY updated_at DESC, created_at DESC`,
      [companyId, userId, sessionId],
    )
    if (tasks.length === 0) return { renamed: true, taskId: null }
    if (tasks.length > 1) return { renamed: true, taskId: null }
    const task = tasks[0]
    const from = task.title
    await tx.execute('UPDATE work_tasks SET title = ?, updated_at = ? WHERE id = ?', [next, now, task.id])
    await insertEvent(tx, task.id, 'task.renamed', { from, to: next }, null, now)
    return { renamed: true, taskId: task.id }
  })
}

async function softDeleteTaskRow(
  store: RelationalStore,
  companyId: string,
  row: TaskRow,
  reason: string,
  now: number,
  sessionDeleted: boolean,
): Promise<number> {
  // 事件先写，任务再打墓碑；事件表保留审计，但详情查询只认 deleted_at IS NULL。
  await insertEvent(store, row.id, 'task.deleted', {
    reason: text(reason, 300) || '用户删除了任务',
    sessionDeleted,
    statusBefore: row.status,
  }, null, now)

  const runs = await store.execute(
    `UPDATE work_task_runs
        SET status = 'cancelled', finished_at = ?, stop_reason = ?, updated_at = ?
      WHERE task_id = ? AND status IN ('running', 'waiting_user')`,
    [now, text(reason, 300) || '用户删除了任务', now, row.id],
  )
  const cancelledRuns = runs.changes

  await store.execute(
    `UPDATE approvals
        SET status = 'cancelled', reason = ?, decided_by = 'system:task-deleted', decided_at = ?
      WHERE company_id = ? AND work_task_id = ? AND status = 'pending'`,
    [text(reason, 300) || '用户删除了任务', now, companyId, row.id],
  )

  await store.execute(
    `UPDATE work_task_permissions
        SET revoked_at = COALESCE(revoked_at, ?)
      WHERE task_id = ?`,
    [now, row.id],
  )

  // 子 Agent 任务没有独立取消通道时先落 cancelled，避免删除后还在队列里继续派发。
  await store.execute(
    `UPDATE agent_tasks
        SET status = 'cancelled', finished_at = ?, error = ?, updated_at = ?
      WHERE work_task_id = ? AND status IN ('queued','running')`,
    [now, '父任务已删除', now, row.id],
  )

  await store.execute(
    `UPDATE work_tasks
        SET status = 'cancelled', active_run_id = NULL, active_chat_run_id = NULL,
            deleted_at = ?, updated_at = ?
      WHERE id = ?`,
    [now, now, row.id],
  )
  return cancelledRuns
}

/**
 * 删除单个任务：只删这一条，保留同一会话的其他任务；当前任务被删时把当前指针落到剩余任务上。
 * 调用方负责事务边界。
 */
export async function softDeleteWorkTask(
  store: RelationalStore,
  companyId: string,
  userId: string,
  taskId: string,
  reason: string,
  now = Date.now(),
): Promise<{ taskId: string; cancelledRuns: number; activeTaskId: string | null }> {
  const row = await firstRow<TaskRow>(
    store,
    `SELECT * FROM work_tasks
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    [taskId, companyId, userId],
  )
  if (!row) throw new EabError(EC.NOT_FOUND, '任务不存在或已删除')
  const cancelledRuns = await softDeleteTaskRow(store, companyId, row, reason, now, false)

  const active = await firstRow<{ active_task_id: string | null }>(
    store,
    `SELECT active_task_id FROM chat_sessions
      WHERE id = ? AND company_id = ? AND user_id = ?`,
    [row.session_id, companyId, userId],
  )
  let nextActiveTaskId = active?.active_task_id && active.active_task_id !== taskId
    ? active.active_task_id
    : null
  if (!nextActiveTaskId) {
    const remaining = await firstRow<{ id: string }>(
      store,
      `SELECT id FROM work_tasks
        WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
        ORDER BY sort_order ASC, task_seq DESC, updated_at DESC LIMIT 1`,
      [companyId, userId, row.session_id],
    )
    nextActiveTaskId = remaining?.id ?? null
  }
  await setSessionActiveTask(store, companyId, userId, row.session_id, nextActiveTaskId, now)
  return { taskId, cancelledRuns, activeTaskId: nextActiveTaskId }
}

/**
 * 删除会话时软删该会话下的全部任务。调用方必须在同一个事务里执行，
 * 这样会话、任务、运行、审批、权限要么一起成功，要么一起回滚。
 */
export async function softDeleteWorkTaskForSession(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
  reason: string,
  now = Date.now(),
): Promise<{ taskId: string | null; taskIds: string[]; cancelledRuns: number }> {
  const rows = await store.query<TaskRow>(
    `SELECT * FROM work_tasks
      WHERE company_id = ? AND user_id = ? AND session_id = ? AND deleted_at IS NULL
      ORDER BY sort_order ASC, task_seq ASC, created_at ASC`,
    [companyId, userId, sessionId],
  )
  if (rows.length === 0) return { taskId: null, taskIds: [], cancelledRuns: 0 }

  let cancelledRuns = 0
  for (const row of rows) {
    cancelledRuns += await softDeleteTaskRow(store, companyId, row, reason, now, true)
  }

  await store.execute(
    `UPDATE chat_sessions SET active_task_id = NULL, updated_at = ?
      WHERE id = ? AND company_id = ? AND user_id = ?`,
    [now, sessionId, companyId, userId],
  )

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

export function isTerminalWorkTaskStatus(status: WorkTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}
