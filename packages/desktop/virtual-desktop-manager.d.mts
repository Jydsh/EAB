// virtual-desktop-manager.mjs 的类型声明：桌面端本体是 JS，这里给测试与调用方提供形状。

export const DEFAULT_VIRTUAL_DESKTOP_NAME: string

export function normalizeVirtualDesktopName(value: unknown): string

export interface VirtualDesktopStaleCleanup {
  ok: boolean
  desktopName?: string
  killed?: number[]
  count?: number
  errors?: string[]
  skipped?: string
}

export function reapStaleVirtualDesktopHosts(name: string): VirtualDesktopStaleCleanup

export interface VirtualDesktopResult {
  ok?: boolean
  error?: string | null
  desktop?: string
  desktopName?: string
  created?: boolean
  launched?: string
  pid?: number
  windowCount?: number
  windows?: Array<Record<string, unknown>>
  windowId?: number
  title?: string
  width?: number
  height?: number
  mime?: string
  data?: string
  capturedAt?: number
  unavailable?: boolean
  unavailableWindows?: Array<{ windowId?: number; title?: string; process?: string }>
  frameState?: 'ready' | 'degraded' | 'failed' | string
  frameFailureStreak?: number
  frameFailureThreshold?: number
  frameLastError?: string
  closed?: boolean
  killed?: number[]
  jobAssigned?: boolean
  jobExists?: boolean
  hostPid?: number
  menuRequested?: boolean
  menuBarIndex?: number
  menu?: {
    index: number
    label: string
    shortcut?: string
    items: Array<{
      separator?: boolean
      id?: number
      label?: string
      shortcut?: string
      enabled?: boolean
      submenu?: boolean
    }>
  }
  commandId?: number
  apps?: Array<{ name: string; appId: string }>
  count?: number
  appId?: string
  appName?: string
  launched?: boolean
  openedTitle?: string
  icons?: Record<string, string>
  requested?: number
  count?: number
  originX?: number
  originY?: number
  windowRect?: string
  viewOrigin?: string
  items?: Array<Record<string, unknown>>
  [key: string]: unknown
}

export interface VirtualDesktopManager {
  normalizeName(value: unknown): string
  has(name?: string): boolean
  ensure(name?: string): unknown
  create(name?: string, args?: Record<string, unknown>): Promise<VirtualDesktopResult>
  launch(name?: string, args?: Record<string, unknown>): Promise<VirtualDesktopResult>
  status(name?: string, timeoutMs?: number): Promise<VirtualDesktopResult>
  probe(name?: string, timeoutMs?: number): Promise<VirtualDesktopResult>
  frame(name?: string, args?: { mode?: string; windowId?: number; maxDimension?: number }, timeoutMs?: number): Promise<VirtualDesktopResult>
  input(name?: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<VirtualDesktopResult>
  menuCommand(name?: string, args?: { windowId?: number; commandId?: number }, timeoutMs?: number): Promise<VirtualDesktopResult>
  focusWindow(name?: string, args?: { windowId?: number }, timeoutMs?: number): Promise<VirtualDesktopResult>
  stats(name?: string, timeoutMs?: number): Promise<VirtualDesktopResult>
  startApps(name?: string, timeoutMs?: number): Promise<VirtualDesktopResult>
  openApp(name?: string, args?: { appId?: string; name?: string }, timeoutMs?: number): Promise<VirtualDesktopResult>
  appIcons(name?: string, args?: { appIds?: string[] }, timeoutMs?: number): Promise<VirtualDesktopResult>
  iconMetrics(name?: string, args?: { limit?: number }, timeoutMs?: number): Promise<VirtualDesktopResult>
  close(name?: string, timeoutMs?: number): Promise<VirtualDesktopResult>
  shutdown(): void
  sweepExpired(maxIdleMs: number): string[]
  list(): Array<{ name: string; pid: number | null; pending: number; createdAt: number; lastActiveAt: number; staleHostsKilled: number; startupCleanupOk: boolean; idle: boolean; idleForMs: number }>
}

export function createVirtualDesktopManager(options?: {
  spawnHost?: (name: string) => any
  reapStaleHosts?: (name: string) => VirtualDesktopStaleCleanup
  requestTimeoutMs?: number
  idleAfterMs?: number
  now?: () => number
  log?: Pick<Console, 'warn'>
}): VirtualDesktopManager

export const virtualDesktopManager: VirtualDesktopManager
