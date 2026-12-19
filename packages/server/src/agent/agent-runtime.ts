/**
 * 多 Agent 运行树：一次对话回合是一个根 run，agent.spawn 派生的子任务各有独立
 * runId 和独立会话锁 key。父子只通过 parent_run_id 关联；取消父 run 会级联取消子 run。
 *
 * 数据库只保存可回看的轨迹（agent_runs / agent_steps）；进程内 Map 负责正在运行的
 * AbortController、父子关系和取消传播。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Db } from '@eab/storage'
import type { TeamFormationDecision } from './agent-team-formation.js'
import { toolSlowThresholdMs } from '../tool/tool-metrics.js'
import { KeyedMutex } from '../runtime/concurrency.js'
import { SqliteChatStore } from '../backends/sqlite-chat-store.js'
import type { ChatTxStore } from '../chat/chat-tx-store.js'
import {
  acquireCoordinationLock,
  clearRunAlive,
  isRunAlive,
  markRunAlive,
} from '../backends/coordination.js'

export type AgentRunStatus = 'running' | 'suspended' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export type AgentStepKind = 'tool' | 'agent' | 'model'
export type AgentStepEffect = 'read' | 'write' | 'external'

export interface AgentRunInput {
  readonly id?: string
  readonly companyId: string
  readonly userId: string
  readonly parentRunId?: string | null
  readonly agentId?: string
  readonly title?: string | null
  readonly modelId?: string | null
  readonly sessionId?: string | null
  readonly budget?: number | null
  readonly startedAt?: number
}

export interface AgentRunFinishOptions {
  readonly stopReason?: string | null
  readonly partial?: boolean
}

export interface AgentRunHandle {
  readonly id: string
  readonly signal: AbortSignal
  /** 结束时调用：更新数据库状态并解除进程内登记。 */
  finish(status: AgentRunStatus, error?: string | null, spentTokens?: number, options?: AgentRunFinishOptions): void
}

export interface AgentStepInput {
  readonly runId: string
  readonly seq: number
  readonly kind: AgentStepKind
  readonly toolId?: string | null
  readonly name?: string | null
  readonly status: 'running' | 'done' | 'error' | 'cancelled'
  readonly args?: unknown
  readonly inputHash?: string | null
  readonly outputRef?: string | null
  readonly effectScope?: AgentStepEffect | null
  readonly resultSummary?: string | null
  readonly durationMs?: number
  readonly committedAt?: number | null
}

export interface AgentStepFinishInput {
  readonly status: 'done' | 'error' | 'cancelled'
  readonly resultSummary?: string | null
  readonly outputRef?: string | null
  readonly durationMs?: number
  readonly committedAt?: number | null
}

export interface AgentRunFormation extends TeamFormationDecision {
  /** 文本判定为可编队后，是否真的被环境条件放行并强制了本轮第一次工具调用。 */
  readonly applied: boolean
  /** applied=false 时，是哪些运行时条件拦住了强制编队。 */
  readonly blockedBy: readonly string[]
  /** 判定写入时间。 */
  readonly decidedAt: number
  /** 实际成功建出的子任务数；模型没有调用 agent_spawn 时保持 undefined。 */
  readonly spawnedAgents?: number
}

export interface AgentRunRecord {
  readonly id: string
  readonly parentRunId: string | null
  readonly agentId: string
  readonly title: string | null
  readonly modelId: string | null
  readonly sessionId: string | null
  readonly status: AgentRunStatus
  readonly budget: number | null
  readonly spentTokens: number
  readonly error: string | null
  readonly formation: AgentRunFormation | null
  readonly startedAt: number
  readonly endedAt: number | null
  readonly depth: number
  readonly steps: ReadonlyArray<{
    readonly id: string
    readonly seq: number
    readonly kind: string
    readonly toolId: string | null
    readonly name: string | null
    readonly status: string
    readonly resultSummary: string | null
    readonly durationMs: number
  }>
}

interface ActiveRun {
  readonly id: string
  readonly controller: AbortController
  readonly parentRunId: string | null
  readonly children: Set<string>
  readonly signal?: AbortSignal
  readonly abortListener?: () => void
  readonly startedAt: number
  heartbeatTimer?: ReturnType<typeof setInterval>
}

const activeRuns = new Map<string, ActiveRun>()
/** 仅在协作层不可用时使用的本地锁；正常情况下 acquireAgentSessionLock 会优先走 Redis。 */
export const agentSessionLocks = new KeyedMutex()

/**
 * 同一会话的回合互斥。
 *
 * Redis 在线时用分布式锁（跨进程生效，长回合自动续租）；离线时退化为进程内 KeyedMutex。
 */
