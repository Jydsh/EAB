/**
 * 员工侧个人连接器连接记录接口。
 *
 * 边界：
 * - 只读写当前员工名下的连接记录；仓储层按 company_id + user_id 隔离，拿别人的记录 id 一律 404；
 * - 响应只回"是否已配置令牌"，不回显 secret_ref / refresh_ref 或任何明文令牌；
 * - 本批只提供只读列表与解绑；OAuth 授权码跳转、回调换 token、自动刷新调度后续批次落地。
 */
import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC, scopeAllows } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import {
  connectionSecretConfigured,
  getConnection,
  listConnectionsByUser,
  revokeConnection,
  type ConnectionRecord,
} from '../connector/connections.js'

interface ConnectionView {
  readonly id: string
  readonly provider: string
  readonly connectorId: string
  readonly externalAccountId: string
  readonly externalAccountName: string
  readonly scopes: readonly string[]
  readonly status: string
  readonly expiresAt: string | null
  readonly connectedAt: string | null
  readonly refreshedAt: string | null
  readonly secretConfigured: boolean
  readonly lastError: string
}

function iso(value: number | null): string | null {
  return value === null || !Number.isFinite(value) ? null : new Date(value).toISOString()
}

function toView(dbPath: string, record: ConnectionRecord): ConnectionView {
  return {
    id: record.id,
    provider: record.provider,
    connectorId: record.connectorId,
    externalAccountId: record.externalAccountId,
    externalAccountName: record.externalAccountName,
    scopes: record.scopes,
    status: record.status,
    expiresAt: iso(record.expiresAt),
    connectedAt: iso(record.connectedAt),
    refreshedAt: iso(record.refreshedAt),
    secretConfigured: connectionSecretConfigured(dbPath, record),
    lastError: record.lastError,
  }
}

export function registerConnectorConnectionRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 列出我名下的连接器连接记录。 */
  app.get('/api/connector-connections', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.AGENT_TOOL_LIST)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有查看连接器的权限（agent:tool:list）')
    }
    const records = listConnectionsByUser(deps.db, actor.subject.companyId, actor.person.id)
    return ok({ connections: records.map((record) => toView(deps.config.dbPath, record)) })
  })

  /** 解绑我名下的一条连接；清令牌引用，保留记录行供审计。 */
  app.delete<{ Params: { id: string } }>('/api/connector-connections/:id', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    if (!scopeAllows(actor.subject.scopes, SC.AGENT_TOOL_LIST)) {
      throw new EabError(EC.SCOPE_DENIED, '当前身份没有查看连接器的权限（agent:tool:list）')
    }
    const id = String(req.params.id ?? '').trim()
    const existing = getConnection(deps.db, actor.subject.companyId, actor.person.id, id)
    if (!existing) throw new EabError(EC.NOT_FOUND, '连接器连接不存在或不属于当前账号')
    const revoked = revokeConnection(deps.db, deps.config.dbPath, actor.subject.companyId, actor.person.id, id)
    appendAudit(deps.db, {
      companyId: actor.subject.companyId,
      actorUserId: actor.person.id,
      action: 'connector.connection.revoke',
      resourceType: 'connector-connection',
      resourceId: id,
      result: 'success',
      detail: { provider: revoked.provider, externalAccountId: revoked.externalAccountId },
      ip: req.ip ?? null,
      channel: 'member',
    })
    return ok({ connection: toView(deps.config.dbPath, revoked) })
  })
}
