/**
 * 草稿上行路由：读写「我这一格」的草稿，跨端同步用。
 *
 * 路径里的 `:id` 也接受字面量 `new`——新对话还没 id，但草稿照样要能跨端存。
 * 只认自己名下的会话：拿别人的会话 id 来写草稿一律 404，不给出「存在但你没权限」的区别。
 */
import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC, scopeAllows } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { clearDraft, draftOf, listDrafts, NEW_CHAT_KEY, saveDraft } from '../chat/chat-draft.js'

function keyOf(raw: unknown): string {
  const id = String(raw ?? '').trim()
  if (!id || id === 'new') return NEW_CHAT_KEY
  return id
}

export function registerChatDraftRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 一次性把我名下所有草稿带回去：手机端冷启动补一次水就够，不必逐会话问 */
  app.get('/api/chat/drafts', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
    }
    return ok({
      drafts: listDrafts(deps.db, actor.person.id).map((row) => ({
        sessionId: row.session_id || 'new',
        text: row.text,
        updatedAt: new Date(Number(row.updated_at)).toISOString(),
      })),
    })
  })

  app.get<{ Params: { id: string } }>('/api/chat/sessions/:id/draft', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
    }
    const key = keyOf(req.params.id)
    const row = draftOf(deps.db, actor.person.id, key)
    if (!row) return ok({ sessionId: key || 'new', text: '', updatedAt: null })
    return ok({
      sessionId: key || 'new',
      text: row.text,
      updatedAt: new Date(Number(row.updated_at)).toISOString(),
    })
  })

  app.put<{ Params: { id: string }; Body: { text?: unknown } }>(
    '/api/chat/sessions/:id/draft',
    async (req, reply) => {
      reply.header('cache-control', 'no-store')
      const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
      if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
        throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
      }
      const key = keyOf(req.params.id)
      if (key) {
        const session = deps.db
          .prepare('SELECT id FROM chat_sessions WHERE id = ? AND company_id = ? AND user_id = ? AND deleted_at IS NULL')
          .get(key, actor.subject.companyId, actor.person.id)
        if (!session) throw new EabError(EC.NOT_FOUND, '会话不存在或已删除')
      }
      const saved = saveDraft(deps.db, {
        companyId: actor.subject.companyId,
        userId: actor.person.id,
        sessionKey: key,
        text: String((req.body as { text?: unknown })?.text ?? ''),
      })
      return ok({
        sessionId: key || 'new',
        text: saved?.text || '',
        updatedAt: saved ? new Date(saved.updated_at).toISOString() : null,
      })
    },
  )

  app.delete<{ Params: { id: string } }>('/api/chat/sessions/:id/draft', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.CHAT_USE)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
    }
    const cleared = clearDraft(deps.db, actor.person.id, keyOf(req.params.id))
    return ok({ cleared })
  })
}