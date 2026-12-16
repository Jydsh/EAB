import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  activateWorkTask,
  beginWorkTaskRun,
  createWorkTask,
  ensureWorkTask,
  finishWorkTaskRun,
  getWorkTaskBySession,
  getWorkTaskDetail,
  getWorkTaskSessionStats,
  getWorkTaskProjectStats,
  getWorkTaskSessionSummaries,
  getWorkTaskBoardStats,
  listWorkTasksByProject,
  listWorkTasksBySession,
  listWorkTasks,
  softDeleteWorkTask,
  markWorkTaskPaused,
  setWorkTaskStatus,
  registerWorkTaskArtifacts,
  renameConversationSession,
  renameWorkTask,
  reorderWorkTasks,
  reorderWorkTaskBoard,
  softDeleteWorkTaskForSession,
  syncWorkTaskPlan,
  type WorkTaskPlan,
} from '../src/work/work-tasks.js'
import { relationalStoreFor, type RelationalStore } from '../src/backends/relational-store.js'

describe('WorkTask P0 存储与验收', () => {
  let root = ''
  let db: Db
  let store: RelationalStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eab-work-task-'))
    db = openDatabase({ path: join(root, 'eab.sqlite') })
    migrate(db)
    store = relationalStoreFor(db)
    const now = Date.now()
    db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'test-task', 'active', ?)").run(now)
    db.prepare("INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, ?)").run(now)
    db.prepare("INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', ?, ?)").run(now, now)
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  function createTask(sessionId = 's1', goal = '写一份项目周报并保存成文件') {
    return ensureWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId,
      title: '项目周报',
      goal,
      environment: 'local',
      permissionMode: 'smart',
    })
  }

  function createSession(id: string, title = '项目周报', spaceId?: string) {
    const now = Date.now()
    db.prepare(
      `INSERT INTO chat_sessions (id, company_id, user_id, title, space_kind, space_id, created_at, updated_at)
       VALUES (?, 'c1', 'u1', ?, ?, ?, ?, ?)`,
    ).run(id, title, spaceId ? 'local' : 'cloud', spaceId ?? null, now, now)
  }

  function planWithStep(taskId: string, status: 'pending' | 'done' = 'done'): WorkTaskPlan {
    const now = Date.now()
    return {
      id: `plan_${taskId}`,
      planKey: 'weekly-report',
      title: '项目周报计划',
      status: 'running',
      version: 1,
      taskId,
      steps: [
        {
          id: `step_${taskId}`,
          seq: 1,
          title: '整理进展并写报告',
          detail: '读取项目资料，生成周报文件',
          owner: 'main',
          status,
          phase: 'execute',
          note: status === 'done' ? '周报已写入 out/weekly-report.md' : '',
          acceptance: 'out/weekly-report.md 可打开且包含本周进展',
          artifactIds: [],
          updatedAt: now,
        },
      ],
    }
  }

  it('同一会话只创建一个主任务，重复首条消息返回已有任务', async () => {
    const first = await createTask()
    const second = await createTask()
    expect(second.id).toBe(first.id)
    expect((await getWorkTaskBySession(store, 'c1', 'u1', 's1'))?.id).toBe(first.id)
    expect((await getWorkTaskDetail(store, 'c1', 'u1', first.id)).task.status).toBe('planning')
  })

  it('占位新任务收到首条消息后补目标并换成首行标题', async () => {
    createSession('s1', '项目驾驶舱')
    const placeholder = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '新工作任务',
      goal: '',
      environment: 'local',
      permissionMode: 'smart',
    })
    expect(placeholder.goal).toBe('')
    const filled = await ensureWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '把验收证据补到 docs/验收.md',
      goal: '把验收证据补到 docs/验收.md，并复读确认',
      environment: 'local',
      permissionMode: 'smart',
    })
    expect(filled.id).toBe(placeholder.id)
    expect(filled.title).toBe('把验收证据补到 docs/验收.md')
    expect(filled.goal).toBe('把验收证据补到 docs/验收.md，并复读确认')
  })

  it('一个会话可以承载多个任务，当前任务决定下一条消息归属', async () => {
    createSession('s1', '项目驾驶舱')
    const first = await createTask()
    const second = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '第二步：补验收证据',
      goal: '补齐 P0 验收证据并复读产物',
      environment: 'local',
      permissionMode: 'smart',
      dependsOn: [first.id],
      parentTaskId: first.id,
    })
    const tasks = await listWorkTasksBySession(store, 'c1', 'u1', 's1')
    expect(tasks.map((task) => task.id)).toEqual([first.id, second.id])
    expect(tasks[1].dependsOn).toEqual([first.id])
    expect(tasks[1].parentTaskId).toBe(first.id)
    expect((await getWorkTaskBySession(store, 'c1', 'u1', 's1'))?.id).toBe(second.id)
    // 旧消息重试不能把用户正在看的新任务切走。
    expect((await createTask()).id).toBe(second.id)
    await activateWorkTask(store, 'c1', 'u1', first.id)
    expect((await getWorkTaskBySession(store, 'c1', 'u1', 's1'))?.id).toBe(first.id)
    const summaries = await getWorkTaskSessionSummaries(store, 'c1', 'u1', ['s1'])
    const summary = summaries.get('s1')
    expect(summary?.id).toBe(first.id)
    expect(summary?.taskCount).toBe(2)
  })

  it('会话任务摘要按合并结论给状态：全完成才算完成，还有在跑就是还在跑', async () => {
    createSession('s1', '合并结论')
    const a = await createTask()
    const b = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '并行的第二个任务',
      goal: '验证合并状态',
      environment: 'local',
      permissionMode: 'smart',
    })
    await setWorkTaskStatus(store, a.id, 'completed')
    await setWorkTaskStatus(store, b.id, 'completed')
    expect((await getWorkTaskSessionSummaries(store, 'c1', 'u1', ['s1'])).get('s1')?.aggregateStatus)
      .toBe('completed')
    // 只要还有一个在跑，侧栏就不能因为“当前任务已完成”而把状态点收掉。
    await setWorkTaskStatus(store, a.id, 'running')
    expect((await getWorkTaskSessionSummaries(store, 'c1', 'u1', ['s1'])).get('s1')?.aggregateStatus)
      .toBe('running')
    // 待用户补充优先级高于失败：有需要人处理的事先亮黄点。
    await setWorkTaskStatus(store, a.id, 'completed')
    await setWorkTaskStatus(store, b.id, 'waiting_user')
    expect((await getWorkTaskSessionSummaries(store, 'c1', 'u1', ['s1'])).get('s1')?.aggregateStatus)
      .toBe('waiting_user')
  })

  it('任务板查询支持标题/目标搜索、分页与全量状态计数', async () => {
    createSession('s1', '项目驾驶舱')
    await createTask()
    const second = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '资料检索 A',
      goal: '检索历史验收记录',
      environment: 'local',
      permissionMode: 'smart',
    })
    const third = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '资料归档',
      goal: '把检索结果归档到 docs',
      environment: 'local',
      permissionMode: 'smart',
    })
    const page1 = await listWorkTasksBySession(store, 'c1', 'u1', 's1', { query: '检索', limit: 1, offset: 0 })
    expect(page1.map((task) => task.id)).toEqual([second.id])
    const page2 = await listWorkTasksBySession(store, 'c1', 'u1', 's1', { query: '检索', limit: 1, offset: 1 })
    expect(page2.map((task) => task.id)).toEqual([third.id])
    const stats = await getWorkTaskSessionStats(store, 'c1', 'u1', 's1', '检索')
    expect(stats.total).toBe(2)
    expect(Object.values(stats.counts).reduce((sum, n) => sum + n, 0)).toBe(2)
  })

  it('项目任务板跨会话聚合，并按项目隔离', async () => {
    createSession('s1', '项目会话一')
    createSession('s2', '项目会话二')
    const first = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '项目任务 A',
      goal: '完成项目 A 的交付',
      environment: 'local',
      permissionMode: 'smart',
      projectId: 'p1',
    })
    const second = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's2',
      title: '项目任务 B',
      goal: '完成项目 B 的验收',
      environment: 'local',
      permissionMode: 'smart',
      projectId: 'p1',
    })
    await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '其他项目任务',
      goal: '不属于 p1',
      environment: 'local',
      permissionMode: 'smart',
      projectId: 'p2',
    })
    const tasks = await listWorkTasksByProject(store, 'c1', 'u1', 'p1')
    expect(tasks.map((task) => task.id).sort()).toEqual([first.id, second.id].sort())
    expect(new Set(tasks.map((task) => task.sessionId))).toEqual(new Set(['s1', 's2']))
    expect(tasks.every((task) => Boolean(task.sessionTitle))).toBe(true)
    const stats = await getWorkTaskProjectStats(store, 'c1', 'u1', 'p1')
    expect(stats.total).toBe(2)
    const searched = await listWorkTasksByProject(store, 'c1', 'u1', 'p1', { query: '验收' })
    expect(searched.map((task) => task.id)).toEqual([second.id])
  })

  it('项目任务板兼容 project_id 为空的历史任务，新建任务自动归属本地项目', async () => {
    createSession('s1', '本地项目会话', 'p1')
    createSession('s2', '其他项目会话', 'p2')
    const derived = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '自动归属任务',
      goal: '新建任务应自动写入会话所在项目',
      environment: 'local',
      permissionMode: 'smart',
    })
    expect(derived.projectId).toBe('p1')
    // 历史任务没有 project_id 时，项目任务板按会话的本地空间兜底聚合。
    db.prepare('UPDATE work_tasks SET project_id = NULL WHERE id = ?').run(derived.id)
    expect((await listWorkTasksByProject(store, 'c1', 'u1', 'p1')).map((task) => task.id)).toEqual([derived.id])
    expect((await getWorkTaskProjectStats(store, 'c1', 'u1', 'p1')).total).toBe(1)

    const other = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's2',
      title: '其他项目任务',
      goal: '不应进入 p1',
      environment: 'local',
      permissionMode: 'smart',
    })
    expect(other.projectId).toBe('p2')
    expect((await listWorkTasksByProject(store, 'c1', 'u1', 'p1')).map((task) => task.id)).not.toContain(other.id)
  })

  it('删除单个任务保留同会话其他任务，并把当前任务落到剩余任务', async () => {
    createSession('s1', '项目驾驶舱')
    const first = await createTask()
    const second = await createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '第二步',
      goal: '继续做第二步',
      environment: 'local',
      permissionMode: 'smart',
    })
    const deleted = await softDeleteWorkTask(store, 'c1', 'u1', second.id, '删掉测试任务')
    expect(deleted.activeTaskId).toBe(first.id)
    const tasks = await listWorkTasksBySession(store, 'c1', 'u1', 's1')
    expect(tasks.map((task) => task.id)).toEqual([first.id])
    expect((await getWorkTaskBySession(store, 'c1', 'u1', 's1'))?.id).toBe(first.id)
    await expect(getWorkTaskDetail(store, 'c1', 'u1', second.id)).rejects.toThrow()
  })

  it('计划、步骤事件与产物写在同一任务上', async () => {
    const task = await createTask()
    const run = await beginWorkTaskRun(store, task.id, {
      chatRunId: 'r1',
      modelId: 'm1',
      budget: { maxToolCalls: 12 },
    })
    await syncWorkTaskPlan(store, task.id, planWithStep(task.id), run.run.id)
    await registerWorkTaskArtifacts(store, task.id, {
      companyId: 'c1',
      userId: 'u1',
      environment: 'local',
      toolCalls: [
        {
          id: 't1',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/weekly-report.md', name: '项目周报.md' },
          status: 'done',
          summary: '已写入 2.1KB',
        },
      ],
    })
    const detail = await getWorkTaskDetail(store, 'c1', 'u1', task.id)
    expect(detail.plan?.taskId).toBe(task.id)
    expect(detail.plan?.steps[0]?.acceptance).toContain('weekly-report')
    expect(detail.artifacts).toHaveLength(1)
    expect(detail.artifacts[0]?.relPath).toBe('out/weekly-report.md')
    expect(detail.events.some((event) => event.type === 'task.plan.updated')).toBe(true)
    expect(detail.events.some((event) => event.type === 'task.artifact.added')).toBe(true)
  })

  it('云空间产物文件删除后不再出现在任务详情', async () => {
    const task = await createTask()
    const now = Date.now()
    db.prepare(
      `INSERT INTO workspace_files
        (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, mime, created_at, updated_at)
       VALUES (?, 'c1', 'user', 'u1', 'u1', ?, ?, 12, 'text/markdown', ?, ?)`,
    ).run('wf_note', 'notes/待办清单.md', '待办清单.md', now, now)
    await registerWorkTaskArtifacts(store, task.id, {
      companyId: 'c1',
      userId: 'u1',
      environment: 'local',
      toolCalls: [
        {
          id: 't1',
          name: 'workspace_write',
          toolId: 'workspace.write',
          args: { path: 'notes/待办清单.md', name: '待办清单.md' },
          status: 'done',
          summary: '已写入待办清单',
        },
      ],
    })
    const before = await getWorkTaskDetail(store, 'c1', 'u1', task.id)
    expect(before.artifacts.map((artifact) => artifact.relPath)).toContain('notes/待办清单.md')
    // 本地任务里的 workspace.write 也要补回云空间 fileId，否则前端会误走本地项目预览。
    expect(before.artifacts[0]?.fileId).toBe('wf_note')
    // 历史行只存了 rel_path 时，读取也要能补回 fileId。
    db.prepare('UPDATE work_task_artifacts SET file_id = NULL WHERE task_id = ?').run(task.id)
    expect((await getWorkTaskDetail(store, 'c1', 'u1', task.id)).artifacts[0]?.fileId).toBe('wf_note')
    db.prepare('UPDATE workspace_files SET deleted_at = ? WHERE id = ?').run(Date.now(), 'wf_note')
    const after = await getWorkTaskDetail(store, 'c1', 'u1', task.id)
    expect(after.artifacts).toHaveLength(0)
    expect(after.progress.artifactCount).toBe(0)
  })

  it('步骤完成且有可打开产物时任务才能 completed', async () => {
    const task = await createTask()
    const run = await beginWorkTaskRun(store, task.id, { chatRunId: 'r1', modelId: 'm1' })
    await syncWorkTaskPlan(store, task.id, planWithStep(task.id, 'done'), run.run.id)
    const finished = await finishWorkTaskRun(store, task.id, {
      outcome: 'agent_done',
      answerText: '周报已生成：out/weekly-report.md',
      summary: '周报已生成并保存',
      runId: run.run.id,
      toolCalls: [
        {
          id: 't1',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/weekly-report.md', name: '项目周报.md' },
          status: 'done',
          summary: '已写入 2.1KB',
        },
      ],
    })
    expect(finished.task.status).toBe('completed')
    expect(finished.task.acceptanceStatus).toBe('passed')
    expect(finished.acceptance.some((item) => item.key === 'artifact' && item.status === 'passed')).toBe(true)
  })

  it('计划未完成或没有产物时只能 partial，不能靠正文声明完成', async () => {
    const task = await createTask()
    const run = await beginWorkTaskRun(store, task.id, { chatRunId: 'r1', modelId: 'm1' })
    await syncWorkTaskPlan(store, task.id, planWithStep(task.id, 'pending'), run.run.id)
    const finished = await finishWorkTaskRun(store, task.id, {
      outcome: 'agent_done',
      answerText: '我已经完成了这个任务。',
      summary: '正文声称完成',
      runId: run.run.id,
    })
    expect(finished.task.status).toBe('partial')
    expect(finished.task.acceptanceStatus).toBe('unmet')
  })

  it('有未处理的审批时停在 waiting_approval，不把任务判成 partial 或 completed', async () => {
    const task = await createTask('s3', '生成一份项目周报并提交审批')
    const run = await beginWorkTaskRun(store, task.id, { chatRunId: 'r3', modelId: 'm1' })
    await syncWorkTaskPlan(store, task.id, planWithStep(task.id, 'done'), run.run.id)
    const now = Date.now()
    db.prepare(
      `INSERT INTO approvals
        (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status,
         created_at, work_task_id, work_task_run_id)
       VALUES ('a1', 'c1', 'u1', 'deliver', 'work_task', ?, '{}', 'pending', ?, ?, ?)`,
    ).run(task.id, now, task.id, run.run.id)
    const finished = await finishWorkTaskRun(store, task.id, {
      outcome: 'agent_done',
      answerText: '周报已生成，等待审批后交付。',
      summary: '等待审批',
      runId: run.run.id,
      toolCalls: [
        {
          id: 't1',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/weekly-report.md', name: '项目周报.md' },
          status: 'done',
          summary: '已写入 2.1KB',
        },
      ],
    })
    expect(finished.task.status).toBe('waiting_approval')
    expect(finished.task.activeRunId).toBeNull()
  })

  it('用户暂停后即使模型正常收尾，任务与运行都停在 paused', async () => {
    const task = await createTask('s4')
    const run = await beginWorkTaskRun(store, task.id, { chatRunId: 'r4', modelId: 'm1' })
    await syncWorkTaskPlan(store, task.id, planWithStep(task.id, 'done'), run.run.id)
    await markWorkTaskPaused(store, task.id, '用户暂停')
    const finished = await finishWorkTaskRun(store, task.id, {
      outcome: 'stopped',
      answerText: '模型仍在后台跑完并写入文件',
      summary: '用户暂停',
      stopReason: '用户暂停了任务',
      runId: run.run.id,
      toolCalls: [
        {
          id: 't4',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/weekly-report.md', name: '项目周报.md' },
          status: 'done',
          summary: '已写入 2.1KB',
        },
      ],
    })
    expect(finished.task.status).toBe('paused')
    expect(finished.run?.status).toBe('paused')
    const detail = await getWorkTaskDetail(store, 'c1', 'u1', task.id)
    expect(detail.runs.find((item) => item.id === run.run.id)?.status).toBe('paused')
  })

  it('取消任务时任务与运行都标 cancelled，产物仍保留', async () => {
    const task = await createTask('s5')
    const run = await beginWorkTaskRun(store, task.id, { chatRunId: 'r5', modelId: 'm1' })
    const finished = await finishWorkTaskRun(store, task.id, {
      outcome: 'cancelled',
      answerText: '用户取消',
      summary: '用户取消了任务',
      stopReason: '用户取消了任务',
      runId: run.run.id,
      toolCalls: [
        {
          id: 't5',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/weekly-report.md', name: '项目周报.md' },
          status: 'done',
          summary: '已写入 2.1KB',
        },
      ],
    })
    expect(finished.task.status).toBe('cancelled')
    expect(finished.run?.status).toBe('cancelled')
    expect((await getWorkTaskDetail(store, 'c1', 'u1', task.id)).artifacts).toHaveLength(1)
  })

  it('澄清回合把任务置为 waiting_user，并保留下一次 run 的入口', async () => {
    const task = await createTask('s2', '整理一份需要用户确认口径的清单')
    const run = await beginWorkTaskRun(store, task.id, { chatRunId: 'r2', modelId: 'm1' })
    const finished = await finishWorkTaskRun(store, task.id, {
      outcome: 'waiting_user',
      answerText: '',
      summary: '请确认统计口径',
      runId: run.run.id,
    })
    expect(finished.task.status).toBe('waiting_user')
    expect(finished.task.activeRunId).toBeNull()
    const nextRun = await beginWorkTaskRun(store, task.id, { chatRunId: 'r3', modelId: 'm1' })
    expect(nextRun.run.attempt).toBe(2)
    expect(nextRun.task.status).toBe('running')
  })

  it('会话改名与任务改名互相同步，历史只有一个标题', async () => {
    createSession('s6', '旧标题')
    const task = await createTask('s6')
    const renamedSession = await renameConversationSession(store, 'c1', 'u1', 's6', '会话侧新标题')
    expect(renamedSession).toEqual({ renamed: true, taskId: task.id })
    expect((await getWorkTaskDetail(store, 'c1', 'u1', task.id)).task.title).toBe('会话侧新标题')
    expect(db.prepare('SELECT title FROM chat_sessions WHERE id = ?').get('s6')).toEqual({ title: '会话侧新标题' })

    await renameWorkTask(store, task.id, '任务侧新标题')
    expect(db.prepare('SELECT title FROM chat_sessions WHERE id = ?').get('s6')).toEqual({ title: '任务侧新标题' })
    expect((await getWorkTaskDetail(store, 'c1', 'u1', task.id)).task.title).toBe('任务侧新标题')
  })

  it('会话列表摘要按 session_id 批量返回，删除后不再出现', async () => {
    createSession('s7')
    createSession('s8')
    const first = await createTask('s7')
    const second = await createTask('s8')
    await registerWorkTaskArtifacts(store, first.id, {
      companyId: 'c1',
      userId: 'u1',
      environment: 'local',
      toolCalls: [
        {
          id: 't7',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/seven.md', name: '七号产物.md' },
          status: 'done',
          summary: '已写入',
        },
      ],
    })
    const summaries = await getWorkTaskSessionSummaries(store, 'c1', 'u1', ['s7', 's8'])
    expect(summaries.get('s7')?.id).toBe(first.id)
    expect(summaries.get('s7')?.artifactCount).toBe(1)
    expect(summaries.get('s7')?.latestUpdatedAt).toBeGreaterThan(0)
    expect(summaries.get('s7')?.latestUpdatedAt).toBeGreaterThanOrEqual(summaries.get('s7')?.updatedAt || 0)
    expect(summaries.get('s8')?.id).toBe(second.id)
    expect(summaries.get('s8')?.latestUpdatedAt).toBeGreaterThan(0)

    await store.transaction((tx) => softDeleteWorkTaskForSession(tx, 'c1', 'u1', 's7', '用户删除了任务'))
    expect((await getWorkTaskSessionSummaries(store, 'c1', 'u1', ['s7', 's8'])).has('s7')).toBe(false)
  })

  it('删除会话任务会级联取消运行、审批和权限，产物记录仍保留', async () => {
    createSession('s9')
    const task = await createTask('s9')
    const run = await beginWorkTaskRun(store, task.id, { chatRunId: 'r9', modelId: 'm1' })
    await syncWorkTaskPlan(store, task.id, planWithStep(task.id, 'done'), run.run.id)
    await registerWorkTaskArtifacts(store, task.id, {
      companyId: 'c1',
      userId: 'u1',
      environment: 'local',
      toolCalls: [
        {
          id: 't9',
          name: 'project_write',
          toolId: 'project.write',
          args: { path: 'out/nine.md', name: '九号产物.md' },
          status: 'done',
          summary: '已写入',
        },
      ],
    })
    const now = Date.now()
    db.prepare(
      `INSERT INTO approvals
        (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status,
         created_at, work_task_id, work_task_run_id)
       VALUES ('a9', 'c1', 'u1', 'deliver', 'work_task', ?, '{}', 'pending', ?, ?, ?)`,
    ).run(task.id, now, task.id, run.run.id)

    const deleted = await store.transaction((tx) => softDeleteWorkTaskForSession(tx, 'c1', 'u1', 's9', '用户删除了任务'))

    expect(deleted.taskId).toBe(task.id)
    expect(deleted.cancelledRuns).toBe(1)
    expect(await getWorkTaskBySession(store, 'c1', 'u1', 's9')).toBeNull()
    await expect(getWorkTaskDetail(store, 'c1', 'u1', task.id)).rejects.toThrow()
    expect(db.prepare('SELECT status FROM work_task_runs WHERE id = ?').get(run.run.id)).toEqual({ status: 'cancelled' })
    expect(db.prepare("SELECT status FROM approvals WHERE id = 'a9'").get()).toEqual({ status: 'cancelled' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM work_task_artifacts WHERE task_id = ? AND status = ?').get(task.id, 'active')).toEqual({ n: 1 })
    expect(db.prepare('SELECT deleted_at FROM work_tasks WHERE id = ?').get(task.id)).toMatchObject({ deleted_at: expect.any(Number) })
  })

  it('全局任务列表支持标题/目标搜索、分页与全量状态计数', async () => {
    createSession('s-qs1', '搜索会话一')
    createSession('s-qs2', '搜索会话二')
    const mk = (sessionId: string, title: string, goal: string) => createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId,
      title,
      goal,
      environment: 'local',
      permissionMode: 'smart',
    })
    const titleHit = await mk('s-qs1', '验收报告', '整理交付材料')
    const goalHit = await mk('s-qs2', '数据整理', '补充蓝莓口径')

    expect((await listWorkTasks(store, 'c1', 'u1', { query: '验收' })).map((task) => task.id)).toEqual([titleHit.id])
    expect((await listWorkTasks(store, 'c1', 'u1', { query: '蓝莓' })).map((task) => task.id)).toEqual([goalHit.id])
    expect(await listWorkTasks(store, 'c1', 'u1', { query: '不存在的关键词' })).toHaveLength(0)

    await setWorkTaskStatus(store, titleHit.id, 'completed')
    await setWorkTaskStatus(store, goalHit.id, 'running')
    expect((await listWorkTasks(store, 'c1', 'u1', { query: '验收', status: 'completed' })).map((task) => task.id)).toEqual([titleHit.id])
    expect(await listWorkTasks(store, 'c1', 'u1', { query: '验收', status: 'running' })).toHaveLength(0)

    const page1 = await listWorkTasks(store, 'c1', 'u1', { limit: 1, offset: 0 })
    const page2 = await listWorkTasks(store, 'c1', 'u1', { limit: 1, offset: 1 })
    expect(page1).toHaveLength(1)
    expect(page2).toHaveLength(1)
    expect(page1[0].id).not.toBe(page2[0].id)

    const group = await listWorkTasks(store, 'c1', 'u1', { statuses: ['completed', 'running'] })
    expect(group).toHaveLength(2)
    expect(await listWorkTasks(store, 'c1', 'u1', { statuses: ['failed', 'cancelled'] })).toHaveLength(0)

    const stats = await getWorkTaskBoardStats(store, 'c1', 'u1')
    expect(stats.total).toBe(2)
    expect(stats.counts.completed).toBe(1)
    expect(stats.counts.running).toBe(1)
    const filteredStats = await getWorkTaskBoardStats(store, 'c1', 'u1', '验收', ['completed'])
    expect(filteredStats.total).toBe(1)
    expect(filteredStats.counts.completed).toBe(1)
    const groupStats = await getWorkTaskBoardStats(store, 'c1', 'u1', '', ['completed'])
    expect(groupStats.total).toBe(1)
    expect(groupStats.counts.completed).toBe(1)
    expect(groupStats.counts.running).toBe(1)
  })

  it('手动排序：重排后清单按新顺序返回，不存在的任务被拒绝', async () => {
    createSession('s-r')
    const mk = (title: string) => createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's-r',
      title,
      goal: '手动排序用例',
      environment: 'local',
      permissionMode: 'smart',
    })
    const a = await mk('任务 A')
    const b = await mk('任务 B')
    const c = await mk('任务 C')

    const before = await listWorkTasksBySession(store, 'c1', 'u1', 's-r')
    expect(before.map((task) => task.id)).toEqual([a.id, b.id, c.id])

    await reorderWorkTasks(store, 'c1', 'u1', [c.id, a.id, b.id])
    const after = await listWorkTasksBySession(store, 'c1', 'u1', 's-r')
    expect(after.map((task) => task.id)).toEqual([c.id, a.id, b.id])

    await expect(reorderWorkTasks(store, 'c1', 'u1', ['wt_not_exist'])).rejects.toThrow()
    await expect(reorderWorkTasks(store, 'c1', 'u1', [])).rejects.toThrow()
  })

  it('全局看板排序：跨会话按新顺序落 board_sort_order，空/超限/不属于本人的任务被拒绝', async () => {
    const mk = (sessionId: string, title: string) => createWorkTask(store, {
      companyId: 'c1',
      userId: 'u1',
      sessionId,
      title,
      goal: '全局看板排序',
      environment: 'local',
      permissionMode: 'smart',
    })
    const a = await mk('s-b1', '看板 A')
    const b = await mk('s-b2', '看板 B')
    const c = await mk('s-b3', '看板 C')

    await reorderWorkTaskBoard(store, 'c1', 'u1', [b.id, a.id, c.id])
    const listed = await listWorkTasks(store, 'c1', 'u1')
    expect(listed.map((task) => task.id)).toEqual([b.id, a.id, c.id])

    await expect(reorderWorkTaskBoard(store, 'c1', 'u1', [])).rejects.toThrow()
    await expect(reorderWorkTaskBoard(store, 'c1', 'u1', ['wt_not_exist'])).rejects.toThrow()
    await expect(
      reorderWorkTaskBoard(store, 'c1', 'u1', Array.from({ length: 201 }, (_, i) => `wt_${i}`)),
    ).rejects.toThrow()
  })
})
