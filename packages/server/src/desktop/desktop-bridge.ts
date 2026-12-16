/**
 * 桌面文件桥。
 *
 * 服务端不直接访问桌面客户端电脑的磁盘：桌面端用登录态向服务端注册一个稳定的设备 id，
 * 然后长轮询领取文件任务，在本机执行后回传结果。这样服务端即使部署在另一台服务器，
 * 项目仍然指向“安装桌面端的那台电脑”的目录。
 *
 * 安全边界：
 * - 任务只能派给同一公司、同一员工、同一设备；
 * - 每个任务有超时，桌面端离线时立即失败，不无限挂起；
 * - 真正的路径校验在桌面端执行，服务端只保存展示用路径与设备归属。
 */
import { randomUUID } from 'node:crypto'
import { EC, EabError } from '@eab/domain'
import type { CacheBackend } from '../backends/cache.js'
import { acquireCoordinationLock, coordinationShared } from '../backends/coordination.js'
import { getBackendRuntime } from '../backends/runtime.js'
import { capabilitiesForJobKind } from '../capability/capability-lease.js'
import type { CapabilityLease, CapabilityLeaseIssuer } from '../capability/capability-lease.js'

export type DesktopFileOp =
  | 'describeRoot'
  | 'list'
  | 'read'
  | 'search'
  | 'stat'
  | 'write'
  | 'edit'
  | 'delete'
  /** 项目内建目录与改名：只动项目根内，路径不离开客户端。 */
  | 'mkdir'
  | 'rename'
  /** 项目内移动：名字不变，只换所在目录。 */
  | 'move'
  /** 二进制文档读写：Office 内核要原字节，不能走文本通道。 */
  | 'readBinary'
  | 'writeBinary'
  /** 机器级文件能力：不绑定项目，路径限定在本机固定磁盘（排除系统目录）。 */
  | 'fsDrives'
  | 'fsStat'
  /** 机器级浏览：列目录、读文本，只读不改，用来在动手前先看清现场。 */
  | 'fsList'
  | 'fsReadText'
  /** 压缩与解压：走系统自带 tar，解压前逐条校验路径逃逸。 */
  | 'fsArchive'
  | 'fsUnpack'
  | 'fsMkdir'
  | 'fsCopy'
  | 'fsMove'
  | 'fsRename'
  | 'fsTrash'
  | 'fsReadBinary'
  | 'fsWriteBinary'
  | 'fsPlan'
  | 'fsBatch'
  | 'undo'
  | 'fsSearch'

export type DesktopJobOp = DesktopFileOp | 'browser' | 'terminal' | 'computer' | 'capability'

/** 桌面端任务类别；kind 决定租约范围、超时文案和桌面端的执行分支。 */
export type DesktopJobKind = 'file' | 'browser' | 'terminal' | 'computer' | 'capability'

export interface DesktopFileJob {
  id: string
  /** file=本地项目文件；browser=桌面右侧浏览器；terminal=桌面本机终端；computer=电脑接管；capability=已装能力包 */
  kind?: DesktopJobKind
  op: DesktopJobOp
  projectId: string
  args: Record<string, unknown>
  createdAt: number
  /** 统一超时时间；桌面端取任务时跳过已过期任务。 */
  expiresAt?: number
  /** D10：服务端签发的任务级能力租约，桌面端只用于审计与自校验，不参与鉴权决策。 */
  lease?: CapabilityLease
}

export interface DesktopBrowserTabInfo {
  pageId: string
  title: string
  url: string
  favicon?: string
  active?: boolean
}

export interface DesktopBrowserTabsSnapshot {
  sessionId: string
  activePageId: string
  tabs: DesktopBrowserTabInfo[]
  updatedAt: number
}

export interface DesktopJobErrorPayload {
  status?: 'not_found' | 'forbidden' | 'validation' | 'conflict' | 'paused' | 'internal'
  message?: string
  hint?: string
}

/**
 * 桌面端上报的本机工具（随安装包自带，装完即可用）。
 * 服务端只做「告诉模型有什么、在哪、怎么用」这一件事，不代理执行。
 * `usage` 是客户端给的命令范式，直接进提示词——用户通常只说想要的效果，
 * 模型要能自己落到具体命令上。
 */
export interface DesktopLocalTool {
  id: string
  name: string
  summary?: string
  version?: string
  path: string
  bytes?: number
  origin?: string
  usage?: string[]
  companions?: { name: string; role?: string }[]
}

/** 上报内容来自客户端，路上可能被改或被旧版本发成奇怪形状，进内存前先收干净。 */
export function normalizeLocalTools(input: unknown): DesktopLocalTool[] {
  if (!Array.isArray(input)) return []
  const items: DesktopLocalTool[] = []
  for (const raw of input.slice(0, 24)) {
    if (!raw || typeof raw !== 'object') continue
    const tool = raw as Record<string, unknown>
    const id = String(tool.id ?? '').trim().slice(0, 40)
    const toolPath = String(tool.path ?? '').trim().slice(0, 400)
    if (!id || !toolPath) continue
    if (items.some((item) => item.id === id)) continue
    const usage = Array.isArray(tool.usage)
      ? tool.usage
          .filter((line): line is string => typeof line === 'string')
          .map((line) => line.trim().slice(0, 200))
          .filter(Boolean)
          .slice(0, 6)
      : []
    const companions = Array.isArray(tool.companions)
      ? tool.companions
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map((item) => ({
            name: String(item.name ?? '').trim().slice(0, 40),
            role: String(item.role ?? '').trim().slice(0, 80),
          }))
          .filter((item) => item.name)
          .slice(0, 8)
      : []
    items.push({
      id,
      name: String(tool.name ?? id).trim().slice(0, 60) || id,
      summary: String(tool.summary ?? '').trim().slice(0, 160),
      version: String(tool.version ?? '').trim().slice(0, 80),
      path: toolPath,
      bytes: Number.isFinite(Number(tool.bytes)) ? Number(tool.bytes) : 0,
      origin: String(tool.origin ?? 'bundled').trim().slice(0, 20) || 'bundled',
      usage,
      companions,
    })
  }
  return items
}

