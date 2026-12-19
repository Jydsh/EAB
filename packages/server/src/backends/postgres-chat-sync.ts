/**
 * 增量同步（M3）的 PostgreSQL 侧日志。
 *
 * SQLite 那份靠 `0148_chat_sync_log` 的触发器；PG 主写时真相在 PG 正式表里，
 * 所以这里给 PG 建一份同构的日志表 + 触发器：
 * - 触发器跟着 `eab_chat_sessions` / `eab_chat_messages` 的写入走，写路径一行不用改；
 * - 与数据在同一个事务里落，读侧拿到"变了"再去拉正文时，正文一定已经在 PG 里了；
 * - 语义与 SQLite 完全一致：只回 id、按用户裁到 SYNC_KEEP 条、断档就 reset。
 *
 * 没有 `chat_message_feedback`：PG 侧没有这张表（评价只写 SQLite）。所以 PG 日志少了
 * "评价变了"这一路触发器 —— 由路由在 PG 主读时手动补一笔（`noteMessageTouched`），
 * 否则手机端角标要等下一次整份刷新才对上。
 */
import { withPgInitLock, type PgQueryable } from './postgres.js'
import {
  SYNC_KEEP,
  SYNC_PAGE,
  emptyResult,
  needsReset,
  summarisePage,
  type ChatSyncQuery,
  type ChatSyncResult,
  type SyncLogRow,
} from '../chat/chat-sync-log.js'

const CHAT_SYNC_SEQ_DDL = `
CREATE TABLE IF NOT EXISTS eab_chat_sync_log (
  seq bigserial PRIMARY KEY,
  company_id text NOT NULL,
  user_id text NOT NULL,
  kind text NOT NULL,
  session_id text NOT NULL,
  message_id text
)`

const CHAT_SYNC_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_sync_log_user ON eab_chat_sync_log (company_id, user_id, seq)'

/**
 * 会话：凡是"列表和胶囊里看得见"的字段变了就算一次变更。
 * `last_read_at` 故意不在里面：每开一次会话都会写它，记进来等于每次开屏都要重拉列表。
 * 以后给 eab_chat_sessions 加新的可展示列，这里要一起补上。
 */
const CHAT_SYNC_TRIGGER_DDL = [
  `
CREATE OR REPLACE FUNCTION eab_chat_sync_session() RETURNS trigger AS $$
BEGIN
  INSERT INTO eab_chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (COALESCE(NEW.company_id, OLD.company_id), COALESCE(NEW.user_id, OLD.user_id),
          'session', COALESCE(NEW.id, OLD.id), NULL);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql`,
  `
CREATE OR REPLACE FUNCTION eab_chat_sync_message() RETURNS trigger AS $$
BEGIN
  INSERT INTO eab_chat_sync_log (company_id, user_id, kind, session_id, message_id)
  VALUES (COALESCE(NEW.company_id, OLD.company_id), COALESCE(NEW.user_id, OLD.user_id),
          'message', COALESCE(NEW.session_id, OLD.session_id), COALESCE(NEW.id, OLD.id));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql`,
  'DROP TRIGGER IF EXISTS trg_eab_chat_sync_sessions ON eab_chat_sessions',
  `
CREATE TRIGGER trg_eab_chat_sync_sessions
AFTER INSERT OR DELETE ON eab_chat_sessions
FOR EACH ROW EXECUTE FUNCTION eab_chat_sync_session()`,
  'DROP TRIGGER IF EXISTS trg_eab_chat_sync_sessions_update ON eab_chat_sessions',
  `
CREATE TRIGGER trg_eab_chat_sync_sessions_update
AFTER UPDATE ON eab_chat_sessions
FOR EACH ROW
WHEN (NEW.title IS DISTINCT FROM OLD.title
  OR NEW.updated_at IS DISTINCT FROM OLD.updated_at
  OR NEW.last_message_at IS DISTINCT FROM OLD.last_message_at
  OR NEW.last_assistant_at IS DISTINCT FROM OLD.last_assistant_at
  OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
  OR NEW.pinned_at IS DISTINCT FROM OLD.pinned_at
  OR NEW.archived_at IS DISTINCT FROM OLD.archived_at
  OR NEW.source IS DISTINCT FROM OLD.source
  OR NEW.external_id IS DISTINCT FROM OLD.external_id
  OR NEW.space_kind IS DISTINCT FROM OLD.space_kind
  OR NEW.space_id IS DISTINCT FROM OLD.space_id
  OR NEW.open_conversation_id IS DISTINCT FROM OLD.open_conversation_id
  OR NEW.model_id IS DISTINCT FROM OLD.model_id
  OR NEW.reasoning_effort IS DISTINCT FROM OLD.reasoning_effort
  OR NEW.references_json IS DISTINCT FROM OLD.references_json
  OR NEW.project_mode IS DISTINCT FROM OLD.project_mode
  OR NEW.terminal_approval_mode IS DISTINCT FROM OLD.terminal_approval_mode
  OR NEW.active_task_id IS DISTINCT FROM OLD.active_task_id
  OR NEW.environment IS DISTINCT FROM OLD.environment
  OR NEW.device_id IS DISTINCT FROM OLD.device_id)
EXECUTE FUNCTION eab_chat_sync_session()`,
  'DROP TRIGGER IF EXISTS trg_eab_chat_sync_messages ON eab_chat_messages',
  `
CREATE TRIGGER trg_eab_chat_sync_messages
AFTER INSERT OR UPDATE OR DELETE ON eab_chat_messages
FOR EACH ROW EXECUTE FUNCTION eab_chat_sync_message()`,
]

