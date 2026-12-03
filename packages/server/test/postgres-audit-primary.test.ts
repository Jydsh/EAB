import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { PostgresAuditPrimary, AuditChainConflictError } from '../src/backends/postgres-audit-primary.js'
import { canonicalJson, sha256Hex } from '@eab/storage'
import type { AuditMirrorRecord } from '../src/backends/postgres.js'

const url = process.env.EAB_TEST_POSTGRES_URL
const maybe = url ? describe : describe.skip

maybe('PostgresAuditPrimary（真实 PG）', () => {
  let pool: { query: (text: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }>; end: () => Promise<void> }
  const companyId = `pg-audit-${randomUUID()}`

  beforeAll(async () => {
    const moduleName = 'pg'
    const pg = (await import(/* @vite-ignore */ moduleName)) as {
      Pool: new (options: Record<string, unknown>) => typeof pool
    }
    pool = new pg.Pool({ connectionString: url, max: 4 })
  })

  afterAll(async () => {
    await pool?.end()
  })

  function record(seq: number, prevHash: string, hash: string): AuditMirrorRecord {
    return {
      id: `audit-${seq}-${randomUUID()}`,
      seq,
      companyId,
      actorUserId: null,
      action: 'test.append',
      resourceType: 'test',
      resourceId: String(seq),
      resourceScope: null,
      result: 'ok',
      detailJson: null,
      traceId: null,
      ip: null,
      channel: null,
      prevHash,
      hash,
      createdAt: Date.now(),
    }
  }

  it('单行头加行锁：连续追加成功，跳号/断链拒绝', async () => {
    const primary = new PostgresAuditPrimary(pool as never)
    await primary.init()
    await primary.append(record(1, 'EAB-GENESIS', 'hash-1'))
    await primary.append(record(2, 'hash-1', 'hash-2'))
    const head = await primary.head(companyId)
    expect(head.seq).toBe(2)
    expect(head.lastHash).toBe('hash-2')

    await expect(primary.append(record(4, 'hash-2', 'hash-4'))).rejects.toBeInstanceOf(AuditChainConflictError)
    await expect(primary.append(record(3, 'wrong-prev', 'hash-3'))).rejects.toBeInstanceOf(AuditChainConflictError)
  })


  it('appendEntry 在 PG 内分配 seq 并算出与 SQLite 相同的哈希', async () => {
    const primary = new PostgresAuditPrimary(pool as never)
    const company = `pg-audit-entry-${randomUUID()}`
    const now = Date.now()
    const record = await primary.appendEntry(
      {
        companyId: company,
        actorUserId: null,
        action: 'test.entry',
        resourceType: 'test',
        resourceId: '1',
        resourceScope: null,
        result: 'success',
        detail: { b: 2, a: 1 },
        traceId: null,
        ip: null,
        channel: 'test',
      },
      now,
    )
    expect(record.seq).toBe(1)
    const payload = {
      id: record.id,
      seq: 1,
      companyId: company,
      actorUserId: null,
      action: 'test.entry',
      resourceType: 'test',
      resourceId: '1',
      resourceScope: null,
      result: 'success',
      detailJson: canonicalJson({ a: 1, b: 2 }),
      traceId: null,
      ip: null,
      channel: 'test',
      createdAt: now,
    }
    expect(record.hash).toBe(sha256Hex(`EAB-GENESIS|${canonicalJson(payload)}`))
    const head = await primary.head(company)
    expect(head).toEqual({ companyId: company, seq: 1, lastHash: record.hash })
  })

  it('审计主表 UPDATE / DELETE 被数据库层拒绝，行数保持不变', async () => {
    const primary = new PostgresAuditPrimary(pool as never)
    await primary.init()
    const company = `pg-audit-append-only-${randomUUID()}`
    await primary.appendEntry({
      companyId: company,
      actorUserId: null,
      action: 'test.append_only',
      resourceType: 'test',
      resourceId: '1',
      resourceScope: null,
      result: 'success',
      detail: null,
      traceId: null,
      ip: null,
      channel: 'test',
    })

    await expect(
      pool.query("UPDATE eab_audit_primary SET action = 'tampered' WHERE company_id = $1", [company]),
    ).rejects.toThrow(/append-only/)
    await expect(
      pool.query('DELETE FROM eab_audit_primary WHERE company_id = $1', [company]),
    ).rejects.toThrow(/append-only/)

    const count = await pool.query(
      'SELECT COUNT(*)::int AS n FROM eab_audit_primary WHERE company_id = $1',
      [company],
    ) as { rows: Array<{ n: number }> }
    expect(count.rows[0]?.n).toBe(1)
  })

  it('两个节点同时追加同一 seq，只有一个能拿到行锁', async () => {
    const primary = new PostgresAuditPrimary(pool as never)
    const one = primary.append(record(3, 'hash-2', 'hash-3-a'))
    const two = primary.append(record(3, 'hash-2', 'hash-3-b'))
    const results = await Promise.allSettled([one, two])
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1)
    expect((await primary.head(companyId)).seq).toBe(3)
  })

  it('对账能发现投影条数与链尾不一致', async () => {
    const primary = new PostgresAuditPrimary(pool as never)
    const head = await primary.head(companyId)
    const good = await primary.reconcile({ companyId, count: 3, maxSeq: 3, maxHash: head.lastHash })
    expect(good.ok).toBe(true)

    const bad = await primary.reconcile({ companyId, count: 4, maxSeq: 3, maxHash: head.lastHash })
    expect(bad.ok).toBe(false)
    expect(bad.issues.join('\n')).toContain('条数不一致')
  })
})
