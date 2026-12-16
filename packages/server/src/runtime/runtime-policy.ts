/**
 * 回合 Runtime 策略（R1）。
 *
 * 把原先散落在 chat.ts、岗位卡和 config 里的轮次、时长、工具次数、token、
 * 首 Token 与无进展阈值收成一份可审计的预算。解析顺序固定为：
 * 显式任务预算 > 岗位卡 > 意图档 > 系统默认；同名字段一律取更紧的值，
 * 不允许下层把上层已经收紧的预算放宽。
 */

export type RuntimeProfile = 'chat' | 'research' | 'project' | 'desktop' | 'agent'

export type RuntimeContextPolicy = {
  readonly maxContextTokens: number
  readonly maxOutputTokens: number
  readonly reserveTokens: number
}

export type RuntimeBreakerPolicy = {
  readonly failureThreshold: number
  readonly openMs: number
  readonly halfOpenProbes: number
}

export type RuntimePolicy = {
  readonly profile: RuntimeProfile
  readonly maxRounds: number
  /** 预留的“步骤”口径，便于以后把一次模型+多次工具算作一步；R1 只记录不强制。 */
  readonly maxSteps: number
  readonly maxToolCalls: number
  readonly maxDurationMs: number
  /** 本回合累计 prompt + completion 的硬预算；undefined 表示不按 token 停。 */
  readonly maxTokens?: number
  readonly maxCost?: number
  readonly firstTokenMs: number
  readonly noProgressMs: number
  readonly context: RuntimeContextPolicy
  readonly breaker: RuntimeBreakerPolicy
  /** 哪些层参与了本次取更紧值，写进 turn.meta 便于排查“为什么只有 4 轮”。 */
  readonly sources: readonly string[]
}

export type RuntimePolicyOverrides = {
  readonly maxRounds?: number
  readonly maxSteps?: number
  readonly maxToolCalls?: number
  readonly maxDurationMs?: number
  readonly maxTokens?: number
  readonly maxCost?: number
  readonly firstTokenMs?: number
  readonly noProgressMs?: number
  readonly context?: Partial<RuntimeContextPolicy>
  readonly breaker?: Partial<RuntimeBreakerPolicy>
}

export type ResolveRuntimePolicyInput = {
  readonly profile?: RuntimeProfile
  /** 显式任务预算，优先级最高。 */
  readonly explicit?: RuntimePolicyOverrides
  /** 岗位卡预算，例如 researcher / builder / critic。 */
  readonly jobCard?: RuntimePolicyOverrides
  /** 意图档预算，例如工程/项目意图。 */
  readonly intent?: RuntimePolicyOverrides
}

const DEFAULT_CONTEXT: RuntimeContextPolicy = {
  maxContextTokens: 56_000,
  maxOutputTokens: 8_000,
  reserveTokens: 2_000,
}

const DEFAULT_BREAKER: RuntimeBreakerPolicy = {
  failureThreshold: 3,
  openMs: 60_000,
  halfOpenProbes: 1,
}

const BASE: Omit<RuntimePolicy, 'profile' | 'sources'> = {
  maxRounds: 4,
  maxSteps: 8,
  maxToolCalls: 48,
  maxDurationMs: 180_000,
  maxTokens: 400_000,
  firstTokenMs: 60_000,
  noProgressMs: 90_000,
  context: DEFAULT_CONTEXT,
  breaker: DEFAULT_BREAKER,
}

const PROFILE_DEFAULTS: Record<RuntimeProfile, RuntimePolicy> = {
  chat: {
    ...BASE,
    profile: 'chat',
    sources: ['system:chat'],
  },
  research: {
    ...BASE,
    profile: 'research',
    maxRounds: 12,
    maxSteps: 16,
    maxToolCalls: 80,
    maxDurationMs: 900_000,
    maxTokens: 600_000,
    noProgressMs: 120_000,
    sources: ['system:research'],
  },
  project: {
    ...BASE,
    profile: 'project',
    maxRounds: 60,
    maxSteps: 120,
    maxToolCalls: 160,
    maxDurationMs: 1_800_000,
    maxTokens: 1_500_000,
    firstTokenMs: 90_000,
    noProgressMs: 300_000,
    sources: ['system:project'],
  },
  /**
   * 操作本机电脑：一次任务通常是「打开应用 → 读界面 → 点若干个控件 → 截图确认」，
   * chat 的 4 轮会在第三下按键就被截断。这里给到 24 轮，仍受工具次数与总时长约束。
   */
  desktop: {
    ...BASE,
    profile: 'desktop',
    maxRounds: 24,
    maxSteps: 32,
    maxToolCalls: 48,
    maxDurationMs: 300_000,
    maxTokens: 500_000,
    firstTokenMs: 60_000,
    noProgressMs: 120_000,
    sources: ['system:desktop'],
  },
  agent: {
    ...BASE,
    profile: 'agent',
    // 子 Agent 的真实上限来自岗位卡；这里只做兜底，必须比岗位卡宽，
    // 否则 builder 的 120 轮会被系统默认的 12 轮先截断。
    maxRounds: 2_000,
    maxSteps: 2_000,
    maxToolCalls: 200,
    maxDurationMs: 1_800_000,
    maxTokens: undefined,
    noProgressMs: 300_000,
    sources: ['system:agent'],
  },
}

