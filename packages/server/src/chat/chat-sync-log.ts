/**
 * 手机端增量同步（M3）的读侧。
 *
 * 手机端以前每次进页面都要整份拉会话列表、进每个会话都要整份拉 30 条正文 —— 哪怕
 * 一个字都没变。这里给一条"自 seq 以来变了什么"的通道：客户端记住游标，问一次，
 * 没变就什么都不用拉。
 *
 * 日志由 `0148_chat_sync_log` 的触发器写入，覆盖所有写路径（含事务版本与原始 SQL），
 * 因此消息仍然是硬删除：删除这件事靠"日志里提到了、但快照里查不到"来表达。
 *
 * 返回的只有 id（哪几个会话、哪几个会话的正文变了）。真正的正文仍由原来那两条接口
 * 提供 —— 手机端拿到的数据形状、渲染路径、缓存写法一概不变，改的只是"要不要去要"。
 */
import type { Db } from '@eab/storage'

/** 一次问最多带回多少条日志。翻不完就再问一次（hasMore）。 */
export const SYNC_PAGE = 500
/** 每个账号最多留多少条日志：超过就从最老的开始丢，丢掉的客户端会被要求整份重来。 */
export const SYNC_KEEP = 5000

export interface ChatSyncQuery {
  readonly companyId: string
  readonly userId: string
  /** null = 只要一个当前游标（首次装、换了账号之后用来定基线） */
  readonly since: number | null
  readonly limit?: number
}

export interface ChatSyncResult {
  /** 下一次该带的 since */
  readonly cursor: number
  /** 游标太旧（日志已经被清掉一段）：客户端要整份重来一次 */
  readonly reset: boolean
  /** 这一页之后还有：带着返回的 cursor 立刻再问一次 */
  readonly hasMore: boolean
  /** 列表上有变化的会话 */
  readonly sessions: string[]
  /** 正文有变化的会话（客户端只重拉这几个的正文） */
  readonly messages: string[]
}

export type SyncLogRow = { seq: number; kind: string; session_id: string }

/** 同一页日志归并成两类 id：列表变了的会话、正文变了的会话（同一会话只回一次）。 */
export function summarisePage(page: readonly SyncLogRow[]): { sessions: string[]; messages: string[] } {
  const sessions: string[] = []
  const messages: string[] = []
  const seenSession = new Set<string>()
  const seenMessage = new Set<string>()
  for (const row of page) {
    const sid = String(row.session_id || '')
    if (!sid) continue
    if (row.kind === 'session') {
      if (seenSession.has(sid)) continue
      seenSession.add(sid)
      sessions.push(sid)
    } else {
      if (seenMessage.has(sid)) continue
      seenMessage.add(sid)
      messages.push(sid)
    }
  }
  return { sessions, messages }
}

/**
 * 断档判定。两种都要整份重来：
 * - 要的那一段已经被裁掉（编号对不上）；
 * - 游标比库里最新的还新 —— 换过库、换过日志（SQLite ↔ PG）时游标属于另一个编号空间，
 *   不能当成"已经是最新"，否则这台设备以后永远收不到变更。
 */
export function needsReset(since: number, head: number, oldest: number): boolean {
  if (since > head) return true
  return oldest > 0 && since < oldest - 1
}

/** 空结果：只有游标有意义。 */
export function emptyResult(cursor: number, reset = false): ChatSyncResult {
  return { cursor, reset, hasMore: false, sessions: [], messages: [] }
}

/**
 * 该用哪份日志。游标必须跟读源在同一个编号空间，否则客户端会拿 PG 的游标去比 SQLite 的
 * 编号：要么一直"没变化"，要么被要求整份重来。
 * - 读 PG：用 PG 日志；PG 日志没建起来（老库/建表失败）就让客户端整份重来；
 * - 读 SQLite：用 SQLite 日志 —— 只接了 Redis 之类也会走到这里，不需要白刷。
 */
export function pickSyncSource(
  chatReadId: 'sqlite' | 'postgres' | undefined,
  hasPgLog: boolean,
): 'postgres' | 'sqlite' | 'reset' {
  if (chatReadId !== 'postgres') return 'sqlite'
  return hasPgLog ? 'postgres' : 'reset'
}

function headSeq(db: Db, companyId: string, userId: string): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_sync_log WHERE company_id = ? AND user_id = ?')
    .get(companyId, userId) as { seq?: number } | undefined
  return Number(row?.seq || 0)
}

function minSeq(db: Db, companyId: string, userId: string): number {
  const row = db
    .prepare('SELECT MIN(seq) AS seq FROM chat_sync_log WHERE company_id = ? AND user_id = ?')
    .get(companyId, userId) as { seq?: number | null } | undefined
  return row?.seq == null ? 0 : Number(row.seq)
}

/** 日志只留最近 SYNC_KEEP 条：手机端离线再久也只欠一次整份刷新，不至于让库一直长 */
function trim(db: Db, companyId: string, userId: string): void {
  const row = db
    .prepare(
      `SELECT seq FROM chat_sync_log WHERE company_id = ? AND user_id = ?
        ORDER BY seq DESC LIMIT 1 OFFSET ?`,
    )
    .get(companyId, userId, SYNC_KEEP) as { seq?: number } | undefined
  if (row?.seq == null) return
  db.prepare('DELETE FROM chat_sync_log WHERE company_id = ? AND user_id = ? AND seq <= ?')
    .run(companyId, userId, Number(row.seq))
}

export function readChatSync(db: Db, query: ChatSyncQuery): ChatSyncResult {
  const { companyId, userId } = query
  const limit = Math.min(SYNC_PAGE, Math.max(1, Number(query.limit) || SYNC_PAGE))
  const head = headSeq(db, companyId, userId)

  // 没有游标：只报当前值。客户端拿它当基线，之后一律走增量
  if (query.since == null) return emptyResult(head)

  const since = Math.max(0, Math.floor(query.since))
  if (needsReset(since, head, minSeq(db, companyId, userId))) return emptyResult(head, true)

  const rows = db
    .prepare(
      `SELECT seq, kind, session_id FROM chat_sync_log
        WHERE company_id = ? AND user_id = ? AND seq > ?
        ORDER BY seq ASC LIMIT ?`,
    )
    .all(companyId, userId, since, limit + 1) as unknown as SyncLogRow[]

  // 多要一条来判断"后面还有没有"：正好装满一页时不能误报 hasMore，否则客户端会空跑一次
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows

  if (!page.length) return emptyResult(head > since ? head : since)

  const cursor = Number(page[page.length - 1].seq)
  if (hasMore) trim(db, companyId, userId)
  return { cursor, reset: false, hasMore, ...summarisePage(page) }
}