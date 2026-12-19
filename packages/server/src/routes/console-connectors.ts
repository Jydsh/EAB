/**
 * 控制台 REST 连接器登记接口。
 *
 * 准入与其它控制台数据接口一致：`x-eab-console: 1` + 控制台会话，按当前公司隔离。
 * 写入审计时不记录密钥、Authorization 头或完整请求体；凭证只存 secret_ref。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { EC, EabError } from '@eab/domain'
import { appendAudit, type Db } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { isConsoleRequest } from '../console/console-auth.js'
import {
  createRestConnector,
  deleteRestConnector,
  getRestConnectorView,
  listRestConnectorViews,
  updateRestConnector,
} from '../connector/rest-adapter.js'
import {
  createOauthConnector,
  deleteOauthConnector,
  getOauthConnectorView,
  listOauthConnectorViews,
  updateOauthConnector,
} from '../connector/oauth-admin.js'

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
    resourceType: 'connector',
    resourceId,
    result,
    detail,
    ip: req.ip ?? null,
    channel: 'console',
  })
}

function auditDetail(view: { name: string; enabled: boolean; health: string }): Record<string, unknown> {
  return { name: view.name, enabled: view.enabled, health: view.health }
}

function readConnectorType(db: Db, companyId: string, id: string): string | null {
  const row = db
    .prepare('SELECT type FROM connectors WHERE company_id = ? AND id = ? LIMIT 1')
    .get(companyId, id) as { type: string } | undefined
  return row?.type ?? null
}

export function registerConsoleConnectorRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/console/connectors', async (req) => {
    const companyId = consoleCompany(req, deps)
    const rest = listRestConnectorViews(deps.db, deps.config.dbPath, companyId)
    const oauth = listOauthConnectorViews(deps.db, deps.config.dbPath, companyId)
    return ok({ connectors: [...rest, ...oauth] })
  })

  app.post('/api/console/connectors', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = consoleActor(req, deps)
    const input = bodyOf(req)
    const isOauth = input.type === 'oauth'
    const created = isOauth
      ? createOauthConnector(deps.db, deps.config.dbPath, companyId, subject.userId, input)
      : createRestConnector(deps.db, deps.config.dbPath, companyId, subject.userId, input)
    const view = isOauth
      ? getOauthConnectorView(deps.db, deps.config.dbPath, companyId, created.id)
      : getRestConnectorView(deps.db, deps.config.dbPath, companyId, created.id)
    audit(req, deps, companyId, subject.userId, 'connector.create', created.id, 'success', auditDetail(view))
    return ok({ connector: view })
  })

  app.patch<{ Params: { id: string } }>('/api/console/connectors/:id', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = consoleActor(req, deps)
    const id = String(req.params.id ?? '')
    const input = bodyOf(req)
    const type = readConnectorType(deps.db, companyId, id)
    if (!type) throw new EabError(EC.NOT_FOUND, '连接器不存在')
    const view = type === 'oauth'
      ? updateOauthConnector(deps.db, deps.config.dbPath, companyId, id, input)
      : updateRestConnector(deps.db, deps.config.dbPath, companyId, id, input)
    audit(req, deps, companyId, subject.userId, 'connector.update', id, 'success', auditDetail(view))
    return ok({ connector: view })
  })

  app.delete<{ Params: { id: string } }>('/api/console/connectors/:id', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = consoleActor(req, deps)
    const id = String(req.params.id ?? '')
    const type = readConnectorType(deps.db, companyId, id)
    if (!type) throw new EabError(EC.NOT_FOUND, '连接器不存在')
    const deleted = type === 'oauth'
      ? deleteOauthConnector(deps.db, deps.config.dbPath, companyId, id)
      : deleteRestConnector(deps.db, deps.config.dbPath, companyId, id)
    audit(req, deps, companyId, subject.userId, 'connector.delete', id, 'success', auditDetail({ ...deleted, enabled: false, health: 'offline' }))
    return ok({ connector: deleted })
  })
}
