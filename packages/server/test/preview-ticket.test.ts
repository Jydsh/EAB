/**
 * 项目预览票据：内置浏览器没有工作台 Cookie，靠这张票据认人。
 * 关键是“只认自己签的那张、只认 10 分钟内、换项目不认”。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { issuePreviewTicket, verifyPreviewTicket } from '../src/project/preview-ticket.js'

const dirs: string[] = []
function dbPathOf(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eab-ticket-'))
  dirs.push(dir)
  return join(dir, 'eab.db')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('项目预览票据', () => {
  it('签发后可以校验，并带回公司/人/项目', () => {
    const dbPath = dbPathOf()
    const token = issuePreviewTicket(dbPath, { companyId: 'c1', userId: 'u1', projectId: 'p1' })
    const payload = verifyPreviewTicket(dbPath, token)
    expect(payload).toEqual({ companyId: 'c1', userId: 'u1', projectId: 'p1', exp: expect.any(Number) })
  })

  it('过期票据不认', () => {
    const dbPath = dbPathOf()
    const now = Date.now()
    const token = issuePreviewTicket(dbPath, { companyId: 'c1', userId: 'u1', projectId: 'p1', now })
    expect(verifyPreviewTicket(dbPath, token, now + 11 * 60 * 1000)).toBeNull()
    expect(verifyPreviewTicket(dbPath, token, now + 60 * 1000)).not.toBeNull()
  })

  it('改动过或乱填的票据不认', () => {
    const dbPath = dbPathOf()
    const token = issuePreviewTicket(dbPath, { companyId: 'c1', userId: 'u1', projectId: 'p1' })
    const [body] = token.split('.')
    expect(verifyPreviewTicket(dbPath, `${body}.tampered`)).toBeNull()
    const forged = Buffer.from(JSON.stringify({ companyId: 'c1', userId: 'u2', projectId: 'p1', exp: Date.now() + 60_000 }))
      .toString('base64url')
    expect(verifyPreviewTicket(dbPath, `${forged}.${token.split('.')[1]}`)).toBeNull()
    expect(verifyPreviewTicket(dbPath, '')).toBeNull()
    expect(verifyPreviewTicket(dbPath, undefined)).toBeNull()
  })
})
