import { EC, EabError } from '@eab/domain'
import {
  DEFAULT_MODEL_MAX_CONTEXT,
  DEFAULT_MODEL_MAX_OUTPUT,
  MODEL_CAPABILITIES,
  MODEL_ENDPOINT_KINDS,
} from './model-registry.js'
import { readThinkingConfig, storedThinkingConfig } from '../runtime/thinking.js'

/** 模型配置归一化：思考档位落到存储形态；空思考字段直接移除。 */
export function normalizeModelConfig(config: Record<string, unknown>): Record<string, unknown> {
  const next = { ...config }
  const thinking = readThinkingConfig(next.thinking)
  const stored = storedThinkingConfig(thinking)
  if (stored) next.thinking = stored
  else delete next.thinking
  return next
}

export function stringArrayField(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new EabError(EC.VALIDATION, `${field} 必须是数组`)
  return value.map(String)
}

export function optionalIntField(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw new EabError(EC.VALIDATION, `${field} 必须是正整数`)
  return Math.trunc(number)
}

/**
 * 上下文上限允许 0，且 0 与留空含义不同：
 * - 留空（null）→ 按 32K 默认值参与预算与压缩；
 * - 0 → 不设限：不裁剪历史，交给上游按模型真实窗口处理。
 * 只有在用户显式选择“不设限”时才走 0，所以不能靠默认值兜底。
 */
export function contextLimitField(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const number = Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) {
    throw new EabError(EC.VALIDATION, `${field} 必须是 0 或正整数`)
  }
  return number
}

/** 单价允许 0（表示未配置）；负数和非整数一律拒绝，避免页面填出负数成本。 */
export function nonNegativeIntField(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return 0
  const number = Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) {
    throw new EabError(EC.VALIDATION, `${field} 必须是 0 或正整数`)
  }
  return number
}

/**
 * 对话模型留空时按 32K / 4K 默认值参与预算，因此校验也要按生效值比较；
 * 非对话端点只在两个值都填写时沿用原来的比较。
 * 上下文上限为 0 表示不设限，此时不存在“输出顶到上下文”的冲突，直接放行。
 */
export function assertModelTokenLimits(
  maxContext: number | null,
  maxOutputTokens: number | null,
  endpointKind: string,
): void {
  if (maxContext === 0) return
  const effectiveMaxContext = maxContext ?? DEFAULT_MODEL_MAX_CONTEXT
  const effectiveMaxOutput = maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT
  const bothConfigured = maxContext !== null && maxOutputTokens !== null
  const chatLike = endpointKind === 'chat' || endpointKind === 'systemone'
  if (
    (bothConfigured && maxOutputTokens >= maxContext) ||
    (chatLike && effectiveMaxOutput >= effectiveMaxContext)
  ) {
    throw new EabError(EC.VALIDATION, '输出上限必须小于上下文上限', {
      hint: '上下文上限包含输入与输出；留空时上下文按 32768、输出按 4096 计算，上下文填 0 表示不设限。',
    })
  }
}

export function validateEndpointKind(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const kind = String(value)
  if (!(MODEL_ENDPOINT_KINDS as readonly string[]).includes(kind)) {
    throw new EabError(EC.VALIDATION, `endpointKind 只能是 ${MODEL_ENDPOINT_KINDS.join(' / ')}`)
  }
  return kind
}

export function validateCapabilityList(value: unknown): string[] | undefined {
  const list = stringArrayField(value, 'capabilities')
  if (list === undefined) return undefined
  const unknown = list.filter((item) => !(MODEL_CAPABILITIES as readonly string[]).includes(item))
  if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知能力：${unknown.join('、')}`)
  return list
}
