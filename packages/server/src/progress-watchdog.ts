/**
 * 进展看门狗（R1）。
 *
 * 只记录“最后一次真实进展”的时间，不根据模型文字猜进度。真实 token、
 * 工具开始/结束、计划步骤完成、子 Agent 事件都算进展。检查分两级：
 * 1) 首 Token / 无进展提示：只发状态，不打断；
 * 2) 2 倍无进展阈值：返回 shouldStop，由调用方在下一个安全边界停止。
 *
 * 这里不自己持有 AbortController：模型流和工具已有各自的超时；看门狗负责
 * 让用户看见“还在等什么”，并把硬停交给回合循环，避免和既有超时打架。
 */

export type ProgressWaitKind = 'model' | 'tool' | 'round'

export type ProgressCheck = {
  readonly waitingFor: ProgressWaitKind | null
  readonly elapsedMs: number
  readonly sinceProgressMs: number
  readonly notice: string | null
  readonly shouldStop: boolean
  readonly stopReason: 'no_progress' | null
}

export type ProgressWatchdogOptions = {
  readonly firstTokenMs: number
  readonly noProgressMs: number
  readonly noticeEveryMs?: number
  readonly now?: () => number
}

export function createProgressWatchdog(options: ProgressWatchdogOptions) {
  const now = options.now ?? Date.now
  const noticeEveryMs = Math.max(1_000, options.noticeEveryMs ?? 30_000)
  const startedAt = now()
  let lastProgressAt = startedAt
  let waitStartedAt = startedAt
  let waitingFor: ProgressWaitKind | null = null
  let lastNoticeAt = 0
  let stopped = false

  const elapsedMs = (): number => Math.max(0, now() - startedAt)
  const sinceProgressMs = (): number => Math.max(0, now() - lastProgressAt)

  function seconds(value: number): string {
    return String(Math.max(1, Math.round(value / 1_000)))
  }

  function noticeText(checkNow: number): string {
    const waited = sinceProgressMs()
    if (waitingFor === 'model' && checkNow - waitStartedAt >= options.firstTokenMs) {
      return `模型暂无新输出 · 已等待 ${seconds(checkNow - waitStartedAt)} 秒`
    }
    if (waitingFor === 'tool' && waited >= options.noProgressMs) {
      return `工具仍在执行 · 已等待 ${seconds(waited)} 秒`
    }
    if (waited >= options.noProgressMs) {
      return `本轮暂无新进展 · 已等待 ${seconds(waited)} 秒`
    }
    return ''
  }

  return {
    start(at: number = now()): void {
      lastProgressAt = at
      waitStartedAt = at
      lastNoticeAt = 0
      stopped = false
    },

    /** 进入等待窗口；例如模型请求发出、工具开始执行。 */
    waitFor(kind: ProgressWaitKind, at: number = now()): void {
      waitingFor = kind
      waitStartedAt = at
    },

    /** 真实进展到达；清掉等待窗口，重置无进展计时。 */
    touch(_kind: string = 'progress', at: number = now()): void {
      lastProgressAt = at
      waitStartedAt = at
      waitingFor = null
      lastNoticeAt = 0
    },

    check(at: number = now()): ProgressCheck {
      const since = Math.max(0, at - lastProgressAt)
      const elapsed = Math.max(0, at - startedAt)
      const shouldStop = !stopped && since >= options.noProgressMs * 2
      if (shouldStop) stopped = true

      const rawNotice = noticeText(at)
      const canNotice = rawNotice !== '' && at - lastNoticeAt >= noticeEveryMs
      if (canNotice) lastNoticeAt = at

      return {
        waitingFor,
        elapsedMs: elapsed,
        sinceProgressMs: since,
        notice: canNotice ? rawNotice : null,
        shouldStop,
        stopReason: shouldStop ? 'no_progress' : null,
      }
    },

    snapshot(): {
      waitingFor: ProgressWaitKind | null
      elapsedMs: number
      sinceProgressMs: number
    } {
      return {
        waitingFor,
        elapsedMs: elapsedMs(),
        sinceProgressMs: sinceProgressMs(),
      }
    },
  }
}
