import { afterEach, describe, expect, it } from 'vitest'
import { EC } from '@eab/domain'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { ensureToolApproval } from '../src/tool/tool-approval.js'
import {
  channelConfirmMissText,
  confirmCodeOf,
  decideChannelConfirmIntent,
  parseChannelConfirmCommand,
  purgeExpiredChannelConfirmIntents,
  recordChannelConfirmIntent,
  recordIntentForApprovalError,
  takeChannelConfirmIntent,
} from '../src/channel/channel-confirm.js'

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
const intentBase = {
  companyId: 'c1',
  userId: 'u1',
  provider: 'wecom',
  approvalId: 'appr_0123456789abcdef',
  toolId: 'workspace.write',
  toolName: '写入文件',
  argsSummary: 'a.md',
  question: '把 a.md 改成新版本',
}

describe('确认码与命令解析', () => {
  it('确认码取审批号尾部 8 位，大小写归一', () => {
    expect(confirmCodeOf('01JABCDEFGHJKMNPQRSTVWXYZ00')).toBe('TVWXYZ00')
    expect(confirmCodeOf('appr-0123456789abcdef')).toBe('89ABCDEF')
    expect(confirmCodeOf('')).toBe('')
  })

  it('识别确认/取消，普通问题不误判', () => {
    expect(parseChannelConfirmCommand('确认 89ABCDEF')).toEqual({ decision: 'approve', code: '89ABCDEF' })
    expect(parseChannelConfirmCommand('确认执行 89abcdef')).toEqual({ decision: 'approve', code: '89ABCDEF' })
    expect(parseChannelConfirmCommand('取消 89ABCDEF')).toEqual({ decision: 'reject', code: '89ABCDEF' })
    expect(parseChannelConfirmCommand('取消')).toEqual({ decision: 'reject', code: null })
    expect(parseChannelConfirmCommand('确认一下这个文件的内容是不是对的')).toBeNull()
    expect(parseChannelConfirmCommand('帮我改一下 a.md')).toBeNull()
  })
})

describe('确认意图生命周期', () => {
  it('同一张审批单只留一条意图，重复拦截不刷码', () => {
    const db = testDb()
    const first = recordChannelConfirmIntent(db, intentBase)
    const second = recordChannelConfirmIntent(db, intentBase)
    expect(second.id).toBe(first.id)
    expect(second.code).toBe(first.code)
    const count = Number((db.prepare('SELECT COUNT(*) AS c FROM channel_confirm_intents').get() as { c: number }).c)
    expect(count).toBe(1)
  })

  it('确认命令只取本人、本渠道、未过期的意图', () => {
    const db = testDb()
    const intent = recordChannelConfirmIntent(db, intentBase)

    expect(takeChannelConfirmIntent(db, { companyId: 'c1', userId: 'u2', provider: 'wecom', code: intent.code }).reason)
      .toBe('not-found')
    expect(takeChannelConfirmIntent(db, { companyId: 'c1', userId: 'u1', provider: 'feishu', code: intent.code }).reason)
      .toBe('not-found')
    expect(takeChannelConfirmIntent(db, { companyId: 'c1', userId: 'u1', provider: 'wecom', code: intent.code }).reason)
      .toBe('ok')

    const expired = takeChannelConfirmIntent(db, {
      companyId: 'c1', userId: 'u1', provider: 'wecom', code: intent.code,
      now: intent.expiresAt + 1,
    })
    expect(expired.reason).toBe('expired')
    expect(expired.intent?.status).toBe('expired')
  })

  it('过期与已处理都不能再确认', () => {
    const db = testDb()
    const intent = recordChannelConfirmIntent(db, intentBase)
    const decided = decideChannelConfirmIntent(db, { intent, actorUserId: 'u1', decision: 'approve' })
    expect(decided.ok).toBe(false) // 审批单不存在，说明只能改真待办
    db.prepare(
      `INSERT INTO approvals (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status, created_at, expires_at)
       VALUES ('appr_0123456789abcdef', 'c1', 'u1', 'tool.x', 'tool', 'x', '{}', 'pending', ?, ?)`,
    ).run(Date.now(), Date.now() + 60_000)
    const ok = decideChannelConfirmIntent(db, { intent, actorUserId: 'u1', decision: 'approve' })
    expect(ok.ok).toBe(true)
    const row = db.prepare('SELECT status FROM approvals WHERE id = ?').get(intent.approvalId) as { status: string }
    expect(row.status).toBe('approved')
    const again = decideChannelConfirmIntent(db, { intent, actorUserId: 'u1', decision: 'approve' })
    expect(again.ok).toBe(false)
    expect(again.reason).toBe('already-decided')
  })

  it('过期意图会被启动清理删掉', () => {
    const db = testDb()
    const intent = recordChannelConfirmIntent(db, intentBase)
    expect(purgeExpiredChannelConfirmIntents(db, intent.expiresAt + 1)).toBe(1)
  })
})

