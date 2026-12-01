import { afterEach, describe, expect, it } from 'vitest'
import { EC } from '@eab/domain'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  claimApprovedToolApproval,
  ensureToolApproval,
  requiresToolApproval,
  requiresToolApprovalForArgs,
  terminalActionNeedsApproval,
  terminalCommandIsRisky,
  toolApprovalPolicy,
  toolArgsDigest,
  toolRisk,
  type ToolApprovalRequest,
} from '../src/tool-approval.js'

const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function testDb(): Db {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  // 审批表对 companies/users 有外键；单测只验证审批语义，不铺完整组织数据。
  db.exec('PRAGMA foreign_keys = OFF')
  dbs.push(db)
  return db
}

const subject = { companyId: 'c1', userId: 'u1' }

describe('工具风险分级', () => {
  it('命令执行、不可逆和高风险写入需要审批，普通写入不需要', () => {
    expect(toolRisk({ id: 'project.exec' })).toBe('exec')
    expect(toolRisk({ id: 'workspace.delete', concurrency: 'write' })).toBe('irreversible')
    expect(toolRisk({ id: 'admin.password.reset', dangerous: true })).toBe('irreversible')
    expect(toolRisk({ id: 'project.delete', dangerous: true })).toBe('irreversible')
    expect(toolRisk({ id: 'office.rewrite', concurrency: 'write' })).toBe('write')
    expect(toolRisk({ id: 'workspace.write', concurrency: 'write' })).toBe('write')
    expect(toolRisk({ id: 'workspace.read', concurrency: 'read' })).toBe('read')

    expect(requiresToolApproval({ id: 'project.exec' })).toBe(true)
    expect(requiresToolApproval({ id: 'workspace.delete' })).toBe(true)
    expect(requiresToolApproval({ id: 'office.rewrite' })).toBe(true)
    expect(requiresToolApproval({ id: 'project.delete', dangerous: true })).toBe(true)
    expect(requiresToolApproval({ id: 'workspace.write', concurrency: 'write' })).toBe(false)
    expect(toolApprovalPolicy({ id: 'workspace.read', concurrency: 'read' })).toBe('never')

    expect(requiresToolApprovalForArgs({ id: 'project.job', risk: 'exec' }, { action: 'output' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'project.job', risk: 'exec' }, { action: 'kill' })).toBe(true)
    expect(requiresToolApprovalForArgs({ id: 'office.versions', risk: 'write' }, { action: 'list' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'office.versions', risk: 'write' }, { action: 'restore' })).toBe(true)
    expect(requiresToolApprovalForArgs({ id: 'workspace.folder', approval: 'always' }, { action: 'create' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'workspace.folder', approval: 'always' }, { action: 'delete' })).toBe(true)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'snapshot' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'list' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'click' })).toBe(true)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'type' })).toBe(true)
  })
})

