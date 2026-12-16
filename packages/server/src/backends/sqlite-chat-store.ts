import type { Db } from '@eab/storage'
import { withTransaction } from '@eab/storage'
import {
  MESSAGE_PATCH_COLUMNS,
  SESSION_PATCH_COLUMNS,
  messageValues,
  patchEntries,
  sessionValues,
  type ChatMessagePageQuery,
  type ChatMessagePatch,
  type ChatMessageRecord,
  type ChatSessionListQuery,
  type ChatSessionListRow,
  type ChatSessionPatch,
  type ChatSessionRecord,
  type ChatStore,
} from '../chat/chat-store.js'
import type { ChatTxSessionScope, ChatTxStore } from '../chat/chat-tx-store.js'

const SESSION_COLUMNS = [
  'id',
  'company_id',
  'user_id',
  'title',
  'created_at',
  'updated_at',
  'last_message_at',
  'deleted_at',
  'source',
  'external_id',
  'space_kind',
  'space_id',
  'open_conversation_id',
  'model_id',
  'reasoning_effort',
  'last_read_at',
  'last_assistant_at',
  'references_json',
  'project_mode',
  'terminal_approval_mode',
  'active_task_id',
  'pinned_at',
  'archived_at',
  'environment',
  'device_id',
] as const

const MESSAGE_COLUMNS = [
  'id',
  'company_id',
  'session_id',
  'user_id',
  'role',
  'text',
  'model_id',
  'model_name',
  'meta_json',
  'created_at',
] as const

export interface SqliteChatSessionRow {
  readonly id: string
  readonly company_id: string
  readonly user_id: string
  readonly title: string
  readonly created_at: number
  readonly updated_at: number
  readonly last_message_at: number | null
  readonly deleted_at: number | null
  readonly source: string | null
  readonly external_id: string | null
  readonly space_kind: string | null
  readonly space_id: string | null
  readonly open_conversation_id: string | null
  readonly model_id: string | null
  readonly reasoning_effort: string | null
  readonly last_read_at: number | null
  readonly last_assistant_at: number | null
  readonly references_json: string | null
  readonly project_mode: string | null
  readonly terminal_approval_mode: string | null
  readonly active_task_id: string | null
  readonly pinned_at: number | null
  readonly archived_at: number | null
  readonly environment: string | null
  readonly device_id: string | null
}

export interface SqliteChatMessageRow {
  readonly id: string
  readonly company_id: string
  readonly session_id: string
  readonly user_id: string
  readonly role: string
  readonly text: string
  readonly model_id: string | null
  readonly model_name: string | null
  readonly meta_json: string | null
  readonly created_at: number
}

export function chatSessionRecordOf(row: SqliteChatSessionRow): ChatSessionRecord {
  return {
    id: row.id,
    companyId: row.company_id,
    userId: row.user_id,
    title: row.title,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastMessageAt: row.last_message_at == null ? null : Number(row.last_message_at),
    deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
    source: row.source,
    externalId: row.external_id,
    spaceKind: row.space_kind,
    spaceId: row.space_id,
    openConversationId: row.open_conversation_id,
    modelId: row.model_id,
    reasoningEffort: row.reasoning_effort,
    lastReadAt: row.last_read_at == null ? null : Number(row.last_read_at),
    lastAssistantAt: row.last_assistant_at == null ? null : Number(row.last_assistant_at),
    referencesJson: row.references_json,
    projectMode: row.project_mode,
    terminalApprovalMode: row.terminal_approval_mode,
    activeTaskId: row.active_task_id,
    pinnedAt: row.pinned_at == null ? null : Number(row.pinned_at),
    archivedAt: row.archived_at == null ? null : Number(row.archived_at),
    environment: row.environment,
    deviceId: row.device_id,
  }
}

export function chatMessageRecordOf(row: SqliteChatMessageRow): ChatMessageRecord {
  return {
    id: row.id,
    companyId: row.company_id,
    sessionId: row.session_id,
    userId: row.user_id,
    role: row.role,
    text: row.text,
    modelId: row.model_id,
    modelName: row.model_name,
    metaJson: row.meta_json,
    createdAt: Number(row.created_at),
  }
}

/** SQLite 主写仓储：只替换 SQL 入口，不改变现有表、触发器和 FTS 行为。 */
export class SqliteChatStore implements ChatStore, ChatTxStore {
  readonly id = 'sqlite' as const

