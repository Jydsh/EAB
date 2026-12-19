/**
 * R3-B0/B2 桌面共享路由。
 *
 * 桌面端发起会话并持续回传 JPEG/PNG 帧；网页/手机用同一账号订阅 SSE。
 * B2 受控操作只在同账号单操作者租约下开放：画面走 SSE，输入入内存队列后由桌面端设备领取。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { EC, EabError, SC } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { assertDesktopOrigin } from '../desktop/desktop-bridge.js'
import {
  createDesktopObserveHub,
  type DesktopObserveHub,
  type DesktopObserveSessionInfo,
  type DesktopObserveInputDraft,
} from '../desktop/desktop-observe-sessions.js'
import { relayQrDataUrl } from '../chat/chat-relay.js'

// 会话是短生命周期内存状态；进程内单例即可，不跨实例共享。

function ownerOf(deps: ServerDeps, req: FastifyRequest) {
  const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
  return { actor, companyId: actor.subject.companyId, userId: actor.person.id }
}

function deviceIdOf(req: FastifyRequest): string {
  return String((req.headers as Record<string, unknown>)['x-eab-desktop-device'] ?? '').trim()
}

function requireDesktopDevice(req: FastifyRequest): string {
  const deviceId = deviceIdOf(req)
  if (!deviceId) throw new EabError(EC.VALIDATION, '缺少桌面设备标识')
  return deviceId
}

/** 共享链接和二维码必须落到外部可访问地址，不能只给相对路径。 */
function publicOrigin(req: FastifyRequest, deps: ServerDeps): string {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() || req.protocol || 'http'
  const host = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim() || String(req.headers.host ?? `127.0.0.1:${deps.config.port}`)
  return `${proto}://${host}`
}

/** 审计是旁路：数据库故障不能阻断共享、推帧和关闭。 */
function writeObserveAudit(deps: ServerDeps, entry: Parameters<typeof appendAudit>[1]): void {
  try {
    appendAudit(deps.db, entry)
  } catch {
    // 审计失败只丢审计，不影响共享会话本身。
  }
}

function controlTokenOf(req: FastifyRequest): string {
  return String((req.headers as Record<string, unknown>)['x-eab-observe-control'] ?? '').trim()
}

function writeControlAudit(
  deps: ServerDeps,
  session: DesktopObserveSessionInfo,
  actorUserId: string,
  mode: string,
  result: 'success' | 'failure',
  detail: Record<string, unknown> = {},
): void {
  writeObserveAudit(deps, {
    companyId: session.companyId,
    actorUserId,
    action: 'desktop.observe.control',
    resourceType: 'desktop_observe_session',
    resourceId: session.id,
    resourceScope: 'user',
    result,
    detail: {
      sessionId: session.id,
      deviceId: session.deviceId,
      mode,
      operator: session.control.operator,
      controlActive: session.control.active,
      expiresAt: session.control.expiresAt,
      leaseMs: session.control.leaseMs,
      ...detail,
    },
    channel: 'web',
  })
}

function closeActionFor(reason: string): string {
  if (reason === 'expired') return 'desktop.observe.expire'
  if (reason === 'replaced') return 'desktop.observe.replace'
  if (reason === 'disposed') return 'desktop.observe.dispose'
  return 'desktop.observe.close'
}

function observeCloseDetail(session: DesktopObserveSessionInfo, reason: string) {
  return {
    deviceId: session.deviceId,
    desktopName: session.desktopName,
    reason,
    frameCount: session.frameCount,
    frameBytes: session.frameBytes,
    viewerPeak: session.viewerPeak,
    lastViewerAt: session.lastViewerAt,
    createdAt: session.createdAt,
    closedAt: session.closedAt,
    durationMs: Math.max(0, session.closedAt - session.createdAt),
    hasFrame: session.hasFrame,
    inputCount: session.inputCount,
    lastInputAt: session.lastInputAt,
    controlActive: session.control.active,
    controlOperator: session.control.operator,
  }
}

function sessionForViewer(deps: ServerDeps, req: FastifyRequest, id: string, hub: DesktopObserveHub) {
  const { actor, companyId, userId } = ownerOf(deps, req)
  requireScope(actor.subject, SC.LOCAL_SPACE_READ)
  const session = hub.get(id)
  if (!session) throw new EabError(EC.NOT_FOUND, '共享会话不存在或已结束')
  if (session.companyId !== companyId || session.userId !== userId) {
    writeObserveAudit(deps, {
      companyId,
      actorUserId: userId,
      action: 'desktop.observe.view_denied',
      resourceType: 'desktop_observe_session',
      resourceId: session.id,
      resourceScope: 'user',
      result: 'deny',
      detail: {
        sessionId: session.id,
        viewerUserId: userId,
        reason: 'not-owner',
        sameCompany: session.companyId === companyId,
        channel: 'viewer',
      },
      channel: 'web',
    })
    throw new EabError(EC.FORBIDDEN, '共享会话不属于当前账号')
  }
  return { actor, companyId, userId, session }
}

