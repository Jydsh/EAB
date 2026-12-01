/**
 * 进程内熔断注册表（R1）。
 *
 * 只服务单机单进程；跨实例共享需要后续换成 Redis/协调层。
 * key 约定：model:{provider}:{model}、tool:{toolId}、plugin:{pluginId}。
 * 只有 transient / unknown_side_effect 计入熔断；permanent、cancelled、fixable、
 * resource 不打开熔断，避免把参数写错或用户取消当成上游故障。
 */

import type { RuntimeErrorCategory } from './error-classifier.js'

export type BreakerState = 'closed' | 'open' | 'half_open'

export type BreakerPolicy = {
  readonly failureThreshold: number
  readonly openMs: number
  readonly halfOpenProbes: number
  readonly maxOpenMs: number
}

export type BreakerEntrySnapshot = {
  readonly key: string
  readonly state: BreakerState
  readonly failures: number
  readonly openedUntil: number
  readonly halfOpenInFlight: number
  readonly openCount: number
  readonly lastCategory: RuntimeErrorCategory | null
}

export type BreakerDecision = {
  readonly allowed: boolean
  readonly state: BreakerState
  readonly retryAfterMs: number
}

export const DEFAULT_BREAKER_POLICY: BreakerPolicy = {
  failureThreshold: 3,
  openMs: 60_000,
  halfOpenProbes: 1,
  maxOpenMs: 300_000,
}

type Entry = {
  state: BreakerState
  failures: number
  openedUntil: number
  halfOpenInFlight: number
  openCount: number
  lastCategory: RuntimeErrorCategory | null
}

function copyEntry(key: string, entry: Entry): BreakerEntrySnapshot {
  return {
    key,
    state: entry.state,
    failures: entry.failures,
    openedUntil: entry.openedUntil,
    halfOpenInFlight: entry.halfOpenInFlight,
    openCount: entry.openCount,
    lastCategory: entry.lastCategory,
  }
}

export class RuntimeBreakerRegistry {
  private readonly entries = new Map<string, Entry>()
  readonly policy: BreakerPolicy

  constructor(policy: Partial<BreakerPolicy> = {}) {
    this.policy = { ...DEFAULT_BREAKER_POLICY, ...policy }
  }

  private read(key: string): Entry {
    const existing = this.entries.get(key)
    if (existing) return existing
    const created: Entry = {
      state: 'closed',
      failures: 0,
      openedUntil: 0,
      halfOpenInFlight: 0,
      openCount: 0,
      lastCategory: null,
    }
    this.entries.set(key, created)
    return created
  }

  /** 调用前问一次；open 期间直接拒绝，冷却结束后进入半开只放一个探针。 */
  canAttempt(key: string, now: number = Date.now()): BreakerDecision {
    const entry = this.read(key)
    if (entry.state === 'closed') {
      return { allowed: true, state: 'closed', retryAfterMs: 0 }
    }
    if (entry.state === 'open') {
      if (now < entry.openedUntil) {
        return { allowed: false, state: 'open', retryAfterMs: entry.openedUntil - now }
      }
      entry.state = 'half_open'
      entry.halfOpenInFlight = 0
    }
    if (entry.halfOpenInFlight >= this.policy.halfOpenProbes) {
      return { allowed: false, state: 'half_open', retryAfterMs: 1_000 }
    }
    entry.halfOpenInFlight += 1
    return { allowed: true, state: 'half_open', retryAfterMs: 0 }
  }

  /** 成功一次就关闭熔断并清零连续失败。 */
  noteSuccess(key: string): void {
    this.entries.delete(key)
  }

  /** 失败一次；返回最新快照，调用方可以把 state 写进日志/事件。 */
  noteFailure(
    key: string,
    category: RuntimeErrorCategory,
    now: number = Date.now(),
  ): BreakerEntrySnapshot {
    const entry = this.read(key)
    entry.lastCategory = category
    if (!breakerEligible(category)) {
      // 非熔断类失败（参数错、无权限、用户取消、资源忙）不增加连续失败。
      // 如果这次恰好是半开探针，探针已经结束，必须回到 closed，否则半开名额会永久占住。
      if (entry.state === 'half_open') {
        entry.state = 'closed'
        entry.failures = 0
        entry.halfOpenInFlight = 0
      }
      return copyEntry(key, entry)
    }

    if (entry.state === 'half_open') {
      this.open(entry, now)
      return copyEntry(key, entry)
    }

    entry.failures += 1
    if (entry.failures >= this.policy.failureThreshold) {
      this.open(entry, now)
    }
    return copyEntry(key, entry)
  }

  private open(entry: Entry, now: number): void {
    entry.state = 'open'
    entry.openCount += 1
    const backoff = this.policy.openMs * 5 ** Math.max(0, entry.openCount - 1)
    entry.openedUntil = now + Math.min(this.policy.maxOpenMs, backoff)
    entry.failures = this.policy.failureThreshold
    entry.halfOpenInFlight = 0
  }

  snapshot(key: string): BreakerEntrySnapshot | null {
    const entry = this.entries.get(key)
    return entry ? copyEntry(key, entry) : null
  }

  list(): BreakerEntrySnapshot[] {
    return [...this.entries.entries()].map(([key, entry]) => copyEntry(key, entry))
  }

  /** 测试和运维排查用；生产请求路径不调用。 */
  reset(key?: string): void {
    if (key === undefined) this.entries.clear()
    else this.entries.delete(key)
  }
}

export function breakerEligible(category: RuntimeErrorCategory): boolean {
  return category === 'transient' || category === 'unknown_side_effect'
}

export const breakerKey = {
  model: (providerOrModel: string, model?: string, scope?: string): string =>
    scope
      ? `model:${scope}:${providerOrModel}${model === undefined ? '' : `:${model}`}`
      : model === undefined
        ? `model:${providerOrModel}`
        : `model:${providerOrModel}:${model}`,
  tool: (toolId: string, scope?: string): string => (scope ? `tool:${scope}:${toolId}` : `tool:${toolId}`),
  plugin: (pluginId: string, scope?: string): string => (scope ? `plugin:${scope}:${pluginId}` : `plugin:${pluginId}`),
}

/** 进程级单例；R1 先保证单机不重复打一个已经明确的坏依赖。 */
export const runtimeBreaker = new RuntimeBreakerRegistry()
