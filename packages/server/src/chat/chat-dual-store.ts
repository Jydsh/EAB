/**
 * PostgreSQL 主写模式下的双写仓储（P4c-2c）。
 *
 * SQLite 仍是同步事务和回退副本，PG 是读主源。异步写点先写 SQLite，再尝试写 PG；
 * 同时把完整快照入 `chat_write_intents`，由 flusher 幂等追平。这样即使 PG 当场失败，
 * 请求也不会把 SQLite 写坏，后续仍会补上。
 */
import { EC, EabError } from '@eab/domain'
import type { Db } from '@eab/storage'
import type {
  ChatMessagePageQuery,
  ChatMessagePatch,
  ChatMessageRecord,
  ChatSessionListQuery,
  ChatSessionListRow,
  ChatSessionPatch,
  ChatSessionRecord,
  ChatStore,
} from './chat-store.js'
import { enqueueChatWriteIntent, type ChatWriteIntent } from './chat-tx-outbox.js'
import type { SqliteChatStore } from '../backends/sqlite-chat-store.js'
import type { PostgresChatStore } from '../backends/postgres-chat-store.js'

export interface DualChatStoreOptions {
  /** 入队后唤醒 flusher；不传则等下一次轮询。 */
  readonly wake?: () => void
  readonly onError?: (error: Error, intent: ChatWriteIntent) => void
  /**
   * 严格模式：PG 主写失败时向调用方抛错，不把“只写进 SQLite”当成成功。
   * 写前先探测 PG，探测失败时连 SQLite 都不落。
   */
  readonly strict?: boolean
  /** 写前探测；严格模式未提供时不探测，只靠实际写结果。 */
  readonly probe?: () => Promise<void>
  /** 探测结果复用窗口，避免每次消息写入都多打一次 PG。 */
  readonly probeTtlMs?: number
  /** 主库写入健康度；供控制台状态展示。 */
  readonly health?: ChatPrimaryHealth
}

export interface ChatPrimarySnapshot {
  readonly healthy: boolean
  readonly lastSuccessAt?: number
  readonly lastFailureAt?: number
  readonly lastError?: string
}

/** 记录 PG 主写最近一次成功/失败，只用于状态展示，不参与重试决策。 */
export class ChatPrimaryHealth {
  private healthy = true
  private lastSuccessAt?: number
  private lastFailureAt?: number
  private lastError?: string

  markSuccess(now = Date.now()): void {
    this.healthy = true
    this.lastSuccessAt = now
  }

  markFailure(error: unknown, now = Date.now()): void {
    this.healthy = false
    this.lastFailureAt = now
    this.lastError = (error instanceof Error ? error.message : String(error)).slice(0, 300)
  }

  snapshot(): ChatPrimarySnapshot {
    return {
      healthy: this.healthy,
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastError: this.lastError,
    }
  }
}

export class DualChatStore implements ChatStore {
  readonly id = 'postgres' as const
  private probeAt = 0
  private probeOk = false

  constructor(
    private readonly db: Db,
    private readonly sqlite: SqliteChatStore,
    private readonly postgres: PostgresChatStore,
    private readonly options: DualChatStoreOptions = {},
  ) {}

  private enqueue(intent: ChatWriteIntent, companyId?: string | null): void {
    enqueueChatWriteIntent(this.db, intent, companyId)
    this.options.wake?.()
  }

  private report(error: unknown, intent: ChatWriteIntent): void {
    const value = error instanceof Error ? error : new Error(String(error))
    this.options.onError?.(value, intent)
  }

  /** 严格模式下，写 SQLite 之前确认 PG 可达；失败就不落本地副本。 */
  private async ensurePrimary(): Promise<void> {
    if (!this.options.strict) return
    const probe = this.options.probe
    if (!probe) return
    const ttl = this.options.probeTtlMs ?? 1_000
    const now = Date.now()
    if (this.probeOk && now - this.probeAt < ttl) return
    try {
      await probe()
      this.probeAt = now
      this.probeOk = true
      this.options.health?.markSuccess(now)
    } catch (error) {
      this.probeAt = now
      this.probeOk = false
      this.options.health?.markFailure(error, now)
      throw new EabError(EC.UPSTREAM, '会话主库 PostgreSQL 不可用，请稍后重试', {
        hint: '检查 PostgreSQL 连接后重试；本次写入未落 SQLite',
        cause: error,
      })
    }
  }

  /**
   * 入口预检：在路由开始写本地事务前确认 PG 可达。
   * 与 `ensurePrimary` 共用探测缓存，后续真实写入不会重复探测。
   */
  async assertPrimary(): Promise<void> {
    await this.ensurePrimary()
  }

  /** 实际 PG 写失败：留好 intent，再按模式决定是否让请求失败。 */
  private primaryFailed(error: unknown, intent: ChatWriteIntent): void {
    const value = error instanceof Error ? error : new Error(String(error))
    this.probeOk = false
    this.probeAt = Date.now()
    this.options.health?.markFailure(value)
    this.report(value, intent)
    if (this.options.strict) {
      throw new EabError(EC.UPSTREAM, '会话主库 PostgreSQL 写入失败，请稍后重试', {
        hint: 'SQLite 已保留本地副本和待追平记录；PostgreSQL 恢复后会继续追平',
        cause: value,
      })
    }
  }

