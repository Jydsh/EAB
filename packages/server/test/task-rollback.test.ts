import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '@eab/storage'
import { EabError, SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool, searchToolCatalog } from '../src/routes/tools.js'
import { ensureWorkTask } from '../src/work/work-tasks.js'
import {
  listWorkTaskChanges,
  recordWorkTaskChange,
} from '../src/work/work-task-changes.js'
import { relationalStoreFor } from '../src/backends/relational-store.js'

/**
 * task.rollback：任务维度的文件改动台账与批量撤回。
 *
 * 桌面端撤回本身在 fs-archive / fs-batch-undo 那边已验过；这里只验「台账记对了没、
 * 能不能按任务或按条撤、失败与过期有没有如实归档」——所以桥只回放撤销结果。
 */
function fakeBridge(options: { undoError?: string } = {}) {
  const undoCalls: string[] = []
  const bridge = {
    undoCalls,
    async resolveOnlineDeviceAsync() {
      return 'dev-1'
    },
    async call(
      _company: string,
      _user: string,
      _device: string,
      op: string,
      _project: string,
      args: Record<string, unknown>,
    ) {
      if (op !== 'undo') throw new Error(`unexpected op ${op}`)
      const opId = String(args.opId ?? '')
      undoCalls.push(opId)
      if (options.undoError) throw new EabError(EC_NOT_FOUND, options.undoError)
      return {
        opId,
        restored: [{ kind: 'write', path: 'D:\\资料\\周报.md' }],
        failed: [],
        alreadyUndone: false,
        undoable: true,
      }
    },
  }
  return bridge
}

// EabError 的 code 常量在测试里按字符串用，避免再引一层枚举。
const EC_NOT_FOUND = 'EAB_NOT_FOUND'

function setup(options: { bridge?: ReturnType<typeof fakeBridge> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eab-task-rollback-'))
  const db = openDatabase({ path: join(root, 'eab.sqlite') })
  migrate(db)
  const now = Date.now()
  db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'task-rollback', 'active', ?)").run(now)
  db.prepare("INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, ?)").run(now)
  db.prepare("INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', ?, ?)").run(now, now)
  db.prepare(
    `INSERT INTO chat_sessions (id, company_id, user_id, title, space_kind, space_id, created_at, updated_at)
     VALUES ('s1', 'c1', 'u1', '周报任务', 'cloud', NULL, ?, ?)`,
  ).run(now, now)
  const config = { dbPath: join(root, 'eab.sqlite'), dataDir: root } as ServerConfig
  const deps = {
    db,
    config,
    companyId: 'c1',
    migrations: [],
    consoleToken: '',
    desktopBridge: options.bridge === undefined ? fakeBridge() : options.bridge,
  } as unknown as ServerDeps
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      status: 'active',
      deptId: 'd1',
      deptPath: '/c1/d1/',
      deptChain: [],
      roles: [],
      scopes: new Set([SC.AGENT_TOOL_INVOKE, SC.WORKSPACE_READ, SC.WORKSPACE_WRITE]),
    },
    person: {
      id: 'u1',
      name: '测试员工',
      title: null,
      deptId: 'd1',
      deptPath: '/c1/d1/',
      deptName: '测试部门',
      companyId: 'c1',
      companyName: '测试公司',
    },
  }
  const space = { kind: 'cloud' } as ActiveSpace
  const store = relationalStoreFor(db)
  return { root, db, store, deps, actor, space }
}

type Context = ReturnType<typeof setup>

async function createTask(ctx: Context) {
  return ensureWorkTask(ctx.store, {
    companyId: 'c1',
    userId: 'u1',
    sessionId: 's1',
    title: '写周报',
    goal: '把周报写到 D:\\资料\\周报.md',
    environment: 'local',
    permissionMode: 'smart',
  })
}

async function callTool(ctx: Context, tool: string, args: Record<string, unknown>, workTaskId?: string) {
  const actor = ctx.actor as unknown as Parameters<typeof executeTool>[1]
  return (await executeTool(
    ctx.deps,
    actor,
    tool,
    args,
    ctx.space as Parameters<typeof executeTool>[4],
    { workTaskId } as Parameters<typeof executeTool>[5],
  )) as Record<string, unknown>
}

