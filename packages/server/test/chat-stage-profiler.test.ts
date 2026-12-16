import { describe, expect, it } from 'vitest'
import { createStageProfiler } from '../src/chat/chat-timing.js'

describe('createStageProfiler 首字前准备段分片计时', () => {
  it('按 mark 切换阶段累计各段耗时，同阶段再次 mark 累加；初始段计入 auth', () => {
    let t = 0
    const now = () => t
    const profiler = createStageProfiler(now)

    t += 5
    profiler.mark('req')
    t += 10
    profiler.mark('retrieval')
    t += 7
    profiler.mark('req')
    t += 3
    const stages = profiler.finish()

    expect(stages.auth).toBe(5)
    expect(stages.req).toBe(10 + 3)
    expect(stages.retrieval).toBe(7)
  })

  it('未单独 mark 的阶段不出现；finish 快照可重复读取，结果一致', () => {
    let t = 0
    const profiler = createStageProfiler(() => t)

    t += 4
    profiler.mark('prompt')
    t += 6
    const first = profiler.finish()
    const second = profiler.finish()

    expect(first).toEqual({ auth: 4, prompt: 6 })
    expect(second).toEqual({ auth: 4, prompt: 6 })
  })
})