  constructor(private readonly db: Db) {}

  async listSessions(query: ChatSessionListQuery): Promise<ChatSessionListRow[]> {
    return this.db
      .prepare(
        `SELECT id, title, source, space_kind, space_id, project_mode, environment, device_id, desktop_mode,
                created_at, updated_at, last_message_at, last_read_at, pinned_at, archived_at,
                EXISTS(
                  SELECT 1 FROM chat_messages m
                   WHERE m.session_id = chat_sessions.id
                     AND m.role = 'assistant'
                     AND m.created_at > COALESCE(chat_sessions.last_read_at, 0)
                ) AS unread
           FROM chat_sessions
          WHERE company_id = ? AND user_id = ? AND deleted_at IS NULL
            AND EXISTS(
              SELECT 1 FROM chat_messages m
               WHERE m.session_id = chat_sessions.id AND m.role = 'user'
            )
          ORDER BY (pinned_at IS NOT NULL) DESC, pinned_at DESC,
                   COALESCE(last_message_at, updated_at) DESC, created_at DESC LIMIT ?`,
      )
      .all(query.companyId, query.userId, query.limit) as unknown as ChatSessionListRow[]
  }

  async upsertSession(record: ChatSessionRecord): Promise<void> {
    const placeholders = SESSION_COLUMNS.map(() => '?').join(', ')
    const updates = SESSION_COLUMNS.filter(
      (column) => column !== 'id' && column !== 'created_at',
    )
      .map((column) => `${column} = excluded.${column}`)
      .join(', ')
    this.db
      .prepare(
        `INSERT INTO chat_sessions (${SESSION_COLUMNS.join(', ')})
         VALUES (${placeholders})
         ON CONFLICT (id) DO UPDATE SET ${updates}`,
      )
      .run(...(sessionValues(record) as never[]))
  }

  async updateSession(id: string, patch: ChatSessionPatch): Promise<void> {
    const entries = patchEntries(patch, SESSION_PATCH_COLUMNS)
    if (entries.length === 0) return
    const sets = entries.map((entry, index) => `${entry.column} = ?${index + 2}`).join(', ')
    this.db
      .prepare(`UPDATE chat_sessions SET ${sets} WHERE id = ?1`)
      .run(id, ...(entries.map((entry) => entry.value) as never[]))
  }

