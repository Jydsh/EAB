/**
 * 员工端连接器目录（只读）。
 *
 * 连接器来源有两类：公司级登记的 MCP Server，以及公司级登记的远程 Bot / 专家。
 * 本接口只把当前账号可见、已启用、在线且通过权限过滤的工具按分组回给前端做展示。
 * 外部工具在对话中由模型经 tool_search 自动发现调用，不需要在对话框勾选注入。
 */
import type { FastifyInstance } from 'fastify'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../session.js'
import { buildMcpCatalog } from '../mcp/mcp-registry.js'
import { buildRemoteBotCatalog } from '../remote/remote-bots.js'

interface ConnectorTool {
  readonly toolId: string
  readonly name: string
  readonly description: string
}

interface ConnectorGroup {
  readonly id: string
  readonly name: string
  readonly kind: 'mcp' | 'bot'
  readonly transport: string
  readonly health: string
  readonly tools: ConnectorTool[]
}

export function registerConnectorRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/connectors', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req)
    const companyId = actor.subject.companyId
    const groups: ConnectorGroup[] = []

    for (const entry of buildMcpCatalog(deps.db, companyId, actor)) {
      const existing = groups.find((group) => group.id === entry.server.id)
      if (existing) {
        existing.tools.push({ toolId: entry.toolId, name: entry.tool.name, description: entry.tool.description })
        continue
      }
      groups.push({
        id: entry.server.id,
        name: entry.server.name,
        kind: 'mcp',
        transport: entry.server.transport,
        health: entry.server.health,
        tools: [{ toolId: entry.toolId, name: entry.tool.name, description: entry.tool.description }],
      })
    }

    for (const entry of buildRemoteBotCatalog(deps.db, companyId, actor)) {
      groups.push({
        id: entry.bot.id,
        name: entry.bot.name,
        kind: 'bot',
        transport: 'http',
        health: entry.bot.health,
        tools: [{
          toolId: entry.toolId,
          name: entry.bot.name,
          description: entry.bot.description || '远程专家问答',
        }],
      })
    }

    return ok({ connectors: groups })
  })
}
