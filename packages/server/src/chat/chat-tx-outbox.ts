/**
 * 事务内会话写 outbox（P4c-2a）。
 *
 * `SqliteChatStore.tx*` 继续在业务事务里写 SQLite；本类在同一个事务里追加
 * `chat_write_intents`，事务提交后由 flusher 幂等追平 PostgreSQL 正式表。
 * 事务回滚时业务行和 intent 一起消失。
 */
import type { Db } from '@eab/storage'
import type { ChatMessagePatch, ChatMessageRecord, ChatSessionPatch, ChatSessionRecord } from './chat-store.js'
import type { ChatTxSessionScope, ChatTxStore } from './chat-tx-store.js'
import { SqliteChatStore } from '../backends/sqlite-chat-store.js'

export type ChatWriteIntent =
  | { readonly kind: 'upsertSession'; readonly record: ChatSessionRecord }
  | { readonly kind: 'upsertMessage'; readonly record: ChatMessageRecord }
  | { readonly kind: 'deleteMessage'; readonly id: string; readonly sessionId?: string | null }
  | { readonly kind: 'deleteMessagesBySession'; readonly sessionId: string }
  | { readonly kind: 'deleteSessions'; readonly ids: string[] }

export function enqueueChatWriteIntent(
  db: Db,
  intent: ChatWriteIntent,
  companyId?: string | null,
  now = Date.now(),
): void {
  db.prepare(
    `INSERT INTO chat_write_intents (company_id, kind, payload_json, created_at, next_attempt_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(companyId ?? null, intent.kind, JSON.stringify(intent), now, now)
}

export class ChatTxOutbox implements ChatTxStore {
  private readonly inner: SqliteChatStore

  constructor(
    private readonly db: Db,
    inner?: SqliteChatStore,
  ) {
    this.inner = inner ?? new SqliteChatStore(db)
  }

  private enqueue(intent: ChatWriteIntent, companyId?: string | null): void {
    enqueueChatWriteIntent(this.db, intent, companyId)
  }

  private enqueueSession(sessionId: string): void {
    const record = this.inner.txGetSession(sessionId)
    if (record) this.enqueue({ kind: 'upsertSession', record }, record.companyId)
  }

  txUpdateSession(id: string, patch: ChatSessionPatch, scope?: ChatTxSessionScope): number {
    const changed = this.inner.txUpdateSession(id, patch, scope)
    if (changed > 0) this.enqueueSession(id)
    return changed
  }

  txCreateMessage(record: ChatMessageRecord): void {
    this.inner.txCreateMessage(record)
    this.enqueueSession(record.sessionId)
    this.enqueue({ kind: 'upsertMessage', record }, record.companyId)
  }

  txUpdateMessage(id: string, sessionId: string | null, patch: ChatMessagePatch): number {
    const changed = this.inner.txUpdateMessage(id, sessionId, patch)
    if (changed > 0) {
      const record = this.inner.txGetMessage(id)
      if (record) this.enqueue({ kind: 'upsertMessage', record }, record.companyId)
    }
    return changed
  }

  txDeleteMessagesBySession(sessionId: string): number {
    const changed = this.inner.txDeleteMessagesBySession(sessionId)
    if (changed > 0) this.enqueue({ kind: 'deleteMessagesBySession', sessionId })
    return changed
  }

  txSoftDeleteSessionsBySpace(
    companyId: string,
    userId: string,
    spaceKind: string,
    spaceId: string,
    deletedAt: number,
    updatedAt: number,
  ): number {
    const ids = this.inner.txListSessionIdsBySpace(companyId, userId, spaceKind, spaceId, true)
    const changed = this.inner.txSoftDeleteSessionsBySpace(
      companyId,
      userId,
      spaceKind,
      spaceId,
      deletedAt,
      updatedAt,
    )
    for (const id of ids) this.enqueueSession(id)
    return changed
  }

  txSetActiveTask(
    sessionId: string,
    companyId: string,
    userId: string,
    taskId: string | null,
    updatedAt: number,
    requireActive = true,
  ): number {
    const changed = this.inner.txSetActiveTask(
      sessionId,
      companyId,
      userId,
      taskId,
      updatedAt,
      requireActive,
    )
    if (changed > 0) this.enqueueSession(sessionId)
    return changed
  }

  txDeleteSessionsAndMessagesBefore(cutoffMs: number): { messages: number; sessions: number } {
    const ids = this.inner.txListSessionIdsBefore(cutoffMs)
    const result = this.inner.txDeleteSessionsAndMessagesBefore(cutoffMs)
    if (ids.length > 0) this.enqueue({ kind: 'deleteSessions', ids })
    return result
  }

  txGetSession(id: string): ChatSessionRecord | null {
    return this.inner.txGetSession(id)
  }

  txGetMessage(id: string): ChatMessageRecord | null {
    return this.inner.txGetMessage(id)
  }

  txListSessionIdsBySpace(
    companyId: string,
    userId: string,
    spaceKind: string,
    spaceId: string,
    activeOnly?: boolean,
  ): string[] {
    return this.inner.txListSessionIdsBySpace(companyId, userId, spaceKind, spaceId, activeOnly)
  }

  txListSessionIdsBefore(cutoffMs: number): string[] {
    return this.inner.txListSessionIdsBefore(cutoffMs)
  }
}
