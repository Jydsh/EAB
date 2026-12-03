import { describe, expect, it } from 'vitest'
import { openDatabase } from '@eab/storage'
import { SqliteRelationalStore, toPgPlaceholders, toPgRuntimeTableNames } from '../src/backends/relational-store.js'

describe('P4g-2 统一关系仓储', () => {
  it('只替换字符串和标识符外的问号', () => {
    expect(toPgPlaceholders("SELECT '?' , \"a?b\" FROM t WHERE x = ? AND y = ?")).toBe(
      "SELECT '?' , \"a?b\" FROM t WHERE x = $1 AND y = $2",
    )
    expect(toPgPlaceholders("SELECT 'it''s ?' AS q, ?")).toBe("SELECT 'it''s ?' AS q, $1")
  })

  it('PG 执行前把聊天表名改写成运行时物理表，且不动字符串内容', () => {
    expect(
      toPgRuntimeTableNames(
        `SELECT s.title FROM chat_sessions s
           LEFT JOIN chat_messages m ON m.session_id = s.id
          WHERE s.note = 'chat_sessions 只是文本'`,
      ),
    ).toBe(
      `SELECT s.title FROM eab_chat_sessions s
           LEFT JOIN eab_chat_messages m ON m.session_id = s.id
          WHERE s.note = 'chat_sessions 只是文本'`,
    )
    expect(toPgRuntimeTableNames('SELECT * FROM eab_chat_sessions')).toBe(
      'SELECT * FROM eab_chat_sessions',
    )
  })

  it('SQLite 事务提交后数据可见，回滚后不留下半截写入', async () => {
    const db = openDatabase({ path: ':memory:' })
    db.exec('CREATE TABLE probe (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const store = new SqliteRelationalStore(db)

    await store.transaction(async (tx) => {
      await tx.execute('INSERT INTO probe (id, value) VALUES (?, ?)', ['a', 'ok'])
    })
    expect(await store.query('SELECT value FROM probe WHERE id = ?', ['a'])).toEqual([{ value: 'ok' }])

    await expect(store.transaction(async (tx) => {
      await tx.execute('INSERT INTO probe (id, value) VALUES (?, ?)', ['b', 'half'])
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await store.query('SELECT id FROM probe WHERE id = ?', ['b'])).toEqual([])
    await expect(store.transaction(async (tx) => tx.transaction(async () => undefined))).rejects.toThrow(
      /不支持嵌套/,
    )
  })
})