export function registerDesktopObserveRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // 每个 app 一份内存 hub，避免测试/多实例共享全局状态；关闭时统一收口。
  const observeHub = createDesktopObserveHub({
    onLifecycle(event) {
      const session = event.session
      if (event.type === 'created') {
        writeObserveAudit(deps, {
          companyId: session.companyId,
          actorUserId: session.userId,
          action: 'desktop.observe.start',
          resourceType: 'desktop_observe_session',
          resourceId: session.id,
          resourceScope: 'user',
          result: 'success',
          detail: {
            deviceId: session.deviceId,
            desktopName: session.desktopName,
            createdAt: session.createdAt,
            expiresAt: session.expiresAt,
            ttlMs: Math.max(0, session.expiresAt - session.createdAt),
          },
          channel: 'desktop',
        })
        return
      }
      writeObserveAudit(deps, {
        companyId: session.companyId,
        actorUserId: session.userId,
        action: closeActionFor(event.reason),
        resourceType: 'desktop_observe_session',
        resourceId: session.id,
        resourceScope: 'user',
        result: 'success',
        detail: observeCloseDetail(session, event.reason),
        channel: 'desktop',
      })
    },
  })
  app.addHook('onClose', () => { observeHub.dispose() })
  /** 桌面端发起共享；返回只有 16 字节随机 id 的短会话。 */
  app.post<{
    Body: { desktopName?: string; ttlSec?: number }
  }>('/api/desktop/observe/sessions', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const deviceId = requireDesktopDevice(req)
    const session = observeHub.create({
      companyId,
      userId,
      deviceId,
      desktopName: req.body?.desktopName,
      ttlMs: Math.max(60_000, Math.min(15 * 60_000, Number(req.body?.ttlSec || 0) * 1000 || 10 * 60_000)),
    })
    const viewerPath = `/observe.html?session=${encodeURIComponent(session.id)}`
    const viewUrl = new URL(viewerPath, publicOrigin(req, deps)).href
    let qrDataUrl = ''
    try {
      qrDataUrl = await relayQrDataUrl(viewUrl)
    } catch {
      // 二维码生成失败不影响共享本身，桌面端仍可复制链接。
    }
    return ok({ session: { ...session, viewerPath, viewUrl, qrDataUrl } })
  })

  /** 当前账号正在共享的会话；网页/手机可据此找到入口，不需要手工输 id。 */
  app.get('/api/desktop/observe/sessions', async (req) => {
    const { companyId, userId } = ownerOf(deps, req)
    return ok({ sessions: observeHub.listForUser(companyId, userId) })
  })

  /** 桌面端持续回传帧；只接受会话所属设备。 */
  app.post<{
    Params: { id: string }
    Body: { data?: unknown; mime?: unknown; width?: unknown; height?: unknown }
  }>('/api/desktop/observe/sessions/:id/frame', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { companyId, userId } = ownerOf(deps, req)
    const deviceId = requireDesktopDevice(req)
    const session = observeHub.pushFrame(String(req.params?.id ?? ''), {
      companyId,
      userId,
      deviceId,
      data: req.body?.data,
      mime: req.body?.mime,
      width: req.body?.width,
      height: req.body?.height,
    })
    return ok({ session })
  })

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/api/desktop/observe/sessions/:id/close',
    async (req) => {
      assertDesktopOrigin(req.headers as Record<string, unknown>)
      const { companyId, userId } = ownerOf(deps, req)
      const deviceId = requireDesktopDevice(req)
      const session = observeHub.get(String(req.params?.id ?? ''))
      if (!session) throw new EabError(EC.NOT_FOUND, '共享会话不存在或已结束')
      if (session.companyId !== companyId || session.userId !== userId || session.deviceId !== deviceId) {
        throw new EabError(EC.FORBIDDEN, '共享会话不属于当前设备')
      }
      observeHub.close(session.id, String(req.body?.reason || 'desktop-closed'))
      return ok({ closed: true })
    },
  )

  app.get<{ Params: { id: string } }>('/api/desktop/observe/sessions/:id', async (req) => {
    const { session } = sessionForViewer(deps, req, String(req.params?.id ?? ''), observeHub)
    return ok({ session })
  })

  /**
   * B2 受控操作租约：同一账号单操作者，默认 60 秒。
   * 这里只发操作资格，不转发任何输入；输入走 /input，由桌面端轮询拉取。
   */
  app.post<{
    Params: { id: string }
    Body: { action?: string; token?: string; leaseMs?: number }
  }>('/api/desktop/observe/sessions/:id/control', async (req) => {
    const { session, userId, actor } = sessionForViewer(deps, req, String(req.params?.id ?? ''), observeHub)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const action = String(req.body?.action || 'acquire')
    const token = controlTokenOf(req) || String(req.body?.token || '').trim()
    try {
      if (action === 'acquire') {
        const acquired = observeHub.acquireControl(session.id, {
          companyId: session.companyId,
          userId,
          leaseMs: req.body?.leaseMs,
        })
        const current = observeHub.get(session.id) || session
        writeControlAudit(deps, current, userId, 'acquire', 'success', { tokenIssued: true })
        return ok({ token: acquired.token, control: acquired.control })
      }
      if (action === 'renew') {
        const control = observeHub.renewControl(session.id, token, req.body?.leaseMs)
        return ok({ control })
      }
      if (action === 'release') {
        const before = observeHub.get(session.id) || session
        const released = observeHub.releaseControl(session.id, token)
        if (!released) throw new Error('操作租约已失效')
        writeControlAudit(deps, before, userId, 'release', 'success')
        const current = observeHub.get(session.id) || session
        return ok({ released: true, control: current.control })
      }
      throw new Error('控制动作无效')
    } catch (error) {
      const current = observeHub.get(session.id) || session
      writeControlAudit(deps, current, userId, action, 'failure', {
        reason: String((error as Error)?.message || error).slice(0, 120),
      })
      throw new EabError(EC.CONFLICT, String((error as Error)?.message || error))
    }
  })

  /** 操作端提交输入；只入内存队列，不记录按键内容。 */
  app.post<{
    Params: { id: string }
    Body: { kind?: string; action?: string; xRatio?: number; yRatio?: number; buttons?: number; detail?: number; delta?: number; axis?: string; key?: string; text?: string; modifiers?: unknown }
  }>('/api/desktop/observe/sessions/:id/input', async (req) => {
    const { session, actor } = sessionForViewer(deps, req, String(req.params?.id ?? ''), observeHub)
    requireScope(actor.subject, SC.LOCAL_SPACE_WRITE)
    const token = controlTokenOf(req)
    if (!token) throw new EabError(EC.FORBIDDEN, '缺少操作租约')
    const body = req.body || {}
    const kind = body.kind === 'key' ? 'key' : 'pointer'
    const draft: DesktopObserveInputDraft = {
      kind,
      action: body.action,
      xRatio: body.xRatio,
      yRatio: body.yRatio,
      buttons: body.buttons,
      detail: body.detail,
      delta: body.delta,
      axis: body.axis,
      key: body.key,
      text: body.text,
      modifiers: Array.isArray(body.modifiers) ? body.modifiers.slice(0, 4).map(String) : [],
    }
    try {
      const input = observeHub.enqueueInput(session.id, token, draft)
      return ok({ input: { seq: input.seq, at: input.at }, pending: observeHub.get(session.id)?.pendingInputs ?? 0 })
    } catch (error) {
      throw new EabError(EC.CONFLICT, String((error as Error)?.message || error))
    }
  })

  /** 桌面端拉取待执行输入；只有会话所属设备可以领取，领取即出队。 */
  app.post<{ Params: { id: string } }>('/api/desktop/observe/sessions/:id/input/pull', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { companyId, userId } = ownerOf(deps, req)
    const deviceId = requireDesktopDevice(req)
    try {
      const inputs = observeHub.pullInputs(String(req.params?.id ?? ''), { companyId, userId, deviceId })
      return ok({ inputs })
    } catch (error) {
      throw new EabError(EC.NOT_FOUND, String((error as Error)?.message || error))
    }
  })

  /** 画面 SSE：只发 ready / frame / control / closed，不携带任何输入内容。 */
  app.get<{ Params: { id: string } }>('/api/desktop/observe/sessions/:id/stream', async (req, reply) => {
    const { session, companyId, userId } = sessionForViewer(deps, req, String(req.params?.id ?? ''), observeHub)
    if (session.status !== 'active') throw new EabError(EC.CONFLICT, '共享会话已结束')

    reply.hijack()
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })

    let closed = false
    let unsubscribe = () => {}
    let cleanup = () => {}
    const write = (chunk: string) => {
      if (closed) return
      // 客户端已经断开时主动收口，避免观看人数一直挂在会话上。
      if (reply.raw.destroyed || !reply.raw.writable) {
        cleanup()
        return
      }
      try {
        reply.raw.write(chunk)
      } catch {
        cleanup()
      }
    }
    const eventLine = (event: { type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`

    unsubscribe = observeHub.subscribe(session.id, (event) => {
      write(eventLine(event))
      if (event.type === 'closed') cleanup()
    })
    const viewing = observeHub.get(session.id)
    if (viewing) {
      writeObserveAudit(deps, {
        companyId,
        actorUserId: userId,
        action: 'desktop.observe.view',
        resourceType: 'desktop_observe_session',
        resourceId: viewing.id,
        resourceScope: 'user',
        result: 'success',
        detail: {
          sessionId: viewing.id,
          deviceId: viewing.deviceId,
          viewerCount: viewing.viewerCount,
          viewerPeak: viewing.viewerPeak,
          via: 'sse',
        },
        channel: 'web',
      })
    }
    const heartbeat = setInterval(() => write(': ping\n\n'), 15_000)
    cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      unsubscribe()
      try { reply.raw.end() } catch { /* 客户端已断开 */ }
    }
    req.raw.once('close', cleanup)
    reply.raw.once('close', cleanup)
    reply.raw.on('error', cleanup)
    // hijack 后的 SSE 在部分客户端/代理上只触发 socket close，不触发 request close。
    reply.raw.socket?.once('close', cleanup)
    reply.raw.socket?.on('error', cleanup)
    return reply
  })
}
