/**
 * 会话与消息仓储契约。
 *
 * P4b-1 只建立统一边界与 PostgreSQL 正式表，默认仍由 SQLite 承载真实写路径；
 * P4b-2 再把散落在网页、渠道机器人、定时任务中的 SQL 收口到这里。
 */
export interface ChatSessionRecord {
  readonly id: string
  readonly companyId: string
  readonly userId: string
  readonly title: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly lastMessageAt?: number | null
  readonly deletedAt?: number | null
  readonly source?: string | null
  readonly externalId?: string | null
  readonly spaceKind?: string | null
  readonly spaceId?: string | null
  readonly openConversationId?: string | null
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly lastReadAt?: number | null
  readonly lastAssistantAt?: number | null
  readonly referencesJson?: string | null
  readonly projectMode?: string | null
  readonly terminalApprovalMode?: string | null
  readonly activeTaskId?: string | null
  readonly pinnedAt?: number | null
  readonly archivedAt?: number | null
  readonly environment?: string | null
  readonly deviceId?: string | null
}

export interface ChatSessionPatch {
  readonly title?: string
  readonly updatedAt?: number
  readonly lastMessageAt?: number | null
  readonly deletedAt?: number | null
  readonly source?: string | null
  readonly externalId?: string | null
  readonly spaceKind?: string | null
  readonly spaceId?: string | null
  readonly openConversationId?: string | null
  readonly modelId?: string | null
  readonly reasoningEffort?: string | null
  readonly lastReadAt?: number | null
  readonly lastAssistantAt?: number | null
  readonly referencesJson?: string | null
  readonly projectMode?: string | null
  readonly terminalApprovalMode?: string | null
  readonly activeTaskId?: string | null
  readonly pinnedAt?: number | null
  readonly archivedAt?: number | null
  readonly environment?: string | null
  readonly deviceId?: string | null
}

export interface ChatMessageRecord {
  readonly id: string
  readonly companyId: string
  readonly sessionId: string
  readonly userId: string
  readonly role: string
  readonly text: string
  readonly modelId?: string | null
  readonly modelName?: string | null
  readonly metaJson?: string | null
  readonly createdAt: number
}

export interface ChatMessagePatch {
  readonly text?: string
  readonly modelId?: string | null
  readonly modelName?: string | null
  readonly metaJson?: string | null
}

export interface ChatMessagePageQuery {
  readonly companyId: string
  readonly sessionId: string
  readonly limit: number
  readonly before?: { readonly id: string; readonly createdAt: number }
}

/** 左侧会话列表的一行；字段用表列名，保持与现有接口响应一致。 */
export interface ChatSessionListRow {
  readonly id: string
  readonly title: string
  readonly source: string | null
  readonly space_kind: string | null
  readonly space_id: string | null
  readonly project_mode: string | null
  readonly environment: string | null
  readonly device_id: string | null
  readonly desktop_mode?: string | null
  readonly created_at: number | string
  readonly updated_at: number | string
  readonly last_message_at: number | string | null
  readonly last_read_at: number | string | null
  readonly pinned_at: number | string | null
  readonly archived_at: number | string | null
  readonly unread: boolean | number
}

export interface ChatSessionListQuery {
  readonly companyId: string
  readonly userId: string
  readonly limit: number
}

