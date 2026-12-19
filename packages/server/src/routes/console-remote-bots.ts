/**
 * 控制台远程 Bot / 专家登记接口。
 *
 * 准入与其它控制台数据接口一致：`x-eab-console: 1` + 控制台会话，按当前公司隔离。
 * 写入审计时不记录密钥、Authorization 头或完整请求体。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { EC, EabError } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { isConsoleRequest } from '../console/console-auth.js'
import {
  createRemoteBot,
  deleteRemoteBot,
  getRemoteBotView,
  listRemoteBotViews,
  updateRemoteBot,
} from '../remote/remote-bots.js'

function consoleCompany(req: FastifyRequest, deps: ServerDeps): string {
  if (!isConsoleRequest(req, deps.config)) {
    throw new EabError(EC.AUTH_REQUIRED, '需要控制台会话（请先在 /admin 登录）', {
      hint: '控制台数据接口必须带 x-eab-console: 1；浏览器登录后由页面自动携带',
    })
  }
  const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
  return subject.companyId
}

function consoleActor(req: FastifyRequest, deps: ServerDeps) {
  return resolveActor(deps.db, deps.config, req, deps.companyId)
}

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  const body = req.body
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
}

function audit(
  req: FastifyRequest,
  deps: ServerDeps,
  companyId: string,
  actorUserId: string,
  action: string,
  resourceId: string | null,
  result: 'success' | 'failure',
  detail: Record<string, unknown>,
): void {
  appendAudit(deps.db, {
    companyId,
    actorUserId,
    action,
    resourceType: 'remote_bot',
    resourceId,
    result,
    detail,
    ip: req.ip ?? null,
    channel: 'console',
  })
}

function auditDetail(view: { name: string; endpoint: string; enabled: boolean; health: string }): Record<string, unknown> {
  return { name: view.name, endpoint: view.endpoint, enabled: view.enabled, health: view.health }
}

export function registerConsoleRemoteBotRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/console/remote-bots', async (req) => {
    const companyId = consoleCompany(req, deps)
    return ok({ bots: listRemoteBotViews(deps.db, deps.config.dbPath, companyId) })
  })

  app.post('/api/console/remote-bots', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = consoleActor(req, deps)
    const input = bodyOf(req)
    const created = createRemoteBot(deps.db, deps.config.dbPath, companyId, subject.userId, input)
    const view = getRemoteBotView(deps.db, deps.config.dbPath, companyId, created.id)
    audit(req, deps, companyId, subject.userId, 'remote_bot.create', created.id, 'success', auditDetail(view))
    return ok({ bot: view })
  })

  app.patch<{ Params: { id: string } }>('/api/console/remote-bots/:id', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = consoleActor(req, deps)
    const id = String(req.params.id ?? '')
    const input = bodyOf(req)
    updateRemoteBot(deps.db, deps.config.dbPath, companyId, id, input)
    const view = getRemoteBotView(deps.db, deps.config.dbPath, companyId, id)
    audit(req, deps, companyId, subject.userId, 'remote_bot.update', id, 'success', auditDetail(view))
    return ok({ bot: view })
  })

  app.delete<{ Params: { id: string } }>('/api/console/remote-bots/:id', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = consoleActor(req, deps)
    const id = String(req.params.id ?? '')
    const deleted = deleteRemoteBot(deps.db, deps.config.dbPath, companyId, id)
    audit(req, deps, companyId, subject.userId, 'remote_bot.delete', id, 'success', auditDetail({ ...deleted, enabled: false, health: 'offline' }))
    return ok({ bot: deleted })
  })
}
