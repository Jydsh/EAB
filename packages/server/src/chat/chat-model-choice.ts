/**
 * 对话模型目录定义与选模纯函数簇。
 *
 * 从 routes/chat.ts 外迁：`ModelDefinition` 目录结构、自动选模、子 Agent 能力/负载分散选模，
 * 纯过滤、打分与返回对象构造，不碰 DB、模块级 Map 或全局状态；速度统计复用 model-speed 纯排序。
 */
import { pickFastestModel, type ModelSpeedStat } from '../model/model-speed.js'
import type { ThinkingConfig } from '../runtime/thinking.js'
import type { SubAgentModelChoice, SubAgentTask } from './chat-agent-types.js'

/** 对话目录里的一个候选模型；健康检查与插件配置由调用层先过滤。 */
export interface ModelDefinition {
  readonly id: string
  readonly name: string
  readonly desc: string
  readonly tags: readonly string[]
  readonly capabilities?: readonly string[]
  readonly endpointKind?: string
  readonly roles: readonly string[]
  readonly priority: number
  readonly provider: string
  readonly providerName: string
  readonly modelKey: string
  /** 模型上下文窗口；为空表示未配置，不做 token 预算压缩 */
  readonly maxContext?: number | null
  /** 单次回答最大 token；为空时由调用层用 4096 兜底 */
  readonly maxOutputTokens?: number | null
  /** 上下文超限时是否压缩较早历史，默认 true */
  readonly contextCompression?: boolean
  /** 输入单价（微元 / 百万 token）；0 表示未配置 */
  readonly inputPriceMicrosPerMillion?: number
  /** 输出单价（微元 / 百万 token）；0 表示未配置 */
  readonly outputPriceMicrosPerMillion?: number
  /** 模型开放给员工选择的思考档位；null 表示不显示思考选择器 */
  readonly thinking?: ThinkingConfig | null
}

/** 这些能力不能为了“分散模型”而降级，否则子任务会直接做不了。 */
const HARD_SUB_AGENT_CAPABILITIES = new Set(['vision', 'multimodal'])

/** 从任务描述推断子 Agent 需要的能力，避免所有子任务都挤在父模型上。 */
const SUB_AGENT_CAPABILITY_RULES: Array<{ pattern: RegExp; capabilities: string[] }> = [
  { pattern: /代码|编程|脚本|接口|bug|调试|实现|重构|单元测试|sql/i, capabilities: ['code', 'tool'] },
  { pattern: /分析|推理|规划|方案|比较|评估|决策|诊断|设计/i, capabilities: ['reasoning', 'decision'] },
  { pattern: /图片|截图|视觉|识别|多模态|ocr/i, capabilities: ['vision', 'multimodal'] },
  { pattern: /检索|搜索|资料|知识库|文档|制度|条款/i, capabilities: ['tool', 'long_context'] },
  { pattern: /快速|简短|摘要|改写|翻译|润色/i, capabilities: ['fast'] },
]

function inferSubAgentCapabilities(prompt: string): string[] {
  const hits = new Set<string>()
  for (const rule of SUB_AGENT_CAPABILITY_RULES) {
    if (rule.pattern.test(prompt)) {
      for (const capability of rule.capabilities) hits.add(capability)
    }
  }
  return [...hits]
}

/**
 * 自动选模：先筛出声明了 `tool` 能力的对话模型，再在它们之间按实测速度取最快。
 *
 * 工具能力是硬门槛而不是偏好：自动模式曾经只按速度选，结果把纯 chat 的
 * Qwen3-8B 选进业务会话，模型拿到工具也不调用，只能拿历史名单编排班。
 * 只有在整批模型都没声明 tool 时，才退回“最快/第一个可用”。
 */
export function chooseAutoChatModel(
  available: readonly ModelDefinition[],
  speedStats?: ReadonlyMap<string, ModelSpeedStat>,
): ModelDefinition | undefined {
  const chatModels = available.filter((model) => (model.endpointKind ?? 'chat') === 'chat')
  if (chatModels.length === 0) return undefined
  const toolModels = chatModels.filter((model) => {
    const caps = [...(model.capabilities ?? []), ...(model.tags ?? [])].map((item) => item.toLowerCase())
    return caps.includes('tool')
  })
  const pool = toolModels.length > 0 ? toolModels : chatModels
  const hasCandidateSpeed = pool.some((model) => speedStats?.has(model.id))
  if (hasCandidateSpeed && speedStats) {
    const fastest = pickFastestModel(pool, speedStats)
    if (fastest) return fastest
  }
  return pool[0]
}

/**
 * 父 Agent 给子 Agent 分配模型：可见性由调用方先校验，这里只负责能力匹配与分散。
 * 选择顺序：任务显式指定 → 能力命中 → 并发负载低的模型 → 父模型兜底。
 *
 * 关键点：能力标签经常只标了 `chat`，不能因为“没有命中 tool/analysis”就让整批
 * 子任务全部回到父模型；能力是偏好，不是硬门槛。只有视觉/多模态这类硬能力
 * 才禁止降级，其余任务在父模型已被占用时按负载换模型，避免把同一模型打满。
 */
