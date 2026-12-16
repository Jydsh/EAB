import type { Db } from '@eab/storage'

/**
 * 一人一条「当前对话」指针，对齐豆包的多端同步：
 * 网页 / 桌面切到哪条会话，IM 的下一条消息就续到哪条，不再按渠道各开一条线程。
 *
 * 只存指针，不搬消息：历史仍在 chat_sessions / chat_messages 里，
 * IM 与网页看到的是同一条线程。多个 IM 群共用一个指针，消息会汇进同一条对话。
 */

export interface ActiveChatThread {
  readonly sessionId: string
  readonly provider: string
  readonly updatedAt: number
}

function sessionBelongsToUser(db: Db, companyId: string, userId: string, sessionId: string): boolean {
  const row = db.prepare(
    `SELECT id FROM chat_sessions
      WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
  ).get(sessionId, companyId, userId) as { id: string } | undefined
  return Boolean(row)
}

export function getActiveChatThread(
  db: Db,
  input: { companyId: string; userId: string },
): ActiveChatThread | null {
  const row = db.prepare(
    `SELECT session_id, provider, updated_at FROM chat_active_threads
      WHERE company_id = ? AND user_id = ?`,
  ).get(input.companyId, input.userId) as
    | { session_id: string; provider: string; updated_at: number }
    | undefined
  if (!row) return null
  // 会话被删或换了归属就当作没有指针，落回新建渠道会话。
  if (!sessionBelongsToUser(db, input.companyId, input.userId, row.session_id)) return null
  return { sessionId: row.session_id, provider: row.provider, updatedAt: row.updated_at }
}

export function setActiveChatThread(
  db: Db,
  input: { companyId: string; userId: string; sessionId: string; provider: string; now?: number },
): boolean {
  if (!input.sessionId) return false
  if (!sessionBelongsToUser(db, input.companyId, input.userId, input.sessionId)) return false
  db.prepare(
    `INSERT INTO chat_active_threads (company_id, user_id, session_id, provider, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(company_id, user_id) DO UPDATE SET
       session_id = excluded.session_id,
       provider = excluded.provider,
       updated_at = excluded.updated_at`,
  ).run(input.companyId, input.userId, input.sessionId, input.provider, input.now ?? Date.now())
  return true
}
