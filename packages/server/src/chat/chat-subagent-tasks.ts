/**
 * 子 Agent 任务的角色归一化、标题/用途提取、JSON 容错转义、工程切片合并与编队解析纯函数簇。
 *
 * 从 routes/chat.ts 外迁：纯字符串 / 数组投影与解析，不碰 DB、模块级 Map 或全局状态；
 * 任务型来自 chat-agent-types，预算解析/预算型来自 agent-protocol，展示名来自 sub-agent-names，
 * 校验错误统一抛 @eab/domain 的 EabError/EC。
 */
import type { SubAgentTask } from './chat-agent-types.js'
import { parseTaskBudget, type TaskBudget } from '../agent/agent-protocol.js'
import { EC, EabError } from '@eab/domain'
import { subAgentDisplayName } from '../agent/sub-agent-names.js'

export const SUB_AGENT_ROLES = ['producer', 'critic', 'researcher', 'builder', 'worker'] as const

/**
 * 模型经常按任务语义写 analyzer / summarizer / tester 这类角色名。
 * 只把明确等价的常见叫法归一到五个稳定岗位，未知值仍然拒绝，避免静默改变职责。
 */
export const SUB_AGENT_ROLE_ALIASES: Record<string, (typeof SUB_AGENT_ROLES)[number]> = {
  analyzer: 'researcher',
  analyst: 'researcher',
  research: 'researcher',
  investigator: 'researcher',
  scout: 'researcher',
  summarizer: 'producer',
  summary: 'producer',
  writer: 'producer',
  author: 'producer',
  reporter: 'producer',
  coder: 'builder',
  developer: 'builder',
  implementer: 'builder',
  engineer: 'builder',
  tester: 'critic',
  qa: 'critic',
  reviewer: 'critic',
  validator: 'critic',
  verifier: 'critic',
  judge: 'critic',
  default: 'worker',
  分析: 'researcher',
  分析员: 'researcher',
  研究员: 'researcher',
  调研: 'researcher',
  总结: 'producer',
  总结员: 'producer',
  汇总: 'producer',
  整理: 'producer',
  写作: 'producer',
  开发: 'builder',
  实现: 'builder',
  编码: 'builder',
  验收: 'critic',
  审查: 'critic',
  测试: 'critic',
  执行: 'worker',
}

export function normalizeSubAgentRole(raw: string): string {
  return SUB_AGENT_ROLE_ALIASES[raw] ?? raw
}

export function subAgentPurposeFromPrompt(prompt: string): string {
  return prompt
    .replace(/^[\s，。；：、,.;:]+/, '')
    .split(/[。；;\n]/)[0]
    ?.replace(/^请|^帮我|^需要|^负责/, '')
    .trim()
    .slice(0, 16) ?? ''
}

/**
 * 子 Agent 名字由服务端统一分配：模型给的名字只用来提取职责描述，
 * 名字按岗位序号取十二生肖或十天干。复用同一个 key 时保留原名。
 */
export function resolveSubAgentTitle(task: SubAgentTask, index: number, rawTitle?: string, existingName?: string): string {
  const purpose = rawTitle?.match(/[（(]([^）)]+)[）)]/)?.[1]?.trim() || subAgentPurposeFromPrompt(task.prompt)
  const baseName = existingName?.split(/[（(]/)[0]?.trim() || subAgentDisplayName(index)
  return `${baseName}（${purpose || `任务 ${index}`}）`
}

/** 模型手写 JSON 时常把换行直接塞进字符串值里；JSON.parse 前只在字符串内部转义控制字符。 */
export function escapeJsonControlChars(text: string): string {
  let inString = false
  let escaped = false
  let output = ''
  for (const char of text) {
    if (escaped) {
      output += char
      escaped = false
      continue
    }
    if (char === '\\') {
      output += char
      escaped = true
      continue
    }
    if (char === '"') {
      inString = !inString
      output += char
      continue
    }
    if (inString && char === '\n') {
      output += '\\n'
      continue
    }
    if (inString && char === '\r') {
      output += '\\r'
      continue
    }
    if (inString && char === '\t') {
      output += '\\t'
      continue
    }
    output += char
  }
  return output
}

