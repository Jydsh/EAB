/**
 * 渠道回合的「停止」开关。
 *
 * IM 里跑长任务时，用户唯一能打断的手段是再发一句「停止」。
 * 这里记着每个员工当前正在跑的渠道回合的 AbortController：
 * 新消息进来先查这张表，命中就直接 abort，被停的那一轮在下一个检查点退出，
 * 不会继续往下调工具（尤其是写文件和执行命令）。
 *
 * 只记进程内状态：服务重启后回合本来就已经断了，恢复逻辑由各自的 bot 负责。
 */
import { appendAudit, type Db } from '@eab/storage'

export type ChannelTurnProvider = 'dingtalk' | 'feishu' | 'wecom'

export interface ChannelTurnHandle {
  turnId: string
  signal: AbortSignal
  provider: ChannelTurnProvider
  startedAt: number
  /** 回合结束（成功/失败/被停）时一定要调，否则「停止」会一直报“没有正在执行的任务”。 */
  finish: () => void
}

interface ActiveChannelTurn {
  turnId: string
  provider: ChannelTurnProvider
  startedAt: number
  controller: AbortController
}

const activeTurns = new Map<string, ActiveChannelTurn>()

function keyOf(companyId: string, userId: string): string {
  return `${companyId}:${userId}`
}

export function registerChannelTurn(input: {
  companyId: string
  userId: string
  provider: ChannelTurnProvider
}): ChannelTurnHandle {
  const key = keyOf(input.companyId, input.userId)
  const turnId = `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const controller = new AbortController()
  activeTurns.set(key, { turnId, provider: input.provider, startedAt: Date.now(), controller })
  return {
    turnId,
    provider: input.provider,
    startedAt: Date.now(),
    signal: controller.signal,
    finish: () => {
      const current = activeTurns.get(key)
      if (current && current.turnId === turnId) activeTurns.delete(key)
    },
  }
}

export interface StopChannelTurnResult {
  stopped: boolean
  turnId?: string
  provider?: ChannelTurnProvider
  elapsedMs?: number
}

/**
 * 停掉该员工当前正在跑的渠道回合；没有在跑的回合时返回 stopped=false。
 * 写一条 `channel.turn.stop` 审计：谁在哪个渠道停了几秒前开始的那一轮。
 */
export function requestStopChannelTurn(input: {
  db: Db
  companyId: string
  userId: string
  provider: ChannelTurnProvider
}): StopChannelTurnResult {
  const key = keyOf(input.companyId, input.userId)
  const current = activeTurns.get(key)
  if (!current) return { stopped: false }
  activeTurns.delete(key)
  current.controller.abort(new Error('用户停止了这一轮'))
  const elapsedMs = Date.now() - current.startedAt
  appendAudit(input.db, {
    companyId: input.companyId,
    actorUserId: input.userId,
    action: 'channel.turn.stop',
    resourceType: 'chat_session',
    resourceId: current.turnId,
    result: 'success',
    detail: {
      turnId: current.turnId,
      runningProvider: current.provider,
      stoppedFrom: input.provider,
      elapsedMs,
    },
    channel: input.provider,
    ip: null,
  })
  return { stopped: true, turnId: current.turnId, provider: current.provider, elapsedMs }
}

/** 该员工有没有正在跑的渠道回合（前端/文案用，不改变状态）。 */
export function activeChannelTurnOf(
  companyId: string,
  userId: string,
): { turnId: string; provider: ChannelTurnProvider; startedAt: number } | null {
  const current = activeTurns.get(keyOf(companyId, userId))
  if (!current) return null
  return { turnId: current.turnId, provider: current.provider, startedAt: current.startedAt }
}

const STOP_WORDS = [
  '停止',
  '停止执行',
  '停下',
  '中止',
  '中断',
  '别做了',
  '不要做了',
  '不用继续了',
  '取消执行',
  'stop',
]

/**
 * 只认“纯粹一句停止”：整条消息去掉空格与标点后必须正好等于某个停止词。
 * 「停止以后帮我看看别的」「怎么停止任务」这类聊天不会被当成中断指令。
 */
export function isChannelStopCommand(text: string): boolean {
  const cleaned = text
    .replace(/[\s\u3000]/g, '')
    .replace(/[。，,！!？?、；;：:（）()"'“”‘’]/g, '')
    .toLowerCase()
  if (!cleaned || cleaned.length > 8) return false
  return STOP_WORDS.includes(cleaned)
}

export function channelStopDoneText(elapsedMs?: number): string {
  const seconds = elapsedMs ? Math.max(1, Math.round(elapsedMs / 1000)) : 0
  return seconds > 0
    ? `已停止：${seconds} 秒前开始的那一轮不会再往下执行了。`
    : '已停止：这一轮不会再往下执行了。'
}

export const CHANNEL_STOP_IDLE_TEXT = '现在没有正在执行的任务，不需要停。'