export interface DesktopJobResult {
  ok: boolean
  result?: unknown
  error?: DesktopJobErrorPayload
}

/**
 * 桌面端上报的已装能力包（D14 安装层装进 `<userData>\capabilities` 的那些）。
 * 和 `DesktopLocalTool` 的区别：工具是随包自带的只读 bin，能力包是用户/管理员后装的、
 * 有版本与权限声明的扩展；服务端据此让模型知道“这台机器上多能干哪类活”，
 * 真正的执行仍回到桌面端沙箱里跑。
 */
export interface DesktopCapabilityPackage {
  id: string
  name: string
  publisher?: string
  description?: string
  version: string
  /** 目录还在不在；不在了说明用户手删了目录，调用会失败，提示词里不该提它。 */
  present: boolean
  timeoutMs?: number
  permissions?: { fs?: string[]; net?: string[]; allowChildren?: boolean }
  signatureKeyLabel?: string
}

/** 上报内容同样来自客户端，进内存前先收干净；`present=false` 的包保留在列表里，但提示词会过滤。 */
export function normalizeCapabilities(input: unknown): DesktopCapabilityPackage[] {
  if (!Array.isArray(input)) return []
  const items: DesktopCapabilityPackage[] = []
  for (const raw of input.slice(0, 32)) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const id = String(item.id ?? '').trim().slice(0, 64)
    if (!id) continue
    if (items.some((existing) => existing.id === id)) continue
    const permissions = (item.permissions && typeof item.permissions === 'object' ? item.permissions : {}) as Record<string, unknown>
    const list = (value: unknown) =>
      Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.trim().slice(0, 200)).filter(Boolean).slice(0, 8)
        : []
    items.push({
      id,
      name: String(item.name ?? id).trim().slice(0, 80) || id,
      publisher: String(item.publisher ?? '').trim().slice(0, 80),
      description: String(item.description ?? '').trim().slice(0, 240),
      version: String(item.activeVersion ?? item.version ?? '').trim().slice(0, 40),
      present: item.present !== false,
      timeoutMs: Number.isFinite(Number(item.timeoutMs)) ? Number(item.timeoutMs) : 120_000,
      permissions: {
        fs: list(permissions.fs),
        net: list(permissions.net),
        allowChildren: permissions.allowChildren === true,
      },
      signatureKeyLabel: String(item.signatureKeyLabel ?? '').trim().slice(0, 80),
    })
  }
  return items
}

interface DeviceState {
  key: string
  companyId: string
  userId: string
  deviceId: string
  name: string
  platform: string
  lastSeenAt: number
  /** 桌面端注册时上报的本机工具清单；旧客户端不发就是空数组。 */
  tools: DesktopLocalTool[]
  /** 已装能力包；旧客户端不发就是空数组。 */
  capabilities: DesktopCapabilityPackage[]
  browserTabsBySession: Map<string, DesktopBrowserTabsSnapshot>
  pending: DesktopFileJob[]
  waiter: ((job: DesktopFileJob | null) => void) | null
  waiterTimer: NodeJS.Timeout | null
}

interface InflightJob {
  job: DesktopFileJob
  key: string
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  timer: NodeJS.Timeout
  /** 跨实例等待结果时的轮询定时器；本机路径为 undefined。 */
  poll?: NodeJS.Timeout
}

interface SharedDesktopJob {
  readonly job: DesktopFileJob
  readonly key: string
  readonly deadline: number
}

interface SharedDesktopDevice {
  readonly key: string
  readonly companyId: string
  readonly userId: string
  readonly deviceId: string
  readonly name: string
  readonly platform: string
  readonly lastSeenAt: number
  readonly tools?: DesktopLocalTool[]
  readonly capabilities?: DesktopCapabilityPackage[]
}

const DEVICE_ONLINE_WINDOW_MS = 45_000
const POLL_HOLD_MS = 20_000
const DEFAULT_JOB_TIMEOUT_MS = 30_000
const SHARED_DEVICE_TTL_SEC = 45
const SHARED_JOB_TTL_SEC = 300
const SHARED_QUEUE_TTL_SEC = 300
const SHARED_RESULT_TTL_SEC = 300

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function bridgeKey(companyId: string, userId: string, deviceId: string): string {
  return `${companyId}:${userId}:${deviceId}`
}

function normalizeDeviceId(raw: unknown): string {
  const text = String(raw ?? '').trim()
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(text)) {
    throw new EabError(EC.VALIDATION, '桌面设备标识无效')
  }
  return text
}