export async function acquireAgentSessionLock(sessionId: string, signal?: AbortSignal): Promise<() => void> {
  const lease = await acquireCoordinationLock(`agent:session:${sessionId}`, {
    ttlMs: 180_000,
    waitMs: 120_000,
    signal,
  })
  return () => lease.release()
}

function removeRun(id: string): void {
  const run = activeRuns.get(id)
  if (!run) return
  if (run.heartbeatTimer) clearInterval(run.heartbeatTimer)
  if (run.signal && run.abortListener) run.signal.removeEventListener('abort', run.abortListener)
  if (run.parentRunId) activeRuns.get(run.parentRunId)?.children.delete(id)
  activeRuns.delete(id)
  void clearRunAlive(id)
}

/**
 * 从外部强制收尾一个仍挂在 running 的 run。
 *
 * 后台唤醒轮必须有自己的兜底：只依赖 `run.finish()` 时，如果插件上游一直
 * 不返回、AbortSignal 也没能打断底层连接，`agent_runs` 会永久停在 running，
 * 等待中的子 Agent 就会被 `wakeParentForBackground()` 无限重试下去。
 */
export function forceFailAgentRun(db: Db, runId: string, error: string): boolean {
  const active = activeRuns.get(runId)
  try {
    active?.controller.abort(new Error(error))
  } catch {
    // abort 失败不阻止写终态。
  }
  try {
    const result = db.prepare(
      `UPDATE agent_runs
          SET status = 'failed', error = ?, ended_at = ?
        WHERE id = ? AND status = 'running'`,
    ).run(error, Date.now(), runId)
    return Number(result.changes ?? 0) > 0
  } catch {
    return false
  } finally {
    removeRun(runId)
  }
}

/** 标记某一棵 run 树为 cancelled；正在执行的子任务由 AbortSignal 真正中断。 */
export function cancelAgentRunTree(db: Db, rootRunId: string, reason = '任务已取消'): string[] {  const cancelled: string[] = []
  const visit = (id: string): void => {
    const run = activeRuns.get(id)
    if (run) {
      cancelled.push(id)
      run.controller.abort()
      for (const child of [...run.children]) visit(child)
    }
    try {
      db.prepare(`UPDATE agent_runs SET status = 'cancelled', error = ?, ended_at = ? WHERE id = ? AND status = 'running'`)
        .run(reason, Date.now(), id)
    } catch {
      // 运行树接口是补充观测，不能因为撤消失败影响主流程。
    }
  }
  visit(rootRunId)
  return cancelled
}

/**
 * 启动时清理僵尸 run：库里还是 running、但心跳已经不存在的行，说明对应的进程
 * 已经退出（或重启前没来得及收尾）。
 *
 * - 根网页回合标 `interrupted`，并在原会话里补一条可见提示，不再静默当作 cancelled；
 * - 子 run 由父级团队任务收尾，仍标 cancelled；
 * - 多实例部署时，其它实例正在跑的 run 有心跳，不会被误杀。
 */
export type RootInterruptPhase =
  | 'awaiting_approval'
  | 'tool_running'
  | 'unknown_side_effect'
  | 'streaming'

export async function sweepOrphanAgentRuns(db: Db, chatTx?: ChatTxStore): Promise<number> {
  const rows = db.prepare(
    `SELECT id, parent_run_id, company_id, user_id, session_id, checkpoint_seq
       FROM agent_runs WHERE status = 'running'`,
  ).all() as unknown as Array<{
    id: string
    parent_run_id: string | null
    company_id: string
    user_id: string
    session_id: string | null
    checkpoint_seq: number
  }>
  if (rows.length === 0) return 0
  const update = db.prepare(
    `UPDATE agent_runs
        SET status = ?, error = ?, ended_at = ?, stop_reason = ?
      WHERE id = ? AND status = 'running'`,
  )
  let swept = 0
  for (const row of rows) {
    if (await isRunAlive(row.id)) continue
    const root = !row.parent_run_id
    const now = Date.now()
    // 根网页回合不能一律当作“重新发送”：审批中的回合要保住待办，
    // 写工具半途的回合要先对账，只有最后一步已收口的流式回合能安全续跑。
    const phase = root ? classifyRootInterrupt(db, row.id) : 'streaming'
    update.run(
      root ? 'interrupted' : 'cancelled',
      root ? rootInterruptError(phase) : '实例已退出，任务未正常结束',
      now,
      root ? phase : 'interrupted',
      row.id,
    )
    swept += 1
    if (root && row.session_id) notifyInterruptedTurn(db, row, phase, chatTx)
  }
  return swept
}

function pendingApprovalForRun(db: Db, runId: string, now: number): boolean {
  const marker = `%"runId":"${runId}"%`
  const row = db.prepare(
    `SELECT 1 FROM approvals
      WHERE status = 'pending' AND payload_json LIKE ?
        AND (expires_at IS NULL OR expires_at > ?)
      LIMIT 1`,
  ).get(marker, now)
  return Boolean(row)
}