describe('整条闭环：拦下 → 回码 → 确认 → 重放', () => {
  it('飞书/企微：一次确认把同一份参数的调用放行，改参数仍被拒', async () => {
    const db = testDb()
    const tool = { id: 'workspace.write', concurrency: 'write' as const, name: '写入文件' }
    const args = { path: 'a.md', content: 'new' }

    // 1. 渠道回合首次调用：强制确认，生成待办并抛 202。
    let approvalError: unknown
    try {
      await ensureToolApproval(db, subject, tool, args, { mode: 'defer', forceApproval: true, toolName: '写入文件' })
    } catch (error) {
      approvalError = error
    }
    expect((approvalError as { code?: string }).code).toBe(EC.APPROVAL_REQUIRED)

    // 2. 机器人把错误换成「确认码」话术，同时记下原问题。
    const prompt = recordIntentForApprovalError(db, {
      companyId: 'c1', userId: 'u1', provider: 'feishu',
      sessionId: 's1', question: '把 a.md 改成新版本', error: approvalError,
    })
    expect(prompt).toBeTruthy()
    const code = (prompt ?? '').match(/确认码：([0-9A-Z]{6,16})/)?.[1] ?? ''
    expect(code).toBeTruthy()

    // 3. 用户回复「确认 <码>」。
    const command = parseChannelConfirmCommand(`确认 ${code}`)
    expect(command).toEqual({ decision: 'approve', code })

    // 4. 取意图并落实（这一步就是机器人收到回复后做的）。
    const taken = takeChannelConfirmIntent(db, { companyId: 'c1', userId: 'u1', provider: 'feishu', code: command?.code })
    expect(taken.reason).toBe('ok')
    const decided = decideChannelConfirmIntent(db, { intent: taken.intent!, actorUserId: 'u1', decision: 'approve' })
    expect(decided.ok).toBe(true)

    // 5. 重放本轮：带 approvalId，参数一致才放行。
    await expect(ensureToolApproval(db, subject, tool, args, {
      mode: 'defer', forceApproval: true, approvalId: taken.intent!.approvalId, toolName: '写入文件',
    })).resolves.toBeUndefined()

    // 6. 同一张批文换参数：拒绝；再换回来也已核销。
    await expect(ensureToolApproval(db, subject, tool, { path: 'a.md', content: 'other' }, {
      mode: 'defer', forceApproval: true, approvalId: taken.intent!.approvalId, toolName: '写入文件',
    })).rejects.toMatchObject({ code: EC.CONFLICT })
    await expect(ensureToolApproval(db, subject, tool, args, {
      mode: 'defer', forceApproval: true, approvalId: taken.intent!.approvalId, toolName: '写入文件',
    })).rejects.toMatchObject({ code: EC.CONFLICT })
  })

  it('取消就是拒绝：审批单落成 rejected，后面用这张单子核销会被拒', async () => {
    const db = testDb()
    const tool = { id: 'terminal', risk: 'exec' as const, name: '终端' }
    const args = { action: 'run', command: 'echo hi' }
    let approvalError: unknown
    try {
      await ensureToolApproval(db, subject, tool, args, { mode: 'defer', forceApproval: true, toolName: '终端' })
    } catch (error) {
      approvalError = error
    }
    const approvalId = ((approvalError as { details?: { approvalId?: string } }).details?.approvalId) ?? ''
    const intent = recordChannelConfirmIntent(db, { ...intentBase, provider: 'wecom', approvalId, toolId: 'terminal', toolName: '终端', question: '帮我跑 echo hi' })
    const decided = decideChannelConfirmIntent(db, { intent, actorUserId: 'u1', decision: 'reject' })
    expect(decided.ok).toBe(true)
    expect((db.prepare('SELECT status FROM approvals WHERE id = ?').get(approvalId) as { status: string }).status).toBe('rejected')
    expect(channelConfirmMissText('already-decided')).toContain('处理过')
  })
})