export class DesktopBridgeHub {
  private readonly devices = new Map<string, DeviceState>()
  private readonly inflight = new Map<string, InflightJob>()
  /** D10：给每个任务附带一张窄租约，桌面端据此记录本次本地动作的 leaseId */
  private leaseIssuer?: CapabilityLeaseIssuer

  attachLeaseIssuer(issuer: CapabilityLeaseIssuer): void {
    this.leaseIssuer = issuer
  }

  private sharedCache(): CacheBackend | undefined {
    if (!coordinationShared()) return undefined
    return getBackendRuntime()?.cache
  }

  private async writeSharedDevice(device: DeviceState): Promise<void> {
    const cache = this.sharedCache()
    if (!cache) return
    const payload = {
      key: device.key,
      companyId: device.companyId,
      userId: device.userId,
      deviceId: device.deviceId,
      name: device.name,
      platform: device.platform,
      lastSeenAt: device.lastSeenAt,
      tools: device.tools,
      capabilities: device.capabilities,
    }
    try {
      await cache.set(`desktop:device:${device.key}`, payload, SHARED_DEVICE_TTL_SEC)
      const listKey = `desktop:devices:${device.companyId}:${device.userId}`
      let lease: Awaited<ReturnType<typeof acquireCoordinationLock>> | undefined
      try {
        lease = await acquireCoordinationLock(`desktop-devices:${device.companyId}:${device.userId}`, {
          ttlMs: 10_000,
          waitMs: 5_000,
        })
        const ids = (await cache.get<string[]>(listKey)) ?? []
        if (!ids.includes(device.key)) ids.push(device.key)
        await cache.set(listKey, ids, SHARED_QUEUE_TTL_SEC)
      } finally {
        lease?.release()
      }
    } catch {
      // 共享设备表不可用时保留本机注册表，单实例路径不受影响
    }
  }

  private async readSharedDevice(key: string): Promise<SharedDesktopDevice | null> {
    const cache = this.sharedCache()
    if (!cache) return null
    try {
      return await cache.get<SharedDesktopDevice>(`desktop:device:${key}`)
    } catch {
      return null
    }
  }

  private ensureLocalDevice(input: SharedDesktopDevice): DeviceState {
    const previous = this.devices.get(input.key)
    if (previous) {
      previous.lastSeenAt = Math.max(previous.lastSeenAt, input.lastSeenAt)
      const tools = normalizeLocalTools((input as { tools?: unknown }).tools)
      if (tools.length > 0) previous.tools = tools
      const capabilities = normalizeCapabilities((input as { capabilities?: unknown }).capabilities)
      if (capabilities.length > 0) previous.capabilities = capabilities
      return previous
    }
    const device: DeviceState = {
      key: input.key,
      companyId: input.companyId,
      userId: input.userId,
      deviceId: input.deviceId,
      name: input.name,
      platform: input.platform,
      lastSeenAt: input.lastSeenAt,
      tools: normalizeLocalTools((input as { tools?: unknown }).tools),
      capabilities: normalizeCapabilities((input as { capabilities?: unknown }).capabilities),
      browserTabsBySession: new Map(),
      pending: [],
      waiter: null,
      waiterTimer: null,
    }
    this.devices.set(input.key, device)
    return device
  }

  private async sharedQueue<T>(
    key: string,
    mutate: (ids: string[]) => T | Promise<T>,
  ): Promise<T | undefined> {
    const cache = this.sharedCache()
    if (!cache) return undefined
    let lease: Awaited<ReturnType<typeof acquireCoordinationLock>> | undefined
    try {
      lease = await acquireCoordinationLock(`desktop-queue:${key}`, { ttlMs: 10_000, waitMs: 5_000 })
      const queueKey = `desktop:queue:${key}`
      const ids = (await cache.get<string[]>(queueKey)) ?? []
      const result = await mutate(ids)
      await cache.set(queueKey, ids, SHARED_QUEUE_TTL_SEC)
      return result
    } catch {
      return undefined
    } finally {
      lease?.release()
    }
  }

  private async enqueueSharedJob(key: string, job: DesktopFileJob, deadline: number): Promise<boolean> {
    const cache = this.sharedCache()
    if (!cache) return false
    try {
      await cache.set(`desktop:job:${job.id}`, { job, key, deadline } satisfies SharedDesktopJob, SHARED_JOB_TTL_SEC)
      const result = await this.sharedQueue(key, (ids) => {
        ids.push(job.id)
        return true
      })
      if (result !== true) {
        await cache.del(`desktop:job:${job.id}`)
        return false
      }
      return true
    } catch {
      return false
    }
  }

  private async takeSharedJob(key: string): Promise<DesktopFileJob | null> {
    const cache = this.sharedCache()
    if (!cache) return null
    const result = await this.sharedQueue(key, async (ids) => {
      const now = Date.now()
      while (ids.length > 0) {
        const id = ids.shift()!
        const packed = await cache.get<SharedDesktopJob>(`desktop:job:${id}`)
        if (!packed || packed.key !== key || packed.deadline <= now) {
          await cache.del(`desktop:job:${id}`)
          continue
        }
        return packed.job
      }
      return null
    })
    return result ?? null
  }

  private async removeSharedJob(key: string, jobId: string): Promise<void> {
    const cache = this.sharedCache()
    if (!cache) return
    try {
      await this.sharedQueue(key, (ids) => {
        const index = ids.indexOf(jobId)
        if (index >= 0) ids.splice(index, 1)
        return true
      })
      await cache.del(`desktop:job:${jobId}`)
      await cache.del(`desktop:result:${jobId}`)
    } catch {
      // 清理失败交给 TTL
    }
  }

