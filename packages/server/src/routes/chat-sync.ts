import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { resolveActor } from '../session.js'
import { ok, requireScope } from '../http.js'
import { readChatSync } from '../chat-sync-log.js'

/**
 * 增量同步：手机端记住上次要到的 seq，隔一段时间问一次"这之后变了什么"。
 * 什么都没变就是一条几百字节的空回包 —— 列表和正文都不用拉，这是这套东西的全部意义。
 *
 * 只读本机 SQLite（日志由触发器写在这里）。切到 Postgres 读源时日志并不在本地，
 * 这里就让客户端整份重来（reset），宁可多拉一次也不给一份"看起来没变"的假结论。
 */
export function registerChatSyncRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/chat/sync', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const query = (req.query || {}) as Record<string, unknown>
    const raw = query.since

    if (deps.backends?.chatRead) {
      return ok({ cursor: 0, reset: true, hasMore: false, sessions: [], messages: [] })
    }

    // since 不传 = 只要基线；传了就必须是个非负整数，别把脏参数当 0 用（那会回一屏"全都变了"）
    let since: number | null = null
    if (raw != null && String(raw) !== '') {
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0) throw new EabError(EC.VALIDATION, 'since 必须是非负整数')
      since = Math.floor(n)
    }

    try {
      const result = readChatSync(deps.db, {
        companyId: actor.subject.companyId,
        userId: actor.person.id,
        since,
        limit: Number(query.limit) || undefined,
      })
      return ok(result)
    } catch (err) {
      if (err instanceof EabError) throw err
      throw new EabError(EC.INTERNAL, `读取增量失败：${(err as Error).message}`)
    }
  })
}