/**
 * 调 EAB API 的客户端类型。
 *
 * 网页继续用 Cookie；桌面、手机拿同一份员工会话的 Bearer token。
 * 这里只负责识别请求头，不参与身份校验（身份校验见 employee-session.ts）。
 */
import type { FastifyRequest } from 'fastify'

export type ClientKind = 'web' | 'desktop' | 'mobile'

export function clientKindOf(req: FastifyRequest): ClientKind {
  const raw = req.headers['x-eab-client']
  const value = (Array.isArray(raw) ? raw[0] : raw) ?? ''
  const normalized = String(value).trim().toLowerCase()
  if (normalized === 'desktop') return 'desktop'
  if (normalized === 'mobile') return 'mobile'
  return 'web'
}

/**
 * 只有显式声明为桌面/手机的请求才把会话值回给客户端。
 *
 * 网页端不返回 token：会话值仍只放在 HttpOnly Cookie 里，避免页面脚本
 * 多拿到一份可复制的长期凭据。
 */
export function wantsSessionToken(req: FastifyRequest): boolean {
  const kind = clientKindOf(req)
  return kind === 'desktop' || kind === 'mobile'
}
