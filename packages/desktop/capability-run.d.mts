export interface CapabilityRunEvent {
  type?: string
  text?: string
  phase?: string
  [key: string]: unknown
}

export interface CapabilityRunResult {
  ok: boolean
  id: string
  version: string
  code: number | null
  signal?: string | null
  timedOut?: boolean
  aborted?: boolean
  durationMs: number
  result?: unknown
  error?: string
  events: CapabilityRunEvent[]
  stderr?: string
}

export function runCapability(
  userDataDir: string,
  id: string,
  options?: { timeoutMs?: number; args?: string[]; onEvent?: (event: CapabilityRunEvent) => void },
): Promise<CapabilityRunResult>
