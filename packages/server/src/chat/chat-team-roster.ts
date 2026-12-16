/**
 * 子 Agent 团队名册只读投影与进度卡 ID。
 *
 * 从 routes/chat.ts 外迁：只读取 AgentTeamStore 的任务 / worker 状态拼展示文本、
 * 判断父 run 是否还有未收口的后台工作，并生成进度卡消息 ID；不写 DB、模块级
 * Map 或全局状态；类型与状态映射复用 agent-team / agent-protocol。
 */
import { createHash } from 'node:crypto'
import type { AgentTeamStore } from '../agent/agent-team.js'
import { protocolStatusOf } from '../agent/agent-protocol.js'
import type { TeamProgressCounter } from './chat-agent-types.js'

/** 拼一份给模型 / 渠道展示的当前名册：队列与执行中的子任务带岗位、状态与截断 prompt。 */
export function teamRosterWithTasks(team: AgentTeamStore): string {
  const active = team
    .listTasks(20)
    .filter((task) => (
      (task.status === 'queued' || task.status === 'running') && Boolean(team.findWorker(task.workerKey))
    ))
  if (active.length === 0) return team.roster()
  return [
    team.roster(),
    '【正在执行的子 Agent 任务】',
    ...active.map((task) => {
      const worker = team.findWorker(task.workerKey)
      const name = worker?.name ?? task.workerKey
      const state = protocolStatusOf(task.status, task.phase)
      return `- ${task.workerKey}（${name}，${task.status === 'queued' ? '排队中' : '执行中'}${state === 'input-required' ? '，等补充输入' : state === 'auth-required' ? '，等权限授权' : ''}）：${task.prompt.replace(/\s+/g, ' ').slice(0, 320)}`
    }),
  ].join('\n')
}

/** 进度卡内部消息 ID：会话 + 父 run 哈希定长，同一会话同一父 run 复用同一张卡。 */
export function teamProgressMessageId(sessionId: string, parentRunId: string): string {
  return `msg_team_progress_${createHash('sha1').update(`${sessionId}:${parentRunId || 'team'}`).digest('hex').slice(0, 16)}`
}

/** 父 run 是否还有没被父 Agent 收口的后台工作（排队 / 执行中 / 等待唤醒）。 */
export function parentRunHasOutstandingTeamWork(team: AgentTeamStore, parentRunId: string): boolean {
  if (!parentRunId) return false
  const tasks = team.listTasks(100).filter((task) => task.parentRunId === parentRunId)
  if (tasks.some((task) => task.status === 'queued' || task.status === 'running')) return true
  return team.listTasksAwaitingWake(10).some((task) => task.parentRunId === parentRunId)
}

/** 由子任务列表聚合团队进度计数：同岗位取首次出现状态，分出成功 / 失败 / 活跃与剩余量。 */
export function teamProgressCounters(
  tasks: readonly { status: string; workerKey?: string; id?: string }[],
  final = false,
): TeamProgressCounter {
  const latestByWorker = new Map<string, string>()
  tasks.forEach((task, index) => {
    const key = String(task.workerKey || task.id || `__${index}`)
    if (!latestByWorker.has(key)) latestByWorker.set(key, task.status)
  })
  const statuses = [...latestByWorker.values()]
  const succeeded = statuses.filter((status) => status === 'succeeded').length
  const failedNow = statuses.filter((status) => status === 'failed' || status === 'cancelled').length
  const activeNow = statuses.filter((status) => status === 'queued' || status === 'running').length
  const completed = succeeded
  const failed = failedNow
  const total = Math.max(statuses.length, completed + failed + activeNow)
  const done = completed + failed
  const remaining = final ? 0 : Math.max(0, total - done)
  return {
    total,
    completed,
    failed,
    active: activeNow,
    waiting: 0,
    remaining,
    done,
  }
}