function tighterNumber(current: number, next: number | undefined): number {
  if (next === undefined || !Number.isFinite(next) || next < 0) return current
  return Math.min(current, next)
}

function mergeLayer(
  base: RuntimePolicy,
  layer: RuntimePolicyOverrides | undefined,
  source: string,
): RuntimePolicy {
  if (!layer) return base
  return {
    ...base,
    maxRounds: tighterNumber(base.maxRounds, layer.maxRounds),
    maxSteps: tighterNumber(base.maxSteps, layer.maxSteps),
    maxToolCalls: tighterNumber(base.maxToolCalls, layer.maxToolCalls),
    maxDurationMs: tighterNumber(base.maxDurationMs, layer.maxDurationMs),
    maxTokens:
      layer.maxTokens === undefined
        ? base.maxTokens
        : base.maxTokens === undefined
          ? layer.maxTokens
          : Math.min(base.maxTokens, layer.maxTokens),
    maxCost:
      layer.maxCost === undefined
        ? base.maxCost
        : base.maxCost === undefined
          ? layer.maxCost
          : Math.min(base.maxCost, layer.maxCost),
    firstTokenMs: tighterNumber(base.firstTokenMs, layer.firstTokenMs),
    noProgressMs: tighterNumber(base.noProgressMs, layer.noProgressMs),
    context: {
      ...base.context,
      maxContextTokens: tighterNumber(
        base.context.maxContextTokens,
        layer.context?.maxContextTokens,
      ),
      maxOutputTokens: tighterNumber(
        base.context.maxOutputTokens,
        layer.context?.maxOutputTokens,
      ),
      reserveTokens: Math.max(
        base.context.reserveTokens,
        layer.context?.reserveTokens ?? base.context.reserveTokens,
      ),
    },
    breaker: {
      ...base.breaker,
      failureThreshold: tighterNumber(
        base.breaker.failureThreshold,
        layer.breaker?.failureThreshold,
      ),
      openMs: Math.max(base.breaker.openMs, layer.breaker?.openMs ?? base.breaker.openMs),
      halfOpenProbes: tighterNumber(
        base.breaker.halfOpenProbes,
        layer.breaker?.halfOpenProbes,
      ),
    },
    sources: [...base.sources, source],
  }
}

export function resolveRuntimePolicy(input: ResolveRuntimePolicyInput = {}): RuntimePolicy {
  const profile = input.profile ?? 'chat'
  let policy = PROFILE_DEFAULTS[profile]
  policy = mergeLayer(policy, input.intent, 'intent')
  policy = mergeLayer(policy, input.jobCard, 'job_card')
  policy = mergeLayer(policy, input.explicit, 'explicit')
  return policy
}

/** 只保留能进 JSON meta 的标量，避免把函数或运行时对象写进数据库。 */
export function runtimePolicyForMeta(policy: RuntimePolicy | undefined): Record<string, unknown> | null {
  if (!policy) return null
  return {
    profile: policy.profile,
    maxRounds: policy.maxRounds,
    maxSteps: policy.maxSteps,
    maxToolCalls: policy.maxToolCalls,
    maxDurationMs: policy.maxDurationMs,
    maxTokens: policy.maxTokens ?? null,
    maxCost: policy.maxCost ?? null,
    firstTokenMs: policy.firstTokenMs,
    noProgressMs: policy.noProgressMs,
    context: policy.context,
    breaker: policy.breaker,
    sources: policy.sources,
  }
}
