/**
 * PostgreSQL 会话与消息镜像插件。
 *
 * SQLite 的 `chat_sessions` / `chat_messages` 写入分散在网页、钉钉、飞书、定时任务和模型切换中，
 * 因此不在每个写入点改成异步仓储，而是在 SQLite 迁移里建 outbox 触发器：
 * - 会话/消息增删改与主事务一起入队，回滚时 outbox 一起回滚；
 * - 本插件按 id 批量读取 outbox，把当前行 upsert 到 PG，成功后删 outbox；
 * - PG 不可用只影响镜像状态，不阻塞主写入；读路径遇到未追平会回退 SQLite。
 *
 * 这是「会话域」的 PostgreSQL 读写分离切片；SQLite 仍是写权威。
 */
import type { Db } from '@eab/storage'
import type { ChatMessageRecord, ChatSessionRecord } from '../chat/chat-store.js'
import type { PgQueryable } from './postgres.js'
import type { PostgresChatStore } from './postgres-chat-store.js'
import type { BackendStatus } from './types.js'

export interface ChatSessionListQuery {
  readonly companyId: string
  readonly userId: string
  readonly limit: number
}

export interface ChatSessionMirrorOptions {
  readonly batchSize?: number
  readonly flushIntervalMs?: number
  /**
   * `shadow` 模式下同时把 outbox 中的会话/消息写入 PG 正式表。
   * SQLite 仍是同步写权威；正式表只作为影子副本，失败保留 outbox 重试。
   */
  readonly primary?: PostgresChatStore
}

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS eab_chat_sessions_mirror (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  user_id text NOT NULL,
  title text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  last_message_at bigint,
  deleted_at bigint,
  source text,
  external_id text,
  space_kind text,
  space_id text,
  model_id text,
  reasoning_effort text,
  open_conversation_id text,
  last_read_at bigint,
  last_assistant_at bigint,
  pinned_at bigint,
  archived_at bigint,
  mirrored_at timestamptz NOT NULL DEFAULT now()
)
`

const MESSAGE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS eab_chat_messages_mirror (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  session_id text NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL,
  text text NOT NULL,
  model_id text,
  model_name text,
  meta_json text,
  created_at bigint NOT NULL,
  mirrored_at timestamptz NOT NULL DEFAULT now()
)
`

const ALTER_SQL = [
  'ALTER TABLE eab_chat_sessions_mirror ADD COLUMN IF NOT EXISTS pinned_at bigint',
  'ALTER TABLE eab_chat_sessions_mirror ADD COLUMN IF NOT EXISTS archived_at bigint',
]