  private async readSharedResult(jobId: string): Promise<DesktopJobResult | null> {
    const cache = this.sharedCache()
    if (!cache) return null
    try {
      return await cache.get<DesktopJobResult>(`desktop:result:${jobId}`)
    } catch {
      return null
    }
  }

  /** 桌面端启动时调用；同一设备重复注册只刷新时间与工具清单。 */
  register(
    companyId: string,
    userId: string,
    input: { deviceId: string; name?: string; platform?: string; tools?: unknown; capabilities?: unknown },
  ): { deviceId: string; name: string; online: boolean } {
    const deviceId = normalizeDeviceId(input.deviceId)
    const key = bridgeKey(companyId, userId, deviceId)
    const previous = this.devices.get(key)
    const device: DeviceState = previous ?? {
      key,
      companyId,
      userId,
      deviceId,
      name: '',
      platform: '',
      lastSeenAt: 0,
      tools: [],
      capabilities: [],
      browserTabsBySession: new Map(),
      pending: [],
      waiter: null,
      waiterTimer: null,
    }
    device.name = String(input.name ?? '').trim().slice(0, 80) || device.name || '本机桌面端'
    device.platform = String(input.platform ?? '').trim().slice(0, 20) || device.platform || 'unknown'
    // 工具清单每次注册都覆盖：升级/裁剪安装包后要能反映真实情况；旧客户端不发就保持原值。
    if (input.tools !== undefined) device.tools = normalizeLocalTools(input.tools)
    // 能力包会装了又卸，覆盖时允许为空数组——这是「当前真实装了哪些」的答案。
    if (input.capabilities !== undefined) device.capabilities = normalizeCapabilities(input.capabilities)
    device.lastSeenAt = Date.now()
    this.devices.set(key, device)
    void this.writeSharedDevice(device)
    return { deviceId, name: device.name, online: true }
  }

  status(companyId: string, userId: string, deviceId: string): {
    deviceId: string
    online: boolean
    name: string
    platform: string
    lastSeenAt: number
  } {
    const key = bridgeKey(companyId, userId, normalizeDeviceId(deviceId))
    const device = this.devices.get(key)
    const online = Boolean(device && Date.now() - device.lastSeenAt < DEVICE_ONLINE_WINDOW_MS)
    return {
      deviceId: String(deviceId),
      online,
      name: device?.name ?? '',
      platform: device?.platform ?? '',
      lastSeenAt: device?.lastSeenAt ?? 0,
    }
  }

  /**
   * 取这台机器上报的本机工具清单（给提示词用）。
   * 带了 deviceId 就精确查；没带就取该员工最近心跳的那台，且必须还在在线窗口内——
   * 宁可什么都不注入，也不能把 A 电脑上的路径贴到 B 电脑的提示词里。
   */
  toolsFor(companyId: string, userId: string, deviceId?: string | null): DesktopLocalTool[] {
    const id = String(deviceId ?? '').trim()
    if (id) {
      const device = this.devices.get(bridgeKey(companyId, userId, normalizeDeviceId(id)))
      if (!device) return []
      if (Date.now() - device.lastSeenAt >= DEVICE_ONLINE_WINDOW_MS) return []
      return device.tools ?? []
    }
    let latest: DeviceState | undefined
    for (const device of this.devices.values()) {
      if (device.companyId !== companyId || device.userId !== userId) continue
      if (!latest || device.lastSeenAt > latest.lastSeenAt) latest = device
    }
    if (!latest) return []
    if (Date.now() - latest.lastSeenAt >= DEVICE_ONLINE_WINDOW_MS) return []
    return latest.tools ?? []
  }

  /**
   * 取这台机器上已装的能力包（给工具白名单和提示词用）。
   * 判定口径同 `toolsFor`：带 deviceId 精确查，否则取最近心跳且仍在在线窗口内的那台。
   */
  capabilitiesFor(companyId: string, userId: string, deviceId?: string | null): DesktopCapabilityPackage[] {
    const id = String(deviceId ?? '').trim()
    if (id) {
      const device = this.devices.get(bridgeKey(companyId, userId, normalizeDeviceId(id)))
      if (!device) return []
      if (Date.now() - device.lastSeenAt >= DEVICE_ONLINE_WINDOW_MS) return []
      return device.capabilities ?? []
    }
    let latest: DeviceState | undefined
    for (const device of this.devices.values()) {
      if (device.companyId !== companyId || device.userId !== userId) continue
      if (!latest || device.lastSeenAt > latest.lastSeenAt) latest = device
    }
    if (!latest) return []
    if (Date.now() - latest.lastSeenAt >= DEVICE_ONLINE_WINDOW_MS) return []
    return latest.capabilities ?? []
  }

