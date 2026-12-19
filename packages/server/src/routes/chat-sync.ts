import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { resolveActor } from '../auth/session.js'
import { ok, requireScope } from '../http.js'
import { pickSyncSource, readChatSync } from '../chat/chat-sync-log.js'

/**
 * 增量同步：手机端记住上次要到的 seq，隔一段时间问一次"这之后变了什么"。
 * 什么都没变就是一条几百字节的空回包 —— 列表和正文都不用拉，这是这套东西的全部意义。
 *
 * 游标必须跟读源同一个编号空间：正文从 PG 读、游标却来自 SQLite 日志，客户端会拿到
 * "变了"的 id 去拉一份还没追平的正文，或者反过来永远收不到变更。所以按 `chatRead` 选日志源：
 * - 读 PG 正式表 → PG 日志（与正文同一个事务写入，天然对齐）；
 * - 读 SQLite → SQLite 日志（触发器写在本地库里）；
 * - 读 PG 但 PG 日志没建起来 → 让客户端整份重来，宁可多拉一次也不给假结论。
 */
export function registerChatSyncRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/chat/sync', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const query = (req.query || {}) as Record<string, unknown>
    const raw = query.since

    // since 不传 = 只要基线；传了就必须是个非负整数，别把脏参数当 0 用（那会回一屏"全都变了"）
    let since: number | null = null
    if (raw != null && String(raw) !== '') {
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) throw new EabError(EC.VALIDATION, 'since 必须是非负整数')
      since = Math.floor(n)
    }

    const request = {
      companyId: actor.subject.companyId,
      userId: actor.person.id,
      since,
      limit: Number(query.limit) || undefined,
    }
    const backends = deps.backends
    const pgSync = backends?.chatSync
    const source = pickSyncSource(backends?.chatRead?.id, Boolean(pgSync))

    try {
      if (source === 'postgres' && pgSync) return ok(await pgSync.read(request))
      if (source === 'reset') return ok({ cursor: 0, reset: true, hasMore: false, sessions: [], messages: [] })
      return ok(readChatSync(deps.db, request))
    } catch (err) {
      if (err instanceof EabError) throw err
      throw new EabError(EC.INTERNAL, `读取增量失败：${(err as Error).message}`)
    }
  })
}