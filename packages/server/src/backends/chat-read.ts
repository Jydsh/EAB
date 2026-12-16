/**
 * 会话与消息只读仓储插件。
 *
 * 默认 SQLite 实现保持原查询；`EAB_CHAT_READ=postgres|auto` 时优先读 PG 正式表，
 * 正式表不可用或 outbox 未追平时回退 SQLite。P4b-3 把会话列表、会话详情、
 * 消息游标与消息分页都收口到同一读边界，避免网页主写切 PG 后读路径仍依赖 SQLite。
 */
import type { Db } from '@eab/storage'
import type {
  ChatMessagePageQuery,
  ChatMessageRecord,
  ChatSessionListRow,
  ChatSessionRecord,
} from '../chat/chat-store.js'
import { SqliteChatStore } from './sqlite-chat-store.js'
import { PostgresChatMirror } from './postgres-chat.js'
import type { PostgresChatStore } from './postgres-chat-store.js'

export type ChatReadSourceId = 'sqlite' | 'postgres'

export interface ChatSessionListQuery {
  readonly companyId: string
  readonly userId: string
  readonly limit: number
}

export interface ChatSessionListPage {
  readonly sessions: readonly ChatSessionListRow[]
  readonly source: ChatReadSourceId
  readonly fallbackReason?: string
}

export interface ChatReadResult<T> {
  readonly value: T
  readonly source: ChatReadSourceId
  readonly fallbackReason?: string
}

export interface ChatReadSource {
  readonly id: ChatReadSourceId
  list(query: ChatSessionListQuery): Promise<ChatSessionListPage>
  getSession(id: string, companyId?: string): Promise<ChatReadResult<ChatSessionRecord | null>>
  getMessage(id: string, companyId?: string): Promise<ChatReadResult<ChatMessageRecord | null>>
  listMessagesPage(query: ChatMessagePageQuery): Promise<ChatReadResult<ChatMessageRecord[]>>
  /** PG 源实现：outbox 未追平数量；SQLite 源没有这个概念。 */
  pendingCount?(): number
  /** PG 源实现：消息 outbox 未追平数量。 */
  pendingMessageCount?(): number
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 默认实现：与改造前 `/api/chat/sessions` 完全相同的 SQL、排序与可见性。 */
export class SqliteChatReadSource implements ChatReadSource {
  readonly id = 'sqlite' as const
  private readonly store: SqliteChatStore

  constructor(db: Db) {
    this.store = new SqliteChatStore(db)
  }

  async list(query: ChatSessionListQuery): Promise<ChatSessionListPage> {
    const sessions = await this.store.listSessions(query)
    return { sessions, source: this.id }
  }

  async getSession(id: string, companyId?: string): Promise<ChatReadResult<ChatSessionRecord | null>> {
    return { value: await this.store.getSession(id, companyId), source: this.id }
  }

  async getMessage(id: string, companyId?: string): Promise<ChatReadResult<ChatMessageRecord | null>> {
    return { value: await this.store.getMessage(id, companyId), source: this.id }
  }

  async listMessagesPage(query: ChatMessagePageQuery): Promise<ChatReadResult<ChatMessageRecord[]>> {
    return { value: await this.store.listMessagesPage(query), source: this.id }
  }
}

function messageOfRow(row: Record<string, unknown>): ChatMessageRecord {
  return {
    id: String(row.id ?? ''),
    companyId: String(row.company_id ?? ''),
    sessionId: String(row.session_id ?? ''),
    userId: String(row.user_id ?? ''),
    role: String(row.role ?? ''),
    text: String(row.text ?? ''),
    modelId: row.model_id == null ? null : String(row.model_id),
    modelName: row.model_name == null ? null : String(row.model_name),
    metaJson: row.meta_json == null ? null : String(row.meta_json),
    createdAt: Number(row.created_at ?? 0),
  }
}

/** PostgreSQL 实现：优先读正式表；正式表未接入时保留旧镜像列表读法。 */
export class PostgresChatReadSource implements ChatReadSource {
  readonly id = 'postgres' as const

  constructor(
    private readonly mirror: PostgresChatMirror | undefined,
    private readonly primary?: PostgresChatStore,
  ) {}

  pendingCount(): number {
    return this.mirror?.pendingCount() ?? 0
  }

  pendingMessageCount(): number {
    return this.mirror?.pendingMessageCount() ?? 0
  }

  async list(query: ChatSessionListQuery): Promise<ChatSessionListPage> {
    const sessions = this.primary
      ? await this.primary.listSessions(query)
      : ((await this.mirror?.listSessions(query)) ?? []) as unknown as ChatSessionListRow[]
    return { sessions, source: this.id }
  }

  async getSession(id: string, companyId?: string): Promise<ChatReadResult<ChatSessionRecord | null>> {
    if (!this.primary) throw new Error('PostgreSQL 会话正式表未接入')
    return { value: await this.primary.getSession(id, companyId), source: this.id }
  }

