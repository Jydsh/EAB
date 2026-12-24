import { describe, expect, it } from 'vitest'
import {
  assertModelTokenLimits,
  contextLimitField,
  optionalIntField,
} from '../src/model/model-config.js'
import {
  promptContextFor,
  toolResultBudgetForChat,
} from '../src/chat/chat-model-budget.js'

/**
 * 上下文上限的 0 语义：0 = 不设限（不裁剪历史），留空 = 按 32K 默认值。
 * 两件事必须同时成立，否则用户填 0 会被静默当成 32K，等于没实现。
 */
describe('contextLimitField', () => {
  it('接受 0 表示不设限', () => {
    expect(contextLimitField(0, 'maxContext')).toBe(0)
    expect(contextLimitField('0', 'maxContext')).toBe(0)
  })

  it('留空仍是 null，和 0 区分开', () => {
    expect(contextLimitField(null, 'maxContext')).toBeNull()
    expect(contextLimitField('', 'maxContext')).toBeNull()
    expect(contextLimitField(undefined, 'maxContext')).toBeUndefined()
  })

  it('负数与非整数一律拒绝', () => {
    expect(() => contextLimitField(-1, 'maxContext')).toThrow()
    expect(() => contextLimitField(1.5, 'maxContext')).toThrow()
    expect(() => contextLimitField('abc', 'maxContext')).toThrow()
  })

  it('输出上限与 embeddingDim 仍不接受 0', () => {
    expect(() => optionalIntField(0, 'maxOutputTokens')).toThrow()
    expect(() => optionalIntField(0, 'embeddingDim')).toThrow()
    expect(optionalIntField(4096, 'maxOutputTokens')).toBe(4096)
  })
})

describe('assertModelTokenLimits 的 0 语义', () => {
  it('上下文填 0 时即便输出更大也不报错（不再按 32K 折算）', () => {
    expect(() => assertModelTokenLimits(0, 65_536, 'chat')).not.toThrow()
    expect(() => assertModelTokenLimits(0, null, 'chat')).not.toThrow()
  })

  it('留空仍按 32K / 4K 比较', () => {
    expect(() => assertModelTokenLimits(null, null, 'chat')).not.toThrow()
    expect(() => assertModelTokenLimits(null, 65_536, 'chat')).toThrow()
    expect(() => assertModelTokenLimits(200_000, 8_192, 'chat')).not.toThrow()
    expect(() => assertModelTokenLimits(8_192, 8_192, 'chat')).toThrow()
  })
})

describe('不设限时的预算', () => {
  it('上下文 0 不再把工具结果预算压到最小', () => {
    // 0 走减法会得到 0，退化成 4000 字符最小预算，等于把“不设限”变成“最紧”。
    expect(toolResultBudgetForChat(0, 4_096, false)).toBe(32_000)
    expect(toolResultBudgetForChat(0, 4_096, true)).toBe(16_000)
  })

  it('正常上限仍按比例给预算', () => {
    expect(toolResultBudgetForChat(32_768, 4_096, false)).toBe(22_937)
    expect(toolResultBudgetForChat(8_192, 4_096, false)).toBe(4_000)
  })

  it('0 原样透传给压缩调用方，由调用方判定跳过压缩', () => {
    expect(promptContextFor(0, false)).toBe(0)
    expect(promptContextFor(0, true)).toBe(0)
    expect(promptContextFor(200_000, true)).toBe(56_000)
  })
})
