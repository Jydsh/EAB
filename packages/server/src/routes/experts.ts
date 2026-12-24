/**
 * 员工端专家目录（只读）。
 *
 * 来源两类：
 * - internal：公司可用的内部编队岗位卡（检索 / 实现 / 验收 / 内容 / 通用），
 *   员工可在对话框勾选作为「本轮优先编队岗位」软偏好；
 * - remote：公司已登记、已同步 Agent Card 的 A2A 远端 Agent，只读展示，
 *   派遣仍由主 Agent 经 a2a.delegate 决定，员工不直接绑死。
 *
 * 远程 Bot（HTTP 问答专家）已并入连接器目录 `/api/connectors`，这里不重复。
 */
import type { FastifyInstance } from 'fastify'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { listAgentCards, AGENT_ROLE_PRIORITY } from '../agent/agent-capability-registry.js'
import { listA2APeers } from '../a2a/a2a-registry.js'

interface InternalExpert {
  readonly agentKey: string
  readonly name: string
  readonly description: string
  readonly skills: readonly string[]
  readonly health: string
}

interface RemoteExpert {
  readonly id: string
  readonly name: string
  readonly skills: readonly string[]
  readonly health: string
  readonly enabled: boolean
}

export function registerExpertRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/experts', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req)
    const companyId = actor.subject.companyId

    const internal: InternalExpert[] = listAgentCards(deps.db, companyId, { ownerUserId: actor.subject.userId })
      .filter((card) => card.kind !== 'a2a' && card.enabled && card.health !== 'offline')
      .slice()
      .sort((a, b) => {
        const ai = AGENT_ROLE_PRIORITY.indexOf(a.agentKey)
        const bi = AGENT_ROLE_PRIORITY.indexOf(b.agentKey)
        return (ai === -1 ? AGENT_ROLE_PRIORITY.length : ai) - (bi === -1 ? AGENT_ROLE_PRIORITY.length : bi)
      })
      .map((card) => ({
        agentKey: card.agentKey,
        name: card.name,
        description: card.description,
        skills: card.skills,
        health: card.health,
      }))

    const remote: RemoteExpert[] = listA2APeers(deps.db, companyId).map((peer) => ({
      id: peer.id,
      name: peer.name,
      skills: peer.skills.map((skill) => skill.name),
      health: peer.health,
      enabled: peer.enabled,
    }))

    return ok({ experts: { internal, remote } })
  })
}
