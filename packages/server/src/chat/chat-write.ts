/**
 * 业务写仓储的统一入口。
 *
 * 具体实现由运行时决定：sqlite/shadow 返回 SQLite；postgres 返回 DualChatStore
 * （SQLite 同步副本 + PG 主写 + outbox 追平）。测试未注入运行时则退回 SQLite。
 */
import type { ServerDeps } from '../deps.js'
import type { ChatStore } from './chat-store.js'
import { SqliteChatStore } from '../backends/sqlite-chat-store.js'

export function chatWriteStoreOf(deps: Pick<ServerDeps, 'db' | 'backends'>): ChatStore {
  return deps.backends?.chatWriteStore ?? new SqliteChatStore(deps.db)
}
