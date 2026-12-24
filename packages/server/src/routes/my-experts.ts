/**
 * 员工侧专家模板个人自助采用。
 *
 * 口径（与个人插件 / 个人 MCP 一致，自助即用、不走审批）：
 * - 登录员工可在个人名下采用内置模板，个人模板仅本人目录与工具可见；
 * - 公司级模板由管理侧在 /admin 维护，不在此接口解除；
 * - 只能解除本人个人级模板，公司级同名模板不可被员工删除。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { EC, EabError } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import {
  listPersonalTemplateKeys,
  saveTemplateCard,
} from '../agent/agent-capability-registry.js'
import { findExpertTemplate } from '../agent/agent-templates.js'
import { parseExpertTemplateInput, resolveExpertTemplates } from '../agent/template-import.js'
import { adoptCatalogEntries, refreshCatalogEntries } from '../agent/catalog-adopt.js'
import { findCatalogEntry } from '../marketplace/expert-catalog.js'

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  const body = req.body
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
}

export function registerMyExpertRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 个人采用内置模板，落库为本人个人级 extra 卡。 */
  app.post('/api/my/experts/templates/adopt', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const input = bodyOf(req)
    const templateKey = String(input.templateKey ?? '').trim()
    const template = findExpertTemplate(templateKey)
    if (!template) {
      throw new EabError(EC.VALIDATION, '模板不存在或已下线', { details: { templateKey } })
    }
    const card = saveTemplateCard(deps.db, subject.companyId, template, subject.userId)
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'expert.template.personal.adopt',
      resourceType: 'agent_template',
      resourceId: card.id,
      result: 'success',
      detail: {
        templateKey: template.templateKey,
        agentKey: card.agentKey,
        name: card.name,
        level: 'personal',
      },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ card })
  })

  /**
   * 采用外部提示词索引里的候选专家：服务端按 id 回索引取提示词，再走与导入同一套校验落库。
   * 客户端只传 id，不能自带提示词。
   */
  app.post('/api/my/experts/catalog/adopt', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const input = bodyOf(req)
    const id = String(input.id ?? '').trim()
    if (!id) throw new EabError(EC.VALIDATION, '缺少候选标识', { details: { field: 'id' } })
    const entry = await findCatalogEntry(id)
    if (!entry) {
      throw new EabError(EC.NOT_FOUND, '索引里找不到这个专家，可能已被移除', { details: { id } })
    }
    const template = parseExpertTemplateInput({
      name: entry.name,
      description: entry.description,
      prompt: entry.prompt,
    })
    const card = saveTemplateCard(deps.db, subject.companyId, template, subject.userId)
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'expert.template.personal.adopt',
      resourceType: 'agent_template',
      resourceId: card.id,
      result: 'success',
      detail: {
        templateKey: template.templateKey,
        agentKey: card.agentKey,
        name: card.name,
        level: 'personal',
        source: 'expert-catalog',
        catalogId: id,
      },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ card })
  })

  /** 批量收录外部索引候选（一次最多 50 位）：已采用或同名的跳过，不覆盖；返回收录与跳过明细。 */
  app.post('/api/my/experts/catalog/adopt-batch', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const input = bodyOf(req)
    const ids = Array.isArray(input.ids) ? input.ids : []
    const outcome = await adoptCatalogEntries(deps.db, subject.companyId, subject.userId, ids)
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'expert.template.personal.adopt',
      resourceType: 'agent_template',
      resourceId: outcome.cards[0]?.id ?? null,
      result: 'success',
      detail: {
        level: 'personal',
        source: 'expert-catalog',
        batch: true,
        adoptedCount: outcome.adopted.length,
        skippedCount: outcome.skipped.length,
        adopted: outcome.adopted.slice(0, 20),
        skipped: outcome.skipped.slice(0, 20),
      },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ cards: outcome.cards, count: outcome.cards.length, adopted: outcome.adopted, skipped: outcome.skipped })
  })

  /** 已采用的候选跟随索引更新（个人级）：只更新本人真正采用过的条目。 */
  app.post('/api/my/experts/catalog/refresh', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const input = bodyOf(req)
    const ids = Array.isArray(input.ids) ? input.ids : []
    const outcome = await refreshCatalogEntries(deps.db, subject.companyId, subject.userId, ids)
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'expert.template.personal.refresh',
      resourceType: 'agent_template',
      resourceId: outcome.cards[0]?.id ?? null,
      result: 'success',
      detail: {
        level: 'personal',
        source: 'expert-catalog',
        batch: true,
        updatedCount: outcome.updated.length,
        skippedCount: outcome.skipped.length,
        updated: outcome.updated.slice(0, 20),
        skipped: outcome.skipped.slice(0, 20),
      },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ cards: outcome.cards, count: outcome.cards.length, updated: outcome.updated, skipped: outcome.skipped })
  })

  /** 个人导入专家模板（JSON / Markdown / CSV / 纯文本），落库为本人个人级 extra 卡，自助即用、不走审批。 */
  app.post('/api/my/experts/templates/import', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const resolved = await resolveExpertTemplates(bodyOf(req))
    const cards = resolved.templates.map((template) =>
      saveTemplateCard(deps.db, subject.companyId, template, subject.userId),
    )
    const card = cards[0]
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'expert.template.personal.import',
      resourceType: 'agent_template',
      resourceId: card.id,
      result: 'success',
      detail: {
        templateKey: card.agentKey,
        agentKey: card.agentKey,
        name: card.name,
        level: 'personal',
        source: resolved.source,
        sourceHost: resolved.sourceHost ?? null,
        format: resolved.format,
        count: cards.length,
        templateKeys: resolved.templates.map((template) => template.templateKey).slice(0, 20),
      },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ card, cards, count: cards.length })
  })

  /** 解除本人个人级模板；公司级同名模板拒绝删除。 */
  app.delete<{ Params: { key: string } }>('/api/my/experts/templates/:key', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    const key = String(req.params.key ?? '').trim()
    const personalAdopted = listPersonalTemplateKeys(deps.db, subject.companyId, subject.userId)
    if (!personalAdopted.has(key)) {
      throw new EabError(EC.NOT_FOUND, '你还没有采用这个个人模板', { details: { templateKey: key } })
    }
    const agentKey = `tmpl:${key}`
    deps.db
      .prepare('DELETE FROM agent_cards WHERE company_id = ? AND agent_key = ? AND owner_user_id = ?')
      .run(subject.companyId, agentKey, subject.userId)
    appendAudit(deps.db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action: 'expert.template.personal.remove',
      resourceType: 'agent_template',
      resourceId: agentKey,
      result: 'success',
      detail: { templateKey: key, level: 'personal' },
      ip: req.ip ?? null,
      channel: 'chat',
    })
    return ok({ removed: true })
  })
}
