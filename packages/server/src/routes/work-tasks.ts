/**
 * 工作任务员工端 API。
 *
 * 路由只做鉴权、参数校验和 SSE 通道；状态机在 work-tasks.ts，
 * 暂停/取消在 work-task-runtime.ts，聊天回合的接入在 chat.ts。
 */
import type { FastifyInstance } from 'fastify'
import { EabError, EC, SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../session.js'
import {
  activateWorkTask,
  createWorkTask,
  getWorkTask,
  getWorkTaskBySession,
  getWorkTaskDetail,
  getWorkTaskSessionStats,
  getWorkTaskProjectStats,
  isTerminalWorkTaskStatus,
  listWorkTasks,
  listWorkTasksByProject,
  listWorkTasksBySession,
  renameWorkTask,
  softDeleteWorkTask,
  type WorkTaskStatus,
} from '../work-tasks.js'
import { getLocalProject } from '../local-project.js'
import {
  requestWorkTaskCancel,
  requestWorkTaskPause,
  resumeWorkTaskPrompt,
} from '../work-task-runtime.js'

const STATUS_FILTERS = new Set<WorkTaskStatus>([
  'draft',
  'planning',
  'waiting_plan_confirm',
  'running',
  'waiting_user',
  'waiting_approval',
  'paused',
  'partial',
  'completed',
  'failed',
  'cancelled',
])

function taskIdOf(params: unknown): string {
  const id = String((params as { id?: string })?.id ?? '').trim()
  if (!id) throw new EabError(EC.VALIDATION, '缺少任务 id')
  return id
}

function sseWrite(reply: any, event: string, data: unknown): void {
  if (reply.raw.destroyed || reply.raw.writableEnded) return
  try {
    reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  } catch {
    // 连接关闭时忽略
  }
}

export function registerWorkTaskRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/work-tasks', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const query = (req.query ?? {}) as { sessionId?: string; projectId?: string; status?: string; limit?: string; offset?: string; q?: string }
    const sessionId = String(query.sessionId ?? '').trim()
    const projectId = String(query.projectId ?? '').trim()
    if (projectId) {
      const project = getLocalProject(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        projectId,
      )
      if (!project) throw new EabError(EC.NOT_FOUND, '项目不存在或无权访问')
      const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 500)
      const offset = Math.max(Number(query.offset) || 0, 0)
      const searchText = String(query.q ?? '').trim().slice(0, 120)
      const tasks = listWorkTasksByProject(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        projectId,
        { limit, offset, query: searchText },
      )
      const stats = getWorkTaskProjectStats(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        projectId,
        searchText,
      )
      const task = sessionId
        ? getWorkTaskBySession(deps.db, actor.subject.companyId, actor.person.id, sessionId)
        : null
      return ok({
        scope: 'project',
        projectId,
        projectName: project.name,
        tasks,
        task,
        activeTaskId: task?.id ?? null,
        total: stats.total,
        statusCounts: stats.counts,
        hasMore: offset + tasks.length < stats.total,
        query: searchText,
        offset,
        limit,
      })
    }
    if (sessionId) {
      const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 500)
      const offset = Math.max(Number(query.offset) || 0, 0)
      const searchText = String(query.q ?? '').trim().slice(0, 120)
      const tasks = listWorkTasksBySession(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        sessionId,
        { limit, offset, query: searchText },
      )
      const stats = getWorkTaskSessionStats(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        sessionId,
        searchText,
      )
      const task = getWorkTaskBySession(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        sessionId,
      )
      return ok({
        tasks,
        task,
        activeTaskId: task?.id ?? tasks[0]?.id ?? null,
        total: stats.total,
        statusCounts: stats.counts,
        hasMore: offset + tasks.length < stats.total,
        query: searchText,
        offset,
        limit,
      })
    }
    const status = query.status && (query.status === 'all' || STATUS_FILTERS.has(query.status as WorkTaskStatus))
      ? query.status
      : null
    return ok({
      tasks: listWorkTasks(deps.db, actor.subject.companyId, actor.person.id, {
        status,
        limit: Number(query.limit) || 50,
      }),
    })
  })

  /** 在一个项目会话里显式新建任务；默认切为当前任务，但不改任何已有任务状态。 */
  app.post('/api/work-tasks', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const body = (req.body ?? {}) as Record<string, unknown>
    const sessionId = String(body.sessionId ?? '').trim()
    if (!sessionId) throw new EabError(EC.VALIDATION, '需要 sessionId')
    const session = deps.db.prepare(
      `SELECT id, space_kind, space_id FROM chat_sessions
        WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    ).get(sessionId, actor.subject.companyId, actor.person.id) as
      { id: string; space_kind: string | null; space_id: string | null } | undefined
    if (!session) throw new EabError(EC.NOT_FOUND, '会话不存在或无权访问')
    const kind = session.space_kind === 'local' ? 'local' : session.space_kind === 'none' ? 'none' : 'cloud'
    const project = kind === 'local' && session.space_id
      ? getLocalProject(deps.db, actor.subject.companyId, actor.person.id, session.space_id)
      : null
    if (kind === 'local' && !project) throw new EabError(EC.NOT_FOUND, '项目不存在或无权访问')
    const goal = String(body.goal ?? '').trim()
    const title = String(body.title ?? '').trim()
      || goal.split(/\r?\n/)[0]?.slice(0, 60)
      || '新工作任务'
    const parentTaskId = String(body.parentTaskId ?? '').trim() || null
    if (parentTaskId) {
      const parent = getWorkTask(deps.db, actor.subject.companyId, actor.person.id, parentTaskId)
      if (parent.sessionId !== sessionId) {
        throw new EabError(EC.VALIDATION, '父任务不属于当前会话')
      }
    }
    const dependsOn = Array.isArray(body.dependsOn)
      ? body.dependsOn.map((item) => String(item ?? '').trim()).filter(Boolean)
      : []
    for (const dependencyId of dependsOn) {
      const dependency = getWorkTask(deps.db, actor.subject.companyId, actor.person.id, dependencyId)
      if (dependency.sessionId !== sessionId) {
        throw new EabError(EC.VALIDATION, '依赖任务不属于当前会话')
      }
    }
    const task = createWorkTask(deps.db, {
      companyId: actor.subject.companyId,
      userId: actor.person.id,
      sessionId,
      title,
      goal,
      environment: kind,
      permissionMode: body.permissionMode === 'always' || body.permissionMode === 'allow'
        ? body.permissionMode
        : 'smart',
      projectId: kind === 'local' ? project?.id ?? null : null,
      deviceId: kind === 'local' ? project?.deviceId ?? null : null,
      parentTaskId,
      dependsOn,
      priority: Number(body.priority) || 0,
      sortOrder: Number(body.sortOrder) || 0,
      taskRole: String(body.taskRole ?? 'work'),
      activate: body.activate !== false,
    })
    return ok({ task, tasks: listWorkTasksBySession(
      deps.db,
      actor.subject.companyId,
      actor.person.id,
      sessionId,
      { limit: 200 },
    ) })
  })

  app.post('/api/work-tasks/:id/activate', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    const task = activateWorkTask(
      deps.db,
      actor.subject.companyId,
      actor.person.id,
      taskId,
    )
    return ok({ task })
  })

  /** 删除单个任务；同一会话的其他任务保留，当前任务被删时自动落到剩余任务上。 */
  app.delete('/api/work-tasks/:id', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    const task = getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
    if (
      task.status === 'running'
      || task.status === 'planning'
      || task.status === 'waiting_user'
      || task.status === 'waiting_approval'
    ) {
      requestWorkTaskCancel(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        taskId,
        '用户删除了任务',
      )
    }
    deps.db.exec('BEGIN IMMEDIATE')
    let deleted: ReturnType<typeof softDeleteWorkTask>
    try {
      deleted = softDeleteWorkTask(
        deps.db,
        actor.subject.companyId,
        actor.person.id,
        taskId,
        '用户删除了任务',
      )
      deps.db.exec('COMMIT')
    } catch (error) {
      deps.db.exec('ROLLBACK')
      throw error
    }
    const tasks = listWorkTasksBySession(
      deps.db,
      actor.subject.companyId,
      actor.person.id,
      task.sessionId,
      { limit: 200 },
    )
    const activeTaskId = deleted.activeTaskId ?? tasks[0]?.id ?? null
    const nextTask = tasks.find((item) => item.id === activeTaskId) ?? tasks[0] ?? null
    return ok({ ...deleted, tasks, task: nextTask, activeTaskId })
  })

  app.get('/api/work-tasks/:id', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    const query = (req.query ?? {}) as { events?: string; runs?: string }
    const detail = getWorkTaskDetail(deps.db, actor.subject.companyId, actor.person.id, taskId, {
      eventsLimit: Number(query.events) || 60,
      runsLimit: Number(query.runs) || 20,
    })
    return ok({ ...detail })
  })

  app.get('/api/work-tasks/:id/events', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    // 先做一次归属校验；查询事件时不再重复解析任务行。
    getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
    const query = (req.query ?? {}) as { after?: string }
    const after = Math.max(0, Number(query.after) || 0)
    const rows = deps.db.prepare(
      `SELECT seq, type, payload_json, run_id, created_at
         FROM work_task_events
        WHERE task_id = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT 200`,
    ).all(taskId, after) as unknown as Array<{
      seq: number
      type: string
      payload_json: string
      run_id: string | null
      created_at: number
    }>
    return ok({
      events: rows.map((row) => ({
        seq: row.seq,
        type: row.type,
        runId: row.run_id,
        payload: JSON.parse(row.payload_json || '{}'),
        createdAt: row.created_at,
      })),
      lastSeq: rows.length > 0 ? rows[rows.length - 1].seq : after,
    })
  })

  /** SSE：事件流走增量拉取，不依赖聊天 POST 的连接是否还开着。 */
  app.get('/api/work-tasks/:id/events/stream', async (req, reply) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
    const query = (req.query ?? {}) as { after?: string }
    let lastSeq = Math.max(0, Number(query.after) || 0)
    reply.hijack()
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'content-encoding': 'identity',
    })
    reply.raw.socket?.setNoDelay(true)
    reply.raw.flushHeaders?.()
    sseWrite(reply, 'ready', { taskId, after: lastSeq })
    const read = () => {
      const rows = deps.db.prepare(
        `SELECT seq, type, payload_json, run_id, created_at
           FROM work_task_events
          WHERE task_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT 100`,
      ).all(taskId, lastSeq) as unknown as Array<{
        seq: number
        type: string
        payload_json: string
        run_id: string | null
        created_at: number
      }>
      for (const row of rows) {
        lastSeq = row.seq
        sseWrite(reply, 'task-event', {
          seq: row.seq,
          type: row.type,
          runId: row.run_id,
          payload: JSON.parse(row.payload_json || '{}'),
          createdAt: row.created_at,
        })
      }
      if (rows.length > 0) {
        let task
        try {
          task = getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
        } catch {
          // 任务被删除：把已写入的 task.deleted 送出去后主动断流，避免定时器继续抛错。
          cleanup()
          if (!reply.raw.destroyed) reply.raw.end()
          return
        }
        sseWrite(reply, 'task-state', {
          id: task.id,
          status: task.status,
          acceptanceStatus: task.acceptanceStatus,
          acceptance: task.acceptance,
          resultSummary: task.resultSummary,
          updatedAt: task.updatedAt,
        })
      }
    }
    const timer = setInterval(read, 1000)
    const heartbeat = setInterval(() => {
      if (!reply.raw.destroyed) reply.raw.write(': ping\n\n')
    }, 15000)
    const cleanup = () => {
      clearInterval(timer)
      clearInterval(heartbeat)
    }
    reply.raw.once('close', cleanup)
    reply.raw.once('error', cleanup)
    // 首轮立即回放一次，避免客户端刚连上时停在旧状态。
    read()
    return reply
  })

  app.patch('/api/work-tasks/:id', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    const body = (req.body ?? {}) as Record<string, unknown>
    if (body.title !== undefined) {
      // 先按公司/用户归属取一次，避免只凭 taskId 改到别人的任务。
      getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
      const task = renameWorkTask(deps.db, taskId, String(body.title))
      return ok({ task })
    }
    return ok({ task: getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId) })
  })

  app.post('/api/work-tasks/:id/pause', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    const task = getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
    if (isTerminalWorkTaskStatus(task.status)) {
      return ok({ task, changed: false, reason: '任务已经结束，不能暂停' })
    }
    const body = (req.body ?? {}) as Record<string, unknown>
    const next = requestWorkTaskPause(
      deps.db,
      actor.subject.companyId,
      actor.person.id,
      taskId,
      String(body.reason ?? '用户暂停了任务'),
    )
    return ok({ task: next, changed: true })
  })

  app.post('/api/work-tasks/:id/cancel', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    const task = getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
    if (task.status === 'cancelled') return ok({ task, changed: false })
    const body = (req.body ?? {}) as Record<string, unknown>
    const next = requestWorkTaskCancel(
      deps.db,
      actor.subject.companyId,
      actor.person.id,
      taskId,
      String(body.reason ?? '用户取消了任务'),
    )
    return ok({ task: next, changed: true })
  })

  app.post('/api/work-tasks/:id/resume', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const taskId = taskIdOf(req.params)
    const task = getWorkTask(deps.db, actor.subject.companyId, actor.person.id, taskId)
    if (task.environment === 'local') {
      const project = task.projectId
        ? getLocalProject(deps.db, actor.subject.companyId, actor.person.id, task.projectId)
        : null
      if (!project?.deviceId) {
        throw new EabError(EC.CONFLICT, '这个本地任务没有绑定项目设备，不能继续执行', {
          details: { taskId, projectId: task.projectId },
        })
      }
      if (!deps.desktopBridge?.isOnline(actor.subject.companyId, actor.person.id, project.deviceId)) {
        throw new EabError(EC.CONFLICT, '项目所在电脑当前离线，只能查看历史，连线后才能继续任务', {
          details: { taskId, deviceId: project.deviceId },
        })
      }
    }
    return ok({
      task,
      prompt: resumeWorkTaskPrompt(task),
      // 由前端把 prompt 作为下一条消息发回同一会话：会话锁、附件和审批都走原有链路。
      sessionId: task.sessionId,
    })
  })
}