/** bigint 在 pg 里回来是字符串：一律过一道 Number，游标才能比大小。 */
function num(value: unknown): number {
  if (value == null) return 0
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export class PostgresChatSyncLog {
  readonly id = 'postgres' as const

  constructor(private readonly pg: PgQueryable) {}

  async init(): Promise<void> {
    await withPgInitLock(this.pg, async (queryable) => {
      await queryable.query(CHAT_SYNC_SEQ_DDL)
      await queryable.query(CHAT_SYNC_INDEX_DDL)
      for (const sql of CHAT_SYNC_TRIGGER_DDL) await queryable.query(sql)
    })
  }

  private async scalar(sql: string, values: readonly unknown[], key: string): Promise<number | null> {
    const result = await this.pg.query(sql, values)
    const row = result.rows[0] as Record<string, unknown> | undefined
    if (!row || row[key] == null) return null
    return num(row[key])
  }

  /**
   * 手动记一笔。触发器只管 `eab_chat_sessions` / `eab_chat_messages`，
   * 评价这类 SQLite 侧的表改了也得让增量通道知道，否则手机端角标要等整份刷新。
   * 编号空间与触发器一致（同一个 bigserial），客户端不需要区分是谁写的。
   */
  async append(row: {
    companyId: string
    userId: string
    sessionId: string
    messageId?: string | null
    kind?: 'session' | 'message'
  }): Promise<void> {
    if (!row.sessionId) return
    await this.pg.query(
      'INSERT INTO eab_chat_sync_log (company_id, user_id, kind, session_id, message_id) VALUES ($1, $2, $3, $4, $5)',
      [row.companyId, row.userId, row.kind || 'message', row.sessionId, row.messageId || null],
    )
  }

  /** 日志只留最近 SYNC_KEEP 条：离线再久也只欠一次整份刷新，库不会一直长。 */
  private async trim(companyId: string, userId: string): Promise<void> {
    await this.pg.query(
      `DELETE FROM eab_chat_sync_log
        WHERE company_id = $1 AND user_id = $2
          AND seq <= (SELECT seq FROM eab_chat_sync_log
                       WHERE company_id = $1 AND user_id = $2
                       ORDER BY seq DESC OFFSET $3 LIMIT 1)`,
      [companyId, userId, SYNC_KEEP],
    )
  }

  async read(query: ChatSyncQuery): Promise<ChatSyncResult> {
    const { companyId, userId } = query
    const limit = Math.min(SYNC_PAGE, Math.max(1, Number(query.limit) || SYNC_PAGE))
    const head =
      (await this.scalar(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM eab_chat_sync_log WHERE company_id = $1 AND user_id = $2',
        [companyId, userId],
        'seq',
      )) ?? 0

    if (query.since == null) return emptyResult(head)

    const since = Math.max(0, Math.floor(query.since))
    const oldest =
      (await this.scalar(
        'SELECT MIN(seq) AS seq FROM eab_chat_sync_log WHERE company_id = $1 AND user_id = $2',
        [companyId, userId],
        'seq',
      )) ?? 0
    if (needsReset(since, head, oldest)) return emptyResult(head, true)

    const result = await this.pg.query(
      `SELECT seq, kind, session_id FROM eab_chat_sync_log
        WHERE company_id = $1 AND user_id = $2 AND seq > $3
        ORDER BY seq ASC LIMIT $4`,
      [companyId, userId, since, limit + 1],
    )
    const rows = (result.rows as Record<string, unknown>[]).map((row) => ({
      seq: num(row.seq),
      kind: String(row.kind ?? ''),
      session_id: String(row.session_id ?? ''),
    })) as SyncLogRow[]

    // 多要一条判断"后面还有没有"：正好装满一页时不能误报，否则客户端会空跑一次
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    if (!page.length) return emptyResult(head > since ? head : since)

    const cursor = page[page.length - 1].seq
    if (hasMore) await this.trim(companyId, userId)
    return { cursor, reset: false, hasMore, ...summarisePage(page) }
  }
}