  /**
   * 列出同公司、同员工当前在线的桌面设备。
   * 设备注册表本身就是权限边界：跨账号的设备不会出现在结果里。
   */
  async listOnlineDevices(companyId: string, userId: string): Promise<Array<{
    deviceId: string
    name: string
    platform: string
    lastSeenAt: number
  }>> {
    const now = Date.now()
    const found = new Map<string, { deviceId: string; name: string; platform: string; lastSeenAt: number }>()
    for (const device of this.devices.values()) {
      if (device.companyId !== companyId || device.userId !== userId) continue
      if (now - device.lastSeenAt >= DEVICE_ONLINE_WINDOW_MS) continue
      found.set(device.deviceId, {
        deviceId: device.deviceId,
        name: device.name,
        platform: device.platform,
        lastSeenAt: device.lastSeenAt,
      })
    }

    const cache = this.sharedCache()
    if (cache) {
      try {
        const keys = (await cache.get<string[]>(`desktop:devices:${companyId}:${userId}`)) ?? []
        for (const key of keys) {
          const shared = await cache.get<SharedDesktopDevice>(`desktop:device:${key}`)
          if (!shared || shared.companyId !== companyId || shared.userId !== userId) continue
          if (now - shared.lastSeenAt >= DEVICE_ONLINE_WINDOW_MS) continue
          found.set(shared.deviceId, {
            deviceId: shared.deviceId,
            name: shared.name,
            platform: shared.platform,
            lastSeenAt: shared.lastSeenAt,
          })
        }
      } catch {
        // 共享设备列表不可用时只返回本机已知设备
      }
    }
    // 最近心跳优先，便于处理“刚打开桌面端”的场景；同名设备再按 id 稳定排序。
    return [...found.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.deviceId.localeCompare(b.deviceId))
  }

  isOnline(companyId: string, userId: string, deviceId: string | null | undefined): boolean {
    if (!deviceId) return false
    try {
      return this.status(companyId, userId, deviceId).online
    } catch {
      return false
    }
  }

  async statusAsync(companyId: string, userId: string, deviceId: string): Promise<{
    deviceId: string
    online: boolean
    name: string
    platform: string
    lastSeenAt: number
  }> {
    const local = this.status(companyId, userId, deviceId)
    if (local.online) return local
    try {
      const key = bridgeKey(companyId, userId, normalizeDeviceId(deviceId))
      const shared = await this.readSharedDevice(key)
      if (!shared || shared.companyId !== companyId || shared.userId !== userId) return local
      return {
        deviceId: shared.deviceId,
        online: Date.now() - shared.lastSeenAt < DEVICE_ONLINE_WINDOW_MS,
        name: shared.name,
        platform: shared.platform,
        lastSeenAt: shared.lastSeenAt,
      }
    } catch {
      return local
    }
  }

  /**
   * 跨实例在线判断：本进程没有这台设备时，再读 Redis 里的共享心跳。
   * 多 API 节点部署下，桌面端的 WebSocket 只连在其中一个节点上，
   * 其他节点必须通过共享心跳判断在线，否则会把远程任务误判为离线。
   */
  async isOnlineAsync(
    companyId: string,
    userId: string,
    deviceId: string | null | undefined,
  ): Promise<boolean> {
    if (!deviceId) return false
    if (this.isOnline(companyId, userId, deviceId)) return true
    try {
      const key = bridgeKey(companyId, userId, normalizeDeviceId(deviceId))
      const shared = await this.readSharedDevice(key)
      if (!shared) return false
      if (shared.companyId !== companyId || shared.userId !== userId) return false
      return Date.now() - shared.lastSeenAt < DEVICE_ONLINE_WINDOW_MS
    } catch {
      return false
    }
  }

  /**
   * 选出当前请求应该使用的桌面设备。
   * 优先用页面通过 x-eab-desktop-device 带来的设备；没有时选该员工最近心跳的在线设备。
   */
  resolveOnlineDevice(
    companyId: string,
    userId: string,
    preferredDeviceId?: string | null,
  ): string | null {
    if (preferredDeviceId) {
      try {
        if (this.isOnline(companyId, userId, preferredDeviceId)) return normalizeDeviceId(preferredDeviceId)
      } catch {
        // 非法设备 id 当没有偏好，继续按最近在线设备选。
      }
    }
    let latest: DeviceState | null = null
    for (const device of this.devices.values()) {
      if (device.companyId !== companyId || device.userId !== userId) continue
      if (Date.now() - device.lastSeenAt >= DEVICE_ONLINE_WINDOW_MS) continue
      if (!latest || device.lastSeenAt > latest.lastSeenAt) latest = device
    }
    return latest?.deviceId ?? null
  }

  /** 跨实例版本：本节点没有在线设备时，从共享设备列表里选最近心跳的一台。 */
  async resolveOnlineDeviceAsync(
    companyId: string,
    userId: string,
    preferredDeviceId?: string | null,
  ): Promise<string | null> {
    if (preferredDeviceId) {
      if (await this.isOnlineAsync(companyId, userId, preferredDeviceId)) {
        return normalizeDeviceId(preferredDeviceId)
      }
    }
    const local = this.resolveOnlineDevice(companyId, userId)
    if (local) return local
    const shared = await this.listOnlineDevices(companyId, userId)
    return shared[0]?.deviceId ?? null
  }

