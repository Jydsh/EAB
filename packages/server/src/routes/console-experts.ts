/**
 * 控制台专家模板采用接口。
 *
 * 准入与其它控制台数据接口一致：`x-eab-console: 1` + 控制台会话，按当前公司隔离。
 * 首版模板来自代码内置模板集；采用后落库为公司 extra 卡，全员在专家目录可见。
 * 员工侧不开放导入，只在专家目录选用。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { EC, EabError } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { isConsoleRequest } from '../console/console-auth.js'
import {
  listCompanyTemplateKeys,
  saveTemplateCard,
} from '../agent/agent-capability-registry.js'
import { findExpertTemplate } from '../agent/agent-templates.js'
import { parseExpertTemplateInput, resolveExpertTemplates } from '../agent/template-import.js'
import { adoptCatalogEntries, refreshCatalogEntries } from '../agent/catalog-adopt.js'
import { findCatalogEntry } from '../marketplace/expert-catalog.js'

function consoleCompany(req: FastifyRequest, deps: ServerDeps): string {
  if (!isConsoleRequest(req, deps.config)) {
    throw new EabError(EC.AUTH_REQUIRED, '需要控制台会话（请先在 /admin 登录）', {
      hint: '控制台数据接口必须带 x-eab-console: 1；浏览器登录后由页面自动携带',
    })
  }
  const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
  return subject.companyId
}

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  const body = req.body
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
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
    resourceType: 'agent_template',
    resourceId,
    result,
    detail,
    ip: req.ip ?? null,
    channel: 'console',
  })
}

export function registerConsoleExpertRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 采用内置模板，落库为公司 extra 卡。 */
  app.post('/api/console/experts/templates/adopt', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const input = bodyOf(req)
    const templateKey = String(input.templateKey ?? '').trim()
    const template = findExpertTemplate(templateKey)
    if (!template) {
      throw new EabError(EC.VALIDATION, '模板不存在或已下线', { details: { templateKey } })
    }
    const card = saveTemplateCard(deps.db, companyId, template, null)
    audit(req, deps, companyId, subject.userId, 'expert.template.adopt', card.id, 'success', {
      templateKey: template.templateKey,
      agentKey: card.agentKey,
      name: card.name,
      skillCount: card.skills.length,
      level: 'company',
    })
    return ok({ card })
  })

  /** 采用外部提示词索引里的候选专家，落库为公司 extra 卡；客户端只传 id。 */
  app.post('/api/console/experts/catalog/adopt', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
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
    const card = saveTemplateCard(deps.db, companyId, template, null)
    audit(req, deps, companyId, subject.userId, 'expert.template.adopt', card.id, 'success', {
      templateKey: template.templateKey,
      agentKey: card.agentKey,
      name: card.name,
      skillCount: card.skills.length,
      level: 'company',
      source: 'expert-catalog',
      catalogId: id,
    })
    return ok({ card })
  })

  /** 批量收录外部索引候选（公司级，一次最多 50 位）：已收录或同名跳过，不覆盖。 */
  app.post('/api/console/experts/catalog/adopt-batch', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const input = bodyOf(req)
    const ids = Array.isArray(input.ids) ? input.ids : []
    const outcome = await adoptCatalogEntries(deps.db, companyId, null, ids)
    audit(req, deps, companyId, subject.userId, 'expert.template.adopt', outcome.cards[0]?.id ?? null, 'success', {
      level: 'company',
      source: 'expert-catalog',
      batch: true,
      adoptedCount: outcome.adopted.length,
      skippedCount: outcome.skipped.length,
      adopted: outcome.adopted.slice(0, 20),
      skipped: outcome.skipped.slice(0, 20),
    })
    return ok({ cards: outcome.cards, count: outcome.cards.length, adopted: outcome.adopted, skipped: outcome.skipped })
  })

  /** 已采用的公司级候选跟随索引更新：只更新公司级真正采用过的条目。 */
  app.post('/api/console/experts/catalog/refresh', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const input = bodyOf(req)
    const ids = Array.isArray(input.ids) ? input.ids : []
    const outcome = await refreshCatalogEntries(deps.db, companyId, null, ids)
    audit(req, deps, companyId, subject.userId, 'expert.template.refresh', outcome.cards[0]?.id ?? null, 'success', {
      level: 'company',
      source: 'expert-catalog',
      batch: true,
      updatedCount: outcome.updated.length,
      skippedCount: outcome.skipped.length,
      updated: outcome.updated.slice(0, 20),
      skipped: outcome.skipped.slice(0, 20),
    })
    return ok({ cards: outcome.cards, count: outcome.cards.length, updated: outcome.updated, skipped: outcome.skipped })
  })

  /** 公司级导入专家模板（JSON / Markdown / CSV / 纯文本），落库为公司 extra 卡，全员在专家目录可见。 */
  app.post('/api/console/experts/templates/import', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const resolved = await resolveExpertTemplates(bodyOf(req))
    const cards = resolved.templates.map((template) => saveTemplateCard(deps.db, companyId, template, null))
    const card = cards[0]
    audit(req, deps, companyId, subject.userId, 'expert.template.import', card.id, 'success', {
      templateKey: card.agentKey,
      agentKey: card.agentKey,
      name: card.name,
      skillCount: card.skills.length,
      level: 'company',
      source: resolved.source,
      sourceHost: resolved.sourceHost ?? null,
      format: resolved.format,
      count: cards.length,
      templateKeys: resolved.templates.map((template) => template.templateKey).slice(0, 20),
    })
    return ok({ card, cards, count: cards.length })
  })

  /** 解除采用：删除公司模板卡，不影响内置模板本身。 */
  app.delete<{ Params: { key: string } }>('/api/console/experts/templates/:key', async (req) => {
    const companyId = consoleCompany(req, deps)
    const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const key = String(req.params.key ?? '').trim()
    const agentKey = `tmpl:${key}`
    const adopted = listCompanyTemplateKeys(deps.db, companyId)
    if (!adopted.has(key)) {
      throw new EabError(EC.NOT_FOUND, '该模板尚未采用', { details: { templateKey: key } })
    }
    deps.db
      .prepare('DELETE FROM agent_cards WHERE company_id = ? AND agent_key = ? AND owner_user_id IS NULL')
      .run(companyId, agentKey)
    audit(req, deps, companyId, subject.userId, 'expert.template.remove', agentKey, 'success', {
      templateKey: key,
    })
    return ok({ removed: true })
  })
}
