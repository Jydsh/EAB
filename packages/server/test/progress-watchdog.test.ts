import { describe, expect, it } from 'vitest'
import { createProgressWatchdog } from '../src/runtime/progress-watchdog.js'

function clock(start = 0) {
  let value = start
  return {
    now: () => value,
    set: (next: number) => { value = next },
    add: (ms: number) => { value += ms },
  }
}

describe('进展看门狗', () => {
  it('首 Token 超时只提示，不提前中止', () => {
    const c = clock()
    const watchdog = createProgressWatchdog({
      firstTokenMs: 60_000,
      noProgressMs: 90_000,
      noticeEveryMs: 30_000,
      now: c.now,
    })
    watchdog.start()
    watchdog.waitFor('model')
    expect(watchdog.check(c.now()).notice).toBeNull()
    c.set(60_000)
    expect(watchdog.check(c.now()).notice).toContain('模型暂无新输出')
    expect(watchdog.check(c.now()).shouldStop).toBe(false)
  })

  it('真实 token 到达后无进展计时重置', () => {
    const c = clock()
    const watchdog = createProgressWatchdog({
      firstTokenMs: 60_000,
      noProgressMs: 90_000,
      now: c.now,
    })
    watchdog.start()
    watchdog.waitFor('model')
    c.set(60_000)
    expect(watchdog.check(c.now()).notice).not.toBeNull()
    watchdog.touch('content', 61_000)
    c.set(100_000)
    expect(watchdog.check(c.now()).notice).toBeNull()
  })

  it('两倍无进展阈值返回 shouldStop，由回合循环在安全边界停止', () => {
    const c = clock()
    const watchdog = createProgressWatchdog({
      firstTokenMs: 60_000,
      noProgressMs: 90_000,
      now: c.now,
    })
    watchdog.start()
    watchdog.waitFor('tool', 10_000)
    c.set(10_000 + 180_000)
    const check = watchdog.check(c.now())
    expect(check.shouldStop).toBe(true)
    expect(check.stopReason).toBe('no_progress')
    // 只报一次，避免循环里重复生成同一个停止原因。
    expect(watchdog.check(c.now()).shouldStop).toBe(false)
  })

  it('提示按 noticeEveryMs 节流', () => {
    const c = clock()
    const watchdog = createProgressWatchdog({
      firstTokenMs: 60_000,
      noProgressMs: 90_000,
      noticeEveryMs: 30_000,
      now: c.now,
    })
    watchdog.start()
    watchdog.waitFor('model')
    c.set(60_000)
    expect(watchdog.check(c.now()).notice).not.toBeNull()
    c.set(70_000)
    expect(watchdog.check(c.now()).notice).toBeNull()
    c.set(90_000)
    expect(watchdog.check(c.now()).notice).not.toBeNull()
  })
})