describe('终端审批方式', () => {
  it('按需确认只放行明确的只读命令', () => {
    expect(terminalCommandIsRisky('echo EAB终端测试')).toBe(false)
    expect(terminalCommandIsRisky('Get-ChildItem | Select-Object Name')).toBe(false)
    expect(terminalCommandIsRisky('git status')).toBe(false)
    expect(terminalCommandIsRisky('node --version')).toBe(false)
    expect(terminalCommandIsRisky('cd D:\\AI kaifa\\EAB')).toBe(false)

    expect(terminalCommandIsRisky('Remove-Item .\\tmp.txt')).toBe(true)
    expect(terminalCommandIsRisky('echo hi > note.txt')).toBe(true)
    expect(terminalCommandIsRisky('git push origin main')).toBe(true)
    expect(terminalCommandIsRisky('Invoke-WebRequest https://example.com')).toBe(true)
    expect(terminalCommandIsRisky('node app.js')).toBe(true)
    expect(terminalCommandIsRisky('echo safe; Remove-Item .\\x')).toBe(true)
    expect(terminalCommandIsRisky('')).toBe(true)
  })

  it('三档分别决定终端动作是否弹审批', () => {
    const runEcho = { action: 'run', command: 'echo ok' }
    const runDelete = { action: 'run', command: 'Remove-Item .\\x' }
    expect(terminalActionNeedsApproval('run', runEcho, 'always')).toBe(true)
    expect(terminalActionNeedsApproval('run', runEcho, 'smart')).toBe(false)
    expect(terminalActionNeedsApproval('run', runDelete, 'smart')).toBe(true)
    expect(terminalActionNeedsApproval('run', runDelete, 'allow')).toBe(false)
    expect(terminalActionNeedsApproval('read', runEcho, 'always')).toBe(false)
    expect(terminalActionNeedsApproval('send', { text: 'y' }, 'always')).toBe(true)
    expect(terminalActionNeedsApproval('send', { text: 'y' }, 'smart')).toBe(false)
    expect(terminalActionNeedsApproval('send', { text: 'Remove-Item .\\x', enter: true }, 'smart')).toBe(true)
    expect(terminalActionNeedsApproval('close', {}, 'smart')).toBe(true)
    expect(terminalActionNeedsApproval('close', {}, 'allow')).toBe(false)
  })

  it('ensureToolApproval 会按对话模式跳过安全命令', async () => {
    const db = testDb()
    const tool = { id: 'terminal', name: '本机终端', risk: 'exec', approval: 'always' } as const
    const safe = await ensureToolApproval(db, subject, tool, { action: 'run', command: 'echo ok' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
    }).catch((error) => error)
    expect(safe).toBeUndefined()

    const risky = await ensureToolApproval(db, subject, tool, { action: 'run', command: 'Remove-Item .\\x' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
    }).catch((error) => error)
    expect(risky.code).toBe(EC.APPROVAL_REQUIRED)

    const allowed = await ensureToolApproval(db, subject, tool, { action: 'run', command: 'Remove-Item .\\x' }, {
      mode: 'defer',
      terminalApprovalMode: 'allow',
    }).catch((error) => error)
    expect(allowed).toBeUndefined()
  })

  it('操作授权覆盖文件写入与联网：始终询问拦普通写入，全部允许放行，但不可逆动作仍确认', async () => {
    const db = testDb()
    const writeTool = { id: 'workspace.write', name: '写入文件', risk: 'write', concurrency: 'write' } as const
    const irreversibleTool = { id: 'workspace.delete', name: '删除文件', risk: 'irreversible', approval: 'always' } as const

    const smartWrite = await ensureToolApproval(db, subject, writeTool, { path: 'docs/a.md' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
    }).catch((error) => error)
    expect(smartWrite).toBeUndefined()

    const alwaysWrite = await ensureToolApproval(db, subject, writeTool, { path: 'docs/a.md' }, {
      mode: 'defer',
      terminalApprovalMode: 'always',
    }).catch((error) => error)
    expect(alwaysWrite.code).toBe(EC.APPROVAL_REQUIRED)

    const allowedWrite = await ensureToolApproval(db, subject, writeTool, { path: 'docs/a.md' }, {
      mode: 'defer',
      terminalApprovalMode: 'allow',
    }).catch((error) => error)
    expect(allowedWrite).toBeUndefined()

    const allowedDelete = await ensureToolApproval(db, subject, irreversibleTool, { path: 'docs/a.md' }, {
      mode: 'defer',
      terminalApprovalMode: 'allow',
    }).catch((error) => error)
    expect(allowedDelete.code).toBe(EC.APPROVAL_REQUIRED)
  })

  it('始终询问不打扰只读查看与网页快照', async () => {
    const db = testDb()
    const readTool = { id: 'workspace.read', name: '读取文件', risk: 'read', concurrency: 'read' } as const
    const browserTool = { id: 'browser', name: '浏览器', risk: 'exec', approval: 'always' } as const

    const read = await ensureToolApproval(db, subject, readTool, { path: 'docs/a.md' }, {
      mode: 'defer',
      terminalApprovalMode: 'always',
    }).catch((error) => error)
    expect(read).toBeUndefined()

    const snapshot = await ensureToolApproval(db, subject, browserTool, { action: 'snapshot' }, {
      mode: 'defer',
      terminalApprovalMode: 'always',
    }).catch((error) => error)
    expect(snapshot).toBeUndefined()

    const click = await ensureToolApproval(db, subject, browserTool, { action: 'click' }, {
      mode: 'defer',
      terminalApprovalMode: 'always',
    }).catch((error) => error)
    expect(click.code).toBe(EC.APPROVAL_REQUIRED)
  })
})

