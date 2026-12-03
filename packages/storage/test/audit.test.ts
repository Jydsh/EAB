import { afterEach, describe, expect, it } from 'vitest'
import {
  appendAudit,
  canonicalJson,
  flushAuditWrites,
  migrate,
  openDatabase,
  pruneAuditLogs,
  setAuditPrimary,
  verifyAuditChain,
} from '@eab/storage'

afterEach(async () => {
  await flushAuditWrites()
  setAuditPrimary(null)
})

function freshDb() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  return db
}

describe('审计流', () => {
  it('顺序追加并形成哈希链', () => {
    const db = freshDb()
    const first = appendAudit(db, { companyId: 'c1', action: 'user.create', result: 'success' }, 1000)
    const second = appendAudit(db, { companyId: 'c1', action: 'chat.use', result: 'allow' }, 1001)
    const third = appendAudit(db, { companyId: 'c1', action: 'tool.invoke', result: 'deny', detail: { tool: 'x' } }, 1002)

    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3])
    expect(second.hash).not.toBe(first.hash)

    const rows = db.prepare('SELECT prev_hash, hash FROM audit_logs ORDER BY seq').all() as unknown as Array<{
      prev_hash: string
      hash: string
    }>
    expect(rows[0]?.prev_hash).toBe('EAB-GENESIS')
    expect(rows[1]?.prev_hash).toBe(rows[0]?.hash)
    expect(rows[2]?.prev_hash).toBe(rows[1]?.hash)

    const verified = verifyAuditChain(db)
    expect(verified.ok).toBe(true)
    expect(verified.checked).toBe(3)
    db.close()
  })

  it('PG 主写模式下由主写端分配 seq/hash，再异步投影到 SQLite', async () => {
    const db = freshDb()
    const calls: Array<{ action: string; now: number }> = []
    setAuditPrimary({
      async append(entry, now) {
        calls.push({ action: entry.action, now })
        return { id: `pg-${entry.action}`, seq: 1, hash: 'pg-hash', prevHash: 'EAB-GENESIS', createdAt: now }
      },
    })
    appendAudit(db, { companyId: 'c1', action: 'pg.write', result: 'success' }, 2000)
    // 投影在队列里，flush 前允许尚未落 SQLite；flush 后必须可读。
    await flushAuditWrites()
    expect(calls).toEqual([{ action: 'pg.write', now: 2000 }])
    const row = db.prepare('SELECT id, seq, hash, prev_hash FROM audit_logs').get() as unknown as {
      id: string
      seq: number
      hash: string
      prev_hash: string
    }
    expect(row).toEqual({ id: 'pg-pg.write', seq: 1, hash: 'pg-hash', prev_hash: 'EAB-GENESIS' })
    db.close()
  })

  it('规范化 JSON 与键顺序无关（哈希可复算）', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }))
    expect(canonicalJson([1, 2])).toBe('[1,2]')
    expect(canonicalJson(undefined)).toBe('null')
  })

  it('链被篡改（直接插入坏行）能被检测出来', () => {
    const db = freshDb()
    appendAudit(db, { companyId: 'c1', action: 'a', result: 'success' }, 1000)
    appendAudit(db, { companyId: 'c1', action: 'b', result: 'success' }, 1001)

    // 绕过应用层，手工插一行：seq 接得上，但 hash 是假的
    db.prepare(
      `INSERT INTO audit_logs (id, seq, company_id, action, result, prev_hash, hash, created_at)
       VALUES ('rogue', 3, 'c1', 'c', 'success', 'fake', 'fake', 1002)`,
    ).run()

    const verified = verifyAuditChain(db)
    expect(verified.ok).toBe(false)
    expect(verified.reasons.length).toBeGreaterThan(0)
    expect(verified.brokenAt).not.toBeNull()
    db.close()
  })

  it('内容被改动会被检测（模拟数据库文件被改写）', () => {
    const db = freshDb()
    appendAudit(db, { companyId: 'c1', action: 'secret.read', result: 'success' }, 1000)
    // 正常路径改不了（有 trigger）。这里直接绕过 trigger：删掉触发器后改，再恢复，
    // 用来验证"即便数据库层被绕过，哈希链仍能发现"。
    db.exec('DROP TRIGGER trg_audit_no_update')
    db.prepare("UPDATE audit_logs SET action = 'harmless' WHERE seq = 1").run()
    db.exec(`
      CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_logs
      BEGIN SELECT RAISE(ABORT, 'audit_logs is append-only'); END;
    `)

    const verified = verifyAuditChain(db)
    expect(verified.ok).toBe(false)
    expect(verified.reasons.join('|')).toContain('hash 不匹配')
    db.close()
  })

  it('按保留天数剪掉最老一段后链仍可校验，新记录继续接', () => {
    const db = freshDb()
    const now = Date.now()
    const day = 86_400_000
    appendAudit(db, { companyId: 'c1', action: 'old.a', result: 'success' }, now - 20 * day)
    appendAudit(db, { companyId: 'c1', action: 'old.b', result: 'success' }, now - 15 * day)
    appendAudit(db, { companyId: 'c1', action: 'keep.a', result: 'success' }, now - 2 * day)
    appendAudit(db, { companyId: 'c1', action: 'keep.b', result: 'success' }, now - day)

    const pruned = pruneAuditLogs(db, 10, now)
    expect(pruned.deleted).toBe(2)
    expect(pruned.remaining).toBe(2)
    expect(pruned.anchorSeq).toBe(2)

    const verified = verifyAuditChain(db)
    expect(verified.ok).toBe(true)
    expect(verified.checked).toBe(2)
    expect(verified.pruned).toBe(2)
    expect(verified.startSeq).toBe(3)

    const next = appendAudit(db, { companyId: 'c1', action: 'new', result: 'success' }, now)
    expect(next.seq).toBe(5)
    expect(verifyAuditChain(db).ok).toBe(true)

    // 清理结束后 append-only 触发器必须恢复，不能把审计表变成可删表。
    expect(() => db.prepare('DELETE FROM audit_logs').run()).toThrow()
    db.close()
  })

  it('全部剪掉后从锚点继续编号，不会退回 seq=1', () => {
    const db = freshDb()
    const now = Date.now()
    const day = 86_400_000
    appendAudit(db, { companyId: 'c1', action: 'old.a', result: 'success' }, now - 20 * day)
    appendAudit(db, { companyId: 'c1', action: 'old.b', result: 'success' }, now - 15 * day)

    const pruned = pruneAuditLogs(db, 10, now)
    expect(pruned.deleted).toBe(2)
    expect(pruned.remaining).toBe(0)
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, checked: 0, pruned: 2 })

    const next = appendAudit(db, { companyId: 'c1', action: 'new', result: 'success' }, now)
    expect(next.seq).toBe(3)
    const rows = db.prepare('SELECT prev_hash FROM audit_logs ORDER BY seq').all() as unknown as Array<{
      prev_hash: string
    }>
    expect(rows[0]?.prev_hash).toBe(pruned.anchorHash)
    expect(verifyAuditChain(db).ok).toBe(true)
    db.close()
  })
})
