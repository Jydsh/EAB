/**
 * PostgreSQL 会话与消息正式表（P4b-1）。
 *
 * 与现有 `*_mirror` 分开：镜像继续服务当前灰度读，正式表先把完整字段、约束和
 * `last_assistant_at` 触发器落好。P4b-1 不让业务写这里，避免在建表阶段改变现网行为。
 */
import { withPgInitLock, type PgQueryable } from './postgres.js'
import {
  ensurePostgresChatFts,
  searchPostgresChatMemory,
  type PgChatMemoryRow,
  type PgChatMemorySearchOptions,
} from './postgres-chat-fts.js'
import type { BackendStatus } from './types.js'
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

export const CHAT_PRIMARY_DDL = `
CREATE TABLE IF NOT EXISTS eab_chat_sessions (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  user_id text NOT NULL,
  title text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  last_message_at bigint,
  deleted_at bigint,
  source text NOT NULL DEFAULT 'web',
  external_id text,
  space_kind text NOT NULL DEFAULT 'cloud',
  space_id text,
  open_conversation_id text,
  model_id text,
  reasoning_effort text,
  last_read_at bigint,
  last_assistant_at bigint,
  references_json text NOT NULL DEFAULT '[]',
  project_mode text NOT NULL DEFAULT 'chat',
  terminal_approval_mode text NOT NULL DEFAULT 'smart',
  active_task_id text,
  pinned_at bigint,
  archived_at bigint,
  environment text NOT NULL DEFAULT 'none',
  device_id text
)
`

export const CHAT_PRIMARY_MESSAGE_DDL = `
CREATE TABLE IF NOT EXISTS eab_chat_messages (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  session_id text NOT NULL REFERENCES eab_chat_sessions(id),
  user_id text NOT NULL,
  role text NOT NULL,
  text text NOT NULL,
  model_id text,
  model_name text,
  meta_json text,
  created_at bigint NOT NULL
)
`

const SESSION_ALTER_SQL = [
  "ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS project_mode text NOT NULL DEFAULT 'chat'",
  "ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS terminal_approval_mode text NOT NULL DEFAULT 'smart'",
  'ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS active_task_id text',
  'ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT \'none\'',
  'ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS device_id text',
  'ALTER TABLE eab_chat_sessions ADD COLUMN IF NOT EXISTS archived_at bigint',
]