  async getMessage(id: string, companyId?: string): Promise<ChatReadResult<ChatMessageRecord | null>> {
    if (!this.primary) throw new Error('PostgreSQL 消息正式表未接入')
    return { value: await this.primary.getMessage(id, companyId), source: this.id }
  }

  async listMessagesPage(query: ChatMessagePageQuery): Promise<ChatReadResult<ChatMessageRecord[]>> {
    if (this.primary) {
      return { value: await this.primary.listMessagesPage(query), source: this.id }
    }
    if (!this.mirror) throw new Error('PostgreSQL 消息镜像未接入')
    const rows = await this.mirror.listMessagePage(query)
    return { value: rows.map(messageOfRow), source: this.id }
  }
}

/**
 * 主读源不可用/未追平时回退 SQLite：
 * - 显式 postgres 但 PG 没接上：每次请求都带原因；
 * - outbox 还有待同步：本次回退，不返回滞后的 PG 数据；
 * - PG 查询中途失败：本次回退，下一次仍会先尝试 PG。
 */
export class FallbackChatReadSource implements ChatReadSource {
  readonly id: 'sqlite' | 'postgres'

  constructor(
    private readonly primary: ChatReadSource | null,
    private readonly fallback: ChatReadSource,
    private readonly initialReason = '',
  ) {
    this.id = primary?.id ?? fallback.id
  }

  pendingCount(): number {
    return this.primary?.pendingCount?.() ?? 0
  }

  pendingMessageCount(): number {
    return this.primary?.pendingMessageCount?.() ?? 0
  }

  async list(query: ChatSessionListQuery): Promise<ChatSessionListPage> {
    if (this.primary) {
      const pending = this.primary.pendingCount?.() ?? 0
      if (pending > 0) {
        const page = await this.fallback.list(query)
        return {
          ...page,
          fallbackReason: `PostgreSQL 会话还有 ${pending} 条待同步，本次读 SQLite`,
        }
      }
      try {
        return await this.primary.list(query)
      } catch (error) {
        const page = await this.fallback.list(query)
        return {
          ...page,
          fallbackReason: `PG 会话读取失败，已回退 SQLite：${errorMessage(error)}`,
        }
      }
    }
    const page = await this.fallback.list(query)
    return this.initialReason ? { ...page, fallbackReason: this.initialReason } : page
  }

  private async readWith<T>(
    label: string,
    pendingOf: (source: ChatReadSource) => number,
    run: (source: ChatReadSource) => Promise<T>,
  ): Promise<ChatReadResult<T>> {
    if (this.primary) {
      const pending = pendingOf(this.primary)
      if (pending > 0) {
        return {
          value: await run(this.fallback),
          source: this.fallback.id,
          fallbackReason: `PostgreSQL ${label}还有 ${pending} 条待同步，本次读 SQLite`,
        }
      }
      try {
        return { value: await run(this.primary), source: this.primary.id }
      } catch (error) {
        return {
          value: await run(this.fallback),
          source: this.fallback.id,
          fallbackReason: `PG ${label}读取失败，已回退 SQLite：${errorMessage(error)}`,
        }
      }
    }
    return {
      value: await run(this.fallback),
      source: this.fallback.id,
      ...(this.initialReason ? { fallbackReason: this.initialReason } : {}),
    }
  }

  async getSession(id: string, companyId?: string): Promise<ChatReadResult<ChatSessionRecord | null>> {
    return this.readWith('会话详情', (source) => source.pendingCount?.() ?? 0, async (source) =>
      (await source.getSession(id, companyId)).value,
    )
  }

  async getMessage(id: string, companyId?: string): Promise<ChatReadResult<ChatMessageRecord | null>> {
    return this.readWith('消息', (source) => source.pendingMessageCount?.() ?? 0, async (source) =>
      (await source.getMessage(id, companyId)).value,
    )
  }

  async listMessagesPage(query: ChatMessagePageQuery): Promise<ChatReadResult<ChatMessageRecord[]>> {
    return this.readWith('消息历史', (source) => source.pendingMessageCount?.() ?? 0, async (source) =>
      (await source.listMessagesPage(query)).value,
    )
  }
}

/** 按 `EAB_CHAT_READ` 装配；默认 sqlite，PG 可选，失败/未追平回退。 */
export function createChatReader(
  db: Db,
  mode: 'sqlite' | 'postgres' | 'auto',
  mirror?: PostgresChatMirror,
  primary?: PostgresChatStore,
): ChatReadSource {
  const sqlite = new SqliteChatReadSource(db)
  if (mode === 'sqlite') return sqlite
  if (!mirror && !primary) {
    return mode === 'postgres'
      ? new FallbackChatReadSource(null, sqlite, 'PostgreSQL 读源未接入，已使用 SQLite')
      : sqlite
  }
  return new FallbackChatReadSource(new PostgresChatReadSource(mirror, primary), sqlite)
}
