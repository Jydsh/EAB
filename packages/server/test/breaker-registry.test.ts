import { describe, expect, it } from 'vitest'
import { RuntimeBreakerRegistry, breakerKey } from '../src/runtime/breaker-registry.js'

describe('Runtime 熔断注册表', () => {
  it('连续 3 次瞬时失败打开 60 秒，冷却后只放一个半开探针', () => {
    const breaker = new RuntimeBreakerRegistry()
    const key = breakerKey.tool('web.search')
    let now = 1_000

    expect(breaker.canAttempt(key, now).allowed).toBe(true)
    breaker.noteFailure(key, 'transient', now)
    breaker.noteFailure(key, 'transient', now)
    breaker.noteFailure(key, 'transient', now)

    const open = breaker.snapshot(key)
    expect(open?.state).toBe('open')
    expect(open?.openedUntil).toBe(now + 60_000)
    expect(breaker.canAttempt(key, now + 1).allowed).toBe(false)

    now += 60_000
    expect(breaker.canAttempt(key, now).allowed).toBe(true)
    expect(breaker.canAttempt(key, now).allowed).toBe(false)

    breaker.noteSuccess(key)
    expect(breaker.snapshot(key)).toBeNull()
    expect(breaker.canAttempt(key, now).allowed).toBe(true)
  })

  it('永久错误、参数错误和取消不打开熔断', () => {
    const breaker = new RuntimeBreakerRegistry()
    const key = breakerKey.model('model-1')
    for (let i = 0; i < 10; i += 1) breaker.noteFailure(key, 'permanent')
    for (let i = 0; i < 10; i += 1) breaker.noteFailure(key, 'fixable')
    breaker.noteFailure(key, 'cancelled')
    expect(breaker.snapshot(key)?.state).toBe('closed')
  })

  it('半开探针因用户取消结束时回到 closed，不会永久占住探针', () => {
    const breaker = new RuntimeBreakerRegistry()
    const key = breakerKey.model('model-2')
    let now = 0
    for (let i = 0; i < 3; i += 1) breaker.noteFailure(key, 'transient', now)
    now += 60_000
    expect(breaker.canAttempt(key, now).allowed).toBe(true)
    breaker.noteFailure(key, 'cancelled', now)
    expect(breaker.canAttempt(key, now).state).toBe('closed')
    expect(breaker.canAttempt(key, now).allowed).toBe(true)
  })

  it('第二次打开按 60→300 秒指数退避，封顶 300 秒', () => {
    const breaker = new RuntimeBreakerRegistry()
    const key = breakerKey.tool('browser')
    let now = 0
    for (let i = 0; i < 3; i += 1) breaker.noteFailure(key, 'transient', now)
    now += 60_000
    breaker.canAttempt(key, now)
    breaker.noteFailure(key, 'transient', now)
    expect(breaker.snapshot(key)?.openedUntil).toBe(now + 300_000)
  })

  it('熔断键按公司隔离，一家公司的坏依赖不拖累其他公司', () => {
    const breaker = new RuntimeBreakerRegistry()
    const companyA = breakerKey.model('shared-route:model-1', undefined, 'company-a')
    const companyB = breakerKey.model('shared-route:model-1', undefined, 'company-b')
    for (let i = 0; i < 3; i += 1) breaker.noteFailure(companyA, 'transient')
    expect(breaker.snapshot(companyA)?.state).toBe('open')
    expect(breaker.snapshot(companyB)).toBeNull()
    expect(breaker.canAttempt(companyB).allowed).toBe(true)
  })

  it('写工具副作用未知也计入熔断，但仍然不重试', () => {
    const breaker = new RuntimeBreakerRegistry()
    const key = breakerKey.tool('workspace.write')
    breaker.noteFailure(key, 'unknown_side_effect')
    breaker.noteFailure(key, 'unknown_side_effect')
    breaker.noteFailure(key, 'unknown_side_effect')
    expect(breaker.snapshot(key)?.state).toBe('open')
  })
})
