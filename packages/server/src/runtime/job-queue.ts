/**
 * 异步作业队列（Phase 4 地基）。
 *
 * 目标：把「慢操作」从 HTTP 请求里挪出来——提交后立刻返回 jobId，控制台按 jobId
 * 轮询进度，几百人同时用也不会因为一个通道刷新把连接占几分钟。
 *
 * 设计取舍：
 * - **库是权威状态**：`async_jobs` 表跨实例共享，任何实例都能回读任意作业；
 * - **Redis 只做加速**：有 Redis 时提交作业会 publish 一条唤醒消息，worker 立刻开工；
 *   没 Redis 就按 pollMs 轮询，行为与升级前一致，只是慢一个轮询周期；
 * - **租约而不是锁**：`lease_owner + lease_until` 记录谁在跑；实例崩溃后
 *   `recoverStaleJobs` 把过期租约的 running 作业放回 queued，避免任务永久卡住；
 * - 作业参数只放调用所需的最小信息，不放会话正文、密钥和审计数据。
 */
import { randomUUID } from 'node:crypto'
import { getBackendRuntime } from '../backends/runtime.js'
import type { RelationalStore } from '../backends/relational-store.js'
import { acquireLeaderHold, type LeaderHold } from '../backends/coordination.js'

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export const JOB_STATUS: readonly JobStatus[] = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
]

/** 已知作业类型；处理器在 main.ts 里装配，避免把业务依赖塞进队列模块。 */
export const JOB_KINDS = {
  /** 刷新插件通道并重新探测该通道下的模型。 */
  pluginChannelRefresh: 'plugin.channel-refresh',
} as const

export type JobKind = (typeof JOB_KINDS)[keyof typeof JOB_KINDS]

export interface AsyncJob {
  readonly id: string
  readonly companyId: string
  readonly userId: string | null
  readonly kind: string
  readonly title: string
  readonly status: JobStatus
  readonly progress: number
  readonly total: number
  readonly attempts: number
  readonly maxAttempts: number
  readonly nextRetryAt: number | null
  readonly deadLetterAt: number | null
  readonly error: string
  readonly result: unknown
  readonly payload: unknown
  readonly createdAt: number
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly leaseOwner: string | null
}

interface JobRow {
  id: string
  company_id: string
  user_id: string | null
  kind: string
  title: string
  status: string
  progress: number
  total: number
  attempts: number
  max_attempts: number
  next_retry_at: number | null
  dead_letter_at: number | null
  error: string | null
  result_json: string | null
  payload_json: string
  created_at: number
  started_at: number | null
  finished_at: number | null
  lease_owner: string | null
  lease_until: number | null
}

