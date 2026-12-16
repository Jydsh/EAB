import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { ensureWorkTask } from '../src/work/work-tasks.js'
import { recordWorkTaskChange, getWorkTaskChangeByOp, markWorkTaskChange } from '../src/work/work-task-changes.js'
import { listWorkTaskFiles } from '../src/work/work-task-files.js'
import { relationalStoreFor } from '../src/backends/relational-store.js'

/**
 * 「这个任务碰过哪些文件」：读的来自工具步骤，写的来自台账，按路径合并。
 * 这里只验合并不重不漏、目录与设备作用域标对、上限如实回 truncated。
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'eab-task-files-'))
  const db = openDatabase({ path: join(root, 'eab.sqlite') })
  migrate(db)
  const now = Date.now()
  db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'task-files', 'active', ?)").run(now)
  db.prepare("INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, ?)").run(now)
  db.prepare("INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', ?, ?)").run(now, now)
  db.prepare(
    `INSERT INTO chat_sessions (id, company_id, user_id, title, space_kind, space_id, created_at, updated_at)
     VALUES ('s1', 'c1', 'u1', '整理文件', 'cloud', NULL, ?, ?)`,
  ).run(now, now)
  db.prepare(
    `INSERT INTO agent_runs (id, company_id, user_id, agent_id, session_id, status, started_at, created_at)
     VALUES ('run-1', 'c1', 'u1', 'agent-main', 's1', 'succeeded', ?, ?)`,
  ).run(now, now)
  const deps = { db, config: { dataDir: root } as ServerConfig, companyId: 'c1', migrations: [], consoleToken: '' } as unknown as ServerDeps
  const store = relationalStoreFor(db)
  return { root, db, store, deps, now }
}

type Context = ReturnType<typeof setup>

function addStep(ctx: Context, seq: number, toolId: string, args: Record<string, unknown>, at: number) {
  ctx.db.prepare(
    `INSERT INTO agent_steps (id, run_id, seq, kind, tool_id, name, status, args_json, duration_ms, created_at)
     VALUES (?, 'run-1', ?, 'tool', ?, ?, 'done', ?, 0, ?)`,
  ).run(`step-${seq}`, seq, toolId, toolId, JSON.stringify(args), at)
}

describe('任务碰过的文件清单', () => {
  let ctx: Context

  beforeEach(() => {
    ctx = setup()
  })

  afterEach(() => {
    ctx.db.close()
    rmSync(ctx.root, { recursive: true, force: true })
  })

  it('读过的文件与台账里的写入按路径合并成一行', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '写说明',
      goal: '写一份说明',
      environment: 'local',
      permissionMode: 'smart',
    })
    addStep(ctx, 1, 'project.read', { path: 'docs/说明.md' }, task.createdAt + 10)
    addStep(ctx, 2, 'project.write', { path: 'docs/说明.md', text: '正文' }, task.createdAt + 20)
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_a',
      path: 'docs/说明.md',
      toolId: 'project.write',
      now: task.createdAt + 20,
    })

    const result = await listWorkTaskFiles(ctx.store, task.id)
    expect(result.total).toBe(1)
    const [file] = result.files
    expect(file.path).toBe('docs/说明.md')
    expect(file.access).toBe('write')
    expect(file.reads).toBe(1)
    expect(file.writes).toBe(1)
    expect(file.opId).toBe('op_a')
    expect(file.scope).toBe('project')
  })

  it('本机绝对路径标成 machine，目录按 fs.list 标成 dir', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '整理桌面',
      goal: '整理桌面',
      environment: 'local',
      permissionMode: 'smart',
    })
    addStep(ctx, 1, 'fs.list', { path: 'C:\\Users\\shq\\Desktop' }, task.createdAt + 10)
    addStep(ctx, 2, 'fs.read', { path: 'C:\\Users\\shq\\Desktop\\备忘.txt' }, task.createdAt + 20)

    const result = await listWorkTaskFiles(ctx.store, task.id)
    const byPath = new Map(result.files.map((file) => [file.path, file]))
    expect(byPath.get('C:\\Users\\shq\\Desktop')?.kind).toBe('dir')
    expect(byPath.get('C:\\Users\\shq\\Desktop')?.scope).toBe('machine')
    expect(byPath.get('C:\\Users\\shq\\Desktop\\备忘.txt')?.access).toBe('read')
  })

  it('删过的文件优先标删除，并用台账状态带出已撤回', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '清理临时文件',
      goal: '删掉临时文件',
      environment: 'local',
      permissionMode: 'smart',
    })
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_del',
      path: '临时.txt',
      toolId: 'fs.trash',
      now: task.createdAt + 30,
    })
    const recorded = await getWorkTaskChangeByOp(ctx.store, task.id, 'op_del')
    await markWorkTaskChange(ctx.store, String(recorded?.id), 'undone', '恢复 1 项', task.createdAt + 60)

    const result = await listWorkTaskFiles(ctx.store, task.id)
    expect(result.files[0].access).toBe('delete')
    expect(result.files[0].status).toBe('undone')
    expect(result.files[0].note).toBe('恢复 1 项')
  })

  it('超过上限时如实回 truncated 与总数', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '批量读',
      goal: '读一批文件',
      environment: 'local',
      permissionMode: 'smart',
    })
    for (let index = 0; index < 5; index += 1) {
      addStep(ctx, index + 1, 'fs.read', { path: `C:\\资料\\${index}.txt` }, task.createdAt + index + 1)
    }
    const result = await listWorkTaskFiles(ctx.store, task.id, { limit: 3 })
    expect(result.files).toHaveLength(3)
    expect(result.total).toBe(5)
    expect(result.truncated).toBe(true)
  })

  it('同一文件读多次只占一行，次数累计、最后一个工具是最新的', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '反复读',
      goal: '读同一份日志',
      environment: 'local',
      permissionMode: 'smart',
    })
    addStep(ctx, 1, 'fs.read', { path: 'C:\\日志\\app.log' }, task.createdAt + 10)
    addStep(ctx, 2, 'fs.read', { path: 'C:\\日志\\app.log' }, task.createdAt + 20)
    addStep(ctx, 3, 'fs.stat', { path: 'C:\\日志\\app.log' }, task.createdAt + 30)

    const result = await listWorkTaskFiles(ctx.store, task.id)
    expect(result.files).toHaveLength(1)
    expect(result.files[0].reads).toBe(3)
    expect(result.files[0].lastToolId).toBe('fs.stat')
    expect(result.files[0].access).toBe('read')
    expect(result.files[0].opId).toBeNull()
  })

  it('空任务回空清单，limit 传 0 也不会冒出 0 条以外的怪值', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '还没动手',
      goal: '先聊聊',
      environment: 'local',
      permissionMode: 'smart',
    })
    const empty = await listWorkTaskFiles(ctx.store, task.id)
    expect(empty.files).toEqual([])
    expect(empty.total).toBe(0)
    expect(empty.truncated).toBe(false)

    addStep(ctx, 1, 'fs.read', { path: 'C:\\资料\\a.txt' }, task.createdAt + 10)
    const clamped = await listWorkTaskFiles(ctx.store, task.id, { limit: 0 })
    expect(clamped.files).toHaveLength(1)
    expect(clamped.truncated).toBe(false)
  })

  it('最新一条已撤回时，撤回入口指向上一条仍生效的记录', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '连写两版',
      goal: '改两次同一份文件',
      environment: 'local',
      permissionMode: 'smart',
    })
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_v1',
      path: 'docs/说明.md',
      toolId: 'project.write',
      now: task.createdAt + 10,
    })
    await recordWorkTaskChange(ctx.store, {
      taskId: task.id,
      opId: 'op_v2',
      path: 'docs/说明.md',
      toolId: 'project.write',
      now: task.createdAt + 20,
    })
    const latest = await getWorkTaskChangeByOp(ctx.store, task.id, 'op_v2')
    await markWorkTaskChange(ctx.store, String(latest?.id), 'undone', '恢复 1 项', task.createdAt + 30)

    const result = await listWorkTaskFiles(ctx.store, task.id)
    const [file] = result.files
    expect(file.opId).toBe('op_v2')
    expect(file.status).toBe('undone')
    // 已撤回的那条不该再出现在撤回入口上，否则点了只会重复撤回。
    expect(file.undoOpId).toBe('op_v1')
  })

  it('不在本会话运行里的步骤、以及没有 path 的调用都不进清单', async () => {
    const task = await ensureWorkTask(ctx.store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '只看计划',
      goal: '列计划',
      environment: 'local',
      permissionMode: 'smart',
    })
    addStep(ctx, 1, 'project.list', {}, task.createdAt + 10)
    ctx.db.prepare(
      `INSERT INTO agent_runs (id, company_id, user_id, agent_id, session_id, status, started_at, created_at)
       VALUES ('run-2', 'c1', 'u1', 'agent-main', 'other-session', 'succeeded', ?, ?)`,
    ).run(task.createdAt, task.createdAt)
    ctx.db.prepare(
      `INSERT INTO agent_steps (id, run_id, seq, kind, tool_id, name, status, args_json, duration_ms, created_at)
       VALUES ('step-x', 'run-2', 1, 'tool', 'fs.read', 'fs.read', 'done', '{"path":"C:\\\\别的会话.txt"}', 0, ?)`,
    ).run(task.createdAt + 20)

    const result = await listWorkTaskFiles(ctx.store, task.id)
    expect(result.files).toHaveLength(0)
  })
})
