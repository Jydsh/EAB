/**
 * 员工侧 MCP Server 自助接入。
 *
 * 口径：
 * - 登录员工即可在个人名下接入远程 MCP（http/sse），个人接入仅本人目录与工具可见；
 * - 公司级登记的 MCP 由管理侧在 /admin 维护，不在此接口删除；
 * - 凭证走既有 secret_ref 托管，本表不落明文；审计不记录密钥。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { EabError, EC } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import {
  createMcpServer,
  deleteMcpServer,
  getMcpServer,
  getMcpServerView,
  listMcpCatalogView,
  syncMcpServer,
} from '../mcp/mcp-registry.js'

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  const body = req.body
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
}

export function registerMyMcpRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/my/mcp', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const servers = listMcpCatalogView(deps.db, deps.config.dbPath, subject.companyId, subject.userId)
    return ok({ servers })
  })

  app.post('/api/my/mcp', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const input = bodyOf(req)
    const created = createMcpServer(deps.db, deps.config.dbPath, subject.companyId, subject.userId, {
      ...input,
      ownerUserId: subject.userId,
    })
    let sync = null
    if (created.enabled) {
      sync = await syncMcpServer(deps.db, deps.config.dbPath, subject.companyId, created.id, {
        timeoutMs: Number(input.timeoutMs ?? 15_000),
      })
    }
    const server = getMcpServerView(deps.db, deps.config.dbPath, subject.companyId, created.id)
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'mcp.personal.create',
      resourceType: 'mcp_server',
      resourceId: created.id,
      result: 'success',
      detail: {
        name: server.name,
        transport: server.transport,
        endpoint: server.endpoint,
        syncOk: sync?.ok ?? false,
        toolCount: sync?.toolCount ?? 0,
      },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ server, sync })
  })

  app.delete<{ Params: { id: string } }>('/api/my/mcp/:id', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const id = String(req.params.id ?? '')
    const current = getMcpServer(deps.db, subject.companyId, id)
    if (!current) throw new EabError(EC.NOT_FOUND, `MCP Server 不存在：${id}`)
    if (current.ownerUserId !== subject.userId) {
      throw new EabError(EC.FORBIDDEN, '只能解绑本人接入的 MCP Server')
    }
    const deleted = deleteMcpServer(deps.db, deps.config.dbPath, subject.companyId, id)
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'mcp.personal.delete',
      resourceType: 'mcp_server',
      resourceId: id,
      result: 'success',
      detail: { name: deleted.name, transport: deleted.transport, endpoint: deleted.endpoint },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ server: deleted })
  })
}
