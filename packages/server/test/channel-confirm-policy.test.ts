import { afterEach, describe, expect, it } from 'vitest'
import { EC } from '@eab/domain'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  channelConfirmLevelOf,
  ensureToolApproval,
  type ToolApprovalRequest,
} from '../src/tool/tool-approval.js'
import { channelApprovalRequiredNotice } from '../src/channel/channel-confirm.js'

const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function testDb(): Db {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  dbs.push(db)
  return db
}

const subject = { companyId: 'c1', userId: 'u1' }

describe('IM 渠道三级确认档位', () => {
  it('只读自动、可逆写入自动、执行命令与覆盖类写入必须确认', () => {
    expect(channelConfirmLevelOf({ id: 'workspace.read', concurrency: 'read' }, 'read')).toBe('auto')
    expect(channelConfirmLevelOf({ id: 'workspace.write', concurrency: 'write' }, 'write')).toBe('auto')
    expect(channelConfirmLevelOf({ id: 'workspace.create' }, 'write')).toBe('auto')
    expect(channelConfirmLevelOf({ id: 'office.rewrite', concurrency: 'write' }, 'write')).toBe('confirm')
    expect(channelConfirmLevelOf({ id: 'workspace.delete' }, 'write')).toBe('confirm')
    expect(channelConfirmLevelOf({ id: 'terminal' }, 'exec')).toBe('confirm')
    expect(channelConfirmLevelOf({ id: 'project.exec' }, 'exec')).toBe('confirm')
  })

  it('分不出类别的插件工具默认要确认，避免渠道里悄悄产生副作用', () => {
    expect(channelConfirmLevelOf({ id: 'plugin.acme.publish' }, null)).toBe('confirm')
    expect(channelConfirmLevelOf({ id: 'mcp.vendor.delete' }, null)).toBe('confirm')
  })
})

describe('渠道强制确认与参数哈希冻结', () => {
  it('即使策略上本来不用审批，forceApproval 也会生成待办并抛 202', async () => {
    const db = testDb()
    const args = { path: 'a.md', content: 'new' }
    let captured: ToolApprovalRequest | null = null
    await expect(ensureToolApproval(
      db,
      subject,
      { id: 'workspace.write', concurrency: 'write', name: '写入文件' },
      args,
      { mode: 'defer', forceApproval: true, toolName: '写入文件' },
    )).rejects.toMatchObject({ code: EC.APPROVAL_REQUIRED })

    const row = db.prepare(
      `SELECT id, status, payload_json FROM approvals WHERE company_id = ? AND requester_user_id = ?`,
    ).get(subject.companyId, subject.userId) as { id: string; status: string; payload_json: string }
    expect(row.status).toBe('pending')
    captured = JSON.parse(row.payload_json) as unknown as ToolApprovalRequest
    expect(captured.toolId).toBe('workspace.write')

    const notice = channelApprovalRequiredNotice(Object.assign(new Error('x'), { code: EC.APPROVAL_REQUIRED }))
    expect(notice).toBeNull()
  })

  it('批准后只认同一份参数哈希，改内容就失效', async () => {
    const db = testDb()
    const tool = { id: 'workspace.write', concurrency: 'write' as const, name: '写入文件' }
    const args = { path: 'a.md', content: 'new' }
    await expect(ensureToolApproval(db, subject, tool, args, {
      mode: 'defer', forceApproval: true, toolName: '写入文件',
    })).rejects.toMatchObject({ code: EC.APPROVAL_REQUIRED })
    const row = db.prepare(
      `SELECT id FROM approvals WHERE company_id = ? AND requester_user_id = ?`,
    ).get(subject.companyId, subject.userId) as { id: string }
    db.prepare(`UPDATE approvals SET status = 'approved', decided_by = 'u1', decided_at = ? WHERE id = ?`)
      .run(Date.now(), row.id)

    await expect(ensureToolApproval(db, subject, tool, args, {
      mode: 'defer', forceApproval: true, approvalId: row.id, toolName: '写入文件',
    })).resolves.toBeUndefined()

    // 同一张批文被换内容复用：哈希不一致，必须拒绝。
    await expect(ensureToolApproval(db, subject, tool, { path: 'a.md', content: 'other' }, {
      mode: 'defer', forceApproval: true, approvalId: row.id, toolName: '写入文件',
    })).rejects.toMatchObject({ code: EC.CONFLICT })
  })
})
