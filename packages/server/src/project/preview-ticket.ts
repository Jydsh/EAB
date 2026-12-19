/**
 * 项目预览票据。
 *
 * 场景：模型把界面上的 `eab-preview://project/<id>/index.html` 直接交给内置浏览器。
 * 内置浏览器里没有工作台 Cookie，原来的预览路由用 Cookie 鉴权，于是必然 401；
 * 而 `eab-preview://` 连 URL 校验都过不去，用户看到的是一次“只支持 http/https 链接”。
 *
 * 这里签发一张短时票据：绑公司 + 绑人 + 绑项目，HMAC 防篡改，10 分钟过期。
 * 内置浏览器打开预览时带上 `pt=<票据>`，预览路由凭票据认人，页面再用同一票据
 * 下发的 path 级 Cookie 去取 css/js/图片，整条链路不需要工作台会话。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

import { ensureSecret } from '../auth/secrets.js'

const TICKET_TTL_MS = 10 * 60 * 1000

export interface PreviewTicketPayload {
  readonly companyId: string
  readonly userId: string
  readonly projectId: string
  /** 过期时间（毫秒时间戳）。 */
  readonly exp: number
}

function sign(secret: string, payload: PreviewTicketPayload): string {
  return createHmac('sha256', secret)
    .update(`preview|${payload.companyId}|${payload.userId}|${payload.projectId}|${payload.exp}`)
    .digest('base64url')
}

function ticketSecret(dbPath: string): string {
  return ensureSecret(dbPath, 'EAB_PREVIEW_TICKET_KEY')
}

export function issuePreviewTicket(
  dbPath: string,
  input: { companyId: string; userId: string; projectId: string; now?: number },
): string {
  const payload: PreviewTicketPayload = {
    companyId: input.companyId,
    userId: input.userId,
    projectId: input.projectId,
    exp: (input.now ?? Date.now()) + TICKET_TTL_MS,
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${body}.${sign(ticketSecret(dbPath), payload)}`
}

export function verifyPreviewTicket(
  dbPath: string,
  token: unknown,
  now = Date.now(),
): PreviewTicketPayload | null {
  const raw = String(token ?? '').trim()
  if (!raw || !raw.includes('.')) return null
  const index = raw.lastIndexOf('.')
  const body = raw.slice(0, index)
  const mac = raw.slice(index + 1)
  let payload: PreviewTicketPayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PreviewTicketPayload
  } catch {
    return null
  }
  if (!payload || typeof payload.companyId !== 'string' || typeof payload.userId !== 'string') return null
  if (typeof payload.projectId !== 'string' || typeof payload.exp !== 'number') return null
  const expected = sign(ticketSecret(dbPath), payload)
  const left = Buffer.from(mac)
  const right = Buffer.from(expected)
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null
  if (payload.exp <= now) return null
  return payload
}