function classifyRootInterrupt(db: Db, runId: string): RootInterruptPhase {
  if (pendingApprovalForRun(db, runId, Date.now())) return 'awaiting_approval'
  try {
    const step = db.prepare(
      `SELECT status, effect_scope FROM agent_steps
        WHERE run_id = ? ORDER BY seq DESC LIMIT 1`,
    ).get(runId) as { status: string; effect_scope: string | null } | undefined
    if (step?.status === 'running') {
      return step.effect_scope === 'write' || step.effect_scope === 'external'
        ? 'unknown_side_effect'
        : 'tool_running'
    }
  } catch {
    // agent_steps 不存在时按普通流式中断处理，交给检查点判定能否续跑。
  }
  return 'streaming'
}

function rootInterruptError(phase: RootInterruptPhase): string {
  if (phase === 'awaiting_approval') return '服务重启前有待处理审批，审批单已保留'
  if (phase === 'unknown_side_effect') return '服务重启前写工具未收口，需要先核对副作用'
  if (phase === 'tool_running') return '服务重启前工具执行中，结果未知，请重试该步'
  return '服务重启前回合中断，检查点已保留'
}

/** 给中断的根回合补一条可见提示；重复扫描不会重复插入。 */
function notifyInterruptedTurn(
  db: Db,
  row: {
    id: string
    company_id: string
    user_id: string
    session_id: string | null
    checkpoint_seq: number
  },
  phase: RootInterruptPhase,
  chatTx?: ChatTxStore,
): void {
  if (!row.session_id) return
  try {
    const marker = `%"runId":"${row.id}"%`
    const existing = db.prepare(
      `SELECT 1 FROM chat_messages
        WHERE session_id = ? AND meta_json LIKE ?
        LIMIT 1`,
    ).get(row.session_id, marker)
    if (existing) return
    const text =
      phase === 'awaiting_approval'
        ? '这一轮在服务重启前中断，审批单仍然有效。刷新会话后可以继续处理这张审批卡。'
        : phase === 'unknown_side_effect'
          ? '这一轮在服务重启前中断，最后一步写操作可能已经执行。请先核对结果，不要直接重发同一操作。'
          : phase === 'tool_running'
            ? '这一轮在服务重启前中断，最后一步工具结果未知。请确认该步状态后再重试，不要重复写操作。'
            : row.checkpoint_seq > 0
              ? '这一轮在服务重启前中断，检查点已保留。服务会在启动后尝试从检查点继续。'
              : '这一轮在服务重启前中断，没有留下可续跑的检查点，请重新发送一次。'
    ;(chatTx ?? new SqliteChatStore(db)).txCreateMessage({
      id: randomUUID(),
      companyId: row.company_id,
      sessionId: row.session_id,
      userId: row.user_id,
      role: 'assistant',
      text,
      metaJson: JSON.stringify({ kind: 'runtime_interrupted', runId: row.id }),
      createdAt: Date.now(),
    })
  } catch (error) {
    // 提示只是体验补丁；用户/会话约束导致写不进去时，run 状态仍然准确。
    console.warn('[eab] 中断回合提示写入失败：', (error as Error).message)
  }
}

/**
 * 对话内慢工具后台化的地基：把一次 run 挂起，等后台作业回填结果。
 *
 * - 只有 running 的 run 能被挂起（重复挂起返回 false）；
 * - `resume_state_json` 由调用方决定内容（消息游标、已发生的工具调用、预算余量等），
 *   这里只负责存和取，不解释业务字段；
 * - 挂起中的 run **没有心跳**，因此不能交给 `sweepOrphanAgentRuns` 判死，
 *   由 `sweepSuspendedRuns` 按后台作业的终态单独收尾。
 */
export interface SuspendRunInput {
  readonly jobId: string
  readonly state: unknown
}

export interface SuspendedRun {
  readonly runId: string
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string | null
  readonly agentId: string
  readonly pendingJobId: string | null
  readonly state: unknown
  readonly startedAt: number
}

export function suspendAgentRun(db: Db, runId: string, input: SuspendRunInput): boolean {
  const now = Date.now()
  const updated = db
    .prepare(
      `UPDATE agent_runs
          SET status = 'suspended', pending_job_id = ?, resume_state_json = ?, updated_at = ?
        WHERE id = ? AND status = 'running'`,
    )
    .run(input.jobId, JSON.stringify(input.state ?? {}), now, runId)
  return Number(updated.changes) === 1
}

