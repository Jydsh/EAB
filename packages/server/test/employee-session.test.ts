import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { FastifyRequest } from 'fastify'
import {
  createEmployeeSession,
  readSessionUserId,
  revokeCurrentSession,
  sessionExpiryOf,
  sessionTokenFromRequest,
} from '../src/auth/employee-session.js'

const dirs: string[] = []
const handles: Db[] = []
const DAY = 24 * 60 * 60 * 1000

afterEach(() => {
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function req(headers: Record<string, unknown>): FastifyRequest {
  return { headers, ip: null, protocol: 'http' } as unknown as FastifyRequest
}

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-employee-session-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'session', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  return db
}

function makeSession(db: Db) {
  const r = createEmployeeSession(db, 'u1', req({}))
  return r.cookie
}

describe('会话取值来源 sessionTokenFromRequest', () => {
  it('Authorization 优先；Bearer 占用后不回退到 Cookie', () => {
    const bearer = sessionTokenFromRequest(req({ authorization: 'Bearer sess_abc.secret' }))
    expect(bearer).toEqual({ token: 'sess_abc.secret', source: 'bearer' })

    // Bearer 字段存在就只认它，即使值无效也不悄悄回退 Cookie，避免两个身份串在一起
    const fallback = sessionTokenFromRequest(
      req({ authorization: 'Bearer garbage', cookie: 'eab_session=sess_other.secret' }),
    )
    expect(fallback).toEqual({ token: 'garbage', source: 'bearer' })
  })

  it('空 Bearer 与无凭证回 null', () => {
    expect(sessionTokenFromRequest(req({ authorization: 'Bearer' }))).toBeNull()
    expect(sessionTokenFromRequest(req({}))).toBeNull()
  })

  it('兼容早期移动壳的 x-eab-mobile-token 头', () => {
    const mobile = sessionTokenFromRequest(req({ 'x-eab-mobile-token': 'sess_mobile.secret' }))
    expect(mobile).toEqual({ token: 'sess_mobile.secret', source: 'bearer' })
  })

  it('Cookie 兜底；没有任何凭证回 null', () => {
    const cookie = sessionTokenFromRequest(req({ cookie: 'eab_session=sess_cookie.secret' }))
    expect(cookie).toEqual({ token: 'sess_cookie.secret', source: 'cookie' })
    expect(sessionTokenFromRequest(req({}))).toBeNull()
  })
})

describe('readSessionUserId 身份校验', () => {
  it('Bearer 有效会话返回本人；Cookie 有效同样通过', () => {
    const db = makeDb()
    const cookie = makeSession(db)

    expect(readSessionUserId(db, req({ authorization: `Bearer ${cookie}` }))).toBe('u1')
    expect(readSessionUserId(db, req({ cookie: `eab_session=${cookie}` }))).toBe('u1')
  })

  it('token 缺点、secret 不匹配都判无效', () => {
    const db = makeDb()
    const cookie = makeSession(db)
    expect(readSessionUserId(db, req({ authorization: 'Bearer sess_nopoint' }))).toBeNull()
    expect(readSessionUserId(db, req({ authorization: `Bearer ${cookie}.wrong` }))).toBeNull()
  })

  it('过期、吊销、账号停用一律拒绝', () => {
    const db = makeDb()
    const cookie = makeSession(db)
    const sessionId = cookie.slice(0, cookie.indexOf('.'))

    db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, sessionId)
    expect(readSessionUserId(db, req({ authorization: `Bearer ${cookie}` }))).toBeNull()

    db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(Date.now() + DAY, sessionId)
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(Date.now(), sessionId)
    expect(readSessionUserId(db, req({ authorization: `Bearer ${cookie}` }))).toBeNull()

    db.prepare('UPDATE sessions SET revoked_at = NULL WHERE id = ?').run(sessionId)
    db.prepare('UPDATE users SET status = ? WHERE id = ?').run('disabled', 'u1')
    expect(readSessionUserId(db, req({ authorization: `Bearer ${cookie}` }))).toBeNull()
  })
})

describe('sessionExpiryOf 剩余有效期', () => {
  it('有有效会话回 expires_at；无凭证或格式非法回 null', () => {
    const db = makeDb()
    const cookie = makeSession(db)
    const row = db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(cookie.slice(0, cookie.indexOf('.'))) as { expires_at: number }

    expect(sessionExpiryOf(db, req({ authorization: `Bearer ${cookie}` }))).toBe(row.expires_at)
    expect(sessionExpiryOf(db, req({}))).toBeNull()
    expect(sessionExpiryOf(db, req({ authorization: 'Bearer nopoint' }))).toBeNull()
  })

  it('revokeCurrentSession 吊销当前会话', () => {
    const db = makeDb()
    const cookie = makeSession(db)
    revokeCurrentSession(db, req({ authorization: `Bearer ${cookie}` }))
    expect(readSessionUserId(db, req({ authorization: `Bearer ${cookie}` }))).toBeNull()
  })
})
