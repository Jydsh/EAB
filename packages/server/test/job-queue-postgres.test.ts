import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { migratePostgres } from '@eab/storage'
import {
  claimJob,
  completeJob,
  failJob,
  getJob,
  listJobs,
  recoverStaleJobs,
  submitJob,
} from '../src/runtime/job-queue.js'
import {
  PostgresRelationalStore,
  type PgTransactionalPool,
} from '../src/backends/relational-store.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('P5 异步作业队列 PostgreSQL', () => {
  const schema = `eab_p5_jobs_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let pool: PgTransactionalPool
  let store: PostgresRelationalStore

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => PgTransactionalPool
    }
    pool = new pg.Pool({
      connectionString: url,
      max: 2,
      options: `-c search_path=${schema},public`,
    })
    await migratePostgres(pool as never, { schema })
    const now = Date.now()
    await pool.query(
      `INSERT INTO "${schema}".companies (id, name, slug, status, created_at)
       VALUES ('c1', '作业队列测试', 'pg-jobs', 'active', $1)`,
      [now],
    )
    store = new PostgresRelationalStore(pool)
  }, 90_000)

  afterAll(async () => {
    try {
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    } finally {
      await pool?.end()
    }
  })

  it('提交、跨实例抢占、过期回收和完成都走 PG', async () => {
    const job = await submitJob(store, {
      companyId: 'c1',
      kind: 'test.pg.queue',
      title: 'PG 队列作业',
      payload: { channelId: 'ch1' },
      total: 2,
    })
    expect(job.status).toBe('queued')
    expect((await listJobs(store, 'c1')).map((row) => row.id)).toEqual([job.id])
    expect(await getJob(store, 'c2', job.id)).toBeNull()

    const claimantA = new PostgresRelationalStore(pool)
    const claimantB = new PostgresRelationalStore(pool)
    const claimedA = await claimJob(claimantA, { workerId: 'worker-a', leaseMs: 30_000 })
    expect(claimedA?.id).toBe(job.id)
    expect(claimedA?.attempts).toBe(1)
    expect(await claimJob(claimantB, { workerId: 'worker-b', leaseMs: 30_000 })).toBeNull()

    expect(await recoverStaleJobs(store, Date.now())).toBe(0)
    expect(await recoverStaleJobs(store, Date.now() + 31_000)).toBe(1)
    const claimedB = await claimJob(claimantB, { workerId: 'worker-b', leaseMs: 30_000 })
    expect(claimedB?.id).toBe(job.id)
    expect(claimedB?.attempts).toBe(2)

    await completeJob(claimantB, job.id, 'worker-b', { checked: 2, ok: true })
    const finished = await getJob(store, 'c1', job.id)
    expect(finished?.status).toBe('succeeded')
    expect(finished?.result).toEqual({ checked: 2, ok: true })
    expect(finished?.leaseOwner).toBeNull()
  })

  it('失败后按剩余次数重试，用尽后进入 dead-letter', async () => {
    const job = await submitJob(store, {
      companyId: 'c1',
      kind: 'test.pg.queue',
      maxAttempts: 2,
    })
    await claimJob(store, { workerId: 'worker-r1' })
    await failJob(store, job.id, 'worker-r1', '上游超时', { retryDelayMs: 0 })
    const retried = await getJob(store, 'c1', job.id)
    expect(retried?.status).toBe('queued')
    expect(retried?.nextRetryAt).toBeTypeOf('number')
    const second = await claimJob(store, { workerId: 'worker-r2' })
    expect(second?.id).toBe(job.id)
    expect(second?.attempts).toBe(2)
    await failJob(store, job.id, 'worker-r2', '仍超时', { retryDelayMs: 0 })
    const failed = await getJob(store, 'c1', job.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.deadLetterAt).toBeTypeOf('number')
    expect(failed?.error).toContain('仍超时')
    expect(await claimJob(store, { workerId: 'worker-r3' })).toBeNull()
  })

  it('失败作业不会被再次抢占，租约清空', async () => {
    const job = await submitJob(store, {
      companyId: 'c1',
      kind: 'test.pg.queue',
      maxAttempts: 1,
    })
    await claimJob(store, { workerId: 'worker-fail' })
    await failJob(store, job.id, 'worker-fail', '上游超时')
    const failed = await getJob(store, 'c1', job.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.error).toContain('上游超时')
    expect(failed?.leaseOwner).toBeNull()
    expect(await claimJob(store, { workerId: 'worker-next' })).toBeNull()
  })
})
