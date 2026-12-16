/**
 * IM 渠道 → 桌面执行：绑定层。
 *
 * 渠道（钉钉 / 飞书 / 企微 / QQ）的回合目前以 `space: none` 跑在服务器上，
 * 碰不到员工电脑上的文件。这一层先只解决「该去哪台电脑跑」的持久化与判定：
 *
 * - 一个员工在一个渠道下最多绑一台**自己的**桌面设备；
 * - 绑定不等于授权：每轮执行前还要判设备在线，写/删动作仍要二次确认；
 * - 解绑只删这一行，不回忆、不复用旧设备。
 *
 * 真正把设备塞进 `runAgentTurn` 的接入留到 P1-2 第二阶段（需先确认安全模型）。
 */
import { appendAudit, type Db } from '@eab/storage'
import { isRemoteExecEnabled } from '../desktop/desktop-remote-exec.js'
import type { ServerDeps } from '../deps.js'

const CHANNEL_PROVIDERS = new Set(['dingtalk', 'feishu', 'wecom', 'qq'])

export interface ChannelDesktopBinding {
  readonly companyId: string
  readonly provider: string
  readonly userId: string
  readonly deviceId: string
  readonly createdAt: number
  readonly updatedAt: number
}

interface BindingRow {
  company_id: string
  provider: string
  user_id: string
  device_id: string
  created_at: number
  updated_at: number
}

function normalizeProvider(provider: unknown): string {
  const value = String(provider ?? '').trim().toLowerCase()
  if (!CHANNEL_PROVIDERS.has(value)) {
    throw new Error(`不支持的渠道：${value || '空'}`)
  }
  return value
}

function toBinding(row: BindingRow): ChannelDesktopBinding {
  return {
    companyId: String(row.company_id),
    provider: String(row.provider),
    userId: String(row.user_id),
    deviceId: String(row.device_id),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  }
}

export function getChannelDesktopBinding(
  db: Db,
  input: { companyId: string; provider: string; userId: string },
): ChannelDesktopBinding | null {
  const provider = normalizeProvider(input.provider)
  const row = db
    .prepare(
      `SELECT company_id, provider, user_id, device_id, created_at, updated_at
         FROM channel_desktop_bindings
        WHERE company_id = ? AND provider = ? AND user_id = ?`,
    )
    .get(input.companyId, provider, input.userId) as BindingRow | undefined
  return row ? toBinding(row) : null
}

/** 绑定（覆盖式）：同一个人同渠道只保留最新一台。 */
export function setChannelDesktopBinding(
  db: Db,
  input: {
    companyId: string
    provider: string
    userId: string
    deviceId: string
    actorId?: string | null
    channel?: string
  },
): ChannelDesktopBinding {
  const provider = normalizeProvider(input.provider)
  const deviceId = String(input.deviceId ?? '').trim()
  if (!deviceId) throw new Error('设备 id 不能为空')
  // 授权来自设备自己的「允许远程执行」开关；没打开就不允许绑，避免先绑后绕过。
  if (!isRemoteExecEnabled(db, { companyId: input.companyId, userId: input.userId, deviceId })) {
    throw new Error('这台电脑没有打开「允许远程执行」，请先在桌面端打开该开关')
  }
  const now = Date.now()
  const existing = getChannelDesktopBinding(db, { companyId: input.companyId, provider, userId: input.userId })
  db.prepare(
    `INSERT INTO channel_desktop_bindings (company_id, provider, user_id, device_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (company_id, provider, user_id)
     DO UPDATE SET device_id = excluded.device_id, updated_at = excluded.updated_at`,
  ).run(input.companyId, provider, input.userId, deviceId, existing?.createdAt ?? now, now)
  appendAudit(db, {
    companyId: input.companyId,
    actorUserId: input.actorId ?? input.userId,
    action: 'channel.desktop.bind',
    resourceType: 'desktop_device',
    resourceId: deviceId,
    resourceScope: 'user',
    result: 'success',
    detail: { provider, userId: input.userId, previous: existing?.deviceId ?? null },
    channel: input.channel ?? 'channel',
  })
  return {
    companyId: input.companyId,
    provider,
    userId: input.userId,
    deviceId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

/** 解绑；没绑过返回 false，界面可以据此提示「本来就没绑」。 */
export function clearChannelDesktopBinding(
  db: Db,
  input: { companyId: string; provider: string; userId: string; actorId?: string | null; channel?: string },
): boolean {
  const provider = normalizeProvider(input.provider)
  const existing = getChannelDesktopBinding(db, { companyId: input.companyId, provider, userId: input.userId })
  if (!existing) return false
  db.prepare('DELETE FROM channel_desktop_bindings WHERE company_id = ? AND provider = ? AND user_id = ?').run(
    input.companyId,
    provider,
    input.userId,
  )
  appendAudit(db, {
    companyId: input.companyId,
    actorUserId: input.actorId ?? input.userId,
    action: 'channel.desktop.unbind',
    resourceType: 'desktop_device',
    resourceId: existing.deviceId,
    resourceScope: 'user',
    result: 'success',
    detail: { provider, userId: input.userId },
    channel: input.channel ?? 'channel',
  })
  return true
}

export type ChannelExecutionReason = 'bound-online' | 'unbound' | 'offline' | 'not-granted' | 'no-bridge'

export interface ChannelExecutionResolution {
  readonly deviceId: string | null
  readonly reason: ChannelExecutionReason
}

/**
 * 回合开始前解析执行设备：绑了、在线才返回 deviceId；其余情况一律返回 null，
 * 让调用方退回服务器执行，而不是把「离线」当成「静默换机」。
 */
export async function resolveChannelExecutionDevice(
  deps: ServerDeps,
  input: { companyId: string; provider: string; userId: string },
): Promise<ChannelExecutionResolution> {
  const binding = getChannelDesktopBinding(deps.db, input)
  if (!binding) return { deviceId: null, reason: 'unbound' }
  if (!isRemoteExecEnabled(deps.db, { companyId: input.companyId, userId: input.userId, deviceId: binding.deviceId })) {
    return { deviceId: null, reason: 'not-granted' }
  }
  if (!deps.desktopBridge) return { deviceId: null, reason: 'no-bridge' }
  const online = await deps.desktopBridge.isOnlineAsync(input.companyId, input.userId, binding.deviceId)
  if (!online) return { deviceId: null, reason: 'offline' }
  return { deviceId: binding.deviceId, reason: 'bound-online' }
}