const INDEX_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_mirror_user ON eab_chat_sessions_mirror (company_id, user_id, deleted_at, last_message_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_mirror_updated ON eab_chat_sessions_mirror (company_id, updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sessions_mirror_pinned ON eab_chat_sessions_mirror (company_id, user_id, pinned_at DESC)',
]

const MESSAGE_INDEX_SQL = [
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_messages_mirror_session ON eab_chat_messages_mirror (session_id, created_at, id)',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_messages_mirror_company ON eab_chat_messages_mirror (company_id, created_at DESC)',
]

const UPSERT_SQL = `
INSERT INTO eab_chat_sessions_mirror (
  id, company_id, user_id, title, created_at, updated_at, last_message_at, deleted_at,
  source, external_id, space_kind, space_id, model_id, reasoning_effort,
  open_conversation_id, last_read_at, last_assistant_at, pinned_at, archived_at
) VALUES ?
ON CONFLICT (id) DO UPDATE SET
  company_id = EXCLUDED.company_id,
  user_id = EXCLUDED.user_id,
  title = EXCLUDED.title,
  created_at = EXCLUDED.created_at,
  updated_at = EXCLUDED.updated_at,
  last_message_at = EXCLUDED.last_message_at,
  deleted_at = EXCLUDED.deleted_at,
  source = EXCLUDED.source,
  external_id = EXCLUDED.external_id,
  space_kind = EXCLUDED.space_kind,
  space_id = EXCLUDED.space_id,
  model_id = EXCLUDED.model_id,
  reasoning_effort = EXCLUDED.reasoning_effort,
  open_conversation_id = EXCLUDED.open_conversation_id,
  last_read_at = EXCLUDED.last_read_at,
  last_assistant_at = EXCLUDED.last_assistant_at,
  pinned_at = EXCLUDED.pinned_at,
  archived_at = EXCLUDED.archived_at,
  mirrored_at = now()
`

const MESSAGE_UPSERT_SQL = `
INSERT INTO eab_chat_messages_mirror (
  id, company_id, session_id, user_id, role, text, model_id, model_name, meta_json, created_at
) VALUES ?
ON CONFLICT (id) DO UPDATE SET
  company_id = EXCLUDED.company_id,
  session_id = EXCLUDED.session_id,
  user_id = EXCLUDED.user_id,
  role = EXCLUDED.role,
  text = EXCLUDED.text,
  model_id = EXCLUDED.model_id,
  model_name = EXCLUDED.model_name,
  meta_json = EXCLUDED.meta_json,
  created_at = EXCLUDED.created_at,
  mirrored_at = now()
`

const SESSION_OUTBOX_SQL = `
SELECT o.id AS outbox_id, o.op AS outbox_op, o.entity_id AS entity_id,
       s.id AS session_id, s.company_id, s.user_id, s.title, s.created_at, s.updated_at,
       s.last_message_at, s.deleted_at, s.source, s.external_id, s.space_kind, s.space_id,
       s.model_id, s.reasoning_effort, s.open_conversation_id, s.last_read_at, s.last_assistant_at,
       s.pinned_at, s.archived_at, s.references_json, s.project_mode, s.terminal_approval_mode,
       s.active_task_id, s.environment, s.device_id
  FROM eab_pg_outbox o
  LEFT JOIN chat_sessions s ON s.id = o.entity_id
 WHERE o.entity = 'chat_sessions'
 ORDER BY o.id
 LIMIT ?
`

const MESSAGE_OUTBOX_SQL = `
SELECT o.id AS outbox_id, o.op AS outbox_op, o.entity_id AS entity_id,
       m.id AS message_id, m.company_id, m.session_id, m.user_id, m.role, m.text,
       m.model_id, m.model_name, m.meta_json, m.created_at
  FROM eab_pg_outbox o
  LEFT JOIN chat_messages m ON m.id = o.entity_id
 WHERE o.entity = 'chat_messages'
 ORDER BY o.id
 LIMIT ?
`

/** PG 每次接入都全量刷新一次会话镜像，避免上次运行已清空 outbox 后漏掉离线期间的旧会话。 */
const ENQUEUE_ALL_SQL = `
INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)
SELECT 'chat_sessions', id, 'upsert', COALESCE(updated_at, created_at)
  FROM chat_sessions
`

/** 消息同理；启动时按当前 SQLite 行重建待同步队列，覆盖上次离线期间的删除/更新。 */
const ENQUEUE_ALL_MESSAGES_SQL = `
INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)
SELECT 'chat_messages', id, 'upsert', created_at
  FROM chat_messages
`

interface OutboxRow {
  outbox_id: number
  outbox_op: string
  entity_id?: string
  session_id: string | null
  company_id?: string
  user_id?: string
  title?: string
  created_at?: number
  updated_at?: number
  last_message_at?: number | null
  deleted_at?: number | null
  source?: string | null
  external_id?: string | null
  space_kind?: string | null
  space_id?: string | null
  model_id?: string | null
  reasoning_effort?: string | null
  open_conversation_id?: string | null
  last_read_at?: number | null
  last_assistant_at?: number | null
  pinned_at?: number | null
  archived_at?: number | null
  references_json?: string | null
  project_mode?: string | null
  terminal_approval_mode?: string | null
  active_task_id?: string | null
  environment?: string | null
  device_id?: string | null
}

interface MessageOutboxRow {
  outbox_id: number
  outbox_op: string
  entity_id?: string
  message_id: string | null
  company_id?: string
  session_id?: string
  user_id?: string
  role?: string
  text?: string
  model_id?: string | null
  model_name?: string | null
  meta_json?: string | null
  created_at?: number
}

export class PostgresChatMirror {
  readonly id = 'postgres-chat'
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private flushing = false
  private stopped = false
  private written = 0
  private primaryWritten = 0
  private failedFlushes = 0
  private lastError = ''
  private readonly primary?: PostgresChatStore

  constructor(
    private readonly db: Db,
    private readonly pg: PgQueryable,
    options: ChatSessionMirrorOptions = {},
  ) {
    this.batchSize = Math.max(1, Math.min(500, options.batchSize ?? 100))
    this.flushIntervalMs = Math.max(50, options.flushIntervalMs ?? 250)
    this.primary = options.primary
  }

  async init(): Promise<void> {
    await this.pg.query(TABLE_SQL)
    await this.pg.query(MESSAGE_TABLE_SQL)
    for (const sql of ALTER_SQL) await this.pg.query(sql)
    for (const sql of INDEX_SQL) await this.pg.query(sql)
    for (const sql of MESSAGE_INDEX_SQL) await this.pg.query(sql)
    // 升级前已有会话/消息在迁移里全部入队；每次 PG 接入再全量刷新一次，避免离线期间漏写。
    this.db.exec(ENQUEUE_ALL_SQL)
    this.db.exec(ENQUEUE_ALL_MESSAGES_SQL)
    await this.flushAll()
    this.start()
  }

  private start(): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
        .catch(() => {
          // 定时同步失败只记状态，保留 outbox 等下一轮；不能产生未处理的 Promise rejection。
        })
        .finally(() => this.start())
    }, this.flushIntervalMs)
    this.timer.unref?.()
  }

  private valuesOf(row: OutboxRow): unknown[] {
    return [
      row.session_id,
      row.company_id,
      row.user_id,
      row.title,
      row.created_at,
      row.updated_at,
      row.last_message_at ?? null,
      row.deleted_at ?? null,
      row.source ?? null,
      row.external_id ?? null,
      row.space_kind ?? null,
      row.space_id ?? null,
      row.model_id ?? null,
      row.reasoning_effort ?? null,
      row.open_conversation_id ?? null,
      row.last_read_at ?? null,
      row.last_assistant_at ?? null,
      row.pinned_at ?? null,
      row.archived_at ?? null,
    ]
  }

  private buildUpsert(rows: readonly OutboxRow[]): { sql: string; values: unknown[] } {
    const tuples = rows.map((_row, index) => {
      const offset = index * 19
      return `(${Array.from({ length: 19 }, (_value, column) => `$${offset + column + 1}`).join(', ')})`
    })
    return {
      sql: UPSERT_SQL.replace('VALUES ?', `VALUES ${tuples.join(', ')}`),
      values: rows.flatMap((row) => this.valuesOf(row)),
    }
  }

  private valuesOfMessage(row: MessageOutboxRow): unknown[] {
    return [
      row.message_id,
      row.company_id,
      row.session_id,
      row.user_id,
      row.role,
      row.text,
      row.model_id ?? null,
      row.model_name ?? null,
      row.meta_json ?? null,
      row.created_at,
    ]
  }

  private buildMessageUpsert(rows: readonly MessageOutboxRow[]): { sql: string; values: unknown[] } {
    const tuples = rows.map((_row, index) => {
      const offset = index * 10
      return `(${Array.from({ length: 10 }, (_value, column) => `$${offset + column + 1}`).join(', ')})`
    })
    return {
      sql: MESSAGE_UPSERT_SQL.replace('VALUES ?', `VALUES ${tuples.join(', ')}`),
      values: rows.flatMap((row) => this.valuesOfMessage(row)),
    }
  }

  private sessionEntityId(row: OutboxRow): string {
    return row.session_id ?? row.entity_id ?? ''
  }

  private messageEntityId(row: MessageOutboxRow): string {
    return row.message_id ?? row.entity_id ?? ''
  }

  private sessionRecordOf(row: OutboxRow): ChatSessionRecord {
    return {
      id: row.session_id ?? '',
      companyId: row.company_id ?? '',
      userId: row.user_id ?? '',
      title: row.title ?? '',
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
      lastMessageAt: row.last_message_at ?? null,
      deletedAt: row.deleted_at ?? null,
      source: row.source ?? null,
      externalId: row.external_id ?? null,
      spaceKind: row.space_kind ?? null,
      spaceId: row.space_id ?? null,
      openConversationId: row.open_conversation_id ?? null,
      modelId: row.model_id ?? null,
      reasoningEffort: row.reasoning_effort ?? null,
      lastReadAt: row.last_read_at ?? null,
      lastAssistantAt: row.last_assistant_at ?? null,
      referencesJson: row.references_json ?? null,
      projectMode: row.project_mode ?? null,
      terminalApprovalMode: row.terminal_approval_mode ?? null,
      activeTaskId: row.active_task_id ?? null,
      pinnedAt: row.pinned_at ?? null,
      environment: row.environment ?? null,
      deviceId: row.device_id ?? null,
    }
  }

  private messageRecordOf(row: MessageOutboxRow): ChatMessageRecord {
    return {
      id: row.message_id ?? '',
      companyId: row.company_id ?? '',
      sessionId: row.session_id ?? '',
      userId: row.user_id ?? '',
      role: row.role ?? '',
      text: row.text ?? '',
      modelId: row.model_id ?? null,
      modelName: row.model_name ?? null,
      metaJson: row.meta_json ?? null,
      createdAt: Number(row.created_at ?? 0),
    }
  }

  /** 单轮同步一批；失败时保留 outbox，下一轮重试。 */
  async flush(): Promise<void> {
    if (this.flushing || this.stopped) return
    this.flushing = true
    try {
      const sessionRows = this.db
        .prepare(SESSION_OUTBOX_SQL)
        .all(this.batchSize) as unknown as OutboxRow[]
      // 正式表有会话外键：影子写时必须先清空会话 outbox，保证消息落 PG 前父会话已存在。
      // 现有镜像表没有外键，不受这条顺序约束。
      const messageRows = this.primary && sessionRows.length > 0
        ? []
        : (this.db
            .prepare(MESSAGE_OUTBOX_SQL)
            .all(this.batchSize) as unknown as MessageOutboxRow[])
      if (sessionRows.length === 0 && messageRows.length === 0) return

      const sessionUpserts = sessionRows.filter((row) => row.outbox_op === 'upsert' && row.session_id)
      // 会话被硬删除（或 outbox 指向的行已不存在）时，删除 PG 镜像，避免残留。
      const sessionDeletes = sessionRows.filter((row) => row.outbox_op !== 'upsert' || !row.session_id)

      if (sessionUpserts.length > 0) {
        const payload = this.buildUpsert(sessionUpserts)
        await this.pg.query(payload.sql, payload.values)
      }
      if (sessionDeletes.length > 0) {
        await this.pg.query(
          'DELETE FROM eab_chat_sessions_mirror WHERE id = ANY($1::text[])',
          [sessionDeletes.map((row) => this.sessionEntityId(row))],
        )
      }

      const messageUpserts = messageRows.filter((row) => row.outbox_op === 'upsert' && row.message_id)
      const messageDeletes = messageRows.filter((row) => row.outbox_op !== 'upsert' || !row.message_id)
      if (messageUpserts.length > 0) {
        const payload = this.buildMessageUpsert(messageUpserts)
        await this.pg.query(payload.sql, payload.values)
      }
      if (messageDeletes.length > 0) {
        await this.pg.query(
          'DELETE FROM eab_chat_messages_mirror WHERE id = ANY($1::text[])',
          [messageDeletes.map((row) => this.messageEntityId(row))],
        )
      }

      if (this.primary) {
        if (sessionUpserts.length > 0) {
          await this.primary.upsertSessionsBatch(sessionUpserts.map((row) => this.sessionRecordOf(row)))
        }
        if (sessionDeletes.length > 0) {
          await this.primary.deleteSessionsByIds(
            sessionDeletes.map((row) => this.sessionEntityId(row)).filter(Boolean),
          )
        }
        if (messageUpserts.length > 0) {
          await this.primary.upsertMessagesBatch(messageUpserts.map((row) => this.messageRecordOf(row)))
        }
        if (messageDeletes.length > 0) {
          await this.primary.deleteMessagesByIds(
            messageDeletes.map((row) => this.messageEntityId(row)).filter(Boolean),
          )
        }
        this.primaryWritten += sessionUpserts.length + sessionDeletes.length
          + messageUpserts.length + messageDeletes.length
      }

      const ids = [...sessionRows, ...messageRows].map((row) => row.outbox_id)
      this.db
        .prepare(`DELETE FROM eab_pg_outbox WHERE id IN (${ids.map(() => '?').join(', ')})`)
        .run(...ids)
      this.written += ids.length
    } catch (error) {
      this.failedFlushes += 1
      this.lastError = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      this.flushing = false
    }
  }

  /** 启动时把已有 outbox 尽量追平；单次失败不阻断启动，后续定时重试。 */
  private async flushAll(): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      try {
        await this.flush()
      } catch {
        return
      }
      if (this.pendingCount() === 0 && this.pendingMessageCount() === 0) return
    }
  }

  /** 还有多少会话变化没同步；读路径用它决定是否回退 SQLite。 */
  pendingCount(): number {
    try {
      const row = this.db
        .prepare("SELECT COUNT(*) AS n FROM eab_pg_outbox WHERE entity = 'chat_sessions'")
        .get() as { n?: unknown } | undefined
      return Number(row?.n ?? 0)
    } catch {
      return 0
    }
  }

  /** 还有多少消息变化没同步；消息历史读路径用它决定是否回退。 */
  pendingMessageCount(): number {
    try {
      const row = this.db
        .prepare("SELECT COUNT(*) AS n FROM eab_pg_outbox WHERE entity = 'chat_messages'")
        .get() as { n?: unknown } | undefined
      return Number(row?.n ?? 0)
    } catch {
      return 0
    }
  }

  async listSessions(query: ChatSessionListQuery): Promise<readonly Record<string, unknown>[]> {
    const rows = await this.pg.query(
      `SELECT id, title, source, created_at, updated_at, last_message_at, last_read_at, pinned_at, archived_at,
              CASE
                WHEN last_assistant_at IS NOT NULL
                 AND last_assistant_at > COALESCE(last_read_at, 0) THEN 1
                ELSE 0
              END AS unread
         FROM eab_chat_sessions_mirror
        WHERE company_id = $1 AND user_id = $2 AND deleted_at IS NULL
        ORDER BY (pinned_at IS NOT NULL) DESC, pinned_at DESC,
                 COALESCE(last_message_at, updated_at) DESC, created_at DESC
        LIMIT $3`,
      [query.companyId, query.userId, query.limit],
    )
    const sessions = rows.rows as Record<string, unknown>[]
    const ids = sessions
      .map((row) => String(row.id ?? '').trim())
      .filter((id) => Boolean(id))
    if (ids.length === 0) return sessions

    /**
     * PG 镜像可能落后于 SQLite（例如删除后镜像还没收到更新，或 outbox 已经清空
     * 但镜像里仍留着已不存在的会话）。会话写权威始终是 SQLite，列表返回前按
     * SQLite 的未删除记录再核对一次，避免前端出现点开就 404 的“幽灵会话”。
     *
     * 同时补齐镜像表没有的归属字段：space/project/environment/device 决定会话
     * 进「最近」还是项目树，必须读 SQLite 权威值，不能按缺失值默认成云空间。
     */
    const authority = new Map(
      (
        this.db
          .prepare(
            `SELECT id, space_kind, space_id, project_mode, environment, device_id
              FROM chat_sessions
              WHERE company_id = ? AND user_id = ? AND deleted_at IS NULL
                AND id IN (${ids.map(() => '?').join(', ')})`,
          )
          .all(query.companyId, query.userId, ...ids) as Array<{
            id: string
            space_kind: string | null
            space_id: string | null
            project_mode: string | null
            environment: string | null
            device_id: string | null
          }>
      ).map((row): [string, typeof row] => [String(row.id), row]),
    )
    return sessions
      .filter((row) => authority.has(String(row.id ?? '')))
      .map((row) => ({ ...row, ...authority.get(String(row.id)) }))
  }

  /** 删除 PG 镜像里 SQLite 已不存在的行；仅用于单节点镜像清理，不能在多节点主写下自动调用。 */
  async pruneMissing(): Promise<{ sessions: number; messages: number }> {
    const pgSessionIds = (await this.pg.query('SELECT id FROM eab_chat_sessions_mirror')).rows
      .map((row) => String((row as { id?: unknown }).id ?? ''))
      .filter(Boolean)
    const sqliteSessionIds = new Set(
      (this.db.prepare('SELECT id FROM chat_sessions').all() as Array<{ id: string }>).map((row) => row.id),
    )
    const missingSessions = pgSessionIds.filter((id) => !sqliteSessionIds.has(id))
    if (missingSessions.length > 0) {
      await this.pg.query(
        'DELETE FROM eab_chat_sessions_mirror WHERE id = ANY($1::text[])',
        [missingSessions],
      )
    }

    const pgMessageIds = (await this.pg.query('SELECT id FROM eab_chat_messages_mirror')).rows
      .map((row) => String((row as { id?: unknown }).id ?? ''))
      .filter(Boolean)
    const sqliteMessageIds = new Set(
      (this.db.prepare('SELECT id FROM chat_messages').all() as Array<{ id: string }>).map((row) => row.id),
    )
    const missingMessages = pgMessageIds.filter((id) => !sqliteMessageIds.has(id))
    if (missingMessages.length > 0) {
      await this.pg.query(
        'DELETE FROM eab_chat_messages_mirror WHERE id = ANY($1::text[])',
        [missingMessages],
      )
    }
    return { sessions: missingSessions.length, messages: missingMessages.length }
  }

  /** 消息历史只读查询；调用方需先确认消息 outbox 已追平。 */
  async listMessages(query: {
    readonly companyId: string
    readonly sessionId: string
    readonly afterCreatedAt?: number
    readonly limit: number
  }): Promise<readonly Record<string, unknown>[]> {
    const rows = await this.pg.query(
      `SELECT id, company_id, session_id, user_id, role, text, model_id, model_name,
              meta_json, created_at
         FROM eab_chat_messages_mirror
        WHERE company_id = $1 AND session_id = $2 AND created_at >= $3
        ORDER BY created_at ASC, id ASC
        LIMIT $4`,
      [query.companyId, query.sessionId, query.afterCreatedAt ?? 0, query.limit],
    )
    return rows.rows as Record<string, unknown>[]
  }

  /** 消息历史分页（与 SQLite 路由同样的 created_at DESC, id DESC 游标）。 */
  async listMessagePage(query: {
    readonly companyId: string
    readonly sessionId: string
    readonly limit: number
    readonly before?: { readonly id: string; readonly createdAt: number }
  }): Promise<readonly Record<string, unknown>[]> {
    const before = query.before
    const rows = before
      ? await this.pg.query(
          `SELECT id, company_id, session_id, user_id, role, text, model_id, model_name,
                  meta_json, created_at
             FROM eab_chat_messages_mirror
            WHERE company_id = $1 AND session_id = $2
              AND (created_at < $3 OR (created_at = $3 AND id < $4))
            ORDER BY created_at DESC, id DESC
            LIMIT $5`,
          [query.companyId, query.sessionId, before.createdAt, before.id, query.limit],
        )
      : await this.pg.query(
          `SELECT id, company_id, session_id, user_id, role, text, model_id, model_name,
                  meta_json, created_at
             FROM eab_chat_messages_mirror
            WHERE company_id = $1 AND session_id = $2
            ORDER BY created_at DESC, id DESC
            LIMIT $3`,
          [query.companyId, query.sessionId, query.limit],
        )
    return rows.rows as Record<string, unknown>[]
  }

  status(): BackendStatus {
    const pending = this.pendingCount()
    const pendingMessages = this.pendingMessageCount()
    const degraded = this.failedFlushes > 0
    return {
      id: this.id,
      kind: 'storage',
      label: 'PostgreSQL 会话与消息镜像',
      mode: 'external',
      state: degraded ? 'degraded' : 'ready',
      detail: degraded
        ? `会话/消息镜像有降级：失败 ${this.failedFlushes} 次，待同步会话 ${pending} 条、消息 ${pendingMessages} 条${this.lastError ? `，最近错误：${this.lastError}` : ''}`
        : `会话与消息可读 PG 镜像；SQLite 仍是写权威${this.primary ? `；影子正式表已同步 ${this.primaryWritten} 条` : ''}${pending > 0 || pendingMessages > 0 ? `，当前待同步会话 ${pending} 条、消息 ${pendingMessages} 条` : ''}`,
      capabilities: this.primary
        ? ['chat-session-mirror', 'chat-session-read', 'chat-message-mirror', 'chat-message-read', 'chat-primary-shadow']
        : ['chat-session-mirror', 'chat-session-read', 'chat-message-mirror', 'chat-message-read'],
      metrics: {
        written: this.written,
        pending,
        pendingMessages,
        failed: this.failedFlushes,
        ...(this.primary ? { primaryWritten: this.primaryWritten } : {}),
      },
    }
  }

  async close(): Promise<void> {
    // 先给最后一轮同步机会，再停止定时器；PG 已断开时保留 outbox 等下次启动续传。
    try {
      await this.flush()
    } catch {
      // 关闭阶段不把镜像失败升级成主流程错误。
    }
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