describe('任务改动台账', () => {
  let ctx: Context

  beforeEach(() => {
    ctx = setup()
  })

  afterEach(() => {
    ctx.db.close()
    rmSync(ctx.root, { recursive: true, force: true })
  })

  it('同一任务里重复登记同一个 opId 只留一条', async () => {
    const task = await createTask(ctx)
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_a', path: 'D:\\资料\\周报.md' })
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_a', path: 'D:\\资料\\周报.md' })
    const rows = await listWorkTaskChanges(ctx.store, task.id, { status: 'all' })
    expect(rows).toHaveLength(1)
    expect(rows[0].opId).toBe('op_a')
    expect(rows[0].status).toBe('active')
  })

  it('不传 opId 时把任务里所有未撤改动逐条撤回', async () => {
    const task = await createTask(ctx)
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_a', path: 'D:\\资料\\周报.md' })
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_b', path: 'D:\\资料\\附件.xlsx' })

    const data = await callTool(ctx, 'task.rollback', {}, task.id)
    expect(data.total).toBe(2)
    expect(data.undone).toBe(2)
    expect(data.failed).toBe(0)
    expect((data.items as unknown[]).length).toBe(2)
    expect([...(ctx.deps.desktopBridge as unknown as ReturnType<typeof fakeBridge>).undoCalls].sort()).toEqual(['op_a', 'op_b'])

    const rows = await listWorkTaskChanges(ctx.store, task.id, { status: 'all' })
    expect(rows.map((row) => row.status)).toEqual(['undone', 'undone'])
    expect(rows.every((row) => row.undoneAt !== null)).toBe(true)
  })

  it('传 opId 只撤那一条，其余仍待撤', async () => {
    const task = await createTask(ctx)
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_a', path: 'D:\\资料\\周报.md' })
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_b', path: 'D:\\资料\\附件.xlsx' })

    const data = await callTool(ctx, 'task.rollback', { opId: 'op_b' }, task.id)
    expect(data.total).toBe(1)
    expect(data.undone).toBe(1)
    const rows = await listWorkTaskChanges(ctx.store, task.id, { status: 'all' })
    expect(rows.find((row) => row.opId === 'op_b')?.status).toBe('undone')
    expect(rows.find((row) => row.opId === 'op_a')?.status).toBe('active')
  })

  it('桌面端快照没了就记 expired，并如实进 failed 列表', async () => {
    ctx = setup({ bridge: fakeBridge({ undoError: '找不到这次改动记录，可能已被清理' }) })
    const task = await createTask(ctx)
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_gone', path: 'D:\\资料\\周报.md' })

    const data = await callTool(ctx, 'task.rollback', {}, task.id)
    expect(data.undone).toBe(0)
    expect(data.failed).toBe(1)
    const row = (await listWorkTaskChanges(ctx.store, task.id, { status: 'all' }))[0]
    expect(row.status).toBe('expired')
    expect(row.note).toContain('已被清理')
  })
})

describe('task.rollback 的入口约束', () => {
  let ctx: Context

  beforeEach(() => {
    ctx = setup()
  })

  afterEach(() => {
    ctx.db.close()
    rmSync(ctx.root, { recursive: true, force: true })
  })

  it('会话没绑任务时明确拒绝，不静默返回空', async () => {
    await expect(callTool(ctx, 'task.rollback', {})).rejects.toMatchObject({ code: 'EAB_VALIDATION' })
  })

  it('任务没有待撤改动时回一条人话，而不是空白结果', async () => {
    const task = await createTask(ctx)
    const data = await callTool(ctx, 'task.rollback', {}, task.id)
    expect(data.total).toBe(0)
    expect(String(data.summary)).toContain('没有待撤回')
  })

  it('已经撤过的改动不重复撤，并说明是撤过了而不是没看见', async () => {
    const task = await createTask(ctx)
    await recordWorkTaskChange(ctx.store, { taskId: task.id, opId: 'op_a', path: 'D:\\资料\\周报.md' })
    await callTool(ctx, 'task.rollback', {}, task.id)

    const again = await callTool(ctx, 'task.rollback', {}, task.id)
    expect(again.total).toBe(0)
    expect(again.alreadyUndone).toBe(1)
    expect(String(again.summary)).toContain('已经撤回过')
  })

  it('口语能搜到这个工具', async () => {
    const result = searchToolCatalog(
      ctx.deps.db,
      ctx.actor as unknown as Parameters<typeof searchToolCatalog>[1],
      ctx.space,
      '把这个任务改过的文件都撤回',
      8,
    )
    expect(result.tools.map((tool) => tool.toolId)).toContain('task.rollback')
  })
})
