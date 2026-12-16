/**
 * WorkTask 运行控制：暂停 / 继续 / 取消。
 *
 * 任务本身不另起线程；它复用网页聊天的 chat run（同一个 AbortController、同一个 SSE 连接）。
 * 这里只保存“用户是暂停还是取消”的意图，真正的状态切换由 chat.ts 在回合收尾时完成，
 * 避免 API 先写 paused、回合随后又写 completed 的竞态。
 */
import { cancelChatRun, activeChatRuns } from '../chat/chat-runs.js'
import type { Db } from '@eab/storage'
import { relationalStoreFor } from '../backends/relational-store.js'
import {
  getWorkTask,
  markWorkTaskCancelled,
  markWorkTaskPaused,
  type WorkTask,
} from './work-tasks.js'

type StopIntent = 'pause' | 'cancel'

const stopIntents = new Map<string, StopIntent>()

export async function requestWorkTaskPause(
  db: Db,
  companyId: string,
  userId: string,
  taskId: string,
  reason = '用户暂停了任务',
): Promise<WorkTask> {
  const store = relationalStoreFor(db)
  const task = await getWorkTask(store, companyId, userId, taskId)
  if (!task.activeChatRunId) {
    // 非流式回合没有注册 chat run；任务仍处于 running/planning 时把意图留到收尾消费，
    // 避免 API 先写 paused、回合随后又写 completed。
    if (task.status === 'running' || task.status === 'planning') {
      stopIntents.set(taskId, 'pause')
    }
    return markWorkTaskPaused(store, taskId, reason)
  }
  stopIntents.set(taskId, 'pause')
  const stopped = cancelChatRun(task.activeChatRunId, { companyId, userId })
  if (!stopped) {
    stopIntents.delete(taskId)
    return markWorkTaskPaused(store, taskId, reason)
  }
  return task
}

export async function requestWorkTaskCancel(
  db: Db,
  companyId: string,
  userId: string,
  taskId: string,
  reason = '用户取消了任务',
): Promise<WorkTask> {
  const store = relationalStoreFor(db)
  const task = await getWorkTask(store, companyId, userId, taskId)
  if (!task.activeChatRunId) {
    if (task.status === 'running' || task.status === 'planning') {
      stopIntents.set(taskId, 'cancel')
    }
    return markWorkTaskCancelled(store, taskId, reason)
  }
  stopIntents.set(taskId, 'cancel')
  const stopped = cancelChatRun(task.activeChatRunId, { companyId, userId })
  if (!stopped) {
    stopIntents.delete(taskId)
    return markWorkTaskCancelled(store, taskId, reason)
  }
  return task
}

/** chat.ts 的取消分支读取一次并清理；没有意图时按普通停止（paused）处理。 */
export function takeWorkTaskStopIntent(taskId: string): StopIntent | null {
  const intent = stopIntents.get(taskId) ?? null
  stopIntents.delete(taskId)
  return intent
}

/** 恢复不是自动跑模型：返回一段给用户看的续跑指令，由前端作为下一条消息发出。 */
export function resumeWorkTaskPrompt(task: WorkTask): string {
  if (task.status === 'waiting_plan_confirm') {
    return '确认按当前计划开始执行。先按计划逐步完成，再回来做验收。'
  }
  if (task.status === 'waiting_user') {
    return '继续这个工作任务。先读取当前计划和验收状态，从停下的地方继续；缺少的信息已经补齐。'
  }
  if (task.status === 'failed' || task.status === 'partial') {
    return '继续这个工作任务。先核对当前计划、产物和上次验收未通过项，修复后重新跑验收。'
  }
  return '继续这个工作任务。先读取当前计划和产物，从停下的地方继续；不要重复已经完成的工作。'
}

/** 诊断/列表用：当前这个员工还有哪些任务在跑。 */
export function runningWorkTaskChatRuns(companyId: string, userId: string): string[] {
  return activeChatRuns(companyId, userId)
    .filter((run) => run.status === 'running')
    .map((run) => run.runId)
}