  /** 桌面端上报右侧浏览器标签页快照；只保存标题/网址，不保存页面正文。按对话分桶保存。 */
  updateBrowserTabs(
    companyId: string,
    userId: string,
    deviceId: string,
    input: { sessionId?: string; activePageId?: string; tabs?: Array<Record<string, unknown>> },
  ): void {
    const key = bridgeKey(companyId, userId, normalizeDeviceId(deviceId))
    const device = this.devices.get(key)
    if (!device) throw new EabError(EC.CONFLICT, '桌面端尚未注册，请重新打开 EAB 桌面端')
    device.lastSeenAt = Date.now()
    const sessionId = String(input.sessionId ?? '').trim().slice(0, 120)
    const tabs = Array.isArray(input.tabs) ? input.tabs : []
    const snapshot: DesktopBrowserTabsSnapshot = {
      sessionId,
      activePageId: String(input.activePageId ?? '').trim(),
      tabs: tabs
        .map((tab) => ({
          pageId: String(tab.pageId ?? '').trim(),
          title: String(tab.title ?? '').trim().slice(0, 200),
          url: String(tab.url ?? '').trim().slice(0, 2000),
          favicon: String(tab.favicon ?? '').trim().slice(0, 500),
        }))
        .filter((tab) => /^dp_[A-Za-z0-9_-]{4,80}$/.test(tab.pageId))
        .slice(0, 20),
      updatedAt: Date.now(),
    }
    // 一个设备最多保留最近 40 个对话的标签快照，避免长期在线后无限增长。
    if (!device.browserTabsBySession.has(sessionId) && device.browserTabsBySession.size >= 40) {
      const oldest = [...device.browserTabsBySession.entries()]
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0]
      if (oldest) device.browserTabsBySession.delete(oldest[0])
    }
    device.browserTabsBySession.set(sessionId, snapshot)
  }

  /**
   * 给系统提示/工具使用的标签页摘要；桌面端离线或未上报时返回 null。
   * 传 sessionId 时只返回该对话的标签，避免不同对话的网页互相串。
   */
  browserTabsFor(
    companyId: string,
    userId: string,
    deviceId?: string | null,
    sessionId?: string | null,
  ): DesktopBrowserTabsSnapshot | null {
    const resolved = this.resolveOnlineDevice(companyId, userId, deviceId)
    if (!resolved) return null
    const device = this.devices.get(bridgeKey(companyId, userId, resolved))
    if (!device) return null
    const targetSession = String(sessionId ?? '').trim()
    let snapshot: DesktopBrowserTabsSnapshot | undefined
    if (targetSession) {
      snapshot = device.browserTabsBySession.get(targetSession)
    } else {
      snapshot = [...device.browserTabsBySession.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
    }
    if (!snapshot) return null
    if (Date.now() - snapshot.updatedAt > DEVICE_ONLINE_WINDOW_MS * 2) return null
    return snapshot
  }

  /** 桌面端每完成一轮轮询就刷新一次在线时间；没有任务时最多挂起 20 秒。 */
  async takeJob(
    companyId: string,
    userId: string,
    deviceId: string,
    holdMs = POLL_HOLD_MS,
  ): Promise<DesktopFileJob | null> {
    const key = bridgeKey(companyId, userId, normalizeDeviceId(deviceId))
    let device = this.devices.get(key)
    if (!device) {
      const shared = await this.readSharedDevice(key)
      if (!shared) throw new EabError(EC.CONFLICT, '桌面端尚未注册，请重新打开 EAB 桌面端')
      device = this.ensureLocalDevice(shared)
    }
    device.lastSeenAt = Date.now()
    if (this.sharedCache()) {
      void this.writeSharedDevice(device)
      const until = Date.now() + Math.max(1000, Math.min(holdMs, POLL_HOLD_MS))
      while (Date.now() < until) {
        const job = await this.takeSharedJob(key)
        if (job) {
          device.lastSeenAt = Date.now()
          void this.writeSharedDevice(device)
          return { ...job, args: { ...job.args } }
        }
        await delay(250)
      }
      return null
    }

    while (true) {
      const next = device.pending.shift()
      if (!next) break
      if (next.expiresAt && next.expiresAt <= Date.now()) {
        this.inflight.delete(next.id)
        continue
      }
      next.args = { ...next.args }
      return next
    }
    if (device.waiter) {
      device.waiter(null)
      device.waiter = null
      if (device.waiterTimer) clearTimeout(device.waiterTimer)
      device.waiterTimer = null
    }
    return new Promise((resolve) => {
      const finish = (job: DesktopFileJob | null) => {
        if (device!.waiter === finish) {
          device!.waiter = null
          device!.waiterTimer = null
        }
        resolve(job)
      }
      device!.waiter = finish
      device!.waiterTimer = setTimeout(() => finish(null), Math.max(1000, Math.min(holdMs, POLL_HOLD_MS)))
    })
  }

  /**
   * 服务端工具/接口发起任务并等待桌面回传。
   * 条件不满足时抛 409，让 Agent 知道是“桌面端没连上”，而不是路径不存在。
   */
  async call<T = unknown>(
    companyId: string,
    userId: string,
    deviceId: string,
    op: DesktopJobOp,
    projectId: string,
    args: Record<string, unknown>,
    timeoutMs = DEFAULT_JOB_TIMEOUT_MS,
    kind: DesktopJobKind =
      op === 'browser' ? 'browser' : op === 'terminal' ? 'terminal' : op === 'computer' ? 'computer' : op === 'capability' ? 'capability' : 'file',
  ): Promise<T> {
    const key = bridgeKey(companyId, userId, normalizeDeviceId(deviceId))
    if (!this.isOnline(companyId, userId, deviceId)) {
      const shared = await this.readSharedDevice(key)
      if (!shared) {
        throw new EabError(
          EC.CONFLICT,
          kind === 'browser'
            ? '桌面端浏览器服务未连接，请保持安装 EAB 桌面端的电脑开机并打开应用'
            : kind === 'terminal'
              ? '桌面端终端服务未连接，请保持安装 EAB 桌面端的电脑开机并打开应用'
              : kind === 'computer'
                ? '桌面端电脑接管服务未连接，请保持安装 EAB 桌面端的电脑开机并打开应用'
                : kind === 'capability'
                  ? '桌面端能力包服务未连接，请保持安装 EAB 桌面端的电脑开机并打开应用'
                  : '桌面端文件服务未连接，请保持安装 EAB 桌面端的电脑开机并打开应用',
          {
            hint: kind === 'browser'
              ? '右侧浏览器运行在桌面客户端电脑上；桌面端连接后重试。'
              : kind === 'terminal'
                ? 'Agent 终端运行在桌面客户端电脑上；桌面端连接后重试。'
                : kind === 'computer'
                  ? '电脑接管运行在桌面客户端电脑上；桌面端连接后重试。'
                  : kind === 'capability'
                    ? '能力包装在桌面客户端电脑上，也只能在那台机器上跑；桌面端连接后重试。'
                    : '项目的本地路径在桌面客户端电脑上，服务端无法直接访问；桌面端连接后重试。',
          },
        )
      }
      this.ensureLocalDevice(shared)
    }
    const job: DesktopFileJob = {
      id: `dj_${randomUUID().replace(/-/g, '')}`,
      kind,
      op,
      projectId,
      args,
      createdAt: Date.now(),
      expiresAt: Date.now() + Math.max(5000, timeoutMs),
      lease: this.leaseIssuer?.issue({
        companyId,
        userId,
        sessionId: '',
        requested: capabilitiesForJobKind(kind),
        ttlMs: Math.max(5000, timeoutMs),
      }),
    }
    if (this.sharedCache()) {
      const queued = await this.enqueueSharedJob(key, job, job.expiresAt!)
      if (queued) return this.waitForSharedResult<T>(key, job)
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight.delete(job.id)
        this.removePendingJob(key, job.id)
        reject(this.jobTimeoutError(kind))
      }, Math.max(5000, timeoutMs))
      this.inflight.set(job.id, {
        job,
        key,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      const device = this.devices.get(key)
      if (!device) {
        clearTimeout(timer)
        this.inflight.delete(job.id)
        reject(new EabError(EC.CONFLICT, '桌面端尚未注册'))
        return
      }
      if (device.waiter) {
        const waiter = device.waiter
        device.waiter = null
        if (device.waiterTimer) clearTimeout(device.waiterTimer)
        device.waiterTimer = null
        waiter(job)
      } else {
        device.pending.push(job)
      }
    })
  }

  private removePendingJob(key: string, jobId: string): void {
    const device = this.devices.get(key)
    if (!device) return
    const index = device.pending.findIndex((item) => item.id === jobId)
    if (index >= 0) device.pending.splice(index, 1)
  }

  private jobTimeoutError(kind: DesktopJobKind): EabError {
    return new EabError(
      EC.CONFLICT,
      kind === 'browser'
        ? '桌面端浏览器操作超时，请确认电脑没有休眠且 EAB 仍在运行'
        : kind === 'terminal'
          ? '桌面端终端操作超时，请确认命令没有等待输入且 EAB 仍在运行'
          : kind === 'computer'
            ? '桌面端电脑接管操作超时，请确认 EAB 仍在运行且电脑没有休眠'
            : kind === 'capability'
              ? '能力包执行超时，请确认它没有等待输入且 EAB 仍在运行'
              : '桌面端执行文件操作超时，请确认电脑没有休眠且 EAB 仍在运行',
    )
  }

  private waitForSharedResult<T>(key: string, job: DesktopFileJob): Promise<T> {
    const timeoutMs = Math.max(5000, (job.expiresAt ?? Date.now() + DEFAULT_JOB_TIMEOUT_MS) - Date.now())
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        const entry = this.inflight.get(job.id)
        if (entry?.timer) clearTimeout(entry.timer)
        if (entry?.poll) clearInterval(entry.poll)
        this.inflight.delete(job.id)
      }
      const finish = (payload: DesktopJobResult) => {
        if (settled) return
        settled = true
        cleanup()
        void this.removeSharedJob(key, job.id)
        if (payload.ok) {
          resolve(payload.result as T)
          return
        }
        const status = payload.error?.status
        const code = status === 'not_found'
          ? EC.NOT_FOUND
          : status === 'forbidden'
            ? EC.FORBIDDEN
            : status === 'conflict'
              ? EC.CONFLICT
              : status === 'validation'
                ? EC.VALIDATION
                : EC.INTERNAL
        reject(new EabError(code, String(payload.error?.message || '桌面端文件操作失败'), {
          hint: payload.error?.hint ? String(payload.error.hint) : undefined,
        }))
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        void this.removeSharedJob(key, job.id)
        reject(this.jobTimeoutError(job.kind ?? 'file'))
      }, timeoutMs)
      const poll = setInterval(() => {
        void this.readSharedResult(job.id).then((payload) => {
          if (payload) finish(payload)
        })
      }, 100)
      poll.unref?.()
      this.inflight.set(job.id, {
        job,
        key,
        resolve: (value) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value as T)
        },
        reject,
        timer,
        poll,
      })
    })
  }

  /** Agent 浏览器工具专用入口；任务不带项目 id，桌面端按 browser 任务执行。 */
  browserCall<T = unknown>(
    companyId: string,
    userId: string,
    deviceId: string,
    args: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    return this.call<T>(companyId, userId, deviceId, 'browser', '', args, timeoutMs, 'browser')
  }

  /** Agent 终端工具专用入口；任务不带项目 id，桌面端按当前对话的 PTY 执行。 */
  terminalCall<T = unknown>(
    companyId: string,
    userId: string,
    deviceId: string,
    args: Record<string, unknown>,
    timeoutMs = 130_000,
  ): Promise<T> {
    return this.call<T>(companyId, userId, deviceId, 'terminal', '', args, timeoutMs, 'terminal')
  }

  /** Agent 电脑接管工具专用入口；桌面端负责校验用户授权的接管范围。 */
  computerCall<T = unknown>(
    companyId: string,
    userId: string,
    deviceId: string,
    args: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    return this.call<T>(companyId, userId, deviceId, 'computer', '', args, timeoutMs, 'computer')
  }

  /**
   * 能力包工具专用入口：任务落到桌面端沙箱里跑（`capability-run.mjs`），
   * 服务端既不下载包也不执行，只负责把“跑哪个包、传什么参数”递过去。
   * 超时按能力包自己声明的 timeoutMs 走，最长 10 分钟。
   */
  capabilityCall<T = unknown>(
    companyId: string,
    userId: string,
    deviceId: string,
    args: Record<string, unknown>,
    timeoutMs = 130_000,
  ): Promise<T> {
    return this.call<T>(companyId, userId, deviceId, 'capability', '', args, Math.min(600_000, timeoutMs), 'capability')
  }


  async complete(
    companyId: string,
    userId: string,
    deviceId: string,
    jobId: string,
    payload: DesktopJobResult,
  ): Promise<void> {
    const key = bridgeKey(companyId, userId, normalizeDeviceId(deviceId))
    const entry = this.inflight.get(jobId)
    if (entry && entry.key !== key) throw new EabError(EC.FORBIDDEN, '文件任务不属于当前设备')

    // 任务在本实例发起时直接走本地 Promise；桌面端可能轮询到另一台实例，
    // 因此结果还要写进共享键，供发起实例轮询取回。
    const cache = entry ? undefined : this.sharedCache()
    if (!entry) {
      if (!cache) throw new EabError(EC.NOT_FOUND, '文件任务不存在或已超时')
      const packed = await cache.get<SharedDesktopJob>(`desktop:job:${jobId}`)
      if (!packed) throw new EabError(EC.NOT_FOUND, '文件任务不存在或已超时')
      if (packed.key !== key) throw new EabError(EC.FORBIDDEN, '文件任务不属于当前设备')
    }

    if (this.sharedCache()) {
      try {
        await this.sharedCache()!.set(`desktop:result:${jobId}`, payload, SHARED_RESULT_TTL_SEC)
      } catch {
        // 共享结果写失败时，本实例内仍可完成；跨实例会等 TTL 后超时
      }
    }
    if (!entry) return

    this.inflight.delete(jobId)
    clearTimeout(entry.timer)
    if (entry.poll) clearInterval(entry.poll)
    if (payload?.ok) {
      entry.resolve(payload.result ?? null)
      return
    }
    const status = payload?.error?.status
    const code = status === 'not_found'
      ? EC.NOT_FOUND
      : status === 'forbidden'
        ? EC.FORBIDDEN
        : status === 'conflict' || status === 'paused'
          ? EC.CONFLICT
          : status === 'validation'
            ? EC.VALIDATION
            : EC.INTERNAL
    entry.reject(new EabError(code, String(payload?.error?.message || '桌面端文件操作失败'), {
      hint: payload?.error?.hint ? String(payload.error.hint) : undefined,
    }))
  }

  /** 测试/进程退出清理，避免未完成 Promise 和定时器泄漏。 */
  dispose(): void {
    for (const [id, entry] of this.inflight) {
      clearTimeout(entry.timer)
      if (entry.poll) clearInterval(entry.poll)
      entry.reject(new EabError(EC.CONFLICT, '桌面文件桥已关闭'))
      this.inflight.delete(id)
    }
    for (const device of this.devices.values()) {
      if (device.waiter) device.waiter(null)
      if (device.waiterTimer) clearTimeout(device.waiterTimer)
    }
    this.devices.clear()
  }
}

export function createDesktopBridgeHub(): DesktopBridgeHub {
  return new DesktopBridgeHub()
}

export function assertDesktopOrigin(reqHeaders: Record<string, unknown>): void {
  const marker = String(reqHeaders['x-eab-desktop'] ?? '').trim().toLowerCase()
  if (marker !== '1' && marker !== 'true') {
    throw new EabError(EC.FORBIDDEN, '本地项目只能在 EAB 桌面端创建', {
      hint: '请打开 EAB 桌面客户端并保持登录，网页端不提供本地文件夹选择。',
    })
  }
}

export function isDesktopOrigin(reqHeaders: Record<string, unknown>): boolean {
  const marker = String(reqHeaders['x-eab-desktop'] ?? '').trim().toLowerCase()
  return marker === '1' || marker === 'true'
}