  async softDeleteSession(id: string, deletedAt: number, updatedAt: number): Promise<void> {
    this.db
      .prepare('UPDATE chat_sessions SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(deletedAt, updatedAt, id)
  }

  async hardDeleteSession(id: string): Promise<void> {
    withTransaction(this.db, () => {
      this.db.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(id)
      this.db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(id)
    })
  }

  async getSession(id: string, companyId?: string): Promise<ChatSessionRecord | null> {
    const row = companyId
      ? (this.db
          .prepare(`SELECT ${SESSION_COLUMNS.join(', ')} FROM chat_sessions WHERE id = ? AND company_id = ?`)
          .get(id, companyId) as SqliteChatSessionRow | undefined)
      : (this.db
          .prepare(`SELECT ${SESSION_COLUMNS.join(', ')} FROM chat_sessions WHERE id = ?`)
          .get(id) as SqliteChatSessionRow | undefined)
    return row ? chatSessionRecordOf(row) : null
  }

  async createMessage(record: ChatMessageRecord): Promise<void> {
    const placeholders = MESSAGE_COLUMNS.map(() => '?').join(', ')
    this.db
      .prepare(`INSERT INTO chat_messages (${MESSAGE_COLUMNS.join(', ')}) VALUES (${placeholders})`)
      .run(...(messageValues(record) as never[]))
  }

  async upsertMessage(record: ChatMessageRecord): Promise<void> {
    const placeholders = MESSAGE_COLUMNS.map(() => '?').join(', ')
    const updates = MESSAGE_COLUMNS.filter((column) => column !== 'id')
      .map((column) => `${column} = excluded.${column}`)
      .join(', ')
    this.db
      .prepare(
        `INSERT INTO chat_messages (${MESSAGE_COLUMNS.join(', ')})
         VALUES (${placeholders})
         ON CONFLICT (id) DO UPDATE SET ${updates}`,
      )
      .run(...(messageValues(record) as never[]))
  }

  async updateMessage(id: string, sessionId: string, patch: ChatMessagePatch): Promise<void> {
    const entries = patchEntries(patch, MESSAGE_PATCH_COLUMNS)
    if (entries.length === 0) return
    const sets = entries.map((entry, index) => `${entry.column} = ?${index + 3}`).join(', ')
    this.db
      .prepare(`UPDATE chat_messages SET ${sets} WHERE id = ?1 AND session_id = ?2`)
      .run(id, sessionId, ...(entries.map((entry) => entry.value) as never[]))
  }

  async deleteMessage(id: string, sessionId?: string): Promise<void> {
    if (sessionId) {
      this.db.prepare('DELETE FROM chat_messages WHERE id = ? AND session_id = ?').run(id, sessionId)
    } else {
      this.db.prepare('DELETE FROM chat_messages WHERE id = ?').run(id)
    }
  }

  async deleteMessagesBySession(sessionId: string): Promise<void> {
    this.db.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(sessionId)
  }

  async getMessage(id: string, companyId?: string): Promise<ChatMessageRecord | null> {
    const row = companyId
      ? (this.db
          .prepare(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM chat_messages WHERE id = ? AND company_id = ?`)
          .get(id, companyId) as SqliteChatMessageRow | undefined)
      : (this.db
          .prepare(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM chat_messages WHERE id = ?`)
          .get(id) as SqliteChatMessageRow | undefined)
    return row ? chatMessageRecordOf(row) : null
  }

  async countMessages(sessionId: string): Promise<number> {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?')
      .get(sessionId) as { n?: unknown } | undefined
    return Number(row?.n ?? 0)
  }

  async listMessagesPage(query: ChatMessagePageQuery): Promise<ChatMessageRecord[]> {
    const rows = query.before
      ? (this.db
          .prepare(
            `SELECT ${MESSAGE_COLUMNS.join(', ')}
               FROM chat_messages
              WHERE company_id = ?1 AND session_id = ?2
                AND (created_at < ?3 OR (created_at = ?3 AND id < ?4))
              ORDER BY created_at DESC, id DESC
              LIMIT ?5`,
          )
          .all(
            query.companyId,
            query.sessionId,
            query.before.createdAt,
            query.before.id,
            query.limit,
          ) as unknown as SqliteChatMessageRow[])
      : (this.db
          .prepare(
            `SELECT ${MESSAGE_COLUMNS.join(', ')}
               FROM chat_messages
              WHERE company_id = ?1 AND session_id = ?2
              ORDER BY created_at DESC, id DESC
              LIMIT ?3`,
          )
          .all(query.companyId, query.sessionId, query.limit) as unknown as SqliteChatMessageRow[])
    return rows.map(chatMessageRecordOf)
  }

  /**
   * 以下 `tx*` 方法只给 SQLite 同步事务内部使用：
   * 调用方已经持有 `BEGIN IMMEDIATE`，不能再开嵌套事务，也不能 await。
   * 它们把任务/项目域里剩下的裸 SQL 收进仓储，但不代表这些路径已经支持 PG 主写。
   */
  txUpdateSession(
    id: string,
    patch: ChatSessionPatch,
    scope: ChatTxSessionScope = {},
  ): number {
    const entries = patchEntries(patch, SESSION_PATCH_COLUMNS)
    if (entries.length === 0) return 0
    const sets = entries.map((entry, index) => `${entry.column} = ?${index + 2}`).join(', ')
    const params: unknown[] = [id, ...entries.map((entry) => entry.value)]
    const where = ['id = ?1']
    if (scope.companyId) {
      params.push(scope.companyId)
      where.push(`company_id = ?${params.length}`)
    }
    if (scope.userId) {
      params.push(scope.userId)
      where.push(`user_id = ?${params.length}`)
    }
    if (scope.requireActive) where.push('deleted_at IS NULL')
    const result = this.db
      .prepare(`UPDATE chat_sessions SET ${sets} WHERE ${where.join(' AND ')}`)
      .run(...(params as never[])) as { changes?: number }
    return Number(result.changes ?? 0)
  }

  txCreateMessage(record: ChatMessageRecord): void {
    const placeholders = MESSAGE_COLUMNS.map(() => '?').join(', ')
    this.db
      .prepare(`INSERT INTO chat_messages (${MESSAGE_COLUMNS.join(', ')}) VALUES (${placeholders})`)
      .run(...(messageValues(record) as never[]))
  }

  txUpdateMessage(id: string, sessionId: string | null, patch: ChatMessagePatch): number {
    const entries = patchEntries(patch, MESSAGE_PATCH_COLUMNS)
    if (entries.length === 0) return 0
    const offset = sessionId ? 3 : 2
    const sets = entries.map((entry, index) => `${entry.column} = ?${index + offset}`).join(', ')
    const params: unknown[] = sessionId ? [id, sessionId] : [id]
    params.push(...entries.map((entry) => entry.value))
    const where = sessionId ? 'id = ?1 AND session_id = ?2' : 'id = ?1'
    const result = this.db
      .prepare(`UPDATE chat_messages SET ${sets} WHERE ${where}`)
      .run(...(params as never[])) as { changes?: number }
    return Number(result.changes ?? 0)
  }

  txDeleteMessagesBySession(sessionId: string): number {
    const result = this.db.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(sessionId) as {
      changes?: number
    }
    return Number(result.changes ?? 0)
  }

  txSoftDeleteSessionsBySpace(
    companyId: string,
    userId: string,
    spaceKind: string,
    spaceId: string,
    deletedAt: number,
    updatedAt: number,
  ): number {
    const result = this.db
      .prepare(
        `UPDATE chat_sessions SET deleted_at = ?, updated_at = ?
          WHERE company_id = ? AND user_id = ? AND space_kind = ? AND space_id = ?
            AND deleted_at IS NULL`,
      )
      .run(deletedAt, updatedAt, companyId, userId, spaceKind, spaceId) as { changes?: number }
    return Number(result.changes ?? 0)
  }

  txSetActiveTask(
    sessionId: string,
    companyId: string,
    userId: string,
    taskId: string | null,
    updatedAt: number,
    requireActive = true,
  ): number {
    const result = this.db
      .prepare(
        `UPDATE chat_sessions SET active_task_id = ?, updated_at = ?
          WHERE id = ? AND company_id = ? AND user_id = ?
            ${requireActive ? 'AND deleted_at IS NULL' : ''}`,
      )
      .run(taskId, updatedAt, sessionId, companyId, userId) as { changes?: number }
    return Number(result.changes ?? 0)
  }

  txGetSession(id: string): ChatSessionRecord | null {
    const row = this.db
      .prepare(`SELECT ${SESSION_COLUMNS.join(', ')} FROM chat_sessions WHERE id = ?`)
      .get(id) as SqliteChatSessionRow | undefined
    return row ? chatSessionRecordOf(row) : null
  }

  txGetMessage(id: string): ChatMessageRecord | null {
    const row = this.db
      .prepare(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM chat_messages WHERE id = ?`)
      .get(id) as SqliteChatMessageRow | undefined
    return row ? chatMessageRecordOf(row) : null
  }

  txListSessionIdsBySpace(
    companyId: string,
    userId: string,
    spaceKind: string,
    spaceId: string,
    activeOnly = true,
  ): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM chat_sessions
          WHERE company_id = ? AND user_id = ? AND space_kind = ? AND space_id = ?
            ${activeOnly ? 'AND deleted_at IS NULL' : ''}`,
      )
      .all(companyId, userId, spaceKind, spaceId) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  txListSessionIdsBefore(cutoffMs: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM chat_sessions
          WHERE COALESCE(last_message_at, updated_at, created_at) < ?`,
      )
      .all(cutoffMs) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  txDeleteSessionsAndMessagesBefore(cutoffMs: number): { messages: number; sessions: number } {
    const messages = this.db
      .prepare(
        `DELETE FROM chat_messages
          WHERE session_id IN (
            SELECT id FROM chat_sessions
             WHERE COALESCE(last_message_at, updated_at, created_at) < ?
          )`,
      )
      .run(cutoffMs) as { changes?: number }
    const sessions = this.db
      .prepare(
        `DELETE FROM chat_sessions
          WHERE COALESCE(last_message_at, updated_at, created_at) < ?`,
      )
      .run(cutoffMs) as { changes?: number }
    return {
      messages: Number(messages.changes ?? 0),
      sessions: Number(sessions.changes ?? 0),
    }
  }
}
