/**
 * 外部提示词索引候选的批量收录（采用）。
 *
 * 与单条采用同一口径：提示词由服务端按 id 回索引取，客户端不持有正文；
 * 落库前走 parseExpertTemplateInput 的长度 / 白名单 / 限额校验。
 *
 * 去重口径（批量必须有，否则一键收录会把同一批重复写成多张卡）：
 * - 目标层级（公司级 / 本人个人级）已有同 templateKey → 跳过，记 `already`，**不覆盖**用户改过的卡；
 * - 索引里查不到该 id（上游删条目、索引已滚动）→ 跳过，记 `missing`，不报错中断整批；
 * - 其余落卡。整批只回"收录了哪些、跳过哪些"，不因个别条目失败而回滚已收录的卡。
 */
import type { Db } from '@eab/storage'
import { EC, EabError } from '@eab/domain'
import {
  listCompanyTemplateKeys,
  listPersonalTemplateKeys,
  readTemplateCatalogProvenance,
  saveTemplateCard,
  type AgentCard,
} from './agent-capability-registry.js'
import { parseExpertTemplateInput } from './template-import.js'
import { findCatalogEntries, catalogPromptHash } from '../marketplace/expert-catalog.js'

/** 一次最多收录多少位：与文本导入上限一致，避免一个请求写爆模板表。 */
export const MAX_CATALOG_ADOPT_BATCH = 50

export interface CatalogAdoptSkip {
  readonly id: string
  readonly reason: 'already' | 'missing'
}

export interface CatalogAdoptOutcome {
  readonly cards: AgentCard[]
  readonly adopted: string[]
  readonly skipped: CatalogAdoptSkip[]
}

/**
 * 批量收录外部索引候选。
 * @param ownerUserId `null` = 公司级；传员工 id = 本人个人级。
 */
export async function adoptCatalogEntries(
  db: Db,
  companyId: string,
  ownerUserId: string | null,
  rawIds: readonly unknown[],
): Promise<CatalogAdoptOutcome> {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const raw of rawIds) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  if (ids.length === 0) throw new EabError(EC.VALIDATION, '请选择要收录的专家', { details: { field: 'ids' } })
  if (ids.length > MAX_CATALOG_ADOPT_BATCH) {
    throw new EabError(EC.VALIDATION, `一次最多收录 ${MAX_CATALOG_ADOPT_BATCH} 位专家，请分批操作`, {
      details: { field: 'ids', limit: MAX_CATALOG_ADOPT_BATCH, count: ids.length },
    })
  }

  const existing = new Set<string>(listCompanyTemplateKeys(db, companyId))
  if (ownerUserId) for (const key of listPersonalTemplateKeys(db, companyId, ownerUserId)) existing.add(key)

  const entries = await findCatalogEntries(ids)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))

  const cards: AgentCard[] = []
  const adopted: string[] = []
  const skipped: CatalogAdoptSkip[] = []
  for (const id of ids) {
    const entry = byId.get(id)
    if (!entry) {
      skipped.push({ id, reason: 'missing' })
      continue
    }
    const template = parseExpertTemplateInput({
      name: entry.name,
      description: entry.description,
      prompt: entry.prompt,
    })
    if (existing.has(template.templateKey)) {
      skipped.push({ id, reason: 'already' })
      continue
    }
    cards.push(
      saveTemplateCard(db, companyId, template, ownerUserId, {
        catalogId: entry.id,
        promptHash: catalogPromptHash(entry.prompt),
        fetchedAt: Date.now(),
      }),
    )
    adopted.push(id)
    // 同批里如果有两个 id 派生同一个 templateKey（索引里重名），后一个按"已存在"处理。
    existing.add(template.templateKey)
  }
  return { cards, adopted, skipped }
}

export interface CatalogRefreshSkip {
  readonly id: string
  readonly reason: 'missing' | 'not-adopted' | 'up-to-date'
}

export interface CatalogRefreshOutcome {
  readonly cards: AgentCard[]
  readonly updated: string[]
  readonly skipped: CatalogRefreshSkip[]
}

/**
 * 已采用的候选跟随索引更新：按索引当前提示词重写卡片的名称/描述/技能/工具与来源指纹。
 * 只更新"确实采用过、且确实已经收录在本层级"的条目，不会顺手把没采用的条目装进来。
 */
export async function refreshCatalogEntries(
  db: Db,
  companyId: string,
  ownerUserId: string | null,
  rawIds: readonly unknown[],
): Promise<CatalogRefreshOutcome> {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const raw of rawIds) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  if (ids.length === 0) throw new EabError(EC.VALIDATION, '请选择要更新的专家', { details: { field: 'ids' } })
  if (ids.length > MAX_CATALOG_ADOPT_BATCH) {
    throw new EabError(EC.VALIDATION, `一次最多更新 ${MAX_CATALOG_ADOPT_BATCH} 位专家，请分批操作`, {
      details: { field: 'ids', limit: MAX_CATALOG_ADOPT_BATCH, count: ids.length },
    })
  }

  const entries = await findCatalogEntries(ids)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const cards: AgentCard[] = []
  const updated: string[] = []
  const skipped: CatalogRefreshSkip[] = []
  for (const id of ids) {
    const entry = byId.get(id)
    if (!entry) {
      skipped.push({ id, reason: 'missing' })
      continue
    }
    const template = parseExpertTemplateInput({
      name: entry.name,
      description: entry.description,
      prompt: entry.prompt,
    })
    const provenance = readTemplateCatalogProvenance(db, companyId, ownerUserId, template.templateKey)
    if (!provenance) {
      skipped.push({ id, reason: 'not-adopted' })
      continue
    }
    const promptHash = catalogPromptHash(entry.prompt)
    if (promptHash === provenance.promptHash) {
      skipped.push({ id, reason: 'up-to-date' })
      continue
    }
    cards.push(saveTemplateCard(db, companyId, template, ownerUserId, { catalogId: id, promptHash, fetchedAt: Date.now() }))
    updated.push(id)
  }
  return { cards, updated, skipped }
}