/**
 * 识别“只负责运行验证、不负责实现”的切片。模型很容易把
 * “创建文件 → 运行测试”拆成两个子 Agent，结果测试岗在文件还不存在时先跑，
 * 既浪费岗位又必然失败；这类依赖链必须在派发前合并回同一个 builder。
 */
export function isVerificationOnlyTask(task: SubAgentTask): boolean {
  const text = task.prompt
  const hasVerification = /(运行|执行|跑|run|execute|invoke).{0,24}(test|测试|build|构建|typecheck|编译)/i.test(text)
    || /(测试|构建).{0,12}(通过|结果|命令)/i.test(text)
  const hasImplementation = /(创建|实现|编写|新增|修改|修复|搭建|生成|create|implement|write|fix|build).{0,24}(file|文件|code|代码|函数|function|接口|api|页面|page|组件|component|项目|project|脚本|script)/i.test(text)
  return hasVerification && !hasImplementation
}

/** 只有一个实现切片加若干纯验证切片时，合并成一个完整工程闭环。 */
export function mergeDependentEngineeringTasks(tasks: SubAgentTask[]): SubAgentTask[] {
  if (tasks.length < 2) return tasks
  const implementations = tasks.filter((task) => !isVerificationOnlyTask(task))
  const verifications = tasks.filter((task) => isVerificationOnlyTask(task))
  if (implementations.length !== 1 || verifications.length === 0) return tasks
  const primary = implementations[0]
  const verificationPrompts = verifications.map((task) => task.prompt
    .replace(/在\s*[A-Za-z0-9_-]+\s*(完成后|之后)[，,：:]?\s*/g, '')
    .trim())
    .filter(Boolean)
  const acceptance = [
    primary.acceptance,
    ...verifications.map((task) => task.acceptance),
  ].filter(Boolean).join('；') || '实际运行测试/构建并取得 exitCode=0'
  return [{
    ...primary,
    prompt: [
      primary.prompt,
      '完成实现后必须自己运行验证，不要把验证交给别的岗位，也不要等待其他岗位：',
      ...verificationPrompts,
      '测试/构建失败就改代码并复测，直到通过；回报实际命令、通过数量和 exitCode。',
    ].join('\n'),
    acceptance,
  }]
}

/** “运行失败 → 定位错误 → 修正 → 复测”是同一个工程闭环，不能拆成四个岗位串行等待。 */
export function isEngineeringClosureStep(prompt: string): boolean {
  return /(确认失败|检查失败|定位.*(错误|问题|bug)|修正后|修复后|重新运行|再次运行|复测|重测|验证.*(修正|修复|结果)|after\s+(fix|repair)|re-?run|re-?test)/i.test(prompt)
}

export function mergeEngineeringClosurePipeline(tasks: SubAgentTask[]): SubAgentTask[] {
  if (tasks.length < 2) return tasks
  const steps = tasks.filter((task) => isEngineeringClosureStep(task.prompt)).length
  if (steps < 2 && !(steps >= 1 && tasks.length >= 3)) return tasks
  const primary = tasks.find((task) => !isVerificationOnlyTask(task)) ?? tasks[0]
  return [{
    ...primary,
    prompt: [
      primary.prompt,
      '这是同一个工程闭环的连续步骤，全部由你按顺序完成，不要等待其他岗位：',
      ...tasks.filter((task) => task !== primary).map((task) => task.prompt),
      '每一步都要以真实命令输出为准；测试失败就修，修完立即复测，直到 exitCode=0 再交付。',
    ].join('\n'),
    acceptance: [
      primary.acceptance,
      ...tasks.filter((task) => task !== primary).map((task) => task.acceptance),
    ].filter(Boolean).join('；') || '测试/构建全部通过且 exitCode=0',
  }]
}

