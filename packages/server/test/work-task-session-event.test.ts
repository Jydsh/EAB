import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  beginWorkTaskRun,
  ensureWorkTask,
  finishWorkTaskRun,
  markWorkTaskCancelled,
  markWorkTaskPaused,
  setWorkTaskStatus,
} from '../src/work/work-tasks.js'
import { relationalStoreFor, type RelationalStore } from '../src/backends/relational-store.js'
import { subscribeChatEvents, type ChatLiveEventPayload } from '../src/chat/chat-events.js'

/**
 * 任务状态变化要把「会话列表过期」推给同账号的其它端（§94）。
 * 这里只看事件本身：类型、动作、会话 id，以及不带个人数据。
 */
describe('工作任务状态广播（会话列表失效通知）', () => {
  let root = ''
  let db: Db
  let store: RelationalStore
  let seen: ChatLiveEventPayload[] = []
  let off: () => void = () => {}

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eab-task-event-'))
    db = openDatabase({ path: join(root, 'eab.sqlite') })
    migrate(db)
    store = relationalStoreFor(db)
    const now = Date.now()
    db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'test-event', 'active', ?)").run(now)
    db.prepare("INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, ?)").run(now)
    db.prepare("INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', ?, ?)").run(now, now)
    seen = []
    off = subscribeChatEvents((event) => { seen.push(event) })
  })

  afterEach(() => {
    off()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  async function createTask(sessionId = 's1') {
    return ensureWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId,
      title: '项目周报',
      goal: '写一份项目周报',
      environment: 'local',
      permissionMode: 'smart',
    })
  }

  const sessionEvents = () => seen.filter((e) => e.type === 'session') as Array<{
    type: 'session'; companyId: string; userId: string; sessionId: string; action: string
  }>

  it('开始执行会推一条会话更新', async () => {
    const task = await createTask('s1')
    seen = []
    await beginWorkTaskRun(store, task.id, { modelId: 'model_default' })
    const events = sessionEvents()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ companyId: 'c1', userId: 'u1', sessionId: 's1', action: 'updated' })
  })

  it('暂停与取消各推一条', async () => {
    const task = await createTask('s2')
    await beginWorkTaskRun(store, task.id, {})
    seen = []
    await markWorkTaskPaused(store, task.id, '用户点了暂停')
    expect(sessionEvents()).toHaveLength(1)
    await markWorkTaskCancelled(store, task.id, '用户取消')
    expect(sessionEvents()).toHaveLength(2)
    expect(sessionEvents()[1].action).toBe('updated')
  })

  it('回合收尾会推一条（任务跑完列表要跟着变）', async () => {
    const task = await createTask('s3')
    await beginWorkTaskRun(store, task.id, {})
    seen = []
    await finishWorkTaskRun(store, task.id, { outcome: 'agent_done', summary: '做完了' })
    expect(sessionEvents().length).toBeGreaterThanOrEqual(1)
    expect(sessionEvents()[0].sessionId).toBe('s3')
  })

  it('状态没变就不推：避免无意义的刷新', async () => {
    const task = await createTask('s4')
    await setWorkTaskStatus(store, task.id, 'running')
    seen = []
    await setWorkTaskStatus(store, task.id, 'running')
    expect(sessionEvents()).toHaveLength(0)
  })

  it('事件里不带任务标题与步数这类个人数据', async () => {
    const task = await createTask('s5')
    seen = []
    await beginWorkTaskRun(store, task.id, {})
    const raw = JSON.stringify(sessionEvents()[0])
    expect(raw).not.toContain('项目周报')
    expect(raw).not.toContain('stepDone')
  })
})