export interface ChatStore {
  readonly id: 'sqlite' | 'postgres'
  /** 只返回至少有一条用户消息、未删除的会话；空预创建会话不进入历史列表。 */
  listSessions(query: ChatSessionListQuery): Promise<ChatSessionListRow[]>
  upsertSession(record: ChatSessionRecord): Promise<void>
  updateSession(id: string, patch: ChatSessionPatch): Promise<void>
  softDeleteSession(id: string, deletedAt: number, updatedAt: number): Promise<void>
  hardDeleteSession(id: string): Promise<void>
  getSession(id: string, companyId?: string): Promise<ChatSessionRecord | null>
  createMessage(record: ChatMessageRecord): Promise<void>
  /** 幂等写入消息；追平队列重放时使用。 */
  upsertMessage(record: ChatMessageRecord): Promise<void>
  updateMessage(id: string, sessionId: string, patch: ChatMessagePatch): Promise<void>
  deleteMessage(id: string, sessionId?: string): Promise<void>
  deleteMessagesBySession(sessionId: string): Promise<void>
  getMessage(id: string, companyId?: string): Promise<ChatMessageRecord | null>
  countMessages(sessionId: string): Promise<number>
  listMessagesPage(query: ChatMessagePageQuery): Promise<ChatMessageRecord[]>
}

export const SESSION_PATCH_COLUMNS = {
  title: 'title',
  updatedAt: 'updated_at',
  lastMessageAt: 'last_message_at',
  deletedAt: 'deleted_at',
  source: 'source',
  externalId: 'external_id',
  spaceKind: 'space_kind',
  spaceId: 'space_id',
  openConversationId: 'open_conversation_id',
  modelId: 'model_id',
  reasoningEffort: 'reasoning_effort',
  lastReadAt: 'last_read_at',
  lastAssistantAt: 'last_assistant_at',
  referencesJson: 'references_json',
  projectMode: 'project_mode',
  terminalApprovalMode: 'terminal_approval_mode',
  activeTaskId: 'active_task_id',
  pinnedAt: 'pinned_at',
  archivedAt: 'archived_at',
  environment: 'environment',
  deviceId: 'device_id',
} as const satisfies Record<keyof ChatSessionPatch, string>

export const MESSAGE_PATCH_COLUMNS = {
  text: 'text',
  modelId: 'model_id',
  modelName: 'model_name',
  metaJson: 'meta_json',
} as const satisfies Record<keyof ChatMessagePatch, string>

export function sessionDefaults(record: ChatSessionRecord): Readonly<Record<string, unknown>> {
  return {
    source: record.source ?? 'web',
    spaceKind: record.spaceKind ?? 'cloud',
    projectMode: record.projectMode ?? 'chat',
    terminalApprovalMode: record.terminalApprovalMode ?? 'smart',
    referencesJson: record.referencesJson ?? '[]',
    environment: record.environment ?? 'none',
  }
}

export function sessionValues(record: ChatSessionRecord): unknown[] {
  const defaults = sessionDefaults(record)
  return [
    record.id,
    record.companyId,
    record.userId,
    record.title,
    record.createdAt,
    record.updatedAt,
    record.lastMessageAt ?? null,
    record.deletedAt ?? null,
    defaults.source,
    record.externalId ?? null,
    defaults.spaceKind,
    record.spaceId ?? null,
    record.openConversationId ?? null,
    record.modelId ?? null,
    record.reasoningEffort ?? null,
    record.lastReadAt ?? null,
    record.lastAssistantAt ?? null,
    defaults.referencesJson,
    defaults.projectMode,
    defaults.terminalApprovalMode,
    record.activeTaskId ?? null,
    record.pinnedAt ?? null,
    record.archivedAt ?? null,
    defaults.environment,
    record.deviceId ?? null,
  ]
}

export function messageValues(record: ChatMessageRecord): unknown[] {
  return [
    record.id,
    record.companyId,
    record.sessionId,
    record.userId,
    record.role,
    record.text,
    record.modelId ?? null,
    record.modelName ?? null,
    record.metaJson ?? null,
    record.createdAt,
  ]
}

export function patchEntries<T extends object>(
  patch: T,
  columns: Record<keyof T, string>,
): Array<{ readonly column: string; readonly value: unknown }> {
  const entries: Array<{ readonly column: string; readonly value: unknown }> = []
  for (const key of Object.keys(patch) as Array<keyof T>) {
    const value = patch[key]
    if (value === undefined) continue
    entries.push({ column: columns[key], value })
  }
  return entries
}
