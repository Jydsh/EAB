/**
 * 会话只读分享。
 *
 * 分享出去的是一条链接 `GET /s/:token`，收链接的人不用登录、也没有 EAB 账号，
 * 打开就是一页只读正文（消息文本，不带工具卡、附件和思考过程）。
 *
 * 几条边界：
 * - 一条会话同时只保留一条有效链接：再点「分享」拿到的还是同一枚 token，链接不会变；
 *   要换链接先「停止分享」，旧链接立刻失效。
 * - 链接默认 7 天到期，到期后页面自己说失效，不需要定时任务去清。
 * - token 只出现在链接里，不进审计日志（`chat.session.share` 只记会话 id）。
 */
import { randomBytes } from 'node:crypto'
import type { Db } from '@eab/storage'

export interface ChatShareRow {
  readonly token: string
  readonly session_id: string
  readonly company_id: string
  readonly user_id: string
  readonly title: string | null
  readonly created_at: number
  readonly expires_at: number | null
  readonly revoked_at: number | null
  readonly views?: number
  readonly last_viewed_at?: number | null
}

export const SHARE_MAX_DAYS = 30
export const SHARE_DEFAULT_DAYS = 7

/** 16 字节随机 → 22 字符 base64url；够短，也够猜不到。 */
export function newShareToken(): string {
  return randomBytes(16).toString('base64url')
}

export function clampShareDays(days: unknown): number {
  const value = Number(days)
  if (!Number.isFinite(value) || value <= 0) return SHARE_DEFAULT_DAYS
  return Math.min(SHARE_MAX_DAYS, Math.max(1, Math.round(value)))
}

/**
 * 拿这条会话当前有效的分享：没过期、没撤销。
 * 时间统一用毫秒，和 chat_sessions 的 created_at 同一口径。
 */
export function activeShareOf(db: Db, sessionId: string, userId: string, now = Date.now()): ChatShareRow | null {
  const row = db
    .prepare(
      `SELECT token, session_id, company_id, user_id, title, created_at, expires_at, revoked_at, views, last_viewed_at
         FROM chat_shares
        WHERE session_id = ? AND user_id = ? AND revoked_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(sessionId, userId) as ChatShareRow | undefined
  if (!row) return null
  if (row.expires_at !== null && Number(row.expires_at) <= now) return null
  return row
}

/** 已有有效链接就复用，没有才写一条新的。 */
export function ensureShare(
  db: Db,
  input: { sessionId: string; companyId: string; userId: string; title: string | null; days: number },
  now = Date.now(),
): ChatShareRow {
  const existing = activeShareOf(db, input.sessionId, input.userId, now)
  if (existing) return existing
  const row: ChatShareRow = {
    token: newShareToken(),
    session_id: input.sessionId,
    company_id: input.companyId,
    user_id: input.userId,
    title: input.title,
    created_at: now,
    expires_at: now + input.days * 24 * 3600 * 1000,
    revoked_at: null,
  }
  db.prepare(
    `INSERT INTO chat_shares (token, session_id, company_id, user_id, title, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    row.token,
    row.session_id,
    row.company_id,
    row.user_id,
    row.title,
    row.created_at,
    row.expires_at,
  )
  return row
}

/** 只撤销这条会话自己名下的链接；返回撤掉几条。 */
export function revokeShares(db: Db, sessionId: string, userId: string, now = Date.now()): number {
  const info = db
    .prepare('UPDATE chat_shares SET revoked_at = ? WHERE session_id = ? AND user_id = ? AND revoked_at IS NULL')
    .run(now, sessionId, userId)
  return Number(info?.changes || 0)
}

export interface ChatShareListItem {
  readonly token: string
  readonly session_id: string
  readonly title: string | null
  readonly created_at: number
  readonly expires_at: number | null
  readonly views?: number
  readonly last_viewed_at?: number | null
}

/**
 * 我名下还在生效的链接（没过期、没撤销、会话没删）。
 * 「分享记录」页用它列清单，token 一起带回去：主人自己要用它拼链接、复制、停掉。
 */
export function listActiveShares(db: Db, userId: string, now = Date.now(), limit = 100): ChatShareListItem[] {
  return db
    .prepare(
      `SELECT s.token, s.session_id, s.title, s.created_at, s.expires_at, s.views, s.last_viewed_at
         FROM chat_shares s
         JOIN chat_sessions c ON c.id = s.session_id AND c.deleted_at IS NULL
        WHERE s.user_id = ? AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)
        ORDER BY s.created_at DESC LIMIT ?`,
    )
    .all(userId, now, limit) as unknown as ChatShareListItem[]
}

/**
 * 公开页被打开一次：次数 +1、记下最后一次时间。
 * 只在 token 仍然有效时记——失效页翻多少次都不该让主人以为「还有人在看」。
 * 不记 IP、不记 UA：收链接的人没有账号，记了也没法归到人头上。
 */
export function recordShareView(db: Db, token: string, now = Date.now()): void {
  db.prepare(
    'UPDATE chat_shares SET views = COALESCE(views, 0) + 1, last_viewed_at = ? WHERE token = ? AND revoked_at IS NULL',
  ).run(now, token)
}

export interface ChatShareView {
  readonly share: ChatShareRow
  readonly session: { id: string; title: string; created_at: number | string; last_message_at: number | string | null }
  readonly messages: { role: string; text: string; created_at: number | string }[]
}

export type ShareLookup =
  | { readonly status: 'ok'; readonly view: ChatShareView }
  | { readonly status: 'expired' }
  | { readonly status: 'missing' }

/**
 * 公开页取数：token → 会话 → 消息。
 * 会话被删、被移动公司、或链接过期/撤销，都当失效处理，不区分原因对外暴露。
 */
export function shareViewOf(db: Db, token: string, now = Date.now()): ShareLookup {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return { status: 'missing' }
  const share = db
    .prepare(
      `SELECT token, session_id, company_id, user_id, title, created_at, expires_at, revoked_at, views, last_viewed_at
         FROM chat_shares WHERE token = ?`,
    )
    .get(token) as ChatShareRow | undefined
  if (!share || share.revoked_at !== null) return { status: 'missing' }
  if (share.expires_at !== null && Number(share.expires_at) <= now) return { status: 'expired' }

  const session = db
    .prepare(
      `SELECT id, title, created_at, last_message_at FROM chat_sessions
        WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
    )
    .get(share.session_id, share.company_id, share.user_id) as
    | { id: string; title: string; created_at: number | string; last_message_at: number | string | null }
    | undefined
  if (!session) return { status: 'missing' }

  const messages = db
    .prepare(
      `SELECT role, text, created_at FROM chat_messages
        WHERE session_id = ? AND company_id = ?
        ORDER BY created_at ASC LIMIT 500`,
    )
    .all(share.session_id, share.company_id) as { role: string; text: string; created_at: number | string }[]

  return { status: 'ok', view: { share, session, messages } }
}