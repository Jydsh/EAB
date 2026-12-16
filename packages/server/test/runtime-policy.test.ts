import { describe, expect, it } from 'vitest'
import { resolveRuntimePolicy } from '../src/runtime/runtime-policy.js'

describe('RuntimePolicy', () => {
  it('操作本机电脑拿到 24 轮，不会被 chat 的 4 轮在第三下按键就截断', () => {
    const policy = resolveRuntimePolicy({ profile: 'desktop' })
    expect(policy.maxRounds).toBe(24)
    expect(policy.maxToolCalls).toBe(48)
    expect(policy.maxDurationMs).toBe(300_000)
    // 仍然受 chat 层的工具次数与时长配置收紧：桌面回合不能变成无限循环。
    const tightened = resolveRuntimePolicy({
      profile: 'desktop',
      explicit: { maxToolCalls: 12, maxDurationMs: 60_000 },
    })
    expect(tightened.maxToolCalls).toBe(12)
    expect(tightened.maxDurationMs).toBe(60_000)
  })

  it('普通问答保持 4 轮、48 次工具和 400K token 的保守预算', () => {
    const policy = resolveRuntimePolicy({ profile: 'chat' })
    expect(policy.maxRounds).toBe(4)
    expect(policy.maxToolCalls).toBe(48)
    expect(policy.maxTokens).toBe(400_000)
    expect(policy.noProgressMs).toBe(90_000)
  })

  it('工程意图拿到更长轮次和更多工具，但不是无限', () => {
    const policy = resolveRuntimePolicy({ profile: 'project' })
    expect(policy.maxRounds).toBe(60)
    expect(policy.maxToolCalls).toBe(160)
    expect(policy.maxDurationMs).toBe(1_800_000)
    expect(policy.maxTokens).toBe(1_500_000)
  })

  it('显式预算与岗位卡取更紧值，不能被下层放宽', () => {
    const policy = resolveRuntimePolicy({
      profile: 'agent',
      jobCard: { maxRounds: 40, maxTokens: 120_000, maxToolCalls: 200 },
      explicit: { maxRounds: 8, maxTokens: 300_000 },
    })
    expect(policy.maxRounds).toBe(8)
    expect(policy.maxTokens).toBe(120_000)
    expect(policy.maxToolCalls).toBe(200)
  })

  it('子 Agent 的系统兜底比岗位卡宽，不会把 builder 的 120 轮截成 12 轮', () => {
    const policy = resolveRuntimePolicy({
      profile: 'agent',
      explicit: { maxRounds: 120, maxTokens: 400_000 },
    })
    expect(policy.maxRounds).toBe(120)
    expect(policy.maxTokens).toBe(400_000)
  })

  it('上下文预算收紧时保留量不能被放宽', () => {
    const policy = resolveRuntimePolicy({
      profile: 'chat',
      explicit: { context: { maxContextTokens: 32_000, reserveTokens: 6_000 } },
    })
    expect(policy.context.maxContextTokens).toBe(32_000)
    expect(policy.context.reserveTokens).toBe(6_000)
  })

  it('成本预算按元合并，取更紧值且不被下层放宽', () => {
    const policy = resolveRuntimePolicy({
      profile: 'chat',
      jobCard: { maxCost: 0.5 },
      explicit: { maxCost: 1 },
    })
    expect(policy.maxCost).toBe(0.5)
    expect(resolveRuntimePolicy({ profile: 'chat', explicit: { maxCost: 0.02 } }).maxCost).toBe(0.02)
    expect(resolveRuntimePolicy({ profile: 'chat' }).maxCost).toBeUndefined()
  })
})
