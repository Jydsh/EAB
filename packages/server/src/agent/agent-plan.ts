import { randomUUID } from 'node:crypto'
import { EC, EabError } from '@eab/domain'
import type { RelationalStore } from '../backends/relational-store.js'

export const AGENT_PLAN_MAX_STEPS = 7

export type AgentPlanStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'
export type AgentPlanStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

/** 任务阶段只描述“这一步属于哪一段”，不替代步骤状态。 */
export const AGENT_PLAN_PHASES = [
  'requirements',
  'design',
  'development',
  'testing',
  'acceptance',
] as const
export type AgentPlanPhase = typeof AGENT_PLAN_PHASES[number]

export interface AgentPlanStepInput {
  readonly title: string
  readonly detail?: string
  readonly owner?: string
  readonly status?: AgentPlanStepStatus
  readonly phase?: AgentPlanPhase | null
  /** 这一步做完时拿什么验收；不填时由任务层按标题补一条可核对标准。 */
  readonly acceptance?: string | null
}

export interface AgentPlanStepView {
  readonly id: string
  readonly seq: number
  readonly title: string
  readonly detail: string
  readonly owner: string
  readonly status: AgentPlanStepStatus
  readonly phase: AgentPlanPhase | ''
  readonly note: string
  readonly acceptance: string
  readonly artifactIds: ReadonlyArray<string>
  readonly runId: string | null
  readonly updatedAt: number
}

export interface AgentPlanVersionSummary {
  readonly id: string
  readonly version: number
  readonly status: AgentPlanStatus
  readonly createdAt: number
  readonly updatedAt: number
}

