/**
 * 专家目录市场投影。
 *
 * 把基座内部岗位卡（检索 / 实现 / 验收 / 内容 / 通用）、已登记的 A2A 远端 Agent
 * 与内置专家模板归一为市场条目。模板分两级：
 * - 公司级：管理侧采用，全员可见，个人不能解绑；
 * - 个人级：员工自助采用，仅本人目录可见，只能本人解除。
 *
 * 接入 / 派遣仍走既有链路：内部岗位作为本轮编队偏好，远端由主 Agent 经 a2a.delegate 决定。
 */
import type { Db } from '@eab/storage'
import {
  AGENT_ROLE_PRIORITY,
  listAgentCards,
  listCompanyTemplateKeys,
  listPersonalTemplateKeys,
} from '../agent/agent-capability-registry.js'
import { EXPERT_TEMPLATES } from '../agent/agent-templates.js'
import { listA2APeers } from '../a2a/a2a-registry.js'
import type { MarketItem } from './types.js'

/** 缺省为管理侧（只看公司级）；传 ownerUserId 为员工视角（公司级 + 本人个人级）。 */
interface ProjectionOpts {
  readonly ownerUserId?: string
}

function internalExpertItems(db: Db, companyId: string, opts: ProjectionOpts): MarketItem[] {
  const ownerFilter = opts.ownerUserId === undefined ? null : opts.ownerUserId
  return listAgentCards(db, companyId, { ownerUserId: ownerFilter })
    .filter((card) => card.kind !== 'a2a' && card.enabled && card.health !== 'offline')
    .slice()
    .sort((a, b) => {
      const ai = AGENT_ROLE_PRIORITY.indexOf(a.agentKey)
      const bi = AGENT_ROLE_PRIORITY.indexOf(b.agentKey)
      return (ai === -1 ? AGENT_ROLE_PRIORITY.length : ai) - (bi === -1 ? AGENT_ROLE_PRIORITY.length : bi)
    })
    .map((card) => ({
      id: card.agentKey,
      kind: 'expert' as const,
      name: card.name,
      title: '',
      description: card.description,
      version: card.version,
      author: card.ownerUserId ? '个人模板' : card.source === 'company' ? '公司配置' : '内置岗位',
      icon: '',
      websiteUrl: '',
      source: 'internal' as const,
      sourceRef: card.agentKey,
      installed: true,
      personal: card.ownerUserId != null,
    }))
}

function remoteExpertItems(db: Db, companyId: string): MarketItem[] {
  return listA2APeers(db, companyId)
    .filter((peer) => peer.enabled)
    .map((peer) => {
      const skills = peer.skills.map((skill) => skill.name).filter(Boolean)
      return {
        id: peer.id,
        kind: 'expert' as const,
        name: peer.name,
        title: '',
        description: skills.length ? `远端 Agent；技能：${skills.join('、')}` : '远端 Agent',
        version: '',
        author: 'A2A 远端',
        icon: '',
        websiteUrl: '',
        source: 'internal' as const,
        sourceRef: peer.id,
        installed: true,
      }
    })
}

/** 内置模板条目：公司级全员可见；员工视角额外带出本人个人级模板。 */
function templateExpertItems(db: Db, companyId: string, opts: ProjectionOpts): MarketItem[] {
  const companyAdopted = listCompanyTemplateKeys(db, companyId)
  const personalAdopted = opts.ownerUserId ? listPersonalTemplateKeys(db, companyId, opts.ownerUserId) : new Set<string>()

  const items: MarketItem[] = []
  for (const template of EXPERT_TEMPLATES) {
    const companyInstalled = companyAdopted.has(template.templateKey)
    const personalInstalled = personalAdopted.has(template.templateKey)
    // 公司级条目
    items.push({
      id: `tmpl:${template.templateKey}`,
      kind: 'expert' as const,
      name: template.name,
      title: '',
      description: template.description,
      version: '1',
      author: '内置模板',
      icon: '',
      websiteUrl: '',
      source: 'internal' as const,
      sourceRef: template.templateKey,
      installed: companyInstalled,
      personal: false,
    })
    // 个人级条目：仅员工视角，且公司级未占用同模板时再带一条；本人个人模板优先于公司级展示。
    if (personalInstalled) {
      items.push({
        id: `tmpl:u:${template.templateKey}`,
        kind: 'expert' as const,
        name: template.name,
        title: '',
        description: template.description,
        version: '1',
        author: '个人模板',
        icon: '',
        websiteUrl: '',
        source: 'internal' as const,
        sourceRef: template.templateKey,
        installed: true,
        personal: true,
      })
    }
  }
  return items
}

/** 专家目录条目：内部岗位卡 + 已登记 A2A 远端 + 内置模板；检索词在名称与描述上做本地过滤。 */
export function listExpertMarketItems(db: Db, companyId: string, q: string, opts?: ProjectionOpts): MarketItem[] {
  const items = [
    ...internalExpertItems(db, companyId, opts ?? {}),
    ...remoteExpertItems(db, companyId),
    ...templateExpertItems(db, companyId, opts ?? {}),
  ]
  const keyword = q.trim().toLowerCase()
  if (!keyword) return items
  return items.filter((item) => {
    const haystack = `${item.name} ${item.description}`.toLowerCase()
    return haystack.includes(keyword)
  })
}
