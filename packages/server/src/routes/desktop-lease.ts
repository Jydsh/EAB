/**
 * 桌面端能力租约路由（D10）。
 *
 * 只有桌面客户端主进程能调（带员工登录 Cookie + x-eab-desktop 标记 + 桌面 Origin），
 * 网页标签页拿不到租约，避免页面自己给自己发权限。
 */
import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { assertDesktopOrigin } from '../desktop/desktop-bridge.js'
import {
  DESKTOP_CAPABILITIES,
  LEASE_TTL_DEFAULT_MS,
  leaseIssuerFor,
} from '../capability/capability-lease.js'

export function registerDesktopLeaseRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.post<{
    Body: { sessionId?: string; requested?: string[]; ttlMs?: number }
  }>('/api/desktop/lease', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const requested = Array.isArray(req.body?.requested)
      ? req.body.requested.filter((item): item is string => typeof item === 'string')
      : undefined
    const unknown = requested?.filter((item) => !(DESKTOP_CAPABILITIES as readonly string[]).includes(item)) ?? []
    if (unknown.length > 0) {
      throw new EabError(EC.VALIDATION, `未知的桌面能力：${unknown.join(', ')}`, {
        hint: `可用能力：${DESKTOP_CAPABILITIES.join(' / ')}`,
      })
    }
    const lease = leaseIssuerFor(deps.config.dbPath).issue({
      companyId: actor.subject.companyId,
      userId: actor.subject.userId,
      sessionId: req.body?.sessionId,
      subject: actor.subject,
      requested,
      ttlMs: Number(req.body?.ttlMs) || LEASE_TTL_DEFAULT_MS,
    })
    return ok({ lease, capabilities: DESKTOP_CAPABILITIES })
  })

  app.post<{
    Body: { lease?: unknown; scope?: string }
  }>('/api/desktop/lease/check', async (req) => {
    assertDesktopOrigin(req.headers as Record<string, unknown>)
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireScope(actor.subject, SC.CHAT_USE)
    const result = leaseIssuerFor(deps.config.dbPath).verify(req.body?.lease, req.body?.scope)
    // 租约是发给某个人的，换个人拿着用一律不认。
    const lease = result.lease
    if (result.ok && lease && (lease.companyId !== actor.subject.companyId || lease.userId !== actor.subject.userId)) {
      return ok({ valid: false, reason: 'owner', message: '租约不属于当前登录身份' })
    }
    return ok({
      valid: result.ok,
      reason: result.reason ?? '',
      message: result.message ?? '',
      missing: result.missing ?? '',
      scopes: lease?.scopes ?? [],
      expiresAt: lease?.expiresAt ?? 0,
    })
  })
}

