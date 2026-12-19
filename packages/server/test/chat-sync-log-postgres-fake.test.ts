import { describe, expect, it } from 'vitest'
import { PostgresChatSyncLog } from '../src/backends/postgres-chat-sync.js'

/**
 * §214 不连真库也要验的部分：pg 把 bigint 当字符串回来、hasMore 的多要一条、
 * 断档 reset、以及"只要基线时不查页"。真库行为见 chat-sync-log-postgres.test.ts。
 */
type Calls = { max: number; min: number; page: number; trim: number }

function fakePool(options: { head: string | null; oldest: string | null; rows: Record<string, unknown>[] }) {
  const calls: Calls = { max: 0, min: 0, page: 0, trim: 0 }
  return {
    calls,
    async query(sql: string, _values?: readonly unknown[]) {
      if (sql.includes('DELETE FROM')) { calls.trim++; return { rows: [] } }
      if (sql.includes('MAX(seq)')) { calls.max++; return { rows: [{ seq: options.head }] } }
      if (sql.includes('MIN(seq)')) { calls.min++; return { rows: [{ seq: options.oldest }] } }
      calls.page++
      return { rows: options.rows }
    },
  }
}

const row = (seq: number, kind: string, sid: string) => ({ seq: String(seq), kind, session_id: sid })

describe('§214 PG 增量日志（逻辑面）', () => {
  it('bigint 回来是字符串也能当游标用', async () => {
    const pool = fakePool({ head: '7', oldest: '3', rows: [row(5, 'session', 's1'), row(7, 'message', 's1')] })
    const log = new PostgresChatSyncLog(pool as never)
    const result = await log.read({ companyId: 'c1', userId: 'u1', since: 3 })
    expect(result).toEqual({ cursor: 7, reset: false, hasMore: false, sessions: ['s1'], messages: ['s1'] })
  })

  it('只要基线时只查 MAX，不扫日志', async () => {
    const pool = fakePool({ head: '7', oldest: '3', rows: [] })
    const log = new PostgresChatSyncLog(pool as never)
    expect(await log.read({ companyId: 'c1', userId: 'u1', since: null })).toMatchObject({ cursor: 7 })
    expect(pool.calls).toEqual({ max: 1, min: 0, page: 0, trim: 0 })
  })

  it('多要一条判 hasMore：正好装满一页不误报，多了才续页并裁剪', async () => {
    const exact = fakePool({ head: '5', oldest: '1', rows: [row(4, 'message', 's1'), row(5, 'message', 's2')] })
    const log = new PostgresChatSyncLog(exact as never)
    const page = await log.read({ companyId: 'c1', userId: 'u1', since: 3, limit: 2 })
    expect(page.hasMore).toBe(false)
    expect(page.cursor).toBe(5)
    expect(exact.calls.trim).toBe(0)

    const more = fakePool({
      head: '9',
      oldest: '1',
      rows: [row(4, 'message', 's1'), row(5, 'session', 's2'), row(9, 'message', 's3')],
    })
    const log2 = new PostgresChatSyncLog(more as never)
    const first = await log2.read({ companyId: 'c1', userId: 'u1', since: 3, limit: 2 })
    expect(first.hasMore).toBe(true)
    expect(first.cursor).toBe(5)
    expect(more.calls.trim).toBe(1)
  })

  it('手动补的一笔（评价这种没有触发器的表）进的是同一份日志', async () => {
    const pool = fakePool({ head: '7', oldest: '3', rows: [] })
    const log = new PostgresChatSyncLog(pool as never)
    const seen: Array<{ sql: string; values?: readonly unknown[] }> = []
    const spy = {
      calls: pool.calls,
      async query(sql: string, values?: readonly unknown[]) {
        seen.push({ sql, values })
        return { rows: [] }
      },
    }
    await new PostgresChatSyncLog(spy as never).append({ companyId: 'c1', userId: 'u1', sessionId: 's1', messageId: 'm1' })
    expect(seen).toHaveLength(1)
    expect(seen[0].sql).toContain('INSERT INTO eab_chat_sync_log')
    expect(seen[0].values).toEqual(['c1', 'u1', 'message', 's1', 'm1'])

    // 没有会话 id 就什么都不写：宁可漏一次角标，也不要往日志里塞一条没法归属的变更
    await new PostgresChatSyncLog(spy as never).append({ companyId: 'c1', userId: 'u1', sessionId: '' })
    expect(seen).toHaveLength(1)
    expect(log).toBeInstanceOf(PostgresChatSyncLog)
  })

  it('游标超前或断档都要求整份重来', async () => {
    const ahead = fakePool({ head: '7', oldest: '3', rows: [] })
    expect(await new PostgresChatSyncLog(ahead as never).read({ companyId: 'c1', userId: 'u1', since: 99 }))
      .toMatchObject({ cursor: 7, reset: true })

    const gapped = fakePool({ head: '40', oldest: '30', rows: [] })
    expect(await new PostgresChatSyncLog(gapped as never).read({ companyId: 'c1', userId: 'u1', since: 5 }))
      .toMatchObject({ cursor: 40, reset: true })
  })

  it('没变化的空页回当前游标，客户端不会白跑', async () => {
    const pool = fakePool({ head: '7', oldest: '3', rows: [] })
    const result = await new PostgresChatSyncLog(pool as never).read({ companyId: 'c1', userId: 'u1', since: 7 })
    expect(result).toEqual({ cursor: 7, reset: false, hasMore: false, sessions: [], messages: [] })
  })
})