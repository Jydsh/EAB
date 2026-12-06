// computer-idempotency.mjs 的类型声明：桌面端本体是 JS，这里只给测试与调用方提供形状。
export interface ComputerActionOutcomeSummary {
  via?: string
  windowId?: number
  title?: string
  count?: number
  chars?: number
  focused?: boolean
  mode?: string
  controlType?: string
  name?: string
  value?: unknown
}

export interface ComputerActionTraceEntry {
  fp: string
  at: number
  ok: boolean
  summary: ComputerActionOutcomeSummary | null
}

export interface ComputerActionTrace {
  note(sessionId: string, fingerprint: string | null, outcome: { ok?: boolean } & Record<string, unknown>): void
  find(sessionId: string, fingerprint: string | null, windowMs: number): ComputerActionTraceEntry | null
  reset(): void
  snapshot(): ComputerActionTraceEntry[]
}

export const COMPUTER_DEDUPE_WINDOW_MS: Record<string, number>

export function dedupeWindowFor(action: string, args?: Record<string, unknown>): number

export function computerActionFingerprint(action: string, args?: Record<string, unknown>): string

export function summarizeComputerOutcome(outcome: unknown): ComputerActionOutcomeSummary | null

export function isReadonlyComputerAction(action: string): boolean

export function isTransientComputerError(error: unknown): boolean

export function createComputerActionTrace(options?: {
  ttlMs?: number
  now?: () => number
}): ComputerActionTrace
