/**
 * 每回合「用哪台桌面设备」的统一入口。
 *
 * 旧行为：`resolveOnlineDeviceAsync` 在没带设备 id 时会自动挑第一台在线设备。
 * 这在网页端是便利（用户就在电脑前），但在 IM 渠道是风险：一条微信/钉钉消息
 * 不该悄悄跑到某台机器上动文件。
 *
 * 新口径：回合显式声明 `desktopAutoPick === false` 时，只有带了设备 id 且在线才用；
 * 否则返回 null，工具退回服务器执行（由调用方明确告知用户，不静默换机）。
 * 未声明时保持原行为，网页端不受影响。
 */
import type { ServerDeps } from '../deps.js'
import { checkChannelExecTicket } from '../channel/channel-exec-ticket.js'

export interface DesktopDeviceContext {
  readonly desktopDeviceId?: string
  readonly desktopTicketId?: string
  readonly desktopAutoPick?: boolean
}

export async function resolveDesktopDeviceForContext(
  deps: ServerDeps,
  who: { companyId: string; userId: string },
  context: DesktopDeviceContext,
): Promise<string | null> {
  const bridge = deps.desktopBridge
  if (!bridge) return null
  const channelTurn = context.desktopAutoPick === false
  const preferred = String(context.desktopDeviceId ?? '').trim()
  if (!preferred) {
    // 渠道回合：没显式设备一律不挑机，交回服务器执行。
    if (channelTurn) return null
    return bridge.resolveOnlineDeviceAsync(who.companyId, who.userId, null)
  }
  const online = await bridge.isOnlineAsync(who.companyId, who.userId, preferred)
  if (!online) {
    // 网页端保持旧行为（离线则挑另一台在线设备）；渠道回合不回落。
    return channelTurn ? null : bridge.resolveOnlineDeviceAsync(who.companyId, who.userId, preferred)
  }
  if (!channelTurn) return preferred
  // 渠道回合还要一张有效票：回合级、5 分钟、用完即废。
  if (!deps.db) return null
  const ticket = checkChannelExecTicket(deps.db, {
    ticketId: context.desktopTicketId ?? '',
    companyId: who.companyId,
    userId: who.userId,
    deviceId: preferred,
  })
  return ticket === 'ok' ? preferred : null
}