export function loadSuspendedRun(db: Db, runId: string): SuspendedRun | null {
  const row = db
    .prepare(
      `SELECT id, company_id, user_id, session_id, agent_id, pending_job_id, resume_state_json, started_at
         FROM agent_runs WHERE id = ? AND status = 'suspended'`,
    )
    .get(runId) as
    | {
        id: string
        company_id: string
        user_id: string
        session_id: string | null
        agent_id: string
        pending_job_id: string | null
        resume_state_json: string | null
        started_at: number
      }
    | undefined
  if (!row) return null
  let state: unknown = null
  try {
    state = row.resume_state_json ? JSON.parse(row.resume_state_json) : null
  } catch {
    state = null
  }
  return {
    runId: row.id,
    companyId: row.company_id,
    userId: row.user_id,
    sessionId: row.session_id,
    agentId: row.agent_id,
    pendingJobId: row.pending_job_id,
    state,
    startedAt: Number(row.started_at) || 0,
  }
}

/**
 * 保存长任务的检查点：只存恢复所需的最小状态（当前轮次、最近消息、已生成文本），
 * 真正的会话正文仍在 chat_messages / agent_steps 里。写失败不影响主流程。
 */
export function checkpointAgentRun(db: Db, runId: string, state: unknown): void {
  try {
    const max = 24_000
    let json = JSON.stringify(state ?? {})
    // 直接截断 JSON 会留下半截对象，恢复时 JSON.parse 必然失败；
    // 超长时优先丢掉最早的若干条消息，仍然超长才降级成一条合法的精简检查点。
    if (json.length > max && state && typeof state === 'object') {
      const candidate = { ...(state as Record<string, unknown>) }
      if (Array.isArray(candidate.messages)) {
        const messages = candidate.messages
        for (let keep = Math.min(messages.length, 6); keep >= 1; keep -= 1) {
          candidate.messages = messages.slice(-keep)
          json = JSON.stringify(candidate)
          if (json.length <= max) break
        }
      }
      if (json.length > max) {
        const system = typeof candidate.system === 'string' ? candidate.system.slice(0, 6_000) : ''
        const prompt = typeof candidate.prompt === 'string' ? candidate.prompt.slice(0, 6_000) : ''
        const messages = [
          ...(system ? [{ role: 'system', content: system }] : []),
          ...(prompt ? [{ role: 'user', content: prompt }] : []),
        ]
        json = JSON.stringify({
          truncated: true,
          round: candidate.round,
          turnId: candidate.turnId,
          system,
          prompt,
          text: typeof candidate.text === 'string' ? candidate.text.slice(0, 2_000) : '',
          messages,
        })
      }
    }
    if (json.length > max) return
    const now = Date.now()
    db.prepare(
      `UPDATE agent_runs
          SET resume_state_json = ?,
              checkpoint_seq = checkpoint_seq + 1,
              last_progress_at = ?,
              updated_at = ?
        WHERE id = ? AND status = 'running'`,
    ).run(json, now, now, runId)
  } catch {
    // 检查点只是恢复辅助，不能反噬对话结果。
  }
}

/** 后台结果回来后续跑：挂起态改回 running，并清掉 pending 作业指针。 */
export function resumeAgentRun(db: Db, runId: string): boolean {
  const now = Date.now()
  const updated = db
    .prepare(
      `UPDATE agent_runs
          SET status = 'running', pending_job_id = NULL, updated_at = ?
        WHERE id = ? AND status = 'suspended'`,
    )
    .run(now, runId)
  return Number(updated.changes) === 1
}

/** 后台工具最终失败：把挂起的 run 直接判定为 failed，避免控制台永远停在「挂起」。 */
export function failSuspendedRun(db: Db, runId: string, reason: string): boolean {
  const now = Date.now()
  const updated = db
    .prepare(
      `UPDATE agent_runs
          SET status = 'failed', error = ?, ended_at = ?, updated_at = ?
        WHERE id = ? AND status = 'suspended'`,
    )
    .run(reason.slice(0, 500), now, now, runId)
  return Number(updated.changes) === 1
}

/**
 * 启动时收尾挂起的 run：
 * - 后台作业还在 queued/running：留着，worker 会继续跑；
 * - 作业已经成功：留着，等恢复流程把它续跑（此时不能判死）；
 * - 作业失败/取消/记录丢失：run 判 failed，原因写清楚。
 */
export function sweepSuspendedRuns(db: Db): number {
  const rows = db
    .prepare(
      `SELECT r.id, r.pending_job_id, j.status AS job_status
         FROM agent_runs r
         LEFT JOIN async_jobs j ON j.id = r.pending_job_id
        WHERE r.status = 'suspended'`,
    )
    .all() as unknown as Array<{ id: string; pending_job_id: string | null; job_status: string | null }>
  if (rows.length === 0) return 0
  let swept = 0
  for (const row of rows) {
    const jobStatus = row.job_status
    if (jobStatus === 'queued' || jobStatus === 'running' || jobStatus === 'succeeded') continue
    const reason = jobStatus ? `后台工具作业已结束：${jobStatus}` : '后台工具作业记录丢失'
    failSuspendedRun(db, row.id, reason)
    swept += 1
  }
  return swept
}

