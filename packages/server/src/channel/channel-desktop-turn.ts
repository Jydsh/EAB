/**
 * IM 渠道回合的桌面执行决策（薄封装）。
 *
 * 三条 bot 只要在回合开始前调一次，就能拿到：
 * - desktopDeviceId：只有「绑了 + 设备自己允许远程执行 + 在线」才会给；
 * - notice：绑定存在但用不了时的说明，由 bot 贴在回答最前面，绝不静默降级；
 * - desktopAutoPick 恒为 false：渠道回合不允许自动挑在线设备。
 */
import { randomUUID } from 'node:crypto'
import { resolveChannelExecutionDevice, type ChannelExecutionReason } from './channel-desktop.js'
import { issueChannelExecTicket, ticketIdOf } from './channel-exec-ticket.js'
import type { ServerDeps } from '../deps.js'

export interface ChannelDesktopTurn {
  readonly desktopDeviceId?: string
  readonly desktopTicketId?: string
  readonly desktopAutoPick: false
  readonly notice: string
  readonly reason: ChannelExecutionReason
}

const NOTICE: Partial<Record<ChannelExecutionReason, string>> = {
  offline: '这台电脑当前离线，本条在服务器执行。',
  'not-granted': '这台电脑没打开「允许远程执行」，本条在服务器执行。',
}

export async function channelDesktopTurn(
  deps: ServerDeps,
  input: { companyId: string; provider: string; userId: string; turnId?: string },
): Promise<ChannelDesktopTurn> {
  const resolved = await resolveChannelExecutionDevice(deps, input)
  const notice = NOTICE[resolved.reason] ?? ''
  // 只有真的能用这台电脑时才发票：票是「这一圈允许跑」的凭据，没设备就没票。
  const desktopTicketId = resolved.deviceId
    ? issueChannelExecTicket(deps.db, {
        companyId: input.companyId,
        userId: input.userId,
        deviceId: resolved.deviceId,
        provider: input.provider,
        turnId: input.turnId ? ticketIdOf(input.turnId) : `turn_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      }).id
    : undefined
  return {
    desktopDeviceId: resolved.deviceId ?? undefined,
    desktopTicketId,
    desktopAutoPick: false,
    notice,
    reason: resolved.reason,
  }
}
