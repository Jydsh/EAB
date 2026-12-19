import { describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import { relationalStoreFor } from '../src/backends/relational-store.js'
import { resetDatabaseCoordination, useDatabaseCoordination } from '../src/backends/coordination.js'
import {
  JOB_KINDS,
  claimJob,
  completeJob,
  failJob,
  getJob,
  jobQueueStats,
  listJobs,
  recoverStaleJobs,
  startJobWorker,
  submitJob,
} from '../src/runtime/job-queue.js'

function testStore() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  return { db, store: relationalStoreFor(db) }
}

describe('异步作业队列', () => {
  it('提交后立刻返回 queued 作业，任何实例都能按 id 回读', async () => {
    const { store } = testStore()
    const job = await submitJob(store, {
      companyId: 'c1',
      kind: JOB_KINDS.pluginChannelRefresh,
      title: '刷新通道',
      payload: { channelId: 'ch1' },
    })
    expect(job.status).toBe('queued')
    expect(job.payload).toEqual({ channelId: 'ch1' })
    expect((await getJob(store, 'c1', job.id))?.status).toBe('queued')
    expect((await listJobs(store, 'c1')).length).toBe(1)
    // 别的公司读不到
    expect(await getJob(store, 'c2', job.id)).toBeNull()
  })

  it('同一个作业只会被一个 worker 抢到', async () => {
    const { store } = testStore()
    const job = await submitJob(store, { companyId: 'c1', kind: JOB_KINDS.pluginChannelRefresh })
    const first = await claimJob(store, { workerId: 'w1' })
    const second = await claimJob(store, { workerId: 'w2' })
    expect(first?.id).toBe(job.id)
    expect(first?.status).toBe('running')
    expect(second).toBeNull()
  })

  it('租约过期的 running 作业会被放回队列', async () => {
    const { store } = testStore()
    const job = await submitJob(store, { companyId: 'c1', kind: JOB_KINDS.pluginChannelRefresh })
    await claimJob(store, { workerId: 'w1', leaseMs: 30_000 })
    expect(await recoverStaleJobs(store, Date.now())).toBe(0)
    expect(await recoverStaleJobs(store, Date.now() + 60_000)).toBe(1)
    expect((await getJob(store, 'c1', job.id))?.status).toBe('queued')
    const retried = await claimJob(store, { workerId: 'w2' })
    expect(retried?.id).toBe(job.id)
    expect(retried?.attempts).toBe(2)
  })

  it('worker 跑完处理器后写回结果', async () => {
    const { db, store } = testStore()
    const job = await submitJob(store, {
      companyId: 'c1',
      kind: JOB_KINDS.pluginChannelRefresh,
      payload: { channelId: 'ch1' },
    })
    let handled = ''
    const stop = startJobWorker({
      store,
      pollMs: 300,
      handlers: {
        [JOB_KINDS.pluginChannelRefresh]: async (claimed, report) => {
          handled = claimed.id
          report.progress(1, 1)
          return { channelId: 'ch1', checked: 2, models: 2 }
        },
      },
      instanceId: 'worker-test',
    })
    try {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const current = await getJob(store, 'c1', job.id)
        if (current?.status === 'succeeded') break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      const finished = await getJob(store, 'c1', job.id)
      expect(handled).toBe(job.id)
      expect(finished?.status).toBe('succeeded')
      expect(finished?.result).toEqual({ channelId: 'ch1', checked: 2, models: 2 })
      expect(finished?.progress).toBe(finished?.total)
    } finally {
      stop()
      db.close()
    }
  })

  it('处理器抛错时按剩余次数重试，用尽后进入 dead-letter', async () => {
    const { store } = testStore()
    const job = await submitJob(store, {
      companyId: 'c1',
      kind: JOB_KINDS.pluginChannelRefresh,
      maxAttempts: 2,
    })
    const claimed = await claimJob(store, { workerId: 'w1' })
    expect(claimed?.id).toBe(job.id)
    await failJob(store, job.id, 'w1', '上游超时', { retryDelayMs: 0 })
    const retried = await getJob(store, 'c1', job.id)
    expect(retried?.status).toBe('queued')
    expect(retried?.attempts).toBe(1)
    expect(retried?.nextRetryAt).toBeTypeOf('number')

    const second = await claimJob(store, { workerId: 'w2' })
    expect(second?.attempts).toBe(2)
    await failJob(store, job.id, 'w2', '仍然超时', { retryDelayMs: 0 })
    const failed = await getJob(store, 'c1', job.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.error).toContain('仍然超时')
    expect(failed?.deadLetterAt).toBeTypeOf('number')
    expect(failed?.leaseOwner).toBeNull()
    // 已经进入 dead-letter 的作业不会被再次抢到
    expect(await claimJob(store, { workerId: 'w3' })).toBeNull()
  })

  it('未到 nextRetryAt 的作业不会被提前抢占', async () => {
    const { store } = testStore()
    const job = await submitJob(store, {
      companyId: 'c1',
      kind: JOB_KINDS.pluginChannelRefresh,
      maxAttempts: 2,
    })
    await claimJob(store, { workerId: 'w1' })
    await failJob(store, job.id, 'w1', '稍后重试', { retryDelayMs: 60_000 })
    expect(await claimJob(store, { workerId: 'w2' })).toBeNull()

    await store.execute('UPDATE async_jobs SET next_retry_at = ? WHERE id = ?', [Date.now() - 1, job.id])
    const retried = await claimJob(store, { workerId: 'w2' })
    expect(retried?.id).toBe(job.id)
    expect(retried?.attempts).toBe(2)
  })

  it('队列统计按公司汇总状态与死信数量', async () => {
    const { store } = testStore()
    const terminal = await submitJob(store, {
      companyId: 'c1',
      kind: JOB_KINDS.pluginChannelRefresh,
      maxAttempts: 1,
    })
    await claimJob(store, { workerId: 'w1' })
    await failJob(store, terminal.id, 'w1', '直接失败', { retryDelayMs: 0 })
    await submitJob(store, { companyId: 'c1', kind: JOB_KINDS.pluginChannelRefresh })

    const stats = await jobQueueStats(store, 'c1')
    expect(stats).toMatchObject({ queued: 1, failed: 1, deadLetter: 1 })
    expect(stats.oldestQueuedAt).toBeTypeOf('number')
    expect((await jobQueueStats(store, 'c2')).queued).toBe(0)
  })

  it('共享协调层下只允许一个 worker 抢队列', async () => {
    const { db, store } = testStore()
    useDatabaseCoordination(db)
    const job = await submitJob(store, { companyId: 'c1', kind: JOB_KINDS.pluginChannelRefresh })
    let handled = 0
    const handler = {
      [JOB_KINDS.pluginChannelRefresh]: async () => {
        handled += 1
        return { ok: true }
      },
    }
    const stopA = startJobWorker({ store, handlers: handler, pollMs: 300, instanceId: 'worker-a' })
    const stopB = startJobWorker({ store, handlers: handler, pollMs: 300, instanceId: 'worker-b' })
    try {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if ((await getJob(store, 'c1', job.id))?.status === 'succeeded') break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(handled).toBe(1)
      expect((await getJob(store, 'c1', job.id))?.status).toBe('succeeded')
    } finally {
      stopA()
      stopB()
      resetDatabaseCoordination()
      db.close()
    }
  })

  it('成功作业写回 result，且清空租约', async () => {
    const { store } = testStore()
    const job = await submitJob(store, { companyId: 'c1', kind: JOB_KINDS.pluginChannelRefresh })
    await claimJob(store, { workerId: 'w1' })
    await completeJob(store, job.id, 'w1', { checked: 3 })
    const done = await getJob(store, 'c1', job.id)
    expect(done?.status).toBe('succeeded')
    expect(done?.result).toEqual({ checked: 3 })
    expect(done?.leaseOwner).toBeNull()
  })
})
