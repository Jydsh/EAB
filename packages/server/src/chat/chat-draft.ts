/**
 * 会话草稿上行（M? — 跨端草稿）。
 *
 * 原来草稿只躺在本机 localStorage：换台手机、清一次缓存，写了一半的话就没了。
 * 这里把它挪到服务端，一人一格：`session_id` 为空串表示「新对话」那一份。
 *
 * 几条边界：
 * - 只存一份最新的：重复保存就是覆盖，不做版本，也不留历史；
 * - 清空等于删行，不从库里往外吐空串；
 * - 上限与手机端一致（8000 字），超了截断而不是报错——草稿丢了比截断更难受。
 */
import type { Db } from '@eab/storage'

export const DRAFT_MAX_CHARS = 8000
/** 新对话还没有会话 id，用空串占同一张表 */
export const NEW_CHAT_KEY = ''

export interface ChatDraft {
  readonly session_id: string
  readonly text: string
  readonly updated_at: number
}

export function draftOf(db: Db, userId: string, sessionKey: string): ChatDraft | null {
  const row = db
    .prepare('SELECT session_id, text, updated_at FROM chat_drafts WHERE user_id = ? AND session_id = ?')
    .get(userId, sessionKey) as ChatDraft | undefined
  return row && typeof row.text === 'string' ? row : null
}

/** 写一格；空正文当成「清掉这格」。返回落库后的样子，没写就回 null。 */
export function saveDraft(
  db: Db,
  input: { companyId: string; userId: string; sessionKey: string; text: string },
  now = Date.now(),
): ChatDraft | null {
  const text = String(input.text ?? '').slice(0, DRAFT_MAX_CHARS)
  if (!text.trim()) {
    db.prepare('DELETE FROM chat_drafts WHERE user_id = ? AND session_id = ?').run(input.userId, input.sessionKey)
    return null
  }
  db.prepare(
    `INSERT INTO chat_drafts (company_id, user_id, session_id, text, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, session_id)
     DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at, company_id = excluded.company_id`,
  ).run(input.companyId, input.userId, input.sessionKey, text, now)
  return { session_id: input.sessionKey, text, updated_at: now }
}

export function clearDraft(db: Db, userId: string, sessionKey: string): boolean {
  const info = db.prepare('DELETE FROM chat_drafts WHERE user_id = ? AND session_id = ?').run(userId, sessionKey)
  return Number(info?.changes || 0) > 0
}

/**
 * 我名下所有草稿（跨端补水用）。
 * 超过 7 天的当过期，顺手清掉——和手机端本地那份的 TTL 对齐。
 */
export function listDrafts(db: Db, userId: string, now = Date.now(), ttlMs = 7 * 24 * 3600 * 1000): ChatDraft[] {
  db.prepare('DELETE FROM chat_drafts WHERE user_id = ? AND updated_at < ?').run(userId, now - ttlMs)
  return db
    .prepare('SELECT session_id, text, updated_at FROM chat_drafts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200')
    .all(userId) as unknown as ChatDraft[]
}