export function startAgentRun(db: Db, input: AgentRunInput, signal?: AbortSignal): AgentRunHandle {
  const id = input.id ?? randomUUID()
  const startedAt = input.startedAt ?? Date.now()
  const now = startedAt
  const parentRunId = input.parentRunId ?? null
  const controller = new AbortController()
  let abortListener: (() => void) | undefined
  if (signal) {
    if (signal.aborted) controller.abort()
    else {
      abortListener = () => controller.abort()
      signal.addEventListener('abort', abortListener, { once: true })
    }
  }
  if (parentRunId) activeRuns.get(parentRunId)?.children.add(id)
  const active: ActiveRun = {
    id,
    controller,
    parentRunId,
    children: new Set<string>(),
    signal,
    abortListener,
    startedAt,
  }
  activeRuns.set(id, active)
  // 心跳：Redis 在线时跨实例可见（其它实例据此判断这个 run 是否还活着）；
  // 离线时写在进程内，重启即消失，启动清理据此回收。
  void markRunAlive(id)
  active.heartbeatTimer = setInterval(() => {
    void markRunAlive(id)
  }, 30_000)
  active.heartbeatTimer.unref?.()
  try {
    db.prepare(
      `INSERT INTO agent_runs
        (id, company_id, user_id, parent_run_id, agent_id, title, model_id, session_id, status,
         budget, spent_tokens, started_at, last_progress_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, 0, ?, ?, ?)`,
    ).run(
      id,
      input.companyId,
      input.userId,
      parentRunId,
      input.agentId ?? 'eab-main',
      input.title ?? null,
      input.modelId ?? null,
      input.sessionId ?? null,
      input.budget ?? null,
      startedAt,
      startedAt,
      now,
    )
  } catch (error) {
    removeRun(id)
    throw error
  }

  let finished = false
  return {
    id,
    signal: controller.signal,
    finish(status, error = null, spentTokens = 0, options = {}) {
      if (finished) return
      finished = true
      try {
        db.prepare(
          `UPDATE agent_runs
              SET status = ?, error = ?, spent_tokens = ?,
                  stop_reason = ?, partial = ?, ended_at = ?
            WHERE id = ? AND status = 'running'`,
        ).run(
          status,
          error,
          Math.max(0, spentTokens),
          options.stopReason ?? null,
          options.partial ? 1 : 0,
          Date.now(),
          id,
        )
      } catch {
        // 运行树是观测数据，写失败不能反噬对话结果。
      }
      removeRun(id)
    },
  }
}

function stepInputHash(args: unknown): string | null {
  if (args === undefined) return null
  try {
    return createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 32)
  } catch {
    return null
  }
}

/**
 * 工具/模型步骤开始：先落 running 再执行。
 * 进程在工具执行中被杀时，账本里会留下 running 行；恢复流程据此判断“结果未知”，
 * 而不是把这一步当成没发生过再执行一次。
 */
