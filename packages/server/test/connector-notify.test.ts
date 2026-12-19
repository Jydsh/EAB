import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { MailSettings } from '../src/settings.js'
import type { MailMessage } from '../src/mailer.js'
import { notifyConnectorUnbind, type NotifyChannel } from '../src/connector/connector-notify.js'

interface Fixture {
  db: Db
  dbPath: string
  dir: string
}

const fixtures: Fixture[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.db.close()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

function makeDb(email: string | null): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'eab-connector-notify-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'notify', 'active', Date.now())
  db.prepare('INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, created_at) VALUES (?, ?, NULL, ?, ?, 1, 1, ?)')
    .run('d1', 'c1', '研发部', '/d1/', Date.now())
  db.prepare(`INSERT INTO users
    (id, company_id, dept_id, dept_path, name, status, login_email, email, email_verified_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, '张三', 'active', ?, ?, ?, ?, ?)`)
    .run('u1', 'c1', 'd1', '/d1/', email, email, email ? Date.now() : null, Date.now(), Date.now())
  const fixture = { db, dbPath, dir }
  fixtures.push(fixture)
  return fixture
}

const readyMail: MailSettings = {
  enabled: true,
  host: 'smtp.example.com',
  port: 465,
  secure: true,
  username: 'u',
  fromName: 'EAB',
  fromAddress: 'eab@example.com',
  secretRef: 'sec',
}

const input = {
  userId: 'u1',
  provider: 'amap',
  account: 'amap-001',
  failures: 5,
  error: 'invalid_grant',
}

describe('连接器站外通知编排', () => {
  it('邮件就绪且本人有邮箱：走 SMTP，不调用钉钉', async () => {
    const { db, dbPath } = makeDb('zhangsan@example.com')
    const mail = vi.fn(async (_dbPath: string, _mail: MailSettings | null | undefined, _message: MailMessage) => {})
    const dingTalk = vi.fn(async () => true)

    const channel = await notifyConnectorUnbind(db, dbPath, 'c1', input, {
      mail,
      dingTalk,
      readMailSettings: () => readyMail,
    })

    expect(channel).toBe<NotifyChannel>('mail')
    expect(mail).toHaveBeenCalledTimes(1)
    expect(dingTalk).not.toHaveBeenCalled()
    const [, , message] = mail.mock.calls[0]
    expect(message?.to).toBe('zhangsan@example.com')
    expect(message?.text).toContain('amap')
  })

  it('邮件发送失败：回退钉钉单聊成功', async () => {
    const { db, dbPath } = makeDb('zhangsan@example.com')
    const mail = vi.fn(async () => {
      throw new Error('SMTP 拒绝')
    })
    const dingTalk = vi.fn(async () => true)

    const channel = await notifyConnectorUnbind(db, dbPath, 'c1', input, {
      mail,
      dingTalk,
      readMailSettings: () => readyMail,
    })

    expect(channel).toBe<NotifyChannel>('dingtalk')
    expect(dingTalk).toHaveBeenCalledTimes(1)
  })

  it('邮件未配置且钉钉不可达：返回 none，不抛出阻断调度', async () => {
    const { db, dbPath } = makeDb(null)
    const mail = vi.fn(async () => {})
    const dingTalk = vi.fn(async () => false)

    const channel = await notifyConnectorUnbind(db, dbPath, 'c1', input, {
      mail,
      dingTalk,
      readMailSettings: () => ({ ...readyMail, enabled: false }),
    })

    expect(channel).toBe<NotifyChannel>('none')
    expect(mail).not.toHaveBeenCalled()
    expect(dingTalk).toHaveBeenCalledTimes(1)
  })
})
