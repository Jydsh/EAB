import { describe, expect, it } from 'vitest'
import {
  computerActionFingerprint,
  createComputerActionTrace,
  dedupeWindowFor,
  isReadonlyComputerAction,
  isTransientComputerError,
  summarizeComputerOutcome,
} from '../../desktop/computer-idempotency.mjs'

describe('dedupeWindowFor', () => {
  it('副作用动作有窗口，读动作和滚动没有', () => {
    expect(dedupeWindowFor('click', {})).toBeGreaterThan(0)
    expect(dedupeWindowFor('type', { text: '137*268=' })).toBeGreaterThan(0)
    expect(dedupeWindowFor('axSnapshot', {})).toBe(0)
    expect(dedupeWindowFor('scroll', { x: 1, y: 2 })).toBe(0)
    expect(dedupeWindowFor('key', { key: 'down' })).toBe(0)
  })

  it('observe 与 force 明确要求最新状态时不走缓存', () => {
    expect(dedupeWindowFor('click', { observe: true })).toBe(0)
    expect(dedupeWindowFor('click', { force: true })).toBe(0)
  })

  it('单字符输入且没指定目标时不拦，避免不同输入框里连敲同一个字母被吞', () => {
    expect(dedupeWindowFor('type', { text: 'a' })).toBe(0)
    expect(dedupeWindowFor('type', { text: 'a', target: '记事本' })).toBeGreaterThan(0)
    expect(dedupeWindowFor('type', { text: 'abc' })).toBeGreaterThan(0)
  })
})

describe('computerActionFingerprint', () => {
  it('忽略只影响回传的参数，参数顺序不影响结果', () => {
    const a = computerActionFingerprint('click', { x: 10, y: 20, observe: true, sessionId: 's1' })
    const b = computerActionFingerprint('click', { y: 20, x: 10, sessionId: 's2' })
    expect(a).toBe(b)
  })

  it('坐标或文本不同即视为不同动作', () => {
    expect(computerActionFingerprint('click', { x: 10, y: 20 }))
      .not.toBe(computerActionFingerprint('click', { x: 10, y: 21 }))
    expect(computerActionFingerprint('type', { text: '137*268=' }))
      .not.toBe(computerActionFingerprint('type', { text: '137*269=' }))
  })

  it('动作名参与指纹，click 不会和 axClick 撞车', () => {
    expect(computerActionFingerprint('click', { x: 1 })).not.toBe(computerActionFingerprint('axClick', { x: 1 }))
  })
})

describe('createComputerActionTrace', () => {
  it('窗口内重复命中，窗口外不再命中', () => {
    let clock = 1_000
    const trace = createComputerActionTrace({ now: () => clock })
    trace.note('chat_1', 'click\u0000x=10', { ok: true, via: 'ax' })
    clock += 2_000
    expect(trace.find('chat_1', 'click\u0000x=10', 6_000)?.ok).toBe(true)
    clock += 5_000
    expect(trace.find('chat_1', 'click\u0000x=10', 6_000)).toBeNull()
  })

  it('失败的记录不算重复，换了会话也不串', () => {
    let clock = 1_000
    const trace = createComputerActionTrace({ now: () => clock })
    trace.note('chat_1', 'click\u0000x=10', { ok: false, error: { status: 'internal' } })
    clock += 500
    expect(trace.find('chat_1', 'click\u0000x=10', 6_000)?.ok).toBe(false)
    trace.note('chat_1', 'type\u0000text=abc', { ok: true })
    expect(trace.find('chat_2', 'type\u0000text=abc', 6_000)).toBeNull()
  })

  it('记录过期自动清理，不会无限长', () => {
    let clock = 1_000
    const trace = createComputerActionTrace({ now: () => clock, ttlMs: 10_000 })
    for (let index = 0; index < 5; index += 1) {
      trace.note('chat_1', `click\u0000x=${index}`, { ok: true })
      clock += 3_000
    }
    expect(trace.snapshot().length).toBeLessThan(5)
  })
})

describe('summarizeComputerOutcome', () => {
  it('只留人能看懂的结果字段，空值剔除', () => {
    expect(summarizeComputerOutcome({ ok: true, via: 'ax', windowId: 0, title: '', note: 'x' }))
      .toEqual({ via: 'ax', windowId: 0 })
    expect(summarizeComputerOutcome(null)).toBeNull()
  })
})

describe('isTransientComputerError', () => {
  it('忙、超时、RPC 归为瞬时错误，逻辑错误不算', () => {
    expect(isTransientComputerError({ message: '电脑操作超时' })).toBe(true)
    expect(isTransientComputerError({ message: '目标应用没有响应' })).toBe(true)
    expect(isTransientComputerError({ message: '找不到控件 ref=e9' })).toBe(false)
    expect(isTransientComputerError(null)).toBe(false)
  })

  it('只有读动作允许自动重试', () => {
    expect(isReadonlyComputerAction('axSnapshot')).toBe(true)
    expect(isReadonlyComputerAction('axFind')).toBe(true)
    expect(isReadonlyComputerAction('click')).toBe(false)
    expect(isReadonlyComputerAction('type')).toBe(false)
  })
})
