import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  CHANNEL_UNDO_NOTHING_TEXT,
  findLatestUndoableChange,
  isChannelUndoCommand,
  undoLatestChannelChange,
} from '../src/channel/channel-undo.js'

const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function testDb(): Db {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  dbs.push(db)
  return db
}

function addTask(db: Db, id: string, userId: string, sessionId: string, companyId = 'c1'): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO work_tasks (id, company_id, user_id, session_id, title, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
  ).run(id, companyId, userId, sessionId, `任务 ${id}`, now, now)
}

function addChange(
  db: Db,
  input: {
    id: string
    taskId: string
    sessionId: string
    opId: string
    path: string
    status?: 'active' | 'undone'
    createdAt?: number
    deviceId?: string
  },
): void {
  db.prepare(
    `INSERT INTO work_task_changes (id, task_id, session_id, device_id, tool_id, op_id, origin, kind, path, status, created_at)
     VALUES (?, ?, ?, ?, 'project.write', ?, 'project', 'overwrite', ?, ?, ?)`,
  ).run(
    input.id,
    input.taskId,
    input.sessionId,
    input.deviceId ?? 'dev_1',
    input.opId,
    input.path,
    input.status ?? 'active',
    input.createdAt ?? Date.now(),
  )
}

describe('渠道撤回：识别指令', () => {
  it('整条消息就是撤回词才算', () => {
    for (const text of ['撤回', ' 撤回 ', '撤销。', '撤回到上一版', 'undo', '撤回上一次']) {
      const expected = text !== '撤回到上一版'
      expect(isChannelUndoCommand(text)).toBe(expected)
    }
  })

  it('带别的话不当成撤回', () => {
    for (const text of ['撤回以后帮我看别的', '怎么撤回', '刚才那个能撤回吗', '撤回这个文件的一部分', '停止']) {
      expect(isChannelUndoCommand(text)).toBe(false)
    }
  })
})

describe('渠道撤回：找最新一条可撤回的改动', () => {
  it('优先本对话的改动，其次才是这个人其它对话', () => {
    const db = testDb()
    addTask(db, 'wt_a', 'u1', 'chat_a')
    addTask(db, 'wt_b', 'u1', 'chat_b')
    addChange(db, { id: 'c1', taskId: 'wt_a', sessionId: 'chat_a', opId: 'op_a', path: 'a.md', createdAt: 100 })
    addChange(db, { id: 'c2', taskId: 'wt_b', sessionId: 'chat_b', opId: 'op_b', path: 'b.md', createdAt: 200 })
    expect(findLatestUndoableChange(db, { companyId: 'c1', userId: 'u1', sessionId: 'chat_a' })?.opId).toBe('op_a')
    expect(findLatestUndoableChange(db, { companyId: 'c1', userId: 'u1' })?.opId).toBe('op_b')
  })

  it('已撤回的、别人的、别的公司的都不算', () => {
    const db = testDb()
    addTask(db, 'wt_a', 'u1', 'chat_a')
    addTask(db, 'wt_b', 'u2', 'chat_b')
    addTask(db, 'wt_c', 'u1', 'chat_c', 'c2')
    addChange(db, { id: 'c1', taskId: 'wt_a', sessionId: 'chat_a', opId: 'op_a', path: 'a.md', status: 'undone', createdAt: 300 })
    addChange(db, { id: 'c2', taskId: 'wt_b', sessionId: 'chat_b', opId: 'op_b', path: 'b.md', createdAt: 400 })
    addChange(db, { id: 'c3', taskId: 'wt_c', sessionId: 'chat_c', opId: 'op_c', path: 'c.md', createdAt: 500 })
    expect(findLatestUndoableChange(db, { companyId: 'c1', userId: 'u1' })).toBeNull()
  })

  it('没有改动时撤回只回一句实话', async () => {
    const db = testDb()
    const result = await undoLatestChannelChange({ db } as never, {
      companyId: 'c1',
      userId: 'u1',
      provider: 'dingtalk',
    })
    expect(result.ok).toBe(false)
    expect(result.text).toBe(CHANNEL_UNDO_NOTHING_TEXT)
  })

  it('桌面端不响应时给出可执行的下一步，并把失败写进审计', async () => {
    const db = testDb()
    addTask(db, 'wt_a', 'u1', 'chat_a')
    addChange(db, { id: 'c1', taskId: 'wt_a', sessionId: 'chat_a', opId: 'op_a', path: 'a.md' })
    const result = await undoLatestChannelChange({ db } as never, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 'chat_a',
      provider: 'feishu',
    })
    expect(result.ok).toBe(false)
    expect(result.text).toContain('撤回没有成功')
    expect(result.text).toContain('再发一次「撤回」')
    const audit = db
      .prepare("SELECT result, detail_json FROM audit_logs WHERE action = 'channel.change.undo'")
      .get() as { result: string; detail_json: string } | undefined
    expect(audit?.result).toBe('failure')
    expect(audit?.detail_json ?? '').toContain('op_a')
  })
})
