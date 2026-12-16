/**
 * 桌面共享会话（R3-B0/B2）。
 *
 * 会话只在内存里活 10 分钟：桌面端主动发起，网页/手机拿同一会话 id 订阅 SSE。
 * 画面只保留最新帧；B2 受控操作只在同公司同账号、单操作者租约下开放，
 * 输入排队后由桌面端轮询拉取，不落库、不记录具体按键内容。
 */
import { randomBytes } from 'node:crypto'

export type DesktopObserveFrameMime = 'image/jpeg' | 'image/png'

export interface DesktopObserveFrame {
  readonly data: string
  readonly mime: DesktopObserveFrameMime
  readonly width: number
  readonly height: number
  readonly seq: number
  readonly at: number
}

export interface DesktopObserveControlInfo {
  readonly active: boolean
  /** 租约持有者（当前只允许会话所属账号）。 */
  readonly holderUserId: string
  /** 本次操作的短标识，用于页面区分不同租约，不是鉴权 token。 */
  readonly operator: string
  readonly acquiredAt: number
  readonly expiresAt: number
  readonly leaseMs: number
}

export interface DesktopObservePointerInput {
  readonly kind: 'pointer'
  readonly action: 'move' | 'down' | 'up' | 'wheel'
  readonly xRatio: number
  readonly yRatio: number
  readonly buttons: number
  readonly detail: number
  readonly delta: number
  readonly axis: 'vertical' | 'horizontal'
}

export interface DesktopObserveKeyInput {
  readonly kind: 'key'
  readonly key: string
  readonly text: string
  readonly modifiers: readonly string[]
}

export type DesktopObserveInput = (DesktopObservePointerInput | DesktopObserveKeyInput) & {
  readonly seq: number
  readonly at: number
}

/** 路由层解析后的输入草稿；hub 会再钳一次范围，不能只信前端。 */
export interface DesktopObserveInputDraft {
  readonly kind: 'pointer' | 'key'
  readonly action?: string
  readonly xRatio?: number
  readonly yRatio?: number
  readonly buttons?: number
  readonly detail?: number
  readonly delta?: number
  readonly axis?: string
  readonly key?: string
  readonly text?: string
  readonly modifiers?: readonly string[]
}

export interface DesktopObserveSessionInfo {
  readonly id: string
  readonly companyId: string
  readonly userId: string
  readonly deviceId: string
  readonly desktopName: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly status: 'active' | 'closed'
  readonly closedAt: number
  readonly closeReason: string
  readonly frameCount: number
  readonly frameBytes: number
  readonly lastFrameAt: number
  readonly hasFrame: boolean
  readonly viewerCount: number
  readonly viewerPeak: number
  readonly lastViewerAt: number
  readonly control: DesktopObserveControlInfo
  readonly inputCount: number
  readonly lastInputAt: number
  readonly pendingInputs: number
}

export type DesktopObserveEvent =
  | { readonly type: 'ready'; readonly session: DesktopObserveSessionInfo; readonly frame: DesktopObserveFrame | null }
  | { readonly type: 'frame'; readonly session: DesktopObserveSessionInfo; readonly frame: DesktopObserveFrame }
  | { readonly type: 'control'; readonly session: DesktopObserveSessionInfo; readonly reason: string }
  | { readonly type: 'closed'; readonly session: DesktopObserveSessionInfo; readonly reason: string }

export type DesktopObserveListener = (event: DesktopObserveEvent) => void

/**
 * 会话生命周期事件，供审计落库使用。
 * 只带账号、设备、帧数、观看峰值和操作计数，不带任何画面数据或按键内容。
 */
export type DesktopObserveLifecycleEvent =
  | { readonly type: 'created'; readonly session: DesktopObserveSessionInfo }
  | { readonly type: 'closed'; readonly session: DesktopObserveSessionInfo; readonly reason: string }