export function beginAgentStep(db: Db, step: AgentStepInput): string {
  const id = randomUUID()
  try {
    const argsJson = step.args === undefined ? null : JSON.stringify(step.args).slice(0, 4000)
    const now = Date.now()
    db.prepare(
      `INSERT INTO agent_steps
        (id, run_id, seq, kind, tool_id, name, status, args_json, result_summary,
         duration_ms, input_hash, output_ref, effect_scope, committed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      step.runId,
      step.seq,
      step.kind,
      step.toolId ?? null,
      step.name ?? null,
      step.status,
      argsJson,
      step.resultSummary ? step.resultSummary.slice(0, 2000) : null,
      Math.max(0, step.durationMs ?? 0),
      step.inputHash ?? stepInputHash(step.args),
      step.outputRef ?? null,
      step.effectScope ?? null,
      step.committedAt ?? null,
      now,
      now,
    )
    db.prepare(`UPDATE agent_runs SET last_progress_at = ?, updated_at = ? WHERE id = ?`)
      .run(now, now, step.runId)
    return id
  } catch {
    // 轨迹写入失败不阻断工具执行；返回空 id 让调用方退回“只记结果、不更新”。
    return ''
  }
}

/** 按开始时的 id 收口同一步骤；只有成功收口才写 committed_at。 */
export function finishAgentStep(db: Db, id: string, finish: AgentStepFinishInput): void {
  if (!id) return
  try {
    const now = Date.now()
    const durationMs = Math.max(0, finish.durationMs ?? 0)
    db.prepare(
      `UPDATE agent_steps
          SET status = ?,
              result_summary = ?,
              output_ref = ?,
              duration_ms = ?,
              committed_at = ?,
              updated_at = ?
        WHERE id = ?`,
    ).run(
      finish.status,
      finish.resultSummary ? finish.resultSummary.slice(0, 2000) : null,
      finish.outputRef ?? null,
      durationMs,
      finish.committedAt ?? (finish.status === 'done' ? now : null),
      now,
      id,
    )
  } catch {
    // 同上：账本只是恢复辅助。
  }
}

export function recordAgentStep(db: Db, step: AgentStepInput): void {
  const durationMs = Math.max(0, step.durationMs ?? 0)
  // 慢工具是「要不要做对话后台化」的唯一判据，先在日志里留痕，聚合看板读同一份数据。
  if (step.kind === 'tool' && durationMs >= toolSlowThresholdMs()) {
    console.warn(
      `[eab] 慢工具：${step.toolId ?? step.name ?? '未知工具'} 耗时 ${durationMs}ms（run ${step.runId}）`,
    )
  }
  const id = beginAgentStep(db, step)
  if (id) {
    finishAgentStep(db, id, {
      status: step.status === 'running' ? 'done' : step.status,
      resultSummary: step.resultSummary,
      outputRef: step.outputRef,
      durationMs,
      committedAt: step.committedAt,
    })
  }
}

interface RunRow {
  id: string
  parent_run_id: string | null
  agent_id: string
  title: string | null
  model_id: string | null
  session_id: string | null
  status: AgentRunStatus
  budget: number | null
  spent_tokens: number
  error: string | null
  formation_json: string | null
  started_at: number
  ended_at: number | null
}

interface StepRow {
  id: string
  run_id: string
  seq: number
  kind: string
  tool_id: string | null
  name: string | null
  status: string
  result_summary: string | null
  duration_ms: number
}

function parseFormationJson(value: string | null): AgentRunFormation | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as Partial<AgentRunFormation>
    if (typeof parsed?.force !== 'boolean' || typeof parsed.reason !== 'string') return null
    return {
      force: parsed.force,
      reason: parsed.reason as AgentRunFormation['reason'],
      detail: typeof parsed.detail === 'string' ? parsed.detail : '',
      signals: Array.isArray(parsed.signals) ? parsed.signals.map(String) : [],
      minAgents: Number.isFinite(parsed.minAgents) ? Number(parsed.minAgents) : 2,
      maxAgents: Number.isFinite(parsed.maxAgents) ? Number(parsed.maxAgents) : 4,
      applied: parsed.applied === true,
      blockedBy: Array.isArray(parsed.blockedBy) ? parsed.blockedBy.map(String) : [],
      decidedAt: Number.isFinite(parsed.decidedAt) ? Number(parsed.decidedAt) : 0,
      ...(Number.isFinite(parsed.spawnedAgents) ? { spawnedAgents: Number(parsed.spawnedAgents) } : {}),
    }
  } catch {
    return null
  }
}

/** 在模型第一次调用前写入编队判定，保证“为什么编队/为什么没编队”可回看。 */
export function recordAgentRunFormation(
  db: Db,
  runId: string,
  decision: TeamFormationDecision,
  applied: boolean,
  blockedBy: readonly string[] = [],
): void {
  const formation: AgentRunFormation = {
    ...decision,
    applied,
    blockedBy,
    decidedAt: Date.now(),
  }
  db.prepare('UPDATE agent_runs SET formation_json = ? WHERE id = ?')
    .run(JSON.stringify(formation), runId)
}

/** 实际派发成功后补记人数；只改人员数字，不覆盖判定理由。 */
export function recordAgentRunSpawnedAgents(db: Db, runId: string, count: number): void {
  const row = db.prepare('SELECT formation_json FROM agent_runs WHERE id = ?')
    .get(runId) as unknown as { formation_json: string | null } | undefined
  const formation = parseFormationJson(row?.formation_json ?? null)
  if (!formation) return
  const next: AgentRunFormation = {
    ...formation,
    spawnedAgents: Math.max(0, Math.trunc(count)),
  }
  db.prepare('UPDATE agent_runs SET formation_json = ? WHERE id = ?')
    .run(JSON.stringify(next), runId)
}

/** 控制台运行树：按 started_at 倒序取最近 runs，再补每一步工具轨迹。 */
export function listAgentRuns(
  db: Db,
  companyId: string,
  options: { limit?: number; sessionId?: string } = {},
): AgentRunRecord[] {
  const limit = Math.min(200, Math.max(1, options.limit ?? 50))
  const rows = (options.sessionId
    ? db.prepare(
        `SELECT * FROM agent_runs WHERE company_id = ? AND session_id = ? ORDER BY started_at DESC LIMIT ?`,
      ).all(companyId, options.sessionId, limit)
    : db.prepare(
        `SELECT * FROM agent_runs WHERE company_id = ? ORDER BY started_at DESC LIMIT ?`,
      ).all(companyId, limit)) as unknown as RunRow[]
  if (rows.length === 0) return []
  const byId = new Map(rows.map((row) => [row.id, row]))
  const depthOf = (row: RunRow): number => {
    let depth = 0
    let parent = row.parent_run_id
    const seen = new Set<string>([row.id])
    while (parent && depth < 20 && !seen.has(parent)) {
      const parentRow = byId.get(parent)
      if (!parentRow) break
      seen.add(parent)
      depth += 1
      parent = parentRow.parent_run_id
    }
    return depth
  }
  const stepRows = db.prepare(
    `SELECT * FROM agent_steps WHERE run_id IN (${rows.map(() => '?').join(',')}) ORDER BY run_id, seq`,
  ).all(...rows.map((row) => row.id)) as unknown as StepRow[]
  const stepsByRun = new Map<string, StepRow[]>()
  for (const step of stepRows) {
    const list = stepsByRun.get(step.run_id) ?? []
    list.push(step)
    stepsByRun.set(step.run_id, list)
  }
  // 控制台按树展示：先父任务，再按时间顺序展开它派生出的子任务。
  const known = new Set(rows.map((row) => row.id))
  const children = new Map<string, RunRow[]>()
  for (const row of rows) {
    if (row.parent_run_id && known.has(row.parent_run_id)) {
      const list = children.get(row.parent_run_id) ?? []
      list.push(row)
      children.set(row.parent_run_id, list)
    }
  }
  const ordered: RunRow[] = []
  const visited = new Set<string>()
  const visit = (row: RunRow): void => {
    if (visited.has(row.id)) return
    visited.add(row.id)
    ordered.push(row)
    for (const child of children.get(row.id) ?? []) visit(child)
  }
  for (const row of rows) {
    if (!row.parent_run_id || !known.has(row.parent_run_id)) visit(row)
  }
  for (const row of rows) visit(row)
  return ordered.map((row) => ({
    id: row.id,
    parentRunId: row.parent_run_id,
    agentId: row.agent_id,
    title: row.title,
    modelId: row.model_id,
    sessionId: row.session_id,
    status: row.status,
    budget: row.budget,
    spentTokens: row.spent_tokens,
    error: row.error,
    formation: parseFormationJson(row.formation_json),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    depth: depthOf(row),
    steps: (stepsByRun.get(row.id) ?? []).map((step) => ({
      id: step.id,
      seq: step.seq,
      kind: step.kind,
      toolId: step.tool_id,
      name: step.name,
      status: step.status,
      resultSummary: step.result_summary,
      durationMs: step.duration_ms,
    })),
  }))
}

export interface AgentRunDetailStep {
  readonly id: string
  readonly seq: number
  readonly kind: string
  readonly toolId: string | null
  readonly name: string | null
  readonly status: string
  readonly args: unknown
  readonly resultSummary: string | null
  readonly durationMs: number
  readonly at: number
}

export interface AgentRunDetailRecord extends Omit<AgentRunRecord, 'steps'> {
  readonly selected: boolean
  readonly steps: ReadonlyArray<AgentRunDetailStep>
}

export interface AgentRunDetail {
  readonly selectedId: string
  readonly rootId: string
  readonly runs: ReadonlyArray<AgentRunDetailRecord>
  readonly truncated: boolean
  readonly stats: {
    readonly totalRuns: number
    readonly activeRuns: number
    readonly failedRuns: number
    readonly totalSteps: number
    readonly totalTokens: number
    readonly wallMs: number
    readonly totalDurationMs: number
  }
}

/** 控制台任务详情：以目标 run 所在树的根为起点，返回父子树、工具参数、结果摘要、耗时和 token。 */
export function getAgentRunDetail(db: Db, companyId: string, runId: string): AgentRunDetail | null {
  const runStatement = db.prepare('SELECT * FROM agent_runs WHERE company_id = ? AND id = ?')
  const target = runStatement.get(companyId, runId) as unknown as RunRow | undefined
  if (!target) return null

  // 先找到这棵树真正的根；控制台从任意子 Agent 点进详情时也能看到完整父子树。
  let root = target
  const ancestors = new Set<string>([target.id])
  for (let guard = 0; guard < 20 && root.parent_run_id; guard += 1) {
    const parent = runStatement.get(companyId, root.parent_run_id) as unknown as RunRow | undefined
    if (!parent || ancestors.has(parent.id)) break
    ancestors.add(parent.id)
    root = parent
  }

  // 递归 CTE 一次取回整棵树；depth 是相对根节点的层级，最多 20 层、200 条，避免异常数据把控制台拖死。
  const treeRows = db.prepare(
    `WITH RECURSIVE tree(
       id, parent_run_id, agent_id, title, model_id, session_id, status, budget,
       spent_tokens, error, formation_json, started_at, ended_at, depth
     ) AS (
       SELECT id, parent_run_id, agent_id, title, model_id, session_id, status, budget,
              spent_tokens, error, formation_json, started_at, ended_at, 0
         FROM agent_runs WHERE company_id = ? AND id = ?
       UNION ALL
       SELECT r.id, r.parent_run_id, r.agent_id, r.title, r.model_id, r.session_id, r.status,
              r.budget, r.spent_tokens, r.error, r.formation_json, r.started_at, r.ended_at, t.depth + 1
         FROM agent_runs r JOIN tree t ON r.parent_run_id = t.id
        WHERE r.company_id = ? AND t.depth < 20
     )
     SELECT * FROM tree ORDER BY depth, started_at, id LIMIT 201`,
  ).all(companyId, root.id, companyId) as unknown as Array<RunRow & { depth: number }>
  const truncated = treeRows.length > 200
  const rows = truncated ? treeRows.slice(0, 200) : treeRows
  if (rows.length === 0) return null

  const stepRows = db.prepare(
    `SELECT * FROM agent_steps WHERE run_id IN (${rows.map(() => '?').join(',')}) ORDER BY run_id, seq`,
  ).all(...rows.map((row) => row.id)) as unknown as Array<StepRow & {
    args_json: string | null
    created_at: number
  }>
  const stepsByRun = new Map<string, Array<StepRow & { args_json: string | null; created_at: number }>>()
  for (const step of stepRows) {
    const list = stepsByRun.get(step.run_id) ?? []
    list.push(step)
    stepsByRun.set(step.run_id, list)
  }

  // 重新按父子顺序展开，避免“按 depth 排序”把同一层的不同子树混在一起。
  const byId = new Map(rows.map((row) => [row.id, row]))
  const children = new Map<string, Array<RunRow & { depth: number }>>()
  for (const row of rows) {
    if (row.parent_run_id && byId.has(row.parent_run_id)) {
      const list = children.get(row.parent_run_id) ?? []
      list.push(row)
      children.set(row.parent_run_id, list)
    }
  }
  const ordered: Array<RunRow & { depth: number }> = []
  const visited = new Set<string>()
  const visit = (row: RunRow & { depth: number }, depth: number): void => {
    if (visited.has(row.id)) return
    visited.add(row.id)
    ordered.push({ ...row, depth })
    for (const child of children.get(row.id) ?? []) visit(child, depth + 1)
  }
  visit(rows[0]!, 0)

  const now = Date.now()
  const runs = ordered.map((row) => ({
    id: row.id,
    parentRunId: row.parent_run_id,
    agentId: row.agent_id,
    title: row.title,
    modelId: row.model_id,
    sessionId: row.session_id,
    status: row.status,
    budget: row.budget,
    spentTokens: row.spent_tokens,
    error: row.error,
    formation: parseFormationJson(row.formation_json),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    depth: row.depth,
    selected: row.id === runId,
    steps: (stepsByRun.get(row.id) ?? []).map((step) => ({
      id: step.id,
      seq: step.seq,
      kind: step.kind,
      toolId: step.tool_id,
      name: step.name,
      status: step.status,
      args: parseStepArgs(step.args_json),
      resultSummary: step.result_summary,
      durationMs: step.duration_ms,
      at: step.created_at,
    })),
  }))
  const totalSteps = runs.reduce((sum, run) => sum + run.steps.length, 0)
  const totalTokens = runs.reduce((sum, run) => sum + run.spentTokens, 0)
  const totalDurationMs = runs.reduce(
    (sum, run) => sum + Math.max(0, (run.endedAt ?? now) - run.startedAt),
    0,
  )
  const latestEnd = runs.reduce((latest, run) => Math.max(latest, run.endedAt ?? now), root.started_at)
  return {
    selectedId: runId,
    rootId: root.id,
    runs,
    truncated,
    stats: {
      totalRuns: runs.length,
      activeRuns: runs.filter((run) => run.status === 'running' || run.status === 'suspended').length,
      failedRuns: runs.filter((run) => run.status === 'failed').length,
      totalSteps,
      totalTokens,
      wallMs: Math.max(0, latestEnd - root.started_at),
      totalDurationMs,
    },
  }
}

function parseStepArgs(raw: string | null): unknown {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

export function activeAgentRunCount(): number {
  return activeRuns.size
}
