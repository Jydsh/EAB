/**
 * 异步作业队列 PostgreSQL 冒烟：在真实 schema 提交、抢占、过期回收、完成并回读，
 * 然后按临时 company_id 清理。失败也会尽力清理。
 *
 * pnpm db:pg-job-smoke -- --schema eab
 */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import {
  claimJob,
  completeJob,
  failJob,
  getJob,
  jobQueueStats,
  listJobs,
  recoverStaleJobs,
  submitJob,
} from '../packages/server/src/job-queue.js'
import {
  PostgresRelationalStore,
  type PgTransactionalPool,
} from '../packages/server/src/backends/relational-store.js'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const url = process.env.EAB_TEST_POSTGRES_URL || process.env.EAB_POSTGRES_URL || process.env.EAB_DATABASE_URL
if (!url) throw new Error('缺少 EAB_TEST_POSTGRES_URL / EAB_POSTGRES_URL / EAB_DATABASE_URL')
const schema = (arg('schema') || 'eab').replace(/[^a-zA-Z0-9_]/g, '')
if (!schema) throw new Error('schema 不合法')

const pool = new pg.Pool({ connectionString: url, max: 2, options: `-c search_path=${schema},public` })
const store = new PostgresRelationalStore(pool as unknown as PgTransactionalPool)
const companyId = `p4g_job_smoke_${randomUUID()}`
let jobId: string | undefined

try {
  const tables = await store.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = ? AND table_name = 'async_jobs'`,
    [schema],
  )
  if (tables.length === 0) throw new Error(`schema ${schema} 缺少 async_jobs`)

  const job = await submitJob(store, {
    companyId,
    kind: 'smoke.pg.job',
    title: '真实 schema 作业冒烟',
    payload: { channelId: 'smoke' },
    total: 2,
  })
  jobId = job.id
  console.log(`queued job=${job.id} status=${job.status}`)

  const claimed = await claimJob(store, { workerId: 'smoke-w1', leaseMs: 30_000 })
  if (!claimed || claimed.id !== job.id) throw new Error('抢占到的作业与提交的不一致')
  console.log(`claimed attempt=${claimed.attempts} status=${claimed.status}`)
  if ((await claimJob(store, { workerId: 'smoke-w2', leaseMs: 30_000 })) !== null) {
    throw new Error('同一作业被两个 worker 抢占')
  }
  console.log('double-claim=false')

  const early = await recoverStaleJobs(store, Date.now())
  const late = await recoverStaleJobs(store, Date.now() + 31_000)
  console.log(`recover early=${early} late=${late}`)
  if (early !== 0 || late !== 1) throw new Error('过期租约回收结果不符合预期')

  const retried = await claimJob(store, { workerId: 'smoke-w2', leaseMs: 30_000 })
  if (!retried || retried.id !== job.id || retried.attempts !== 2) throw new Error('重抢后 attempts 不是 2')
  console.log(`retried attempt=${retried.attempts}`)

  await completeJob(store, job.id, 'smoke-w2', { ok: true, schema })
  const finished = await getJob(store, companyId, job.id)
  console.log(`finished status=${finished?.status} result=${JSON.stringify(finished?.result)}`)
  if (finished?.status !== 'succeeded' || finished.leaseOwner !== null) throw new Error('完成状态不符合预期')
  const listed = await listJobs(store, companyId)
  if (listed.length !== 1 || listed[0]?.id !== job.id) throw new Error('列表回读不唯一')
  console.log(`listed=${listed.length}`)

  const retryJob = await submitJob(store, {
    companyId,
    kind: 'smoke.pg.job',
    title: '真实 schema 重试作业',
    maxAttempts: 2,
  })
  const retryA = await claimJob(store, { workerId: 'smoke-r1', leaseMs: 30_000 })
  if (!retryA || retryA.id !== retryJob.id) throw new Error('重试作业首次抢占不一致')
  await failJob(store, retryJob.id, 'smoke-r1', '第一次失败', { retryDelayMs: 0 })
  const queuedAgain = await getJob(store, companyId, retryJob.id)
  console.log(`retry queued status=${queuedAgain?.status} next=${queuedAgain?.nextRetryAt}`)
  if (queuedAgain?.status !== 'queued' || queuedAgain.nextRetryAt === null) {
    throw new Error('失败后没有回到队列或未写 next_retry_at')
  }
  const retryB = await claimJob(store, { workerId: 'smoke-r2', leaseMs: 30_000 })
  if (!retryB || retryB.id !== retryJob.id || retryB.attempts !== 2) throw new Error('重试后 attempts 不是 2')
  await failJob(store, retryJob.id, 'smoke-r2', '第二次失败', { retryDelayMs: 0 })
  const dead = await getJob(store, companyId, retryJob.id)
  console.log(`dead status=${dead?.status} deadLetterAt=${dead?.deadLetterAt}`)
  if (dead?.status !== 'failed' || dead?.deadLetterAt === null || dead?.deadLetterAt === undefined) {
    throw new Error('次数耗尽后未进入 dead-letter')
  }
  if ((await claimJob(store, { workerId: 'smoke-r3', leaseMs: 30_000 })) !== null) {
    throw new Error('dead-letter 作业仍被抢占')
  }
  const stats = await jobQueueStats(store, companyId)
  console.log(`stats queued=${stats.queued} succeeded=${stats.succeeded} failed=${stats.failed} deadLetter=${stats.deadLetter}`)
  if (stats.succeeded !== 1 || stats.failed !== 1 || stats.deadLetter !== 1) {
    throw new Error('队列统计与真实状态不一致')
  }
} finally {
  if (jobId) {
    await store
      .execute('DELETE FROM async_jobs WHERE id = ? AND company_id = ?', [jobId, companyId])
      .catch((error: unknown) => console.warn(`cleanup failed: ${(error as Error).message}`))
  }
  await store
    .execute('DELETE FROM async_jobs WHERE company_id = ?', [companyId])
    .catch((error: unknown) => console.warn(`cleanup company failed: ${(error as Error).message}`))
  console.log('cleanup attempted')
  await pool.end()
}
