/**
 * SQLite 同步事务内的会话仓储适配层（P4c-1/P4c-2）。
 *
 * 这些方法只能在调用方已持有 `BEGIN IMMEDIATE` 时调用：
 * - 不自己开事务；
 * - 不返回 Promise；
 * - 不跨库，只解决 SQL 入口与快照读取。
 *
 * `SqliteChatStore` 直接实现；`ChatTxOutbox` 包装它，在同一个事务内追加
 * PostgreSQL 追平 intent。
 */
import type {
  ChatMessagePatch,
  ChatMessageRecord,
  ChatSessionPatch,
  ChatSessionRecord,
} from './chat-store.js'

export interface ChatTxSessionScope {
  readonly companyId?: string
  readonly userId?: string
  readonly requireActive?: boolean
}

export interface ChatTxStore {
  txUpdateSession(id: string, patch: ChatSessionPatch, scope?: ChatTxSessionScope): number
  txCreateMessage(record: ChatMessageRecord): void
  txUpdateMessage(id: string, sessionId: string | null, patch: ChatMessagePatch): number
  txDeleteMessagesBySession(sessionId: string): number
  txSoftDeleteSessionsBySpace(
    companyId: string,
    userId: string,
    spaceKind: string,
    spaceId: string,
    deletedAt: number,
    updatedAt: number,
  ): number
  txSetActiveTask(
    sessionId: string,
    companyId: string,
    userId: string,
    taskId: string | null,
    updatedAt: number,
    requireActive?: boolean,
  ): number
  txDeleteSessionsAndMessagesBefore(cutoffMs: number): { messages: number; sessions: number }

  /** 事务内读取完整会话快照；不存在返回 null。 */
  txGetSession(id: string): ChatSessionRecord | null
  /** 事务内读取完整消息快照；不存在返回 null。 */
  txGetMessage(id: string): ChatMessageRecord | null
  /** 事务内按空间列出会话 id，供 outbox 生成删除/更新快照。 */
  txListSessionIdsBySpace(
    companyId: string,
    userId: string,
    spaceKind: string,
    spaceId: string,
    activeOnly?: boolean,
  ): string[]
  /** 事务内列出过期会话 id，删除前先取快照清单。 */
  txListSessionIdsBefore(cutoffMs: number): string[]
}
