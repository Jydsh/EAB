import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '@eab/storage'
import { ensureWorkTask } from '../src/work/work-tasks.js'
import {
  listWorkTaskChanges,
  normalizeWorkTaskChangeDiff,
  recordWorkTaskChange,
} from '../src/work/work-task-changes.js'
import { relationalStoreFor, type RelationalStore } from '../src/backends/relational-store.js'

/**
 * 改动台账的「变更视图」字段：diff、大小、kind 都要跟着台账落库，
 * 前端「改动」页签才有东西可展开，而不是只有一个路径。
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'eab-change-diff-'))
  const db = openDatabase({ path: join(root, 'eab.sqlite') })
  migrate(db)
  const now = Date.now()
  db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'change-diff', 'active', ?)").run(now)
  db.prepare("INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, ?)").run(now)
  db.prepare("INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', ?, ?)").run(now, now)
  db.prepare(
    `INSERT INTO chat_sessions (id, company_id, user_id, title, space_kind, space_id, created_at, updated_at)
     VALUES ('s1', 'c1', 'u1', '改文档', 'cloud', NULL, ?, ?)`,
  ).run(now, now)
  const store: RelationalStore = relationalStoreFor(db)
  return { root, db, store }
}

type Context = ReturnType<typeof setup>

describe('改动台账的变更视图字段', () => {
  let ctx: Context

  beforeEach(() => {
    ctx = setup()
  })

  afterEach(() => {
    ctx.db.close()
    rmSync(ctx.root, { recursive: true, force: true })
  })

  it('diff、大小与 kind 跟着台账一起读回来', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '改说明',
      goal: '把甲改成乙',
      environment: 'local',
      permissionMode: 'smart',
    })
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_edit_1',
      kind: 'overwrite',
      path: 'docs/说明.md',
      summary: '修改项目文件',
      sizeAfter: 1536,
      diff: {
        lines: [
          { type: 'del', text: '旧的标题' },
          { type: 'add', text: '新的标题' },
        ],
        added: 1,
        removed: 1,
        truncated: false,
      },
      beforeHash: 'sha-before',
      afterHash: 'sha-after',
      line: 12,
    })

    const changes = await listWorkTaskChanges(ctx.store, task.id, { status: 'all' })
    expect(changes).toHaveLength(1)
    const change = changes[0]!
    expect(change.kind).toBe('overwrite')
    expect(change.sizeAfter).toBe(1536)
    expect(change.beforeHash).toBe('sha-before')
    expect(change.afterHash).toBe('sha-after')
    expect(change.diff?.added).toBe(1)
    expect(change.diff?.removed).toBe(1)
    expect(change.diff?.lines.map((line) => line.type)).toEqual(['del', 'add'])
    expect(change.diff?.truncated).toBe(false)
    expect(change.line).toBe(12)
  })

  it('没有 diff 的整段写入不会被编造出差异', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '新建文件',
      goal: '建一个新文件',
      environment: 'local',
      permissionMode: 'smart',
    })
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_write_1',
      kind: 'create',
      path: 'docs/新建.md',
      sizeAfter: 12,
    })
    const changes = await listWorkTaskChanges(ctx.store, task.id, { status: 'all' })
    expect(changes[0]!.diff).toBeNull()
    expect(changes[0]!.kind).toBe('create')
    expect(changes[0]!.sizeAfter).toBe(12)
    // 没给行就是 0，界面据此不显示「第 N 行」入口，不编造位置。
    expect(changes[0]!.line).toBe(0)
  })

  it('同一个 opId 重复登记不覆盖首次记录', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '重复登记',
      goal: '同一个 op 记两次',
      environment: 'local',
      permissionMode: 'smart',
    })
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_same',
      kind: 'write',
      path: 'docs/甲.md',
      sizeAfter: 10,
    })
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_same',
      kind: 'write',
      path: 'docs/甲.md',
      sizeAfter: 99,
    })
    const changes = await listWorkTaskChanges(ctx.store, task.id, { status: 'all' })
    expect(changes).toHaveLength(1)
    expect(changes[0]!.sizeAfter).toBe(10)
  })
})

describe('diff 入库前的收口', () => {
  it('超过 80 行只留前 80 行并标截断', () => {
    const lines = Array.from({ length: 120 }, (_, index) => ({ type: 'add' as const, text: `第 ${index + 1} 行` }))
    const diff = normalizeWorkTaskChangeDiff({ lines, added: 120, removed: 0, truncated: false })
    expect(diff).not.toBeNull()
    expect(diff!.lines).toHaveLength(80)
    expect(diff!.truncated).toBe(true)
    expect(diff!.added).toBe(120)
  })

  it('单行文字超过 240 字被截断', () => {
    const text = '甲'.repeat(400)
    const diff = normalizeWorkTaskChangeDiff({ lines: [{ type: 'add', text }] })
    expect(diff!.lines[0]!.text.length).toBe(240)
  })

  it('结构不对的 diff 直接丢掉，不猜', () => {
    expect(normalizeWorkTaskChangeDiff({ lines: [] })).toBeNull()
    expect(normalizeWorkTaskChangeDiff({ lines: [{ type: 'hunk', text: 'x' }] })).toBeNull()
    expect(normalizeWorkTaskChangeDiff('+1 -1')).toBeNull()
    expect(normalizeWorkTaskChangeDiff(null)).toBeNull()
  })
})
