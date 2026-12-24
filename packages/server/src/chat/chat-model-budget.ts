/**
 * 模型故障转移提示，以及上下文 / 工具结果预算、工具表去重、批次预览纯函数簇。
 *
 * 从 routes/chat.ts 外迁：纯输入 → 纯结构 / 文本，不碰 DB、全局状态或模块级可变 Map。
 */
import { isPluginModelId } from '../plugin/plugin-models.js'

/**
 * 故障转移后是否把接替模型写回会话。
 *
 * 插件模型失败会被健康表长期排除，写回可避免下一轮再撞一遍；
 * 本地/自建模型的一次失败是临时的，不应改变用户显式选择的模型。
 */
export function shouldPersistFailoverModel(fallbackFromModelId?: string | null): boolean {
  return Boolean(fallbackFromModelId && isPluginModelId(fallbackFromModelId))
}

/**
 * 故障转移提示：区分“插件模型长期不可用”和“本地/自建模型这一轮没返回结果”。
 * 后者下一次仍会优先尝试原模型，不能写成“暂时不可用”让用户以为模型坏了。
 */
export function modelFailoverNotice(change: {
  fromModelId: string
  toModelId: string
  fromModelName: string
  toModelName: string
  reason: string
}): string {
  const reason = String(change.reason || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (isPluginModelId(change.fromModelId)) {
    return `当前模型「${change.fromModelName}」本次调用失败${reason ? `（${reason}）` : ''}，已切换到「${change.toModelName}」。\n\n`
  }
  return `当前模型「${change.fromModelName}」本次没有返回可用结果${reason ? `（${reason}）` : ''}，已临时切换到「${change.toModelName}」。下一条消息会继续优先尝试「${change.fromModelName}」。\n\n`
}

/**
 * 单条工具结果可以注入多少字符；输入预算越大，允许的工具结果越大，但硬顶 32K。
 * 上下文上限填 0 表示不设限，此时不能再按减法算出 0 而退化到最小预算，直接给硬顶。
 */
function toolResultBudgetFor(maxContext: number, maxOutputTokens: number): number {
  if (maxContext <= 0) return 32_000
  const inputBudgetTokens = Math.max(0, maxContext - maxOutputTokens)
  return Math.max(4_000, Math.min(32_000, Math.floor(inputBudgetTokens * 0.8)))
}

/**
 * 数据查数的交互回合不需要背完整历史：旧工具轮次和旧对话每轮都要重新 prefill，
 * 109K prompt 的下一轮首字会被拖到几十秒。把这类回合压到 56K token 以内，
 * 只保留最近一组工具结果和与当前问题直接相关的上下文；普通写作/代码回合不受影响。
 */
export function promptContextFor(maxContext: number, dataQuestion: boolean): number {
  if (!dataQuestion) return maxContext
  return Math.min(maxContext, 56_000)
}

/** 数据回合的单条工具结果上限；超过部分仍落批次，模型需要精确明细时走 batch_read。 */
export function toolResultBudgetForChat(maxContext: number, maxOutputTokens: number, dataQuestion: boolean): number {
  const budget = toolResultBudgetFor(maxContext, maxOutputTokens)
  return dataQuestion ? Math.min(budget, 16_000) : budget
}

/** 工具表按函数名去重；重复 schema 不只是多花 token，也会让前缀缓存更容易错位。 */
export function dedupeToolSpecs<T extends { function: { name: string } }>(specs: readonly T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const spec of specs) {
    const name = spec.function?.name
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push(spec)
  }
  return out
}

/**
 * 落批次后的结果预览：表头只写一次，每行压成一行 TSV。
 * 同样字符预算下，TSV 能给出完整、可解析的真实行；原先只截 JSON 前缀，模型看到的是碎片，
 * 反而会“补全”出并不存在的明细（例如整月每天复制同一个时长）。
 */
export function batchPreviewTable(
  rows: Array<Record<string, unknown>>,
  columns: string[],
  maxChars: number,
): { text: string; shown: number } {
  const cols = columns.length > 0 ? columns : Object.keys(rows[0] ?? {})
  const header = cols.join('\t')
  const lines = [header]
  let used = header.length
  let shown = 0
  for (const row of rows) {
    const line = cols
      .map((col) => String(row?.[col] ?? '').replace(/[\t\r\n]+/g, ' ').trim().slice(0, 40))
      .join('\t')
    if (used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
    shown += 1
  }
  return { text: lines.join('\n'), shown }
}