/** 模型写出的预算常常小到没有意义（例如 50 tokens / 1 轮）；抬到安全线而不是直接判死。 */
export function liftSubAgentBudgetToFloor(budget: TaskBudget, floor: TaskBudget): TaskBudget {
  const next: TaskBudget = { ...budget }
  if (next.maxTokens !== undefined && floor.maxTokens !== undefined) {
    next.maxTokens = Math.max(next.maxTokens, floor.maxTokens)
  }
  if (next.maxDurationMs !== undefined && floor.maxDurationMs !== undefined) {
    next.maxDurationMs = Math.max(next.maxDurationMs, floor.maxDurationMs)
  }
  if (next.maxRounds !== undefined && floor.maxRounds !== undefined) {
    next.maxRounds = Math.max(next.maxRounds, floor.maxRounds)
  }
  return next
}

export function parseSubAgentTasks(raw: unknown, budgetFloor: TaskBudget = {}): SubAgentTask[] {
  let value: unknown = raw
  // 模型有时把整个 tasks 数组再 JSON.stringify 一层，甚至把 { tasks: "..." } 当成
  // tasks 参数传进来；逐层剥开，避免合法编队被“不是 JSON 数组”直接打回。
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof value === 'string') {
      const text = value
      try {
        value = JSON.parse(text)
        continue
      } catch {
        try {
          value = JSON.parse(escapeJsonControlChars(text))
          continue
        } catch {
          throw new EabError(EC.VALIDATION, 'tasks 不是合法 JSON 数组')
        }
      }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = (value as Record<string, unknown>).tasks
      if (typeof nested === 'string' || Array.isArray(nested)) {
        value = nested
        continue
      }
    }
    break
  }
  if (!Array.isArray(value)) throw new EabError(EC.VALIDATION, 'tasks 必须是 JSON 数组')
  const tasks = value.map((item, index) => {
    if (!item || typeof item !== 'object') throw new EabError(EC.VALIDATION, `第 ${index + 1} 个子任务不是对象`)
    const record = item as Record<string, unknown>
    const titleText = record.title === undefined ? '' : String(record.title).trim().slice(0, 80)
    const acceptanceText = record.acceptance === undefined ? '' : String(record.acceptance).slice(0, 1200)
    // 有些模型只给 title/acceptance 不给 prompt；不要因此打回整批编队，
    // 用 title 和验收标准补一个最小可执行 prompt，再交给子 Agent 自己展开。
    const prompt = String(record.prompt ?? '').trim()
      || (titleText ? `完成「${titleText}」；验收标准：${acceptanceText || '产出可验证结果'}` : '')
    if (!prompt) throw new EabError(EC.VALIDATION, `第 ${index + 1} 个子任务缺少 prompt`)
    const roleInput = String(record.role ?? 'worker').trim().toLowerCase() || 'worker'
    const roleRaw = normalizeSubAgentRole(roleInput)
    if (!SUB_AGENT_ROLES.includes(roleRaw as (typeof SUB_AGENT_ROLES)[number])) {
      throw new EabError(
        EC.VALIDATION,
        `第 ${index + 1} 个子任务的 role 只能是 ${SUB_AGENT_ROLES.join(' / ')}，当前是 ${roleInput}`,
      )
    }
    const parentKey = record.parentKey === undefined || record.parentKey === null
      ? null
      : String(record.parentKey).trim().slice(0, 40) || null
    const budget = liftSubAgentBudgetToFloor(parseTaskBudget(record.budget), budgetFloor)
    return {
      prompt,
      title: titleText || undefined,
      modelId: record.modelId === undefined ? undefined : String(record.modelId),
      retries: record.retries === undefined ? undefined : Number(record.retries),
      key: record.key === undefined ? undefined : String(record.key).trim().slice(0, 40) || undefined,
      index: record.index === undefined ? undefined : Number(record.index) || undefined,
      role: roleRaw,
      parentKey,
      acceptance: acceptanceText,
      budget: Object.keys(budget).length ? budget : undefined,
      pinned: record.pinned === true || record.pinned === 'true',
    }
  })
  return mergeEngineeringClosurePipeline(mergeDependentEngineeringTasks(tasks))
}
