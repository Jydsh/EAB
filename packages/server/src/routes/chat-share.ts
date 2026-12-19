/**
 * 会话分享的路由：签发 / 撤销（要登录）+ 公开落地页（不要登录）。
 *
 * 公开页只认 token，不看 cookie、不认公司；token 失效、会话被删、链接过期都回同一页。
 */
import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC, scopeAllows } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { activeShareOf, clampShareDays, ensureShare, listActiveShares, recordShareView, revokeShares, shareViewOf, SHARE_MAX_DAYS } from '../chat/chat-share.js'
import { shareDeadPageHtml, sharePageHtml } from '../chat/chat-share-page.js'

export function registerChatShareRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 签发：已经有有效链接就把同一枚 token 还回去，避免每点一次都换链接。 */
  app.post<{ Params: { id: string }; Body: { days?: number } }>(
    '/api/chat/sessions/:id/share',
    async (req, reply) => {
      reply.header('cache-control', 'no-store')
      const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
      if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
        throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
      }
      const session = deps.db
        .prepare(
          `SELECT id, title FROM chat_sessions
            WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL`,
        )
        .get(req.params.id, actor.subject.companyId, actor.person.id) as { id: string; title: string | null } | undefined
      if (!session) throw new EabError(EC.NOT_FOUND, '会话不存在或已删除')

      const days = clampShareDays(req.body?.days)
      const share = ensureShare(deps.db, {
        sessionId: session.id,
        companyId: actor.subject.companyId,
        userId: actor.person.id,
        title: session.title,
        days,
      })
      appendAudit(deps.db, {
        companyId: actor.subject.companyId,
        actorUserId: actor.person.id,
        action: 'chat.session.share',
        resourceType: 'chat_session',
        resourceId: session.id,
        result: 'success',
        ip: req.ip,
        channel: 'web',
      })
      return ok({
        token: share.token,
        path: `/s/${share.token}`,
        expiresAt: share.expires_at ? new Date(Number(share.expires_at)).toISOString() : null,
        maxDays: SHARE_MAX_DAYS,
      })
    },
  )

  /** 终止：这条会话现有的链接全部作废，再点分享会拿到新 token。 */
  app.delete<{ Params: { id: string } }>('/api/chat/sessions/:id/share', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
    }
    const revoked = revokeShares(deps.db, req.params.id, actor.person.id)
    appendAudit(deps.db, {
      companyId: actor.subject.companyId,
      actorUserId: actor.person.id,
      action: 'chat.session.share.revoke',
      resourceType: 'chat_session',
      resourceId: req.params.id,
      result: 'success',
      ip: req.ip,
      channel: 'web',
    })
    return ok({ revoked })
  })

  /** 当前有没有链接（手机端打开分享浮层时用来决定按钮写「复制链接」还是「停止分享」）。 */
  app.get<{ Params: { id: string } }>('/api/chat/sessions/:id/share', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
    }
    const share = activeShareOf(deps.db, req.params.id, actor.person.id)
    if (!share) return ok({ shared: false })
    return ok({
      shared: true,
      token: share.token,
      path: `/s/${share.token}`,
      expiresAt: share.expires_at ? new Date(Number(share.expires_at)).toISOString() : null,
    })
  })

  /** 「分享记录」：我名下还在生效的链接，按签发时间倒序。 */
  app.get('/api/chat/shares', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
    }
    const rows = listActiveShares(deps.db, actor.person.id)
    return ok({
      shares: rows.map((row) => ({
        sessionId: row.session_id,
        token: row.token,
        path: `/s/${row.token}`,
        title: row.title || '未命名对话',
        createdAt: new Date(Number(row.created_at)).toISOString(),
        expiresAt: row.expires_at ? new Date(Number(row.expires_at)).toISOString() : null,
        views: Number(row.views || 0),
        lastViewedAt: row.last_viewed_at ? new Date(Number(row.last_viewed_at)).toISOString() : null,
      })),
    })
  })

  /** 公开落地页：不登录也能开。 */
  app.get<{ Params: { token: string } }>('/s/:token', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-robots-tag', 'noindex, nofollow')
    reply.type('text/html; charset=utf-8')
    const found = shareViewOf(deps.db, String(req.params.token || ''))
    if (found.status === 'missing') return reply.code(404).send(shareDeadPageHtml('missing'))
    if (found.status === 'expired') return reply.code(410).send(shareDeadPageHtml('expired'))
    const { share, session, messages } = found.view
    recordShareView(deps.db, String(req.params.token || ''))
    return reply.send(
      sharePageHtml({
        title: session.title || share.title || '未命名对话',
        createdAt: session.created_at,
        expiresAt: share.expires_at ? Number(share.expires_at) : null,
        messages,
      }),
    )
  })
}