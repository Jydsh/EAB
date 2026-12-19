/**
 * 员工会话（Cookie / Bearer → users.id）。
 *
 * 与控制台会话完全分开：控制台用 `eab_console` + `x-eab-console: 1`，
 * 员工用 `eab_session`。同一浏览器同时登录两边也不会串身份。
 *
 * 2026-12-11 多端改造：网页继续用 HttpOnly Cookie；桌面、手机把同一份
 * 会话值放在 `Authorization: Bearer <id>.<secret>`。两边共用 sessions 表和
 * 同一套过期/吊销规则，不另造身份体系。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import type { Db } from '@eab/storage'
import { requestIsSecure } from '../security-headers.js'

export const SESSION_COOKIE = 'eab_session'
/** 一次登录默认活 7 天 */
const SESSION_DAYS = 7
/** 但总寿命封顶 30 天：滑动续期不是无限期 */
export const SESSION_MAX_DAYS = 30
/** 剩余不足这个数就往后推——别在最后几小时才续，蹭网的弱信号容易正好撞上过期 */
const SLIDE_WITHIN_MS = 2 * 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 拼 Set-Cookie：登录（auth.ts 自己的同名工具）与手机接力换 cookie 必须完全一致，
 * 否则同一台手机可能拿到一份缺属性的会话，下次访问就掉登录。
 */
export function sessionCookieHeader(req: FastifyRequest, value: string, maxAgeSeconds: number): string {
  const secure = requestIsSecure(req.headers as Record<string, unknown>, req.protocol) ? '; Secure' : ''
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function parseCookie(req: FastifyRequest, name: string): string | null {
  const raw = req.headers.cookie
  if (!raw) return null
  for (const part of raw.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (key === name) return decodeURIComponent(part.slice(index + 1).trim())
  }
  return null
}

/** 创建会话，返回可以直接写进 Set-Cookie 的值（不含属性） */
export function createEmployeeSession(
  db: Db,
  userId: string,
  req: FastifyRequest,
): { cookie: string; expiresAt: number } {
  const sessionId = `sess_${randomUUID()}`
  const secret = randomBytes(32).toString('base64url')
  const now = Date.now()
  const expiresAt = now + SESSION_DAYS * DAY_MS
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sessionId,
    userId,
    sha256(secret),
    null,
    String(req.headers['user-agent'] ?? '').slice(0, 200),
    req.ip ?? null,
    now,
    now,
    expiresAt,
  )
  return { cookie: `${sessionId}.${secret}`, expiresAt }
}

/** 校验 Cookie，返回仍然有效的 userId；失效/过期/被吊销返回 null */
export function readSessionUserId(db: Db, req: FastifyRequest): string | null {
  const found = sessionTokenFromRequest(req)
  if (!found) return null
  return userIdForSessionToken(db, req, found.token)
}

/**
 * 从请求里取会话值。
 *
 * 显式带了 Authorization / x-eab-mobile-token 时只认它：Bearer 写错不能悄悄
 * 回退到 Cookie，否则同一请求里两个身份会让审计和权限判断失去确定性。
 */
export function sessionTokenFromRequest(
  req: FastifyRequest,
  cookieName = SESSION_COOKIE,
): { token: string; source: 'bearer' | 'cookie' } | null {
  const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
  if (authorization) {
    const match = /^Bearer\s+(.+)$/iu.exec(authorization)
    const token = match?.[1]?.trim() ?? ''
    return token ? { token, source: 'bearer' } : null
  }
  // 早期移动壳的预留头；新客户端统一用 Authorization，这里保留兼容。
  const mobileToken = req.headers['x-eab-mobile-token']
  if (typeof mobileToken === 'string' && mobileToken.trim()) {
    return { token: mobileToken.trim(), source: 'bearer' }
  }
  const cookie = parseCookie(req, cookieName)
  return cookie ? { token: cookie, source: 'cookie' } : null
}

function userIdForSessionToken(db: Db, req: FastifyRequest, token: string): string | null {
  const index = token.indexOf('.')
  if (index <= 0) return null
  const sessionId = token.slice(0, index)
  const secret = token.slice(index + 1)
  if (!sessionId || !secret) return null

  const row = db
    .prepare(
      `SELECT s.id, s.user_id, s.refresh_hash, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at,
              u.status, u.disabled_at, u.deleted_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.id = ?`,
    )
    .get(sessionId) as
    | {
        id: string
        user_id: string
        refresh_hash: string
        created_at: number
        last_seen_at: number
        expires_at: number | null
        revoked_at: number | null
        status: string
        disabled_at: number | null
        deleted_at: number | null
      }
    | undefined
  if (!row) return null
  if (row.revoked_at !== null) return null
  if (row.deleted_at !== null || row.disabled_at !== null || row.status !== 'active') return null
  if (row.refresh_hash !== sha256(secret)) return null
  const now = Date.now()
  const expiresAt = Number(row.expires_at) || Number(row.created_at) + SESSION_DAYS * DAY_MS
  if (now >= expiresAt) return null
  // 还在用就往后推：剩余不足 2 天时续到「现在 + 7 天」，但不超过首次登录后 30 天
  if (expiresAt - now <= SLIDE_WITHIN_MS) slideSessionExpiry(db, row.id, row.created_at, now)

  if (now - row.last_seen_at > 60_000) {
    db.prepare('UPDATE sessions SET last_seen_at = ?, last_ip = ? WHERE id = ?').run(
      now,
      req.ip ?? null,
      sessionId,
    )
  }
  return row.user_id
}

/**
 * 滑动续期：把 expires_at 推到 `now + 7 天`，封顶 `created_at + 30 天`。
 * 返回新的过期时间；已经到顶（或不需要续）时什么都不写，原样返回现有值。
 */
export function slideSessionExpiry(db: Db, sessionId: string, createdAt: number, now = Date.now()): number {
  const row = db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(sessionId) as
    | { expires_at: number | null }
    | undefined
  if (!row) return 0
  const current = Number(row.expires_at) || Number(createdAt) + SESSION_DAYS * DAY_MS
  // 离过期还远就不动：每次请求都写库没必要
  if (current - now > SLIDE_WITHIN_MS) return current
  const ceiling = Number(createdAt) + SESSION_MAX_DAYS * DAY_MS
  const wanted = Math.min(now + SESSION_DAYS * DAY_MS, ceiling)
  if (wanted <= current) return current
  db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(wanted, sessionId)
  return wanted
}

/** 当前 Bearer/Cookie 这条会话还剩多久（毫秒）；没有会话就回 null */
export function sessionExpiryOf(db: Db, req: FastifyRequest): number | null {
  const found = sessionTokenFromRequest(req)
  if (!found) return null
  const index = found.token.indexOf('.')
  if (index <= 0) return null
  const row = db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(found.token.slice(0, index)) as
    | { expires_at: number | null }
    | undefined
  return row ? Number(row.expires_at) || null : null
}

/** 退出：吊销当前 Cookie / Bearer 对应的会话 */
export function revokeCurrentSession(db: Db, req: FastifyRequest): void {
  const found = sessionTokenFromRequest(req)
  if (!found) return
  const index = found.token.indexOf('.')
  if (index <= 0) return
  const sessionId = found.token.slice(0, index)
  if (!sessionId) return
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(
    Date.now(),
    sessionId,
  )
}

/** 账号被停用/删除/离职时，立即吊销其全部会话（ORG-05） */
export function revokeAllSessions(db: Db, userId: string): number {
  const result = db
    .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(Date.now(), userId)
  return Number(result.changes)
}
