/**
 * 桌面端「允许远程执行」总开关（按设备、按员工）。
 *
 * 意图：绑定关系只说明「想在哪台电脑跑」，授权要设备自己点头。
 * 只有桌面客户端亲手打开过开关的设备，才允许 IM 渠道把回合放到它上面。
 * 关掉开关立刻失效，不需要解绑。
 */
import { appendAudit, type Db } from '@eab/storage'

export interface RemoteExecState {
  readonly companyId: string
  readonly userId: string
  readonly deviceId: string
  readonly enabled: boolean
  readonly updatedAt: number
}

interface StateRow {
  company_id: string
  user_id: string
  device_id: string
  enabled: number
  updated_at: number
}

export function isRemoteExecEnabled(db: Db, input: { companyId: string; userId: string; deviceId: string }): boolean {
  const deviceId = String(input.deviceId ?? '').trim()
  if (!deviceId) return false
  const row = db
    .prepare(
      `SELECT enabled FROM desktop_remote_exec
        WHERE company_id = ? AND user_id = ? AND device_id = ?`,
    )
    .get(input.companyId, input.userId, deviceId) as { enabled?: number } | undefined
  return Number(row?.enabled ?? 0) === 1
}

export function getRemoteExecState(
  db: Db,
  input: { companyId: string; userId: string; deviceId: string },
): RemoteExecState {
  const deviceId = String(input.deviceId ?? '').trim()
  const row = db
    .prepare(
      `SELECT company_id, user_id, device_id, enabled, updated_at
         FROM desktop_remote_exec
        WHERE company_id = ? AND user_id = ? AND device_id = ?`,
    )
    .get(input.companyId, input.userId, deviceId) as StateRow | undefined
  return {
    companyId: input.companyId,
    userId: input.userId,
    deviceId,
    enabled: Number(row?.enabled ?? 0) === 1,
    updatedAt: Number(row?.updated_at ?? 0),
  }
}

/** 只有桌面客户端本人能改自己的设备；写库后落全局审计。 */
export function setRemoteExecEnabled(
  db: Db,
  input: { companyId: string; userId: string; deviceId: string; enabled: boolean; actorId?: string | null },
): RemoteExecState {
  const deviceId = String(input.deviceId ?? '').trim()
  if (!deviceId) throw new Error('设备 id 不能为空')
  const now = Date.now()
  db.prepare(
    `INSERT INTO desktop_remote_exec (company_id, user_id, device_id, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (company_id, user_id, device_id)
     DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
  ).run(input.companyId, input.userId, deviceId, input.enabled ? 1 : 0, now)
  appendAudit(db, {
    companyId: input.companyId,
    actorUserId: input.actorId ?? input.userId,
    action: input.enabled ? 'desktop.remote_exec.enable' : 'desktop.remote_exec.disable',
    resourceType: 'desktop_device',
    resourceId: deviceId,
    resourceScope: 'user',
    result: 'success',
    detail: { deviceId },
    channel: 'desktop',
  })
  return {
    companyId: input.companyId,
    userId: input.userId,
    deviceId,
    enabled: input.enabled,
    updatedAt: now,
  }
}