  private primarySucceeded(): void {
    this.probeOk = true
    this.probeAt = Date.now()
    this.options.health?.markSuccess()
  }

  private sessionSnapshot(id: string): ChatSessionRecord | null {
    return this.sqlite.txGetSession(id)
  }

  async listSessions(query: ChatSessionListQuery): Promise<ChatSessionListRow[]> {
    return this.sqlite.listSessions(query)
  }

  async upsertSession(record: ChatSessionRecord): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.upsertSession(record)
    const intent: ChatWriteIntent = { kind: 'upsertSession', record }
    this.enqueue(intent, record.companyId)
    try {
      await this.postgres.upsertSession(record)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, intent)
    }
  }

  async updateSession(id: string, patch: ChatSessionPatch): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.updateSession(id, patch)
    const snapshot = this.sessionSnapshot(id)
    if (!snapshot) return
    const intent: ChatWriteIntent = { kind: 'upsertSession', record: snapshot }
    this.enqueue(intent, snapshot.companyId)
    try {
      // 用完整快照 upsert，而不是 patch：PG 里可能还没有这条会话，
      // 只发 UPDATE 会静默丢变更。
      await this.postgres.upsertSession(snapshot)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, intent)
    }
  }

  async softDeleteSession(id: string, deletedAt: number, updatedAt: number): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.softDeleteSession(id, deletedAt, updatedAt)
    const snapshot = this.sessionSnapshot(id)
    const intent: ChatWriteIntent = snapshot
      ? { kind: 'upsertSession', record: snapshot }
      : { kind: 'deleteSessions', ids: [id] }
    if (snapshot) this.enqueue(intent, snapshot.companyId)
    else this.enqueue(intent)
    try {
      await this.postgres.softDeleteSession(id, deletedAt, updatedAt)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, intent)
    }
  }

  async hardDeleteSession(id: string): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.hardDeleteSession(id)
    const intent: ChatWriteIntent = { kind: 'deleteSessions', ids: [id] }
    this.enqueue(intent)
    try {
      await this.postgres.hardDeleteSession(id)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, intent)
    }
  }

  async getSession(id: string, companyId?: string): Promise<ChatSessionRecord | null> {
    return this.sqlite.getSession(id, companyId)
  }

  async createMessage(record: ChatMessageRecord): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.createMessage(record)
    await this.enqueueMessageAndSession(record)
  }

  async upsertMessage(record: ChatMessageRecord): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.upsertMessage(record)
    await this.enqueueMessageAndSession(record)
  }

  private async enqueueMessageAndSession(record: ChatMessageRecord): Promise<void> {
    const session = this.sessionSnapshot(record.sessionId)
    const sessionIntent: ChatWriteIntent | undefined = session
      ? { kind: 'upsertSession', record: session }
      : undefined
    const messageIntent: ChatWriteIntent = { kind: 'upsertMessage', record }
    if (sessionIntent) this.enqueue(sessionIntent, session?.companyId)
    this.enqueue(messageIntent, record.companyId)
    try {
      if (session) await this.postgres.upsertSession(session)
      await this.postgres.upsertMessage(record)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, messageIntent)
    }
  }

  async updateMessage(id: string, sessionId: string, patch: ChatMessagePatch): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.updateMessage(id, sessionId, patch)
    const record = this.sqlite.txGetMessage(id)
    if (!record) return
    const intent: ChatWriteIntent = { kind: 'upsertMessage', record }
    this.enqueue(intent, record.companyId)
    try {
      await this.postgres.updateMessage(id, sessionId, patch)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, intent)
    }
  }

  async deleteMessage(id: string, sessionId?: string): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.deleteMessage(id, sessionId)
    const intent: ChatWriteIntent = { kind: 'deleteMessage', id, sessionId }
    this.enqueue(intent)
    try {
      await this.postgres.deleteMessage(id, sessionId)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, intent)
    }
  }

  async deleteMessagesBySession(sessionId: string): Promise<void> {
    await this.ensurePrimary()
    await this.sqlite.deleteMessagesBySession(sessionId)
    const intent: ChatWriteIntent = { kind: 'deleteMessagesBySession', sessionId }
    this.enqueue(intent)
    try {
      await this.postgres.deleteMessagesBySession(sessionId)
      this.primarySucceeded()
    } catch (error) {
      this.primaryFailed(error, intent)
    }
  }

  async getMessage(id: string, companyId?: string): Promise<ChatMessageRecord | null> {
    return this.sqlite.getMessage(id, companyId)
  }

  async countMessages(sessionId: string): Promise<number> {
    return this.sqlite.countMessages(sessionId)
  }

  async listMessagesPage(query: ChatMessagePageQuery): Promise<ChatMessageRecord[]> {
    return this.sqlite.listMessagesPage(query)
  }
}
