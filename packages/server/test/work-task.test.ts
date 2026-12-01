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
  listWorkTasksByProject,
  listWorkTasksBySession,
  softDeleteWorkTask,
  markWorkTaskPaused,
  registerWorkTaskArtifacts,
  renameConversationSession,
  renameWorkTask,
  softDeleteWorkTaskForSession,
  syncWorkTaskPlan,
  type WorkTaskPlan,
} from '../src/work-tasks.js'

describe('WorkTask P0 存储与验收', () => {
  let root = ''
  let db: Db

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eab-work-task-'))
    db = openDatabase({ path: join(root, 'eab.sqlite') })
    migrate(db)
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
    return ensureWorkTask(db, {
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

  it('同一会话只创建一个主任务，重复首条消息返回已有任务', () => {
    const first = createTask()
    const second = createTask()
    expect(second.id).toBe(first.id)
    expect(getWorkTaskBySession(db, 'c1', 'u1', 's1')?.id).toBe(first.id)
    expect(getWorkTaskDetail(db, 'c1', 'u1', first.id).task.status).toBe('planning')
  })

  it('占位新任务收到首条消息后补目标并换成首行标题', () => {
    createSession('s1', '项目驾驶舱')
    const placeholder = createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '新工作任务',
      goal: '',
      environment: 'local',
      permissionMode: 'smart',
    })
    expect(placeholder.goal).toBe('')
    const filled = ensureWorkTask(db, {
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

  it('一个会话可以承载多个任务，当前任务决定下一条消息归属', () => {
    createSession('s1', '项目驾驶舱')
    const first = createTask()
    const second = createWorkTask(db, {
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
    const tasks = listWorkTasksBySession(db, 'c1', 'u1', 's1')
    expect(tasks.map((task) => task.id)).toEqual([first.id, second.id])
    expect(tasks[1].dependsOn).toEqual([first.id])
    expect(tasks[1].parentTaskId).toBe(first.id)
    expect(getWorkTaskBySession(db, 'c1', 'u1', 's1')?.id).toBe(second.id)
    // 旧消息重试不能把用户正在看的新任务切走。
    expect(createTask().id).toBe(second.id)
    activateWorkTask(db, 'c1', 'u1', first.id)
    expect(getWorkTaskBySession(db, 'c1', 'u1', 's1')?.id).toBe(first.id)
    const summary = getWorkTaskSessionSummaries(db, 'c1', 'u1', ['s1']).get('s1')
    expect(summary?.id).toBe(first.id)
    expect(summary?.taskCount).toBe(2)
  })

  it('任务板查询支持标题/目标搜索、分页与全量状态计数', () => {
    createSession('s1', '项目驾驶舱')
    createTask()
    const second = createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '资料检索 A',
      goal: '检索历史验收记录',
      environment: 'local',
      permissionMode: 'smart',
    })
    const third = createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '资料归档',
      goal: '把检索结果归档到 docs',
      environment: 'local',
      permissionMode: 'smart',
    })
    const page1 = listWorkTasksBySession(db, 'c1', 'u1', 's1', { query: '检索', limit: 1, offset: 0 })
    expect(page1.map((task) => task.id)).toEqual([second.id])
    const page2 = listWorkTasksBySession(db, 'c1', 'u1', 's1', { query: '检索', limit: 1, offset: 1 })
    expect(page2.map((task) => task.id)).toEqual([third.id])
    const stats = getWorkTaskSessionStats(db, 'c1', 'u1', 's1', '检索')
    expect(stats.total).toBe(2)
    expect(Object.values(stats.counts).reduce((sum, n) => sum + n, 0)).toBe(2)
  })

  it('项目任务板跨会话聚合，并按项目隔离', () => {
    createSession('s1', '项目会话一')
    createSession('s2', '项目会话二')
    const first = createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '项目任务 A',
      goal: '完成项目 A 的交付',
      environment: 'local',
      permissionMode: 'smart',
      projectId: 'p1',
    })
    const second = createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's2',
      title: '项目任务 B',
      goal: '完成项目 B 的验收',
      environment: 'local',
      permissionMode: 'smart',
      projectId: 'p1',
    })
    createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '其他项目任务',
      goal: '不属于 p1',
      environment: 'local',
      permissionMode: 'smart',
      projectId: 'p2',
    })
    const tasks = listWorkTasksByProject(db, 'c1', 'u1', 'p1')
    expect(tasks.map((task) => task.id).sort()).toEqual([first.id, second.id].sort())
    expect(new Set(tasks.map((task) => task.sessionId))).toEqual(new Set(['s1', 's2']))
    expect(tasks.every((task) => Boolean(task.sessionTitle))).toBe(true)
    const stats = getWorkTaskProjectStats(db, 'c1', 'u1', 'p1')
    expect(stats.total).toBe(2)
    const searched = listWorkTasksByProject(db, 'c1', 'u1', 'p1', { query: '验收' })
    expect(searched.map((task) => task.id)).toEqual([second.id])
  })

  it('项目任务板兼容 project_id 为空的历史任务，新建任务自动归属本地项目', () => {
    createSession('s1', '本地项目会话', 'p1')
    createSession('s2', '其他项目会话', 'p2')
    const derived = createWorkTask(db, {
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
    expect(listWorkTasksByProject(db, 'c1', 'u1', 'p1').map((task) => task.id)).toEqual([derived.id])
    expect(getWorkTaskProjectStats(db, 'c1', 'u1', 'p1').total).toBe(1)

    const other = createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's2',
      title: '其他项目任务',
      goal: '不应进入 p1',
      environment: 'local',
      permissionMode: 'smart',
    })
    expect(other.projectId).toBe('p2')
    expect(listWorkTasksByProject(db, 'c1', 'u1', 'p1').map((task) => task.id)).not.toContain(other.id)
  })

  it('删除单个任务保留同会话其他任务，并把当前任务落到剩余任务', () => {
    createSession('s1', '项目驾驶舱')
    const first = createTask()
    const second = createWorkTask(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      title: '第二步',
      goal: '继续做第二步',
      environment: 'local',
      permissionMode: 'smart',
    })
    const deleted = softDeleteWorkTask(db, 'c1', 'u1', second.id, '删掉测试任务')
    expect(deleted.activeTaskId).toBe(first.id)
    const tasks = listWorkTasksBySession(db, 'c1', 'u1', 's1')
    expect(tasks.map((task) => task.id)).toEqual([first.id])
    expect(getWorkTaskBySession(db, 'c1', 'u1', 's1')?.id).toBe(first.id)
    expect(() => getWorkTaskDetail(db, 'c1', 'u1', second.id)).toThrow()
  })

  it('计划、步骤事件与产物写在同一任务上', () => {
    const task = createTask()
    const run = beginWorkTaskRun(db, task.id, {
      chatRunId: 'r1',
      modelId: 'm1',
      budget: { maxToolCalls: 12 },
    })
    syncWorkTaskPlan(db, task.id, planWithStep(task.id), run.run.id)
    registerWorkTaskArtifacts(db, task.id, {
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
    const detail = getWorkTaskDetail(db, 'c1', 'u1', task.id)
    expect(detail.plan?.taskId).toBe(task.id)
    expect(detail.plan?.steps[0]?.acceptance).toContain('weekly-report')
    expect(detail.artifacts).toHaveLength(1)
    expect(detail.artifacts[0]?.relPath).toBe('out/weekly-report.md')
    expect(detail.events.some((event) => event.type === 'task.plan.updated')).toBe(true)
    expect(detail.events.some((event) => event.type === 'task.artifact.added')).toBe(true)
  })

  it('步骤完成且有可打开产物时任务才能 completed', () => {
    const task = createTask()
    const run = beginWorkTaskRun(db, task.id, { chatRunId: 'r1', modelId: 'm1' })
    syncWorkTaskPlan(db, task.id, planWithStep(task.id, 'done'), run.run.id)
    const finished = finishWorkTaskRun(db, task.id, {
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

  it('计划未完成或没有产物时只能 partial，不能靠正文声明完成', () => {
    const task = createTask()
    const run = beginWorkTaskRun(db, task.id, { chatRunId: 'r1', modelId: 'm1' })
    syncWorkTaskPlan(db, task.id, planWithStep(task.id, 'pending'), run.run.id)
    const finished = finishWorkTaskRun(db, task.id, {
      outcome: 'agent_done',
      answerText: '我已经完成了这个任务。',
      summary: '正文声称完成',
      runId: run.run.id,
    })
    expect(finished.task.status).toBe('partial')
    expect(finished.task.acceptanceStatus).toBe('unmet')
  })

  it('有未处理的审批时停在 waiting_approval，不把任务判成 partial 或 completed', () => {
    const task = createTask('s3', '生成一份项目周报并提交审批')
    const run = beginWorkTaskRun(db, task.id, { chatRunId: 'r3', modelId: 'm1' })
    syncWorkTaskPlan(db, task.id, planWithStep(task.id, 'done'), run.run.id)
    const now = Date.now()
    db.prepare(
      `INSERT INTO approvals
        (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status,
         created_at, work_task_id, work_task_run_id)
       VALUES ('a1', 'c1', 'u1', 'deliver', 'work_task', ?, '{}', 'pending', ?, ?, ?)`,
    ).run(task.id, now, task.id, run.run.id)
    const finished = finishWorkTaskRun(db, task.id, {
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

  it('用户暂停后即使模型正常收尾，任务与运行都停在 paused', () => {
    const task = createTask('s4')
    const run = beginWorkTaskRun(db, task.id, { chatRunId: 'r4', modelId: 'm1' })
    syncWorkTaskPlan(db, task.id, planWithStep(task.id, 'done'), run.run.id)
    markWorkTaskPaused(db, task.id, '用户暂停')
    const finished = finishWorkTaskRun(db, task.id, {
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
    const detail = getWorkTaskDetail(db, 'c1', 'u1', task.id)
    expect(detail.runs.find((item) => item.id === run.run.id)?.status).toBe('paused')
  })

  it('取消任务时任务与运行都标 cancelled，产物仍保留', () => {
    const task = createTask('s5')
    const run = beginWorkTaskRun(db, task.id, { chatRunId: 'r5', modelId: 'm1' })
    const finished = finishWorkTaskRun(db, task.id, {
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
    expect(getWorkTaskDetail(db, 'c1', 'u1', task.id).artifacts).toHaveLength(1)
  })

  it('澄清回合把任务置为 waiting_user，并保留下一次 run 的入口', () => {
    const task = createTask('s2', '整理一份需要用户确认口径的清单')
    const run = beginWorkTaskRun(db, task.id, { chatRunId: 'r2', modelId: 'm1' })
    const finished = finishWorkTaskRun(db, task.id, {
      outcome: 'waiting_user',
      answerText: '',
      summary: '请确认统计口径',
      runId: run.run.id,
    })
    expect(finished.task.status).toBe('waiting_user')
    expect(finished.task.activeRunId).toBeNull()
    const nextRun = beginWorkTaskRun(db, task.id, { chatRunId: 'r3', modelId: 'm1' })
    expect(nextRun.run.attempt).toBe(2)
    expect(nextRun.task.status).toBe('running')
  })

  it('会话改名与任务改名互相同步，历史只有一个标题', () => {
    createSession('s6', '旧标题')
    const task = createTask('s6')
    const renamedSession = renameConversationSession(db, 'c1', 'u1', 's6', '会话侧新标题')
    expect(renamedSession).toEqual({ renamed: true, taskId: task.id })
    expect(getWorkTaskDetail(db, 'c1', 'u1', task.id).task.title).toBe('会话侧新标题')
    expect(db.prepare('SELECT title FROM chat_sessions WHERE id = ?').get('s6')).toEqual({ title: '会话侧新标题' })

    renameWorkTask(db, task.id, '任务侧新标题')
    expect(db.prepare('SELECT title FROM chat_sessions WHERE id = ?').get('s6')).toEqual({ title: '任务侧新标题' })
    expect(getWorkTaskDetail(db, 'c1', 'u1', task.id).task.title).toBe('任务侧新标题')
  })

  it('会话列表摘要按 session_id 批量返回，删除后不再出现', () => {
    createSession('s7')
    createSession('s8')
    const first = createTask('s7')
    const second = createTask('s8')
    registerWorkTaskArtifacts(db, first.id, {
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
    const summaries = getWorkTaskSessionSummaries(db, 'c1', 'u1', ['s7', 's8'])
    expect(summaries.get('s7')?.id).toBe(first.id)
    expect(summaries.get('s7')?.artifactCount).toBe(1)
    expect(summaries.get('s8')?.id).toBe(second.id)

    db.exec('BEGIN IMMEDIATE')
    softDeleteWorkTaskForSession(db, 'c1', 'u1', 's7', '用户删除了任务')
    db.exec('COMMIT')
    expect(getWorkTaskSessionSummaries(db, 'c1', 'u1', ['s7', 's8']).has('s7')).toBe(false)
  })

  it('删除会话任务会级联取消运行、审批和权限，产物记录仍保留', () => {
    createSession('s9')
    const task = createTask('s9')
    const run = beginWorkTaskRun(db, task.id, { chatRunId: 'r9', modelId: 'm1' })
    syncWorkTaskPlan(db, task.id, planWithStep(task.id, 'done'), run.run.id)
    registerWorkTaskArtifacts(db, task.id, {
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

    db.exec('BEGIN IMMEDIATE')
    const deleted = softDeleteWorkTaskForSession(db, 'c1', 'u1', 's9', '用户删除了任务')
    db.exec('COMMIT')

    expect(deleted.taskId).toBe(task.id)
    expect(deleted.cancelledRuns).toBe(1)
    expect(getWorkTaskBySession(db, 'c1', 'u1', 's9')).toBeNull()
    expect(() => getWorkTaskDetail(db, 'c1', 'u1', task.id)).toThrow()
    expect(db.prepare('SELECT status FROM work_task_runs WHERE id = ?').get(run.run.id)).toEqual({ status: 'cancelled' })
    expect(db.prepare("SELECT status FROM approvals WHERE id = 'a9'").get()).toEqual({ status: 'cancelled' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM work_task_artifacts WHERE task_id = ? AND status = ?').get(task.id, 'active')).toEqual({ n: 1 })
    expect(db.prepare('SELECT deleted_at FROM work_tasks WHERE id = ?').get(task.id)).toMatchObject({ deleted_at: expect.any(Number) })
  })
})