interface SessionRecord {
  id: string
  companyId: string
  userId: string
  deviceId: string
  desktopName: string
  createdAt: number
  expiresAt: number
  status: 'active' | 'closed'
  closedAt: number
  closeReason: string
  frameCount: number
  frameBytes: number
  lastFrameAt: number
  latest: DesktopObserveFrame | null
  viewerCount: number
  viewerPeak: number
  lastViewerAt: number
  controlToken: string
  controlOperator: string
  controlUserId: string
  controlAcquiredAt: number
  controlExpiresAt: number
  controlLeaseMs: number
  inputSeq: number
  inputCount: number
  lastInputAt: number
  pending: DesktopObserveInput[]
  listeners: Set<DesktopObserveListener>
}

export interface DesktopObserveHubOptions {
  readonly ttlMs?: number
  readonly maxSessionsPerUser?: number
  readonly maxFrameBytes?: number
  readonly now?: () => number
  /** 生命周期审计钩子；抛错不能影响会话本身。 */
  readonly onLifecycle?: (event: DesktopObserveLifecycleEvent) => void
}

const DEFAULT_TTL_MS = 10 * 60_000
const DEFAULT_MAX_SESSIONS_PER_USER = 3
const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024
const MAX_DIMENSION = 4096
const DEFAULT_CONTROL_LEASE_MS = 60_000
const MIN_CONTROL_LEASE_MS = 15_000
const MAX_CONTROL_LEASE_MS = 120_000
const MAX_PENDING_INPUTS = 48

function clean(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max)
}

function controlOf(record: SessionRecord, now: number): DesktopObserveControlInfo {
  const active = record.status === 'active' && Boolean(record.controlToken) && record.controlExpiresAt > now
  return {
    active,
    holderUserId: active ? record.controlUserId : '',
    operator: active ? record.controlOperator : '',
    acquiredAt: active ? record.controlAcquiredAt : 0,
    expiresAt: active ? record.controlExpiresAt : 0,
    leaseMs: active ? record.controlLeaseMs : 0,
  }
}

function infoOf(record: SessionRecord, now = Date.now()): DesktopObserveSessionInfo {
  return {
    id: record.id,
    companyId: record.companyId,
    userId: record.userId,
    deviceId: record.deviceId,
    desktopName: record.desktopName,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    status: record.status,
    closedAt: record.closedAt,
    closeReason: record.closeReason,
    frameCount: record.frameCount,
    frameBytes: record.frameBytes,
    lastFrameAt: record.lastFrameAt,
    hasFrame: Boolean(record.latest),
    viewerCount: record.viewerCount,
    viewerPeak: record.viewerPeak,
    lastViewerAt: record.lastViewerAt,
    control: controlOf(record, now),
    inputCount: record.inputCount,
    lastInputAt: record.lastInputAt,
    pendingInputs: record.pending.length,
  }
}

function notify(record: SessionRecord, event: DesktopObserveEvent): void {
  for (const listener of [...record.listeners]) {
    try {
      listener(event)
    } catch {
      record.listeners.delete(listener)
    }
  }
}

