/**
 * IM 渠道回合的短时执行票据。
 *
 * 一张票据 =
 *   公司 + 人 + 设备 + 渠道 + 回合，5 分钟有效，回合结束立刻作废。
 *
 * 它解决的是「绑定长期有效、执行短期可控」：绑定说明想在哪台电脑跑，
 * 票据说明这一圈真的允许跑。票据丢了、过期了、回合结束了，都必须退回服务器执行，
 * 不能靠「反正绑定还在」继续用桌面。
 */
import { randomUUID } from 'node:crypto'
import type { Db } from '@eab/storage'

export const CHANNEL_TICKET_TTL_MS = 5 * 60 * 1000

export interface ChannelExecTicket {
  readonly id: string
  readonly companyId: string
  readonly userId: string
  readonly deviceId: string
  readonly provider: string
  readonly turnId: string
  readonly issuedAt: number
  readonly expiresAt: number
}

export function ticketIdOf(value: unknown): string {
  return String(value ?? '').trim()
}

export function issueChannelExecTicket(
  db: Db,
  input: { companyId: string; userId: string; deviceId: string; provider: string; turnId: string; ttlMs?: number },
): ChannelExecTicket {
  const now = Date.now()
  const ttl = Number.isFinite(input.ttlMs) && Number(input.ttlMs) > 0 ? Number(input.ttlMs) : CHANNEL_TICKET_TTL_MS
  const ticket: ChannelExecTicket = {
    id: `ct_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    companyId: input.companyId,
    userId: input.userId,
    deviceId: String(input.deviceId ?? '').trim(),
    provider: String(input.provider ?? '').trim().toLowerCase(),
    turnId: String(input.turnId ?? '').trim(),
    issuedAt: now,
    expiresAt: now + ttl,
  }
  if (!ticket.deviceId) throw new Error('设备 id 不能为空')
  db.prepare(
    `INSERT INTO channel_exec_tickets
       (id, company_id, user_id, device_id, provider, turn_id, issued_at, expires_at, consumed_at, consumed_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(
    ticket.id,
    ticket.companyId,
    ticket.userId,
    ticket.deviceId,
    ticket.provider,
    ticket.turnId,
    ticket.issuedAt,
    ticket.expiresAt,
  )
  return ticket
}

export type TicketCheck = 'ok' | 'missing' | 'not-found' | 'consumed' | 'expired' | 'mismatch'

/** 只读校验：不回写、不改变状态，工具每次碰桌面都可以查一遍。 */
export function checkChannelExecTicket(
  db: Db,
  input: { ticketId: string; companyId: string; userId: string; deviceId: string },
): TicketCheck {
  const ticketId = ticketIdOf(input.ticketId)
  if (!ticketId) return 'missing'
  const row = db
    .prepare(
      `SELECT company_id, user_id, device_id, expires_at, consumed_at
         FROM channel_exec_tickets WHERE id = ?`,
    )
    .get(ticketId) as
    | { company_id: string; user_id: string; device_id: string; expires_at: number; consumed_at: number | null }
    | undefined
  if (!row) return 'not-found'
  if (String(row.company_id) !== input.companyId || String(row.user_id) !== input.userId) return 'mismatch'
  if (String(row.device_id) !== String(input.deviceId ?? '').trim()) return 'mismatch'
  if (row.consumed_at != null) return 'consumed'
  if (Number(row.expires_at) <= Date.now()) return 'expired'
  return 'ok'
}

/** 回合结束（或异常中断）时作废票据；重复调用不报错。 */
export function consumeChannelExecTicket(db: Db, ticketId: string, reason = 'turn_end'): boolean {
  const id = ticketIdOf(ticketId)
  if (!id) return false
  const result = db
    .prepare(
      `UPDATE channel_exec_tickets
          SET consumed_at = ?, consumed_reason = ?
        WHERE id = ? AND consumed_at IS NULL`,
    )
    .run(Date.now(), String(reason), id)
  return Number(result.changes ?? 0) > 0
}

/** 顺手清掉过期票据，避免表无限长；启动时跑一次即可。 */
export function purgeExpiredChannelTickets(db: Db, olderThanMs = 60 * 60 * 1000): number {
  const cutoff = Date.now() - Math.max(0, olderThanMs)
  const result = db.prepare('DELETE FROM channel_exec_tickets WHERE expires_at < ?').run(cutoff)
  return Number(result.changes ?? 0)
}