describe('工具审批门禁', () => {
  it('defer 会生成参数绑定的待办，同一参数复用同一张待办', async () => {
    const db = testDb()
    const tool = { id: 'project.exec', name: '执行项目命令', risk: 'exec', approval: 'always' } as const
    const args = { command: 'node -v' }

    const first = await ensureToolApproval(db, subject, tool, args, { mode: 'defer' }).catch((error) => error)
    expect(first.code).toBe(EC.APPROVAL_REQUIRED)
    const firstId = first.details.approvalId as string
    expect(firstId).toBeTruthy()

    const second = await ensureToolApproval(db, subject, tool, args, { mode: 'defer' }).catch((error) => error)
    expect(second.code).toBe(EC.APPROVAL_REQUIRED)
    expect(second.details.approvalId).toBe(firstId)

    const row = db.prepare('SELECT action, resource_id, payload_json, status FROM approvals WHERE id = ?').get(firstId) as {
      action: string
      resource_id: string
      payload_json: string
      status: string
    }
    expect(row.action).toBe('tool:project.exec')
    expect(row.resource_id).toBe(toolArgsDigest(args))
    expect(row.status).toBe('pending')
    expect(row.payload_json).toContain('command=node -v')
    expect(row.payload_json).not.toContain('"command"')
  })

  it('不同参数生成不同待办，审批不能跨参数复用', async () => {
    const db = testDb()
    const tool = { id: 'project.exec', name: '执行项目命令', risk: 'exec', approval: 'always' } as const
    const first = await ensureToolApproval(db, subject, tool, { command: 'node -v' }, { mode: 'defer' }).catch((error) => error)
    const second = await ensureToolApproval(db, subject, tool, { command: 'pnpm test' }, { mode: 'defer' }).catch((error) => error)
    expect(first.details.approvalId).not.toBe(second.details.approvalId)

    const firstId = first.details.approvalId as string
    db.prepare("UPDATE approvals SET status = 'approved', decided_by = 'admin', decided_at = ? WHERE id = ?")
      .run(Date.now(), firstId)
    expect(claimApprovedToolApproval(db, subject, 'project.exec', toolArgsDigest({ command: 'pnpm test' }), firstId)).toBe(false)
  })

  it('同一张已通过审批只能核销一次', () => {
    const db = testDb()
    const argsHash = toolArgsDigest({ command: 'node -v' })
    const id = 'approval-once'
    const now = Date.now()
    db.prepare(
      `INSERT INTO approvals (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status, created_at, expires_at)
       VALUES (?, 'c1', 'u1', 'tool:project.exec', 'tool', ?, '{}', 'approved', ?, ?)`,
    ).run(id, argsHash, now, now + 60_000)

    expect(claimApprovedToolApproval(db, subject, 'project.exec', argsHash, id, now)).toBe(true)
    expect(claimApprovedToolApproval(db, subject, 'project.exec', argsHash, id, now)).toBe(false)
    const row = db.prepare('SELECT used_at FROM approvals WHERE id = ?').get(id) as { used_at: number | null }
    expect(row.used_at).toBeTruthy()
  })

  it('wait 模式在管理员通过后自动核销并继续', async () => {
    const db = testDb()
    const tool = { id: 'project.exec', name: '执行项目命令', risk: 'exec', approval: 'always' } as const
    let request: ToolApprovalRequest | undefined
    await ensureToolApproval(db, subject, tool, { command: 'node -v' }, {
      mode: 'wait',
      onPending: (pending) => {
        request = pending
        setTimeout(() => {
          db.prepare("UPDATE approvals SET status = 'approved', decided_by = 'admin', decided_at = ? WHERE id = ?")
            .run(Date.now(), pending.approvalId)
        }, 50).unref?.()
      },
    })
    expect(request?.approvalId).toBeTruthy()
    const row = db.prepare('SELECT status, used_at FROM approvals WHERE id = ?').get(request!.approvalId) as {
      status: string
      used_at: number | null
    }
    expect(row.status).toBe('approved')
    expect(row.used_at).toBeTruthy()
  })

  it('wait 模式没有可送达审批人时立即失败，保留待办而不空等', async () => {
    const db = testDb()
    const tool = { id: 'project.exec', name: '执行项目命令', risk: 'exec', approval: 'always' } as const
    const startedAt = Date.now()
    const error = await ensureToolApproval(db, subject, tool, { command: 'node -v' }, {
      mode: 'wait',
      onPending: () => false,
    }).catch((failure) => failure)
    expect(error.code).toBe(EC.APPROVAL_REQUIRED)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    const row = db.prepare('SELECT status FROM approvals WHERE id = ?').get(error.details.approvalId) as { status: string }
    expect(row.status).toBe('pending')
  })

  it('wait 模式被拒绝时抛 FORBIDDEN，不执行工具', async () => {
    const db = testDb()
    const tool = { id: 'project.exec', name: '执行项目命令', risk: 'exec', approval: 'always' } as const
    const result = await ensureToolApproval(db, subject, tool, { command: 'node -v' }, {
      mode: 'wait',
      onPending: (pending) => {
        setTimeout(() => {
          db.prepare("UPDATE approvals SET status = 'rejected', reason = '不允许', decided_by = 'admin', decided_at = ? WHERE id = ?")
            .run(Date.now(), pending.approvalId)
        }, 50).unref?.()
      },
    }).catch((error) => error)
    expect(result.code).toBe(EC.FORBIDDEN)
    expect(String(result.message)).toContain('不允许')
  })
})
