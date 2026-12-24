/**
 * 员工端连接器目录（只读）。
 *
 * 连接器来源由统一聚合器投影：公司级登记的 MCP Server，以及公司级登记的远程 Bot / 专家。
 * 本接口只把当前账号可见、已启用、在线且通过权限过滤的工具按分组回给前端做展示。
 * 外部工具在对话中由模型经 tool_search 自动发现调用，不需要在对话框勾选注入。
 */
import type { FastifyInstance } from 'fastify'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { buildConnectorCatalog } from '../connector/connector-catalog.js'

interface ConnectorTool {
  readonly toolId: string
  readonly name: string
  readonly description: string
}

interface ConnectorGroup {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly type: string
  readonly category: string
  readonly transport: string
  readonly health: string
  readonly connected: boolean
  readonly installed: boolean
  readonly personal: boolean
  readonly tools: ConnectorTool[]
}

export function registerConnectorRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/connectors', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req)
    const views = buildConnectorCatalog(deps.db, deps.config.dbPath, actor)

    const groups: ConnectorGroup[] = views.map((view) => ({
      id: view.id,
      name: view.name,
      kind: view.type,
      type: view.type,
      category: view.category,
      transport: view.transport,
      health: view.health,
      connected: view.connected,
      installed: view.installed,
      personal: view.personal === true,
      tools: view.tools.map((tool) => ({
        toolId: tool.toolId,
        name: tool.name,
        description: tool.description,
      })),
    }))

    return ok({ connectors: groups })
  })
}
