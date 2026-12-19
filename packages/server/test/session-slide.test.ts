import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SESSION_MAX_DAYS, slideSessionExpiry } from '../src/auth/employee-session.js'

const dirs: string[] = []
const handles: Db[] = []

afterEach(() => {
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-session-slide-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'session-slide', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  return db
}

function addSession(db: Db, input: { createdAt: number; expiresAt: number }) {
  db.prepare(
    `INSERT INTO sessions (id, user_id, refresh_hash, device_fingerprint, user_agent, last_ip, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
  ).run('sess_1', 'u1', 'hash', input.createdAt, input.createdAt, input.expiresAt)
}

describe('会话滑动续期', () => {
  it('剩余不足两天时往后推七天', () => {
    const db = makeDb()
    const now = Date.now()
    const createdAt = now - 6 * DAY
    addSession(db, { createdAt, expiresAt: createdAt + 7 * DAY })

    const next = slideSessionExpiry(db, 'sess_1', createdAt, now)
    expect(next).toBe(now + 7 * DAY)
    expect(db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get('sess_1')).toMatchObject({ expires_at: now + 7 * DAY })
  })

  it('刚登录不久不续，避免每次请求都写库', () => {
    const db = makeDb()
    const now = Date.now()
    const createdAt = now - DAY
    addSession(db, { createdAt, expiresAt: createdAt + 7 * DAY })

    const next = slideSessionExpiry(db, 'sess_1', createdAt, now)
    expect(next).toBe(createdAt + 7 * DAY)
  })

  it('总寿命封顶 30 天：续到顶就不再多给', () => {
    const db = makeDb()
    const now = Date.now()
    const createdAt = now - 29 * DAY
    const ceiling = createdAt + SESSION_MAX_DAYS * DAY
    addSession(db, { createdAt, expiresAt: now + DAY })

    const next = slideSessionExpiry(db, 'sess_1', createdAt, now)
    expect(next).toBe(ceiling)
    expect(next).toBeLessThan(now + 7 * DAY)
  })

  it('已经到顶再调也不往后写', () => {
    const db = makeDb()
    const now = Date.now()
    const createdAt = now - 30 * DAY
    const ceiling = createdAt + SESSION_MAX_DAYS * DAY
    addSession(db, { createdAt, expiresAt: ceiling })

    expect(slideSessionExpiry(db, 'sess_1', createdAt, now)).toBe(ceiling)
  })
})