const SESSION_INDEX_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_primary_user ON eab_chat_sessions (company_id, user_id, deleted_at, last_message_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_primary_source ON eab_chat_sessions (company_id, user_id, source, last_message_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS uq_eab_chat_sessions_primary_channel ON eab_chat_sessions (company_id, user_id, source, external_id) WHERE external_id IS NOT NULL AND deleted_at IS NULL',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_primary_project ON eab_chat_sessions (company_id, user_id, space_kind, space_id, project_mode)',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_primary_pinned ON eab_chat_sessions (company_id, user_id, pinned_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_primary_runtime ON eab_chat_sessions (company_id, user_id, environment, device_id)',
]

const MESSAGE_INDEX_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_messages_primary_session ON eab_chat_messages (session_id, created_at, id)',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_messages_primary_company ON eab_chat_messages (company_id, role, model_id, created_at DESC)',
]

const LAST_ASSISTANT_TRIGGER_SQL = `
CREATE OR REPLACE FUNCTION eab_chat_touch_last_assistant() RETURNS trigger AS $$
BEGIN
  IF NEW.role = 'assistant' THEN
    UPDATE eab_chat_sessions
       SET last_assistant_at = GREATEST(COALESCE(last_assistant_at, 0), NEW.created_at)
     WHERE id = NEW.session_id
       AND (last_assistant_at IS NULL OR last_assistant_at < NEW.created_at);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql
`

const LAST_ASSISTANT_TRIGGER_BIND_SQL = `
DROP TRIGGER IF EXISTS trg_eab_chat_messages_last_assistant ON eab_chat_messages;
DO $$
BEGIN
  CREATE TRIGGER trg_eab_chat_messages_last_assistant
  AFTER INSERT ON eab_chat_messages
  FOR EACH ROW EXECUTE FUNCTION eab_chat_touch_last_assistant();
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$$
`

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

const SESSION_UPDATE_COLUMNS = SESSION_COLUMNS.filter(
  (column) => column !== 'id' && column !== 'created_at',
)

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

const SESSION_UPSERT_SQL = `
INSERT INTO eab_chat_sessions (${SESSION_COLUMNS.join(', ')})
VALUES (${SESSION_COLUMNS.map((_column, index) => `$${index + 1}`).join(', ')})
ON CONFLICT (id) DO UPDATE SET
  ${SESSION_UPDATE_COLUMNS.map((column) => `${column} = EXCLUDED.${column}`).join(',\n  ')}
`

function buildSessionUpsert(records: readonly ChatSessionRecord[]): { sql: string; values: unknown[] } {
  const tuples = records.map((_record, index) => {
    const offset = index * SESSION_COLUMNS.length
    return `(${SESSION_COLUMNS.map((_column, column) => `$${offset + column + 1}`).join(', ')})`
  })
  return {
    sql: SESSION_UPSERT_SQL.replace(
      `VALUES (${SESSION_COLUMNS.map((_column, index) => `$${index + 1}`).join(', ')})`,
      `VALUES ${tuples.join(', ')}`,
    ),
    values: records.flatMap((record) => sessionValues(record)),
  }
}

const MESSAGE_INSERT_SQL = `
INSERT INTO eab_chat_messages (${MESSAGE_COLUMNS.join(', ')})
VALUES (${MESSAGE_COLUMNS.map((_column, index) => `$${index + 1}`).join(', ')})
`

const MESSAGE_UPSERT_SQL = `
INSERT INTO eab_chat_messages (${MESSAGE_COLUMNS.join(', ')})
VALUES (${MESSAGE_COLUMNS.map((_column, index) => `$${index + 1}`).join(', ')})
ON CONFLICT (id) DO UPDATE SET
  ${MESSAGE_COLUMNS.filter((column) => column !== 'id').map((column) => `${column} = EXCLUDED.${column}`).join(',\n  ')}
`

function buildMessageUpsert(records: readonly ChatMessageRecord[]): { sql: string; values: unknown[] } {
  const tuples = records.map((_record, index) => {
    const offset = index * MESSAGE_COLUMNS.length
    return `(${MESSAGE_COLUMNS.map((_column, column) => `$${offset + column + 1}`).join(', ')})`
  })
  return {
    sql: MESSAGE_UPSERT_SQL.replace(
      `VALUES (${MESSAGE_COLUMNS.map((_column, index) => `$${index + 1}`).join(', ')})`,
      `VALUES ${tuples.join(', ')}`,
    ),
    values: records.flatMap((record) => messageValues(record)),
  }
}

interface SessionRow {
  readonly id: string
  readonly company_id: string
  readonly user_id: string
  readonly title: string
  readonly created_at: string | number
  readonly updated_at: string | number
  readonly last_message_at: string | number | null
  readonly deleted_at: string | number | null
  readonly source: string | null
  readonly external_id: string | null
  readonly space_kind: string | null
  readonly space_id: string | null
  readonly open_conversation_id: string | null
  readonly model_id: string | null
  readonly reasoning_effort: string | null
  readonly last_read_at: string | number | null
  readonly last_assistant_at: string | number | null
  readonly references_json: string | null
  readonly project_mode: string | null
  readonly terminal_approval_mode: string | null
  readonly active_task_id: string | null
  readonly pinned_at: string | number | null
  readonly archived_at: string | number | null
  readonly environment: string | null
  readonly device_id: string | null
}

interface MessageRow {
  readonly id: string
  readonly company_id: string
  readonly session_id: string
  readonly user_id: string
  readonly role: string
  readonly text: string
  readonly model_id: string | null
  readonly model_name: string | null
  readonly meta_json: string | null
  readonly created_at: string | number
}

function numberOrNull(value: string | number | null): number | null {
  return value == null ? null : Number(value)
}

function sessionOf(row: SessionRow): ChatSessionRecord {
  return {
    id: row.id,
    companyId: row.company_id,
    userId: row.user_id,
    title: row.title,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastMessageAt: numberOrNull(row.last_message_at),
    deletedAt: numberOrNull(row.deleted_at),
    source: row.source,
    externalId: row.external_id,
    spaceKind: row.space_kind,
    spaceId: row.space_id,
    openConversationId: row.open_conversation_id,
    modelId: row.model_id,
    reasoningEffort: row.reasoning_effort,
    lastReadAt: numberOrNull(row.last_read_at),
    lastAssistantAt: numberOrNull(row.last_assistant_at),
    referencesJson: row.references_json,
    projectMode: row.project_mode,
    terminalApprovalMode: row.terminal_approval_mode,
    activeTaskId: row.active_task_id,
    pinnedAt: numberOrNull(row.pinned_at),
    archivedAt: numberOrNull(row.archived_at),
    environment: row.environment,
    deviceId: row.device_id,
  }
}

function messageOf(row: MessageRow): ChatMessageRecord {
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

export class PostgresChatStore implements ChatStore {
  readonly id = 'postgres' as const

  constructor(private readonly pg: PgQueryable) {}

  async init(): Promise<void> {
    await withPgInitLock(this.pg, async (queryable) => {
      await queryable.query(CHAT_PRIMARY_DDL)
      await queryable.query(CHAT_PRIMARY_MESSAGE_DDL)
      for (const sql of SESSION_ALTER_SQL) await queryable.query(sql)
      for (const sql of SESSION_INDEX_SQL) await queryable.query(sql)
      for (const sql of MESSAGE_INDEX_SQL) await queryable.query(sql)
      await queryable.query(LAST_ASSISTANT_TRIGGER_SQL)
      await queryable.query(LAST_ASSISTANT_TRIGGER_BIND_SQL)
      // P4d-1d：FTS5 的 PG 替代。GIN 索引由 PostgreSQL 自动维护，无需同步触发器。
      await ensurePostgresChatFts(queryable)
    })
  }

  /** 主写前探测：连接池不可用时快速失败。 */
  async probe(): Promise<void> {
    await this.pg.query('SELECT 1')
  }

  /** P4d-1d：PG 记忆检索候选行；调用方复用 chat-memory 的打分与上下文拼装。 */
  async searchMemoryRows(options: PgChatMemorySearchOptions): Promise<PgChatMemoryRow[]> {
    return searchPostgresChatMemory(this.pg, options)
  }

  /** 记忆命中前后各取一条相邻消息，供模型理解当时语境。 */
  async memoryNeighbour(
    sessionId: string,
    createdAt: number,
    direction: 'before' | 'after',
  ): Promise<{ role: string; text: string; createdAt: number } | null> {
    const result = await this.pg.query(
      `SELECT role, text, created_at
         FROM eab_chat_messages
        WHERE session_id = $1 AND role IN ('user', 'assistant')
          AND ${direction === 'before' ? 'created_at < $2' : 'created_at > $2'}
          AND length(text) >= 1
          AND COALESCE(
                CASE
                  WHEN meta_json IS NULL THEN 0
                  WHEN jsonb_typeof(meta_json::jsonb -> 'progress') = 'number'
                    THEN (meta_json::jsonb ->> 'progress')::numeric
                  ELSE 0
                END, 0) = 0
        ORDER BY created_at ${direction === 'before' ? 'DESC' : 'ASC'}
        LIMIT 1`,
      [sessionId, createdAt],
    )
    const row = result.rows[0] as { role?: unknown; text?: unknown; created_at?: unknown } | undefined
    if (!row) return null
    return {
      role: String(row.role ?? ''),
      text: String(row.text ?? ''),
      createdAt: Number(row.created_at ?? 0),
    }
  }

  async upsertSession(record: ChatSessionRecord): Promise<void> {
    await this.pg.query(SESSION_UPSERT_SQL, sessionValues(record))
  }

  async listSessions(query: ChatSessionListQuery): Promise<ChatSessionListRow[]> {
    const result = await this.pg.query(
      `SELECT s.id, s.title, s.source, s.space_kind, s.space_id, s.project_mode,
              s.environment, s.device_id, s.desktop_mode, s.created_at, s.updated_at, s.last_message_at,
              s.last_read_at, s.pinned_at, s.archived_at,
              EXISTS(
                SELECT 1 FROM eab_chat_messages m
                 WHERE m.session_id = s.id
                   AND m.role = 'assistant'
                   AND m.created_at > COALESCE(s.last_read_at, 0)
              ) AS unread
         FROM eab_chat_sessions s
        WHERE s.company_id = $1 AND s.user_id = $2 AND s.deleted_at IS NULL
          AND EXISTS(
            SELECT 1 FROM eab_chat_messages m
             WHERE m.session_id = s.id AND m.role = 'user'
          )
        ORDER BY (s.pinned_at IS NOT NULL) DESC, s.pinned_at DESC,
                 COALESCE(s.last_message_at, s.updated_at) DESC, s.created_at DESC
        LIMIT $3`,
      [query.companyId, query.userId, query.limit],
    )
    return result.rows as ChatSessionListRow[]
  }

  async upsertSessionsBatch(records: readonly ChatSessionRecord[]): Promise<void> {
    if (records.length === 0) return
    const payload = buildSessionUpsert(records)
    await this.pg.query(payload.sql, payload.values)
  }

  async updateSession(id: string, patch: ChatSessionPatch): Promise<void> {
    const entries = patchEntries(patch, SESSION_PATCH_COLUMNS)
    if (entries.length === 0) return
    const sets = entries.map((entry, index) => `${entry.column} = $${index + 2}`).join(', ')
    await this.pg.query(`UPDATE eab_chat_sessions SET ${sets} WHERE id = $1`, [
      id,
      ...entries.map((entry) => entry.value),
    ])
  }

  async softDeleteSession(id: string, deletedAt: number, updatedAt: number): Promise<void> {
    await this.pg.query(
      'UPDATE eab_chat_sessions SET deleted_at = $2, updated_at = $3 WHERE id = $1 AND deleted_at IS NULL',
      [id, deletedAt, updatedAt],
    )
  }

  async hardDeleteSession(id: string): Promise<void> {
    await this.pg.query(
      `WITH deleted AS (
         DELETE FROM eab_chat_messages WHERE session_id = $1 RETURNING 1
       )
       DELETE FROM eab_chat_sessions WHERE id = $1`,
      [id],
    )
  }

  async deleteSessionsByIds(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    await this.pg.query(
      `WITH deleted AS (
         DELETE FROM eab_chat_messages WHERE session_id = ANY($1::text[]) RETURNING 1
       )
       DELETE FROM eab_chat_sessions WHERE id = ANY($1::text[])`,
      [ids],
    )
  }

  async getSession(id: string, companyId?: string): Promise<ChatSessionRecord | null> {
    const result = companyId
      ? await this.pg.query(
          `SELECT ${SESSION_COLUMNS.join(', ')} FROM eab_chat_sessions WHERE id = $1 AND company_id = $2`,
          [id, companyId],
        )
      : await this.pg.query(
          `SELECT ${SESSION_COLUMNS.join(', ')} FROM eab_chat_sessions WHERE id = $1`,
          [id],
        )
    const row = result.rows[0] as SessionRow | undefined
    return row ? sessionOf(row) : null
  }

  async createMessage(record: ChatMessageRecord): Promise<void> {
    await this.pg.query(MESSAGE_INSERT_SQL, messageValues(record))
  }

  async upsertMessage(record: ChatMessageRecord): Promise<void> {
    await this.pg.query(MESSAGE_UPSERT_SQL, messageValues(record))
  }

  async upsertMessagesBatch(records: readonly ChatMessageRecord[]): Promise<void> {
    if (records.length === 0) return
    const payload = buildMessageUpsert(records)
    await this.pg.query(payload.sql, payload.values)
  }

  async deleteMessagesByIds(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    await this.pg.query('DELETE FROM eab_chat_messages WHERE id = ANY($1::text[])', [ids])
  }

  async updateMessage(id: string, sessionId: string, patch: ChatMessagePatch): Promise<void> {
    const entries = patchEntries(patch, MESSAGE_PATCH_COLUMNS)
    if (entries.length === 0) return
    const sets = entries.map((entry, index) => `${entry.column} = $${index + 3}`).join(', ')
    await this.pg.query(`UPDATE eab_chat_messages SET ${sets} WHERE id = $1 AND session_id = $2`, [
      id,
      sessionId,
      ...entries.map((entry) => entry.value),
    ])
  }

  async deleteMessage(id: string, sessionId?: string): Promise<void> {
    if (sessionId) {
      await this.pg.query('DELETE FROM eab_chat_messages WHERE id = $1 AND session_id = $2', [
        id,
        sessionId,
      ])
    } else {
      await this.pg.query('DELETE FROM eab_chat_messages WHERE id = $1', [id])
    }
  }

  async deleteMessagesBySession(sessionId: string): Promise<void> {
    await this.pg.query('DELETE FROM eab_chat_messages WHERE session_id = $1', [sessionId])
  }

  async getMessage(id: string, companyId?: string): Promise<ChatMessageRecord | null> {
    const result = companyId
      ? await this.pg.query(
          `SELECT ${MESSAGE_COLUMNS.join(', ')} FROM eab_chat_messages WHERE id = $1 AND company_id = $2`,
          [id, companyId],
        )
      : await this.pg.query(
          `SELECT ${MESSAGE_COLUMNS.join(', ')} FROM eab_chat_messages WHERE id = $1`,
          [id],
        )
    const row = result.rows[0] as MessageRow | undefined
    return row ? messageOf(row) : null
  }

  async countMessages(sessionId: string): Promise<number> {
    const result = await this.pg.query(
      'SELECT COUNT(*)::bigint AS n FROM eab_chat_messages WHERE session_id = $1',
      [sessionId],
    )
    return Number((result.rows[0] as { n?: unknown } | undefined)?.n ?? 0)
  }

  async listMessagesPage(query: ChatMessagePageQuery): Promise<ChatMessageRecord[]> {
    const result = query.before
      ? await this.pg.query(
          `SELECT ${MESSAGE_COLUMNS.join(', ')}
             FROM eab_chat_messages
            WHERE company_id = $1 AND session_id = $2
              AND (created_at < $3 OR (created_at = $3 AND id < $4))
            ORDER BY created_at DESC, id DESC
            LIMIT $5`,
          [query.companyId, query.sessionId, query.before.createdAt, query.before.id, query.limit],
        )
      : await this.pg.query(
          `SELECT ${MESSAGE_COLUMNS.join(', ')}
             FROM eab_chat_messages
            WHERE company_id = $1 AND session_id = $2
            ORDER BY created_at DESC, id DESC
            LIMIT $3`,
          [query.companyId, query.sessionId, query.limit],
        )
    return (result.rows as MessageRow[]).map(messageOf)
  }

  status(): BackendStatus {
    return {
      id: 'postgres-chat-primary',
      kind: 'storage',
      label: 'PostgreSQL 会话消息主表',
      mode: 'external',
      state: 'ready',
      detail: 'PG 正式表、约束、索引与 last_assistant_at 触发器已就绪；EAB_CHAT_READ=postgres 时作为会话/消息读源，影子写入由 EAB_CHAT_WRITE 控制',
      capabilities: ['chat-session-primary-schema', 'chat-message-primary-schema', 'chat-primary-read'],
    }
  }
}
