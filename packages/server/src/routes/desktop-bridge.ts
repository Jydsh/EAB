/**
 * 桌面文件桥路由。
 *
 * 这些接口只给 EAB 桌面客户端主进程使用：带员工登录 Cookie，并带 x-eab-desktop 标记。
 * 网页页面不能借这些接口直接读写项目文件，真正的项目文件操作仍走 project.* 工具。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { EC, EabError, SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { assertDesktopOrigin } from '../desktop/desktop-bridge.js'
import { getRemoteExecState, setRemoteExecEnabled } from '../desktop/desktop-remote-exec.js'

function ownerOf(deps: ServerDeps, req: FastifyRequest) {
  const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
  return { actor, companyId: actor.subject.companyId, userId: actor.person.id }
}

export function registerDesktopBridgeRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const bridge = deps.desktopBridge
  if (!bridge) return

  app.post<{
    Body: { deviceId?: string; name?: string; platform?: string; tools?: unknown; capabilities?: unknown }
  }>('/api/desktop/bridge/register', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const data = bridge.register(companyId, userId, {
      deviceId: String(req.body?.deviceId ?? ''),
      name: req.body?.name,
      platform: req.body?.platform,
      // 本机内置工具（ffmpeg 这类）；旧客户端不带这个字段，服务端保持原值。
      tools: req.body?.tools,
      // 已装能力包（D14）；空数组是合法值，表示“确实一个都没装”。
      capabilities: req.body?.capabilities,
    })
    return ok({ device: data })
  })

  app.get<{ Querystring: { deviceId?: string } }>('/api/desktop/bridge/jobs', async (req, reply) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    let job
    try {
      job = await bridge.takeJob(companyId, userId, String(req.query.deviceId ?? ''))
    } catch (error) {
      if (error instanceof EabError) throw error
      throw new EabError(EC.CONFLICT, '桌面文件桥暂不可用')
    }
    if (!job) return reply.code(204).send()
    return ok({ job })
  })

  // 电脑接管的截图是 PNG base64（2560×1440 约 6-9MB），默认 1MB 请求体会直接 413，
  // 桌面端只会看到「系统异常」，模型白等 30s 超时。这里单独放宽到 24MB。
  app.post<{
    Params: { id: string }
    Body: {
      ok?: boolean
      result?: unknown
      error?: {
        status?: 'not_found' | 'forbidden' | 'validation' | 'conflict' | 'paused' | 'internal'
        message?: string
        hint?: string
      }
    }
  }>('/api/desktop/bridge/jobs/:id/result', { bodyLimit: 24 * 1024 * 1024 }, async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const deviceId = String((req.headers as Record<string, unknown>)['x-eab-desktop-device'] ?? '')
    if (!deviceId) throw new EabError(EC.VALIDATION, '缺少桌面设备标识')
    await bridge.complete(companyId, userId, deviceId, String(req.params.id ?? ''), {
      ok: req.body?.ok === true,
      result: req.body?.result,
      error: req.body?.error,
    })
    return ok({ received: true })
  })

  app.post<{
    Body: {
      sessionId?: string
      activePageId?: string
      tabs?: Array<{ pageId?: string; title?: string; url?: string; favicon?: string }>
    }
  }>('/api/desktop/bridge/tabs', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const deviceId = String((req.headers as Record<string, unknown>)['x-eab-desktop-device'] ?? '')
    if (!deviceId) throw new EabError(EC.VALIDATION, '缺少桌面设备标识')
    bridge.updateBrowserTabs(companyId, userId, deviceId, {
      sessionId: req.body?.sessionId,
      activePageId: req.body?.activePageId,
      tabs: Array.isArray(req.body?.tabs) ? req.body.tabs : [],
    })
    return ok({ received: true })
  })

  /**
   * 当前账号可用于远程执行的工作电脑。
   * 只返回在线设备，且只限同公司、同员工；网页端和桌面端共用。
   */
  app.get('/api/desktop/devices', async (req) => {
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const devices = (await deps.desktopBridge?.listOnlineDevices(companyId, userId)) ?? []
    return ok({ devices })
  })

  app.get<{ Querystring: { deviceId?: string } }>('/api/desktop/bridge/status', async (req) => {
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const deviceId = String(req.query.deviceId ?? '')
    if (!deviceId) return ok({ online: false, device: null })
    return ok({ online: await bridge.isOnlineAsync(companyId, userId, deviceId), device: await bridge.statusAsync(companyId, userId, deviceId) })
  })

  /**
   * 「允许远程执行」开关：只有桌面客户端能读/改自己这台设备。
   * 关闭后 IM 渠道立刻不能再把回合放到这台电脑上，绑定关系保留。
   */
  app.get('/api/desktop/remote-exec', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const deviceId = String((req.headers as Record<string, unknown>)['x-eab-desktop-device'] ?? '')
    if (!deviceId) throw new EabError(EC.VALIDATION, '缺少桌面设备标识')
    return ok({ state: getRemoteExecState(deps.db, { companyId, userId, deviceId }) })
  })

  app.post<{ Body: { enabled?: unknown } }>('/api/desktop/remote-exec', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const { actor, companyId, userId } = ownerOf(deps, req)
    requireScope(actor.subject, SC.LOCAL_SPACE_READ)
    const deviceId = String((req.headers as Record<string, unknown>)['x-eab-desktop-device'] ?? '')
    if (!deviceId) throw new EabError(EC.VALIDATION, '缺少桌面设备标识')
    const enabled = req.body?.enabled
    if (typeof enabled !== 'boolean') {
      throw new EabError(EC.VALIDATION, 'enabled 需要是布尔值', { hint: '请求体形如 {"enabled": true}。' })
    }
    const state = setRemoteExecEnabled(deps.db, { companyId, userId, deviceId, enabled, actorId: userId })
    return ok({ state })
  })
}
