/**
 * 一轮对话的流式计时与首字前准备段分片计时（profiling）纯闭包工厂簇。
 *
 * 从 routes/chat.ts 外迁：纯时钟闭包，不碰 DB、模块级 Map 或全局状态。
 */
export interface TurnTimingSnapshot {
  ttftMs: number
  genMs: number
  wallMs: number
  /** 首字前准备段分片耗时（profiling），段名 → 毫秒；未开启分段时缺省。 */
  stages?: Record<string, number>
}

/**
 * 一轮对话的流式计时：首字只记一次，生成窗口在工具调用/工具结果处切开，
 * 避免把工具执行时间算进模型生成；旧消息没有这份数据时由投影按 0 处理。
 */
export function createTurnTimingTracker(startedAt: number, now: () => number = Date.now) {
  let firstTokenAt = 0
  let generationStartedAt = 0
  let lastTokenAt = 0
  let generationMs = 0
  let finishedAt = 0
  const closeGeneration = () => {
    if (generationStartedAt > 0 && lastTokenAt >= generationStartedAt) {
      generationMs += lastTokenAt - generationStartedAt
    }
    generationStartedAt = 0
    lastTokenAt = 0
  }
  return {
    token() {
      const at = now()
      if (!firstTokenAt) firstTokenAt = at
      if (!generationStartedAt) generationStartedAt = at
      lastTokenAt = at
    },
    boundary() {
      closeGeneration()
    },
    finish() {
      closeGeneration()
      finishedAt = now()
    },
    snapshot(): TurnTimingSnapshot {
      return {
        ttftMs: firstTokenAt ? Math.max(0, firstTokenAt - startedAt) : 0,
        genMs: Math.max(0, generationMs),
        wallMs: finishedAt ? Math.max(0, finishedAt - startedAt) : 0,
      }
    },
  }
}

/**
 * 首字前准备段分片计时（profiling 用）：mark 切换阶段并累计每段耗时，
 * 结果并入 timing.stages 随 done 事件回传；不参与任何业务判断。
 */
export function createStageProfiler(now: () => number = Date.now, initial = 'auth') {
  const stages = new Map<string, number>()
  let current: string | null = initial
  let startedAt = now()
  const mark = (name: string) => {
    const at = now()
    if (current !== null) stages.set(current, (stages.get(current) ?? 0) + (at - startedAt))
    current = name
    startedAt = at
  }
  const finish = (): Record<string, number> => {
    const at = now()
    if (current !== null) stages.set(current, (stages.get(current) ?? 0) + (at - startedAt))
    current = null
    return Object.fromEntries(stages)
  }
  return { mark, finish }
}
