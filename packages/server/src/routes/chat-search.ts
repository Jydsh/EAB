import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC, sanitizeToolLeak } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { resolveActor } from '../auth/session.js'
import { ok, requireScope } from '../http.js'

/**
 * 会话搜索：手机端顶栏那个放大镜以前只过滤内存里的标题，翻过的正文一概搜不到。
 *
 * 这里走本机 SQLite（chat_sessions / chat_messages）：
 *  - 标题命中排前面；
 *  - 正文用 instr() 做子串匹配。没用 chat_messages_fts 是因为 trigram 分词要求
 *    查询词 ≥3 个字符，中文两字词（"巡检""合同"）在 MATCH 里查不出来，而这两字
 *    恰恰是手机上最常搜的；
 *  - 正文只收 user / assistant 且不是过程流（meta.progress）的消息，一个会话最多
 *    回一条命中，避免同一个会话刷屏。
 *
 * 切到 Postgres 读源后 chat_messages 仍在本地（outbox 源表），所以这个查询不受影响。
 */
const MAX_QUERY = 60
const MAX_LIMIT = 50
const SCAN_MESSAGES = 600

type TitleRow = { id: string; title: string; updated_at: number | null; last_message_at: number | null }
type MessageRow = { id: string; session_id: string; title: string; role: string; text: string; created_at: number }

function squeeze(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

/** 取命中点前后各一段，手机上一行放得下 */
function snippetOf(text: string, query: string, before = 22, after = 46): string {
  const flat = squeeze(text)
  if (!flat) return ''
  const at = flat.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return flat.slice(0, before + after) + (flat.length > before + after ? '…' : '')
  const start = Math.max(0, at - before)
  const end = Math.min(flat.length, at + query.length + after)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

export function registerChatSearchRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/chat/search', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const query = (req.query || {}) as Record<string, unknown>
    const q = squeeze(String(query.q || '')).slice(0, MAX_QUERY)
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(query.limit) || 20))
    if (!q) return ok({ query: '', items: [], titleHits: 0, messageHits: 0, truncated: false })

    const companyId = actor.subject.companyId
    const userId = actor.person.id

    let titleRows: TitleRow[] = []
    try {
      titleRows = deps.db
        .prepare(
          `SELECT id, title, updated_at, last_message_at
             FROM chat_sessions
            WHERE company_id = ? AND user_id = ? AND deleted_at IS NULL
              AND instr(lower(COALESCE(title, '')), lower(?)) > 0
            ORDER BY COALESCE(last_message_at, updated_at, created_at) DESC
            LIMIT ?`,
        )
        .all(companyId, userId, q, limit) as unknown as TitleRow[]
    } catch (err) {
      throw new EabError(EC.INTERNAL, `检索会话标题失败：${(err as Error).message}`)
    }

    let messageRows: MessageRow[] = []
    if (q.length >= 2) {
      try {
        messageRows = deps.db
          .prepare(
            `SELECT m.id, m.session_id, s.title, m.role, m.text, m.created_at
               FROM chat_messages m
               JOIN chat_sessions s ON s.id = m.session_id
              WHERE m.company_id = ? AND m.user_id = ?
                AND s.company_id = ? AND s.user_id = ? AND s.deleted_at IS NULL
                AND m.role IN ('user', 'assistant')
                AND length(m.text) >= 2
                AND COALESCE(json_extract(m.meta_json, '$.progress'), 0) = 0
                AND instr(lower(m.text), lower(?)) > 0
              ORDER BY m.created_at DESC
              LIMIT ?`,
          )
          .all(companyId, userId, companyId, userId, q, SCAN_MESSAGES) as unknown as MessageRow[]
      } catch {
        // 正文检索失败不该让整个搜索空掉：标题那部分还能用
        messageRows = []
      }
    }

    const seen = new Set<string>()
    const items: Array<Record<string, unknown>> = []
    for (const row of titleRows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      items.push({
        sessionId: row.id,
        title: row.title || '未命名对话',
        matchedIn: 'title',
        snippet: '',
        role: '',
        messageId: '',
        at: Number(row.last_message_at || row.updated_at || 0),
      })
    }
    for (const row of messageRows) {
      if (seen.has(row.session_id)) continue
      seen.add(row.session_id)
      items.push({
        sessionId: row.session_id,
        title: row.title || '未命名对话',
        matchedIn: 'message',
        // 摘要也可能截到工具调用协议那段脏文本，先清再截
        snippet: snippetOf(row.role === 'assistant' ? sanitizeToolLeak(row.text) : row.text, q),
        role: row.role === 'user' ? 'user' : 'assistant',
        messageId: row.id,
        at: Number(row.created_at || 0),
      })
      if (items.length >= limit) break
    }

    return ok({
      query: q,
      items: items.slice(0, limit),
      titleHits: titleRows.length,
      messageHits: messageRows.length,
      truncated: messageRows.length >= SCAN_MESSAGES,
    })
  })
}