export function createDesktopObserveHub(options: DesktopObserveHubOptions = {}) {
  const ttlMs = Math.max(60_000, Number(options.ttlMs) || DEFAULT_TTL_MS)
  const maxSessionsPerUser = Math.max(1, Number(options.maxSessionsPerUser) || DEFAULT_MAX_SESSIONS_PER_USER)
  const maxFrameBytes = Math.max(256 * 1024, Number(options.maxFrameBytes) || DEFAULT_MAX_FRAME_BYTES)
  const nowFn = typeof options.now === 'function' ? options.now : Date.now
  const sessions = new Map<string, SessionRecord>()

  function emitLifecycle(event: DesktopObserveLifecycleEvent): void {
    try {
      options.onLifecycle?.(event)
    } catch {
      // 审计失败不能反向影响共享会话；路由侧会再兜住数据库异常。
    }
  }

  function clearControl(record: SessionRecord): void {
    record.controlToken = ''
    record.controlOperator = ''
    record.controlUserId = ''
    record.controlAcquiredAt = 0
    record.controlExpiresAt = 0
    record.controlLeaseMs = 0
    record.pending.length = 0
  }

  function expireControl(record: SessionRecord, notifyViewers = true): boolean {
    if (!record.controlToken || record.controlExpiresAt > nowFn()) return false
    clearControl(record)
    if (notifyViewers) notify(record, { type: 'control', session: infoOf(record, nowFn()), reason: 'expired' })
    return true
  }

  function closeRecord(record: SessionRecord, reason: string): void {
    if (record.status === 'closed') return
    record.status = 'closed'
    record.closedAt = nowFn()
    record.closeReason = reason
    const closed = infoOf(record, nowFn())
    notify(record, { type: 'closed', session: closed, reason })
    record.listeners.clear()
    clearControl(record)
    emitLifecycle({ type: 'closed', session: closed, reason })
  }

  function prune(): void {
    const now = nowFn()
    for (const record of [...sessions.values()]) {
      if (record.status === 'active') {
        expireControl(record)
        if (record.expiresAt <= now) closeRecord(record, 'expired')
      }
    }
  }

  function listForUser(companyId: string, userId: string): DesktopObserveSessionInfo[] {
    prune()
    return [...sessions.values()]
      .filter((record) => record.companyId === companyId && record.userId === userId && record.status === 'active')
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((record) => infoOf(record, nowFn()))
  }

  function get(id: string): DesktopObserveSessionInfo | null {
    prune()
    const record = sessions.get(String(id || '').trim())
    return record ? infoOf(record, nowFn()) : null
  }

  function create(input: {
    companyId: string
    userId: string
    deviceId: string
    desktopName?: string
    ttlMs?: number
  }): DesktopObserveSessionInfo {
    prune()
    const companyId = clean(input.companyId, 80)
    const userId = clean(input.userId, 80)
    const deviceId = clean(input.deviceId, 120)
    if (!companyId || !userId || !deviceId) throw new Error('共享会话缺少公司、用户或设备')
    const sameUser = [...sessions.values()].filter((record) => record.companyId === companyId && record.userId === userId)
    const active = sameUser.filter((record) => record.status === 'active')
    if (active.length >= maxSessionsPerUser) {
      const oldest = active.sort((a, b) => a.createdAt - b.createdAt)[0]
      if (oldest) closeRecord(oldest, 'replaced')
    }
    const ttl = Math.max(60_000, Math.min(15 * 60_000, Number(input.ttlMs) || ttlMs))
    const id = randomBytes(16).toString('hex')
    const record: SessionRecord = {
      id,
      companyId,
      userId,
      deviceId,
      desktopName: clean(input.desktopName, 60) || 'EAB-Agent-VD',
      createdAt: nowFn(),
      expiresAt: nowFn() + ttl,
      status: 'active',
      closedAt: 0,
      closeReason: '',
      frameCount: 0,
      frameBytes: 0,
      lastFrameAt: 0,
      latest: null,
      viewerCount: 0,
      viewerPeak: 0,
      lastViewerAt: 0,
      controlToken: '',
      controlOperator: '',
      controlUserId: '',
      controlAcquiredAt: 0,
      controlExpiresAt: 0,
      controlLeaseMs: 0,
      inputSeq: 0,
      inputCount: 0,
      lastInputAt: 0,
      pending: [],
      listeners: new Set(),
    }
    sessions.set(id, record)
    const created = infoOf(record, nowFn())
    emitLifecycle({ type: 'created', session: created })
    return created
  }

  function pushFrame(id: string, input: {
    companyId: string
    userId: string
    deviceId: string
    data?: unknown
    mime?: unknown
    width?: unknown
    height?: unknown
  }): DesktopObserveSessionInfo {
    prune()
    const record = sessions.get(String(id || '').trim())
    if (!record) throw new Error('共享会话不存在或已结束')
    if (record.companyId !== input.companyId || record.userId !== input.userId || record.deviceId !== input.deviceId) {
      throw new Error('共享会话不属于当前设备')
    }
    if (record.status === 'closed') throw new Error('共享会话已结束')
    const data = String(input.data ?? '')
    if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) throw new Error('帧数据不是 base64')
    if (Buffer.byteLength(data, 'utf8') > maxFrameBytes) throw new Error('帧数据过大')
    const mime = String(input.mime ?? 'image/jpeg')
    if (mime !== 'image/jpeg' && mime !== 'image/png') throw new Error('帧格式只支持 JPEG/PNG')
    const width = Math.round(Number(input.width) || 0)
    const height = Math.round(Number(input.height) || 0)
    if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) throw new Error('帧尺寸无效')
    const frame: DesktopObserveFrame = {
      data,
      mime,
      width,
      height,
      seq: record.frameCount + 1,
      at: nowFn(),
    }
    record.frameCount = frame.seq
    record.frameBytes += Buffer.byteLength(data, 'utf8')
    record.lastFrameAt = frame.at
    record.latest = frame
    notify(record, { type: 'frame', session: infoOf(record, nowFn()), frame })
    return infoOf(record, nowFn())
  }

  function acquireControl(id: string, input: {
    companyId: string
    userId: string
    leaseMs?: number
  }): { token: string; control: DesktopObserveControlInfo } {
    prune()
    const record = requireActiveRecord(id, input)
    expireControl(record)
    if (record.controlToken) throw new Error('已有操作端正在控制，请等待租约结束')
    const lease = Math.max(
      MIN_CONTROL_LEASE_MS,
      Math.min(MAX_CONTROL_LEASE_MS, Number(input.leaseMs) || DEFAULT_CONTROL_LEASE_MS),
    )
    const now = nowFn()
    record.controlToken = randomBytes(24).toString('hex')
    record.controlOperator = randomBytes(4).toString('hex')
    record.controlUserId = input.userId
    record.controlAcquiredAt = now
    record.controlExpiresAt = now + lease
    record.controlLeaseMs = lease
    record.pending.length = 0
    notify(record, { type: 'control', session: infoOf(record, now), reason: 'acquired' })
    return { token: record.controlToken, control: controlOf(record, now) }
  }

  function renewControl(id: string, token: string, leaseMs?: number): DesktopObserveControlInfo {
    prune()
    const record = sessions.get(String(id || '').trim())
    if (!record) throw new Error('共享会话不存在或已结束')
    if (record.status !== 'active') throw new Error('共享会话已结束')
    expireControl(record)
    if (!record.controlToken || !token || record.controlToken !== token) throw new Error('操作租约已失效')
    const lease = Math.max(
      MIN_CONTROL_LEASE_MS,
      Math.min(MAX_CONTROL_LEASE_MS, Number(leaseMs) || record.controlLeaseMs || DEFAULT_CONTROL_LEASE_MS),
    )
    record.controlLeaseMs = lease
    record.controlExpiresAt = nowFn() + lease
    return controlOf(record, nowFn())
  }

  function releaseControl(id: string, token: string): boolean {
    const record = sessions.get(String(id || '').trim())
    if (!record || record.status !== 'active' || !record.controlToken || !token) return false
    if (record.controlToken !== token) return false
    clearControl(record)
    notify(record, { type: 'control', session: infoOf(record, nowFn()), reason: 'released' })
    return true
  }

  function enqueueInput(id: string, token: string, draft: DesktopObserveInputDraft): DesktopObserveInput {
    prune()
    const record = sessions.get(String(id || '').trim())
    if (!record) throw new Error('共享会话不存在或已结束')
    if (record.status !== 'active') throw new Error('共享会话已结束')
    expireControl(record)
    if (!record.controlToken || !token || record.controlToken !== token) throw new Error('操作租约已失效')
    const now = nowFn()
    let event: DesktopObservePointerInput | DesktopObserveKeyInput
    if (draft.kind === 'key') {
      const key = String(draft.key ?? '').trim().slice(0, 20)
      const text = String(draft.text ?? '')
      if (!key && !text) throw new Error('键盘动作缺少 key 或 text')
      if (text.length > 4000) throw new Error('粘贴文本过长')
      event = {
        kind: 'key',
        key,
        text,
        modifiers: Array.isArray(draft.modifiers) ? draft.modifiers.slice(0, 4).map(String) : [],
      }
    } else {
      const action = String(draft.action ?? '')
      if (!['move', 'down', 'up', 'wheel'].includes(action)) throw new Error('指针动作无效')
      event = {
        kind: 'pointer',
        action: action as DesktopObservePointerInput['action'],
        xRatio: Math.max(0, Math.min(1, Number(draft.xRatio) || 0)),
        yRatio: Math.max(0, Math.min(1, Number(draft.yRatio) || 0)),
        buttons: Math.max(0, Math.min(3, Math.round(Number(draft.buttons) || 0))),
        detail: Number(draft.detail) === 2 ? 2 : 1,
        delta: Math.max(-2400, Math.min(2400, Math.round(Number(draft.delta) || 0))),
        axis: draft.axis === 'horizontal' ? 'horizontal' : 'vertical',
      }
    }
    record.inputSeq += 1
    record.inputCount += 1
    record.lastInputAt = now
    const queued: DesktopObserveInput = { ...event, seq: record.inputSeq, at: now }
    const tail = record.pending[record.pending.length - 1]
    if (event.kind === 'pointer' && event.action === 'move' && tail?.kind === 'pointer' && tail.action === 'move') {
      record.pending[record.pending.length - 1] = queued
      return queued
    }
    if (record.pending.length >= MAX_PENDING_INPUTS) throw new Error('操作过快，桌面端尚未处理完')
    record.pending.push(queued)
    return queued
  }

  function pullInputs(id: string, input: {
    companyId: string
    userId: string
    deviceId: string
  }): DesktopObserveInput[] {
    prune()
    const record = sessions.get(String(id || '').trim())
    if (!record) throw new Error('共享会话不存在或已结束')
    if (record.companyId !== input.companyId || record.userId !== input.userId || record.deviceId !== input.deviceId) {
      throw new Error('共享会话不属于当前设备')
    }
    if (record.status === 'closed') return []
    expireControl(record)
    if (!record.controlToken) {
      record.pending.length = 0
      return []
    }
    return record.pending.splice(0, record.pending.length)
  }

  function requireActiveRecord(id: string, input: { companyId: string; userId: string }): SessionRecord {
    const record = sessions.get(String(id || '').trim())
    if (!record) throw new Error('共享会话不存在或已结束')
    if (record.companyId !== input.companyId || record.userId !== input.userId) throw new Error('共享会话不属于当前账号')
    if (record.status !== 'active') throw new Error('共享会话已结束')
    return record
  }

  function close(id: string, reason = 'closed'): DesktopObserveSessionInfo | null {
    const record = sessions.get(String(id || '').trim())
    if (!record) return null
    closeRecord(record, clean(reason, 80) || 'closed')
    return infoOf(record, nowFn())
  }

  function subscribe(id: string, listener: DesktopObserveListener): () => void {
    prune()
    const record = sessions.get(String(id || '').trim())
    if (!record) throw new Error('共享会话不存在或已结束')
    if (record.status === 'closed') {
      listener({ type: 'closed', session: infoOf(record, nowFn()), reason: record.closeReason || 'closed' })
      return () => {}
    }
    record.viewerCount += 1
    record.viewerPeak = Math.max(record.viewerPeak, record.viewerCount)
    record.lastViewerAt = nowFn()
    record.listeners.add(listener)
    listener({ type: 'ready', session: infoOf(record, nowFn()), frame: record.latest })
    return () => {
      record.listeners.delete(listener)
      record.viewerCount = Math.max(0, record.viewerCount - 1)
    }
  }

  const timer = setInterval(prune, 30_000)
  timer.unref?.()

  return {
    create,
    get,
    listForUser,
    pushFrame,
    close,
    subscribe,
    acquireControl,
    renewControl,
    releaseControl,
    enqueueInput,
    pullInputs,
    dispose() {
      clearInterval(timer)
      for (const record of sessions.values()) closeRecord(record, 'disposed')
      sessions.clear()
    },
  }
}

export type DesktopObserveHub = ReturnType<typeof createDesktopObserveHub>
