/**
 * P4d-1d：SQLite FTS5 的 PostgreSQL 替代。
 *
 * SQLite 的 `chat_messages_fts` 使用 trigram tokenizer，本质是中文子串匹配。
 * PostgreSQL 默认全文解析器不切中文，直接上 `tsvector` 会把整句当成一个词，
 * 因此这里选择 `pg_trgm` + GIN：`ILIKE '%term%'` 仍可走索引，语义与 FTS5
 * trigram 最接近。
 *
 * GIN 索引由 PostgreSQL 在 INSERT/UPDATE/DELETE 时自动维护，不需要再建
 * `chat_messages_fts_ai/ad/au` 三个同步触发器。
 */
import type { PgQueryable } from './postgres.js'

export const CHAT_FTS_INDEX_SQL = [
  'CREATE EXTENSION IF NOT EXISTS pg_trgm',
  'CREATE INDEX IF NOT EXISTS idx_eab_chat_messages_text_trgm ON eab_chat_messages USING gin (text gin_trgm_ops)',
]

export interface PgChatMemorySearchOptions {
  readonly companyId: string
  readonly userId: string
  /** 当前会话；crossSession 为 false 时必填。 */
  readonly sessionId?: string | null
  readonly crossSession?: boolean
  readonly terms: readonly string[]
  readonly limit?: number
}

export interface PgChatMemoryRow {
  readonly messageId: string
  readonly sessionId: string
  readonly sessionTitle: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly createdAt: number
  readonly similarity: number
}

export interface PgChatMemoryQuery {
  readonly text: string
  readonly values: readonly unknown[]
}

/** 建 pg_trgm 扩展与中文子串 GIN 索引；可重复执行。 */
export async function ensurePostgresChatFts(pool: PgQueryable): Promise<void> {
  for (const sql of CHAT_FTS_INDEX_SQL) await pool.query(sql)
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * 生成与 SQLite 记忆检索同范围的查询：公司/用户隔离、软删会话排除、
 * 只看 user/assistant、跳过过短消息与进度消息。
 */
export function buildPgChatMemoryQuery(options: PgChatMemorySearchOptions): PgChatMemoryQuery | null {
  const terms = options.terms.map((term) => term.trim()).filter((term) => term.length >= 2).slice(0, 6)
  if (terms.length === 0) return null
  const sessionId = String(options.sessionId ?? '').trim()
  if (options.crossSession !== true && !sessionId) return null

  const values: unknown[] = []
  const param = (value: unknown): string => {
    values.push(value)
    return `$${values.length}`
  }

  const company = param(options.companyId)
  const user = param(options.userId)
  const patterns = terms.map((term) => `m.text ILIKE ${param(`%${escapeLike(term)}%`)} ESCAPE '\\'`)
  const similarities = terms.map((term) => `similarity(m.text, ${param(term)})`)
  const scope = options.crossSession !== true ? `AND m.session_id = ${param(sessionId)}` : ''
  const limit = Math.max(1, Math.min(options.limit ?? 80, 200))

  const text = `
SELECT m.id AS message_id,
       m.session_id,
       s.title AS session_title,
       m.role,
       m.text,
       m.created_at,
       GREATEST(${similarities.join(', ')}) AS similarity
  FROM eab_chat_messages m
  JOIN eab_chat_sessions s ON s.id = m.session_id
 WHERE m.company_id = ${company}
   AND m.user_id = ${user}
   AND s.company_id = ${company}
   AND s.user_id = ${user}
   AND s.deleted_at IS NULL
   AND m.role IN ('user', 'assistant')
   AND length(m.text) >= 6
   AND COALESCE(
         CASE
           WHEN m.meta_json IS NULL THEN 0
           WHEN jsonb_typeof(m.meta_json::jsonb -> 'progress') = 'number'
             THEN (m.meta_json::jsonb ->> 'progress')::numeric
           ELSE 0
         END, 0) = 0
   ${scope}
   AND (${patterns.join(' OR ')})
 ORDER BY similarity DESC, m.created_at DESC
 LIMIT ${param(limit)}`

  return { text, values }
}

/** 返回原始命中行；调用方复用现有打分、相邻上下文与字符预算逻辑。 */
export async function searchPostgresChatMemory(
  pool: PgQueryable,
  options: PgChatMemorySearchOptions,
): Promise<PgChatMemoryRow[]> {
  const query = buildPgChatMemoryQuery(options)
  if (!query) return []
  const result = await pool.query(query.text, query.values)
  return (result.rows as Array<Record<string, unknown>>).map((row) => ({
    messageId: String(row.message_id),
    sessionId: String(row.session_id),
    sessionTitle: String(row.session_title ?? ''),
    role: row.role === 'assistant' ? 'assistant' : 'user',
    text: String(row.text ?? ''),
    createdAt: Number(row.created_at),
    similarity: Number(row.similarity ?? 0),
  }))
}