function parseJson(value: string | null): unknown {
  if (!value) return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function toJob(row: JobRow): AsyncJob {
  return {
    id: row.id,
    companyId: row.company_id,
    userId: row.user_id,
    kind: row.kind,
    title: row.title,
    status: (JOB_STATUS.includes(row.status as JobStatus) ? row.status : 'failed') as JobStatus,
    progress: Number(row.progress) || 0,
    total: Number(row.total) || 0,
    attempts: Number(row.attempts) || 0,
    maxAttempts: Math.max(1, Number(row.max_attempts) || 1),
    nextRetryAt: row.next_retry_at === null ? null : Number(row.next_retry_at),
    deadLetterAt: row.dead_letter_at === null ? null : Number(row.dead_letter_at),
    error: row.error ?? '',
    result: parseJson(row.result_json),
    payload: parseJson(row.payload_json),
    createdAt: Number(row.created_at),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
    leaseOwner: row.lease_owner,
  }
}

export interface SubmitJobInput {
  readonly companyId: string
  readonly userId?: string | null
  readonly kind: string
  readonly title?: string
  readonly payload?: unknown
  readonly total?: number
  /** 允许的总尝试次数，默认 1；大于 1 时失败会按指数退避重试。 */
  readonly maxAttempts?: number
}

/** 提交作业：落库为 queued，并尽量即时唤醒本实例/其它实例的 worker。 */
export async function submitJob(store: RelationalStore, input: SubmitJobInput): Promise<AsyncJob> {
  const id = `job_${randomUUID()}`
  const now = Date.now()
  await store.execute(
    `INSERT INTO async_jobs
       (id, company_id, user_id, kind, title, status, payload_json, progress, total, attempts, max_attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, 0, ?, 0, ?, ?, ?)`,
    [
      id,
      input.companyId,
      input.userId ?? null,
      input.kind,
      (input.title ?? input.kind).slice(0, 120),
      JSON.stringify(input.payload ?? {}),
      Math.max(0, Math.trunc(input.total ?? 0)),
      Math.max(1, Math.trunc(input.maxAttempts ?? 3)),
      now,
      now,
    ],
  )
  notifyJobQueue()
  const job = await getJob(store, input.companyId, id)
  if (!job) throw new Error(`作业 ${id} 写入后未能读回`)
  return job
}

const LOCAL_WAKERS = new Set<() => void>()

/** 本实例 worker 立即开工；返回取消订阅函数。 */
function onLocalWake(listener: () => void): () => void {
  LOCAL_WAKERS.add(listener)
  return () => LOCAL_WAKERS.delete(listener)
}

function notifyJobQueue(): void {
  for (const wake of LOCAL_WAKERS) {
    try {
      wake()
    } catch {
      // 唤醒失败不影响轮询兜底
    }
  }
  const pubsub = getBackendRuntime()?.pubsub
  if (!pubsub) return
  void pubsub.publish(JOB_WAKE_CHANNEL, JSON.stringify({ kind: 'job-queued' })).catch(() => undefined)
}

export const JOB_WAKE_CHANNEL = 'jobs'
export const JOB_WORKER_LEADER_KEY = 'jobs:worker'

/** 跨实例唤醒：没有 Redis 时返回空函数。 */
export function initJobQueueBus(onWake: () => void): () => void {
  const pubsub = getBackendRuntime()?.pubsub
  if (!pubsub) return () => undefined
  let stopped = false
  let release: (() => void) | null = null
  void pubsub
    .subscribe(JOB_WAKE_CHANNEL, () => {
      if (!stopped) onWake()
    })
    .then((off) => {
      if (stopped) off()
      else release = off
    })
    .catch(() => undefined)
  return () => {
    stopped = true
    release?.()
  }
}

export interface ClaimOptions {
  readonly workerId: string
  readonly leaseMs?: number
  readonly kinds?: readonly string[]
}

/**
 * 抢一个排队中的作业。先查候选 id，再用「status 仍为 queued」的条件更新抢占；
 * 两个实例同时抢同一个 id 时只有一个 changes=1，另一个下一轮再抢。
 */
export async function claimJob(store: RelationalStore, options: ClaimOptions): Promise<AsyncJob | null> {
  const leaseMs = Math.max(30_000, options.leaseMs ?? 5 * 60_000)
  const kinds = options.kinds && options.kinds.length > 0 ? options.kinds : null
  const now = Date.now()
  const candidateSql = kinds
    ? `SELECT id FROM async_jobs
        WHERE status = 'queued' AND attempts < max_attempts
          AND (next_retry_at IS NULL OR next_retry_at <= ?)
          AND kind IN (${kinds.map(() => '?').join(',')})
        ORDER BY COALESCE(next_retry_at, created_at) ASC, created_at ASC LIMIT 1`
    : `SELECT id FROM async_jobs
        WHERE status = 'queued' AND attempts < max_attempts
          AND (next_retry_at IS NULL OR next_retry_at <= ?)
        ORDER BY COALESCE(next_retry_at, created_at) ASC, created_at ASC LIMIT 1`
  const candidate = (
    await store.query<{ id: string }>(candidateSql, [now, ...(kinds ?? [])])
  )[0]
  if (!candidate) return null
  const updated = await store.execute(
    `UPDATE async_jobs
        SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1,
            started_at = COALESCE(started_at, ?), next_retry_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'queued' AND attempts < max_attempts`,
    [options.workerId, now + leaseMs, now, now, candidate.id],
  )
  if (updated.changes !== 1) return null
  return getJobById(store, candidate.id)
}

export async function heartbeatJob(
  store: RelationalStore,
  jobId: string,
  workerId: string,
  leaseMs = 5 * 60_000,
): Promise<void> {
  const now = Date.now()
  await store.execute(
    `UPDATE async_jobs SET lease_until = ?, updated_at = ?
      WHERE id = ? AND status = 'running' AND lease_owner = ?`,
    [now + leaseMs, now, jobId, workerId],
  )
}

export async function updateJobProgress(
  store: RelationalStore,
  jobId: string,
  patch: { progress?: number; total?: number },
): Promise<void> {
  const now = Date.now()
  await store.execute(
    `UPDATE async_jobs
        SET progress = COALESCE(?, progress), total = COALESCE(?, total), updated_at = ?
      WHERE id = ? AND status = 'running'`,
    [
      patch.progress === undefined ? null : Math.max(0, Math.trunc(patch.progress)),
      patch.total === undefined ? null : Math.max(0, Math.trunc(patch.total)),
      now,
      jobId,
    ],
  )
}

export async function completeJob(
  store: RelationalStore,
  jobId: string,
  workerId: string,
  result: unknown,
): Promise<void> {
  const now = Date.now()
  const payload = result === undefined ? null : JSON.stringify(result)
  await store.execute(
    `UPDATE async_jobs
        SET status = 'succeeded', result_json = ?, error = '', progress = total,
            finished_at = ?, updated_at = ?, next_retry_at = NULL, dead_letter_at = NULL,
            lease_owner = NULL, lease_until = NULL
      WHERE id = ? AND status = 'running' AND lease_owner = ?`,
    [payload, now, now, jobId, workerId],
  )
}

export interface FailJobOptions {
  /** 覆盖默认指数退避；仅对还没用完最大尝试次数的作业生效。 */
  readonly retryDelayMs?: number
}

/**
 * 标记作业失败。还有剩余尝试次数时放回队列并写入 `next_retry_at`；
 * 次数耗尽则保持 `failed` 并写 `dead_letter_at`，不再被 worker 抢占。
 */
export async function failJob(
  store: RelationalStore,
  jobId: string,
  workerId: string | null,
  error: string,
  options: FailJobOptions = {},
): Promise<void> {
  const now = Date.now()
  const message = error.slice(0, 500)
  if (workerId === null) {
    await store.execute(
      `UPDATE async_jobs
          SET status = 'failed', error = ?, finished_at = ?, updated_at = ?,
              next_retry_at = NULL, dead_letter_at = ?, lease_owner = NULL, lease_until = NULL
        WHERE id = ? AND status IN ('queued', 'running')`,
      [message, now, now, now, jobId],
    )
    return
  }

  const row = (
    await store.query<{
      attempts: number
      max_attempts: number
      status: string
      lease_owner: string | null
    }>('SELECT attempts, max_attempts, status, lease_owner FROM async_jobs WHERE id = ?', [jobId])
  )[0]
  if (!row || row.status !== 'running' || row.lease_owner !== workerId) return

  const attempts = Number(row.attempts) || 0
  const maxAttempts = Math.max(1, Number(row.max_attempts) || 1)
  if (attempts < maxAttempts) {
    const delayMs = Math.max(
      0,
      Math.trunc(options.retryDelayMs ?? Math.min(60_000, 2_000 * 2 ** Math.max(0, attempts - 1))),
    )
    await store.execute(
      `UPDATE async_jobs
          SET status = 'queued', error = ?, finished_at = NULL, updated_at = ?,
              next_retry_at = ?, dead_letter_at = NULL, lease_owner = NULL, lease_until = NULL
        WHERE id = ? AND status = 'running' AND lease_owner = ?`,
      [message, now, now + delayMs, jobId, workerId],
    )
    return
  }

  await store.execute(
    `UPDATE async_jobs
        SET status = 'failed', error = ?, finished_at = ?, updated_at = ?,
            next_retry_at = NULL, dead_letter_at = ?, lease_owner = NULL, lease_until = NULL
      WHERE id = ? AND status = 'running' AND lease_owner = ?`,
    [message, now, now, now, jobId, workerId],
  )
}

/** 只取消还没开跑的作业；running 作业交给处理器自己的取消信号。 */
export async function cancelJob(store: RelationalStore, jobId: string): Promise<boolean> {
  const now = Date.now()
  const updated = await store.execute(
    `UPDATE async_jobs SET status = 'cancelled', finished_at = ?, updated_at = ?,
        next_retry_at = NULL, lease_owner = NULL, lease_until = NULL
      WHERE id = ? AND status = 'queued'`,
    [now, now, jobId],
  )
  return updated.changes === 1
}

/** 实例崩溃后把过期租约的 running 作业放回 queued；次数耗尽的直接进 dead-letter。 */
export async function recoverStaleJobs(store: RelationalStore, now = Date.now()): Promise<number> {
  const expired = await store.execute(
    `UPDATE async_jobs
        SET status = 'failed', error = CASE WHEN COALESCE(error, '') = '' THEN '租约过期且尝试次数已用尽'
            ELSE error || '；租约过期且尝试次数已用尽' END,
            finished_at = ?, updated_at = ?, next_retry_at = NULL, dead_letter_at = ?,
            lease_owner = NULL, lease_until = NULL
      WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?
        AND attempts >= max_attempts`,
    [now, now, now, now],
  )
  const requeued = await store.execute(
    `UPDATE async_jobs
        SET status = 'queued', lease_owner = NULL, lease_until = NULL,
            next_retry_at = NULL, updated_at = ?
      WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?
        AND attempts < max_attempts`,
    [now, now],
  )
  return (Number(expired.changes) || 0) + (Number(requeued.changes) || 0)
}

async function getJobById(store: RelationalStore, jobId: string): Promise<AsyncJob | null> {
  const row = (await store.query<JobRow>('SELECT * FROM async_jobs WHERE id = ?', [jobId]))[0]
  return row ? toJob(row) : null
}

export async function getJob(
  store: RelationalStore,
  companyId: string,
  jobId: string,
): Promise<AsyncJob | null> {
  const row = (
    await store.query<JobRow>('SELECT * FROM async_jobs WHERE id = ? AND company_id = ?', [
      jobId,
      companyId,
    ])
  )[0]
  return row ? toJob(row) : null
}

export async function listJobs(
  store: RelationalStore,
  companyId: string,
  limit = 20,
): Promise<AsyncJob[]> {
  const rows = await store.query<JobRow>(
    `SELECT * FROM async_jobs WHERE company_id = ? ORDER BY created_at DESC LIMIT ?`,
    [companyId, Math.min(100, Math.max(1, Math.trunc(limit)))],
  )
  return rows.map(toJob)
}

export interface JobQueueStats {
  readonly queued: number
  readonly running: number
  readonly succeeded: number
  readonly failed: number
  readonly cancelled: number
  readonly deadLetter: number
  readonly oldestQueuedAt: number | null
}

/** 控制台队列深度：按公司统计各状态数量，dead-letter 单列。 */
export async function jobQueueStats(
  store: RelationalStore,
  companyId: string,
): Promise<JobQueueStats> {
  const rows = await store.query<{ status: string; n: number | string }>(
    `SELECT status, COUNT(*) AS n FROM async_jobs WHERE company_id = ? GROUP BY status`,
    [companyId],
  )
  const counts = new Map(rows.map((row) => [row.status, Number(row.n) || 0]))
  const dead = await store.query<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM async_jobs
      WHERE company_id = ? AND status = 'failed' AND dead_letter_at IS NOT NULL`,
    [companyId],
  )
  const oldest = await store.query<{ n: number | string | null }>(
    `SELECT MIN(created_at) AS n FROM async_jobs
      WHERE company_id = ? AND status = 'queued'`,
    [companyId],
  )
  const oldestValue = oldest[0]?.n
  return {
    queued: counts.get('queued') ?? 0,
    running: counts.get('running') ?? 0,
    succeeded: counts.get('succeeded') ?? 0,
    failed: counts.get('failed') ?? 0,
    cancelled: counts.get('cancelled') ?? 0,
    deadLetter: Number(dead[0]?.n) || 0,
    oldestQueuedAt: oldestValue === null || oldestValue === undefined ? null : Number(oldestValue),
  }
}

export interface JobReport {
  progress(completed: number, total?: number): void
}

export type JobHandler = (job: AsyncJob, report: JobReport) => Promise<unknown>

export interface JobWorkerOptions {
  readonly store: RelationalStore
  readonly handlers: Readonly<Record<string, JobHandler>>
  readonly pollMs?: number
  readonly leaseMs?: number
  readonly concurrency?: number
  readonly instanceId?: string
  /** 领导权 key；传 false 可关闭单活，默认所有共享实例争同一个 job worker。 */
  readonly leaderKey?: string | false
}

/**
 * 启动 worker：轮询 + 本实例唤醒 + Redis 跨实例唤醒，三路都通往同一个 tick。
 * 同一实例内按 concurrency 控制并行作业数，避免一个实例把队列全吃满。
 */
export function startJobWorker(options: JobWorkerOptions): () => void {
  const workerId = options.instanceId ?? `worker_${randomUUID()}`
  const pollMs = Math.max(300, options.pollMs ?? 1_500)
  const leaseMs = Math.max(30_000, options.leaseMs ?? 5 * 60_000)
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 2))
  const kinds = Object.keys(options.handlers)
  const leaderKey = options.leaderKey === undefined ? JOB_WORKER_LEADER_KEY : options.leaderKey
  let leaderHold: LeaderHold | null = null
  let leaderPending = false
  let running = 0
  let stopped = false
  let ticking = false

  /** 共享部署下只允许一个实例消费队列；单实例时 acquireLeaderHold 恒为持有。 */
  const ensureLeader = async (): Promise<boolean> => {
    if (!leaderKey) return true
    if (leaderHold?.isHeld()) return true
    leaderHold?.release()
    leaderHold = null
    if (leaderPending) return false
    leaderPending = true
    try {
      leaderHold = await acquireLeaderHold(leaderKey, {
        ttlMs: Math.max(90_000, leaseMs),
        waitMs: 0,
      })
      return leaderHold !== null
    } finally {
      leaderPending = false
    }
  }

  const runJob = async (job: AsyncJob): Promise<void> => {
    const handler = options.handlers[job.kind]
    if (!handler) {
      await failJob(options.store, job.id, workerId, `没有注册作业类型 ${job.kind} 的处理器`)
      return
    }
    const leaseTimer = setInterval(() => {
      void heartbeatJob(options.store, job.id, workerId, leaseMs).catch(() => {
        // 心跳失败等租约过期后由 recoverStaleJobs 回收
      })
    }, Math.max(10_000, Math.floor(leaseMs / 3)))
    leaseTimer.unref?.()
    try {
      const result = await handler(job, {
        progress: (completed, total) => {
          void updateJobProgress(options.store, job.id, { progress: completed, total }).catch(() => undefined)
        },
      })
      await completeJob(options.store, job.id, workerId, result)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await failJob(options.store, job.id, workerId, message || '作业执行失败')
    } finally {
      clearInterval(leaseTimer)
    }
  }

  const tick = async (): Promise<void> => {
    if (stopped || ticking) return
    ticking = true
    try {
      if (!(await ensureLeader())) return
      while (!stopped && running < concurrency) {
        if (!leaderHold?.isHeld()) break
        const job = await claimJob(options.store, { workerId, leaseMs, kinds })
        if (!job) break
        running += 1
        void runJob(job).finally(() => {
          running -= 1
          void tick()
        })
      }
    } finally {
      ticking = false
    }
  }

  const unwakeLocal = onLocalWake(() => void tick())
  const unbus = initJobQueueBus(() => void tick())
  const timer = setInterval(() => void tick(), pollMs)
  timer.unref?.()
  void tick()

  return () => {
    stopped = true
    clearInterval(timer)
    unwakeLocal()
    unbus()
    leaderHold?.release()
    leaderHold = null
  }
}