export interface AgentPlanView {
  readonly id: string
  readonly planKey: string
  readonly sessionId: string | null
  readonly traceId: string | null
  readonly title: string
  readonly status: AgentPlanStatus
  readonly version: number
  readonly steps: ReadonlyArray<AgentPlanStepView>
  readonly versions: ReadonlyArray<AgentPlanVersionSummary>
  readonly taskId: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

interface PlanRow {
  id: string
  plan_key: string
  company_id: string
  user_id: string
  session_id: string | null
  trace_id: string | null
  title: string
  status: AgentPlanStatus
  version: number
  supersedes_id: string | null
  task_id: string | null
  created_at: number
  updated_at: number
}

interface PlanStepRow {
  id: string
  plan_id: string
  seq: number
  title: string
  detail: string
  owner: string
  status: AgentPlanStepStatus
  phase: string
  note: string
  acceptance: string
  artifact_ids_json: string
  run_id: string | null
  updated_at: number
}

export interface WriteAgentPlanInput {
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string
  readonly traceId?: string | null
  readonly planKey?: string | null
  readonly title?: string | null
  /** 工作任务 id；普通对话计划为 null。 */
  readonly taskId?: string | null
  readonly steps: ReadonlyArray<AgentPlanStepInput>
}

export interface UpdateAgentPlanStepInput {
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string
  readonly traceId?: string | null
  readonly planKey?: string | null
  readonly seq: number
  readonly status: AgentPlanStepStatus
  readonly note?: string | null
}

export interface AgentPlanSnapshotStepInput {
  readonly id: string
  readonly seq: number
  readonly title: string
  readonly detail?: string | null
  readonly owner?: string | null
  readonly status: AgentPlanStepStatus
  readonly phase?: AgentPlanPhase | null
  readonly note?: string | null
  readonly acceptance?: string | null
  readonly artifactIds?: ReadonlyArray<string>
  readonly runId?: string | null
  readonly updatedAt?: number
}

/** 工作任务事件里的计划快照；只补缺失行，不覆盖 plan.write 已经写入的真实计划。 */
export interface EnsureAgentPlanSnapshotInput {
  readonly id: string
  readonly planKey: string
  readonly companyId: string
  readonly userId: string
  readonly sessionId?: string | null
  readonly traceId?: string | null
  readonly title: string
  readonly status: AgentPlanStatus
  readonly version: number
  readonly taskId?: string | null
  readonly createdAt?: number
  readonly updatedAt?: number
  readonly steps: ReadonlyArray<AgentPlanSnapshotStepInput>
}

function trimText(value: unknown, max: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function parseStringArray(raw: string): string[] {
  try {
    const value = JSON.parse(raw || '[]')
    return Array.isArray(value) ? value.map((item) => String(item || '').trim()).filter(Boolean) : []
  } catch {
    return []
  }
}

function allowedStatus(value: unknown): AgentPlanStepStatus {
  return value === 'running' || value === 'done' || value === 'failed' || value === 'skipped'
    ? value
    : 'pending'
}

/** 兼容模型直接写中文阶段名；无法识别时留空，不用推测伪造阶段。 */
function allowedPhase(value: unknown): AgentPlanPhase | '' {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if ((AGENT_PLAN_PHASES as ReadonlyArray<string>).includes(text)) return text as AgentPlanPhase
  const aliases: Record<string, AgentPlanPhase> = {
    需求: 'requirements',
    需求梳理: 'requirements',
    设计: 'design',
    方案设计: 'design',
    开发: 'development',
    开发实现: 'development',
    测试: 'testing',
    测试验证: 'testing',
    验收: 'acceptance',
    验收交付: 'acceptance',
  }
  return aliases[text] ?? ''
}

function derivePlanStatus(steps: ReadonlyArray<{ status: AgentPlanStepStatus }>): AgentPlanStatus {
  if (steps.some((step) => step.status === 'failed')) return 'failed'
  if (steps.length > 0 && steps.every((step) => step.status === 'done' || step.status === 'skipped')) {
    return 'succeeded'
  }
  return 'running'
}

/** PG BIGINT 由 pg 驱动返回字符串，SQLite 返回 number；计划视图统一转回 number。 */
function num(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

async function planFromRow(store: RelationalStore, row: PlanRow): Promise<AgentPlanView> {
  const [stepRows, versionRows] = await Promise.all([
    store.query<PlanStepRow>('SELECT * FROM agent_plan_steps WHERE plan_id = ? ORDER BY seq', [row.id]),
    store.query<{
      id: string
      version: number
      status: AgentPlanStatus
      created_at: number
      updated_at: number
    }>(
      `SELECT id, version, status, created_at, updated_at
         FROM agent_plans
        WHERE company_id = ? AND plan_key = ?
        ORDER BY version DESC
        LIMIT 10`,
      [row.company_id, row.plan_key],
    ),
  ])
  return {
    id: row.id,
    planKey: row.plan_key,
    sessionId: row.session_id,
    traceId: row.trace_id,
    title: row.title,
    status: row.status,
    version: num(row.version),
    steps: stepRows.map((step) => ({
      id: step.id,
      seq: num(step.seq),
      title: step.title,
      detail: step.detail,
      owner: step.owner,
      status: step.status,
      phase: allowedPhase(step.phase),
      note: step.note,
      acceptance: step.acceptance || '',
      artifactIds: parseStringArray(step.artifact_ids_json),
      runId: step.run_id,
      updatedAt: num(step.updated_at),
    })),
    versions: versionRows.map((version) => ({
      id: version.id,
      version: num(version.version),
      status: version.status,
      createdAt: num(version.created_at),
      updatedAt: num(version.updated_at),
    })),
    taskId: row.task_id ?? null,
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  }
}

async function latestPlan(
  store: RelationalStore,
  companyId: string,
  planKey: string,
): Promise<PlanRow | undefined> {
  const rows = await store.query<PlanRow>(
    'SELECT * FROM agent_plans WHERE company_id = ? AND plan_key = ? ORDER BY version DESC LIMIT 1',
    [companyId, planKey],
  )
  return rows[0]
}

async function latestSessionPlan(
  store: RelationalStore,
  companyId: string,
  userId: string,
  sessionId: string,
): Promise<PlanRow | undefined> {
  const rows = await store.query<PlanRow>(
    `SELECT * FROM agent_plans
      WHERE company_id = ? AND user_id = ? AND session_id = ?
      ORDER BY updated_at DESC, version DESC
      LIMIT 1`,
    [companyId, userId, sessionId],
  )
  return rows[0]
}

/** 写一份计划；同一 planKey 再写一次会生成新版本，旧版本与旧步骤保留。 */
export async function writeAgentPlan(
  store: RelationalStore,
  input: WriteAgentPlanInput,
): Promise<AgentPlanView> {
  const sessionId = input.sessionId.trim()
  const companyId = input.companyId.trim()
  const userId = input.userId.trim()
  if (!sessionId) throw new EabError(EC.VALIDATION, '计划必须绑定一个对话会话')
  if (!companyId || !userId) throw new EabError(EC.VALIDATION, '缺少计划归属的公司或成员')
  const steps = input.steps.map((step, index) => {
    const title = trimText(step.title, 120)
    if (!title) throw new EabError(EC.VALIDATION, `计划第 ${index + 1} 步缺少标题`)
    return {
      title,
      detail: trimText(step.detail, 300),
      owner: trimText(step.owner, 40),
      status: allowedStatus(step.status),
      phase: allowedPhase(step.phase),
      acceptance: trimText(step.acceptance, 300),
    }
  })
  if (steps.length === 0) throw new EabError(EC.VALIDATION, '计划至少要一步')
  if (steps.length > AGENT_PLAN_MAX_STEPS) {
    throw new EabError(EC.VALIDATION, `计划最多 ${AGENT_PLAN_MAX_STEPS} 步；请合并或拆成两轮任务`)
  }

  const providedKey = trimText(input.planKey, 64)
  const planKey = providedKey || `plan_${randomUUID().slice(0, 12)}`
  const now = Date.now()
  const status = derivePlanStatus(steps)

  return store.transaction(async (tx) => {
    // 版本号在事务内读取：SQLite 由 BEGIN IMMEDIATE 串行化；PG 由 (company_id, plan_key, version) 唯一约束兜底。
    const previous = await latestPlan(tx, companyId, planKey)
    if (previous && (previous.user_id !== userId || (previous.session_id ?? '') !== sessionId)) {
      throw new EabError(EC.FORBIDDEN, '这份计划不属于当前会话，不能改写')
    }
    const version = previous ? num(previous.version) + 1 : 1
    const title = trimText(input.title, 120) || previous?.title || '任务计划'
    const planId = randomUUID()
    await tx.execute(
      `INSERT INTO agent_plans
        (id, plan_key, company_id, user_id, session_id, trace_id, title, status, version, supersedes_id, task_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        planId,
        planKey,
        companyId,
        userId,
        sessionId,
        input.traceId ?? null,
        title,
        status,
        version,
        previous?.id ?? null,
        input.taskId ?? previous?.task_id ?? null,
        now,
        now,
      ],
    )
    for (const [index, step] of steps.entries()) {
      await tx.execute(
        `INSERT INTO agent_plan_steps
          (id, plan_id, seq, title, detail, owner, status, phase, note, acceptance, artifact_ids_json, run_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, '[]', ?, ?)`,
        [
          randomUUID(),
          planId,
          index + 1,
          step.title,
          step.detail,
          step.owner,
          step.status,
          step.phase,
          step.acceptance,
          input.traceId ?? null,
          now,
        ],
      )
    }
    const rows = await tx.query<PlanRow>('SELECT * FROM agent_plans WHERE id = ?', [planId])
    const row = rows[0]
    if (!row) throw new EabError(EC.NOT_FOUND, '计划写入后读取失败')
    return planFromRow(tx, row)
  })
}

/** 更新某一步状态，并重新推导整份计划状态。 */
export async function updateAgentPlanStep(
  store: RelationalStore,
  input: UpdateAgentPlanStepInput,
): Promise<AgentPlanView> {
  const companyId = input.companyId.trim()
  const userId = input.userId.trim()
  const sessionId = input.sessionId.trim()
  if (!sessionId) throw new EabError(EC.VALIDATION, '更新计划步骤必须绑定对话会话')
  const planKey = trimText(input.planKey, 64)
  const row = planKey
    ? await latestPlan(store, companyId, planKey)
    : await latestSessionPlan(store, companyId, userId, sessionId)
  if (!row) throw new EabError(EC.NOT_FOUND, '当前会话还没有任务计划；先调用 plan_write 写计划')
  if (row.user_id !== userId || (row.session_id ?? '') !== sessionId) {
    throw new EabError(EC.FORBIDDEN, '这份计划不属于当前会话，不能更新')
  }
  const seq = Math.floor(Number(input.seq))
  if (!Number.isFinite(seq) || seq < 1 || seq > AGENT_PLAN_MAX_STEPS) {
    throw new EabError(EC.VALIDATION, `计划步骤序号必须是 1–${AGENT_PLAN_MAX_STEPS}`)
  }
  if (!['pending', 'running', 'done', 'failed', 'skipped'].includes(input.status)) {
    throw new EabError(EC.VALIDATION, `计划步骤状态不合法: ${String(input.status)}`)
  }
  const stepRows = await store.query<PlanStepRow>(
    'SELECT * FROM agent_plan_steps WHERE plan_id = ? AND seq = ?',
    [row.id, seq],
  )
  const step = stepRows[0]
  if (!step) throw new EabError(EC.NOT_FOUND, `计划第 ${seq} 步不存在`)
  const now = Date.now()

  return store.transaction(async (tx) => {
    await tx.execute(
      'UPDATE agent_plan_steps SET status = ?, note = ?, run_id = ?, updated_at = ? WHERE id = ?',
      [input.status, trimText(input.note, 500), input.traceId ?? step.run_id, now, step.id],
    )
    const steps = await tx.query<{ status: AgentPlanStepStatus }>(
      'SELECT status FROM agent_plan_steps WHERE plan_id = ?',
      [row.id],
    )
    const status = derivePlanStatus(steps)
    await tx.execute(
      'UPDATE agent_plans SET status = ?, updated_at = ?, trace_id = COALESCE(?, trace_id) WHERE id = ?',
      [status, now, input.traceId ?? null, row.id],
    )
    const updatedRows = await tx.query<PlanRow>('SELECT * FROM agent_plans WHERE id = ?', [row.id])
    const updated = updatedRows[0]
    if (!updated) throw new EabError(EC.NOT_FOUND, '计划更新后读取失败')
    return planFromRow(tx, updated)
  })
}

/** 员工端读取当前会话最新计划；没有时返回 null。 */
export async function getCurrentAgentPlan(
  store: RelationalStore,
  input: { companyId: string; userId: string; sessionId: string; planKey?: string | null },
): Promise<AgentPlanView | null> {
  const planKey = trimText(input.planKey, 64)
  const row = planKey
    ? await latestPlan(store, input.companyId, planKey)
    : await latestSessionPlan(store, input.companyId, input.userId, input.sessionId)
  if (!row) return null
  if (row.user_id !== input.userId || (row.session_id ?? '') !== input.sessionId) return null
  return planFromRow(store, row)
}

/** 按计划 id 读取完整视图；工作任务详情和事件快照共用。 */
export async function getAgentPlanById(
  store: RelationalStore,
  planId: string,
): Promise<AgentPlanView | null> {
  const rows = await store.query<PlanRow>('SELECT * FROM agent_plans WHERE id = ?', [planId])
  const row = rows[0]
  return row ? planFromRow(store, row) : null
}

/**
 * 计划快照补写：计划或步骤缺失时插入，已有真实计划不覆盖。
 * 用于工作任务事件可能先于 plan.write 到达的场景，也用于没有 plan_write 的短任务兜底。
 */
export async function ensureAgentPlanSnapshot(
  store: RelationalStore,
  input: EnsureAgentPlanSnapshotInput,
): Promise<AgentPlanView> {
  const now = input.updatedAt ?? Date.now()
  return store.transaction(async (tx) => {
    await tx.execute(
      `INSERT INTO agent_plans
        (id, plan_key, company_id, user_id, session_id, trace_id, title, status,
         version, supersedes_id, task_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [
        input.id,
        input.planKey,
        input.companyId,
        input.userId,
        input.sessionId ?? null,
        input.traceId ?? null,
        input.title,
        input.status,
        input.version,
        input.taskId ?? null,
        input.createdAt ?? now,
        now,
      ],
    )
    for (const step of input.steps) {
      await tx.execute(
        `INSERT INTO agent_plan_steps
          (id, plan_id, seq, title, detail, owner, status, phase, note,
           acceptance, artifact_ids_json, run_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
        [
          step.id,
          input.id,
          step.seq,
          step.title,
          trimText(step.detail, 300),
          trimText(step.owner, 40),
          step.status,
          allowedPhase(step.phase),
          trimText(step.note, 500),
          trimText(step.acceptance, 300),
          JSON.stringify(step.artifactIds ?? []),
          step.runId ?? null,
          step.updatedAt ?? now,
        ],
      )
    }
    await tx.execute(
      `UPDATE agent_plans
          SET task_id = COALESCE(task_id, ?), updated_at = ?
        WHERE id = ?`,
      [input.taskId ?? null, now, input.id],
    )
    const rows = await tx.query<PlanRow>('SELECT * FROM agent_plans WHERE id = ?', [input.id])
    const row = rows[0]
    if (!row) throw new EabError(EC.NOT_FOUND, '计划快照写入后读取失败')
    return planFromRow(tx, row)
  })
}

/** 只改计划状态；任务收尾在计划步骤和验收都确定后调用。 */
export async function setAgentPlanStatus(
  store: RelationalStore,
  planId: string,
  status: AgentPlanStatus,
  now = Date.now(),
): Promise<void> {
  await store.execute('UPDATE agent_plans SET status = ?, updated_at = ? WHERE id = ?', [status, now, planId])
}