export function chooseSubAgentModel(opts: {
  task: SubAgentTask
  available: readonly ModelDefinition[]
  parentModelId: string
  parentModelName?: string
  /**
   * 本轮已经被其他子任务选中的模型及次数。
   * 同能力模型之间优先选负载低的，避免多个子 Agent 挤在同一个模型上。
   */
  load?: ReadonlyMap<string, number>
  /** 重试时排除刚刚失败的模型，避免同一个模型连续撞 429 / 空推理。 */
  avoidModelId?: string
}): SubAgentModelChoice {
  if (opts.task.modelId) {
    const explicit = opts.available.find((model) => model.id === opts.task.modelId)
    // 模型在编队时可能点名了一个本轮已被健康检查/故障转移排除的模型；
    // 不能把无效指定硬派给子 Agent，否则子 Agent 一起跑就会全部失败。
    // 找不到就回到下面的能力匹配与父模型回退。
    if (explicit) {
      return {
        modelId: opts.task.modelId,
        modelName: explicit.name,
        reason: '父 Agent 按子任务要求显式指定',
      }
    }
  }

  const needs = inferSubAgentCapabilities(opts.task.prompt)
  if (opts.available.length === 0) {
    return {
      modelId: opts.parentModelId,
      modelName: opts.parentModelName,
      reason: '没有可见模型目录，沿用父 Agent 模型',
    }
  }
  const load = opts.load ?? new Map<string, number>()
  const candidates = opts.available.filter(
    (model) => (!model.endpointKind || model.endpointKind === 'chat') &&
      (!opts.avoidModelId || model.id !== opts.avoidModelId),
  )
  if (candidates.length === 0) {
    return {
      modelId: opts.parentModelId,
      modelName: opts.parentModelName,
      reason: opts.avoidModelId ? '没有其他可用模型，继续使用原模型重试' : '可见模型都不是对话模型，沿用父 Agent 模型',
    }
  }

  const scored = candidates.map((model) => {
    const caps = new Set([...(model.capabilities ?? []), ...(model.tags ?? [])].map((item) => item.toLowerCase()))
    const hits = needs.reduce((count, capability) => count + (caps.has(capability) ? 1 : 0), 0)
    // 父模型连续性只在同等负载下加分；不能让所有子任务都回到父模型。
    const continuity = model.id === opts.parentModelId ? 1 : 0
    const priority = Math.max(-100, Math.min(100, Number(model.priority) || 0)) / 100
    const used = load.get(model.id) ?? 0
    // 已用模型的惩罚要足够大，使同能力模型能真正轮转开；能力仍优先于负载。
    const score = hits * 4 + continuity + priority - used * 6
    return { model, caps, hits, used, priority, score }
  }).sort((left, right) => right.score - left.score || left.used - right.used)

  // 视觉/多模态不能为了分散而换到不具备该能力的模型。
  const hardNeeds = needs.filter((capability) => HARD_SUB_AGENT_CAPABILITIES.has(capability))
  if (hardNeeds.length > 0) {
    const hardMatches = scored.filter(
      (item) => hardNeeds.some((capability) => item.caps.has(capability)),
    )
    if (hardMatches.length > 0) {
      const current = hardMatches.find((item) => item.model.id === opts.parentModelId)
      const chosen = current ?? hardMatches[0]
      return {
        modelId: chosen.model.id,
        modelName: chosen.model.name,
        reason: `任务需要 ${hardNeeds.join(' / ')}，选择 ${chosen.model.name}（该能力不允许降级）`,
      }
    }
  }

  const best = scored[0]
  if (best.hits > 0) {
    // 能力模型已经被前一个子任务占用时，后续任务按并发负载换模型；
    // 这不是放弃能力，而是避免同一模型被多个子 Agent 排队打满。
    if (best.used > 0) {
      const alternative = scored.find((item) => item.model.id !== best.model.id)
      if (alternative) {
        return {
          modelId: alternative.model.id,
          modelName: alternative.model.name,
          reason: `能力模型 ${best.model.name} 已被其他子任务占用，按并发负载分散到 ${alternative.model.name}`,
        }
      }
    }
    return {
      modelId: best.model.id,
      modelName: best.model.name,
      reason: needs.length > 0
        ? `按任务能力匹配 ${needs.join(' / ')}，选择 ${best.model.name}${best.used > 0 ? `（本轮第 ${best.used + 1} 个使用）` : ''}`
        : `按可见模型优先级与并发负载分散，选择 ${best.model.name}`,
    }
  }

  // 没有能力命中时，也按负载选择；第一次仍可沿用父模型，后续任务会自动换开。
  return {
    modelId: best.model.id,
    modelName: best.model.name,
    reason: best.model.id === opts.parentModelId && best.used === 0
      ? '没有更合适的可见模型，沿用父 Agent 模型'
      : `按可见模型优先级与并发负载分散，选择 ${best.model.name}${best.used > 0 ? `（本轮第 ${best.used + 1} 个使用）` : ''}`,
  }
}

/** 未配置任何可用模型时的演示回声兜底目录；纯静态字面量，不读 DB / 配置。 */
export const DEMO_CATALOG: readonly ModelDefinition[] = [
  {
    id: 'model_general',
    name: '通用问答',
    desc: '日常问答、资料整理、写草稿',
    tags: ['chat', 'writing'],
    roles: ['auditor', 'company_admin', 'company_sub_admin', 'dept_admin', 'guest', 'kb_admin', 'member', 'super_admin'],
    priority: 10,
    provider: 'demo',
    providerName: '演示回声',
    modelKey: 'demo-chat',
  },
  {
    id: 'model_reason',
    name: '深度推理',
    desc: '长文档分析、多步推理（部门管理员及以上）',
    tags: ['reasoning', 'analysis'],
    roles: ['super_admin', 'company_admin', 'dept_admin'],
    priority: 20,
    provider: 'demo',
    providerName: '演示回声',
    modelKey: 'demo-reason',
  },
  {
    id: 'model_code',
    name: '代码助手',
    desc: '读代码、改脚本（知识库管理员与公司管理员）',
    tags: ['code'],
    roles: ['super_admin', 'company_admin', 'kb_admin'],
    priority: 15,
    provider: 'demo',
    providerName: '演示回声',
    modelKey: 'demo-code',
  },
]
