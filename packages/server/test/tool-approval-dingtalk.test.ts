import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { Scope } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { notifyToolApprovalPending, syncToolApprovalToDingTalk } from '../src/tool/tool-approval-dingtalk.js'
import type { ToolApprovalRequest } from '../src/tool/tool-approval.js'

const dirs: string[] = []
const handles: Db[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.EAB_TEST_DING_SECRET
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeDeps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-tool-approval-dingtalk-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'tool-approval-ding', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  for (const [id, name] of [['u-req', '申请人'], ['u-admin', '审批管理员']]) {
    db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'c1', 'd1', '/c1/d1/', name, 'active', now, now)
  }
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('r-admin', 'c1', 'company_admin', '公司管理员', 'company', 1, now)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)').run('r-admin', 'approval:decide')
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u-admin', 'r-admin', now)
  db.prepare(
    `INSERT INTO channel_configs (id, company_id, provider, enabled, status, app_id, secret_ref, robot_code, created_at, updated_at)
     VALUES (?, ?, 'dingtalk', 1, 'bound', ?, ?, ?, ?, ?)`,
  ).run('cc-1', 'c1', 'ding_test_tool_approval', 'EAB_TEST_DING_SECRET', 'robot_test', now, now)
  db.prepare(
    `INSERT INTO channel_identities (id, company_id, provider, external_id, user_id, created_at)
     VALUES (?, ?, 'dingtalk', ?, ?, ?)`,
  ).run('ci-admin', 'c1', 'staff_admin', 'u-admin', now)

  const config = {
    dbPath: join(dir, 'eab.db'),
    dataDir: dir,
    tmpDir: join(dir, 'tmp'),
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
  return { db, deps }
}

function mockDingTalkCard() {
  const calls: Array<{ url: string; body: Record<string, any> }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const text = String(url)
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, any> : {}
    calls.push({ url: text, body })
    if (text.includes('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'token_test', expireIn: 7200 }), { status: 200 })
    }
    if (text.includes('/v1.0/card/ai/instances/createAndDeliver')) {
      return new Response(JSON.stringify({ success: true, result: { deliverResults: [{ success: true }] } }), { status: 200 })
    }
    if (text.includes('/v1.0/card/ai/instances/update')) {
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }
    if (text.includes('/oToMessages/batchSend')) {
      return new Response(JSON.stringify({ invalidStaffIdList: [], flowControlledStaffIdList: [] }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }))
  return calls
}

function request(): ToolApprovalRequest {
  return {
    approvalId: 'ap-1',
    toolId: 'project.exec',
    toolName: '执行项目命令',
    risk: 'exec',
    argsSummary: 'command=node --version',
    expiresAt: Date.now() + 5 * 60_000,
  }
}

function actor(id: string, scopes: Scope[]) {
  return {
    subject: { companyId: 'c1', userId: id, scopes: new Set(scopes) },
    person: { id, name: id === 'u-admin' ? '审批管理员' : '申请人' },
  }
}

describe('钉钉工具审批卡投递', () => {
  it('申请人没有审批权限时，卡片发给具备 approval:decide 且已绑定钉钉的管理员', async () => {
    process.env.EAB_TEST_DING_SECRET = 'secret_test'
    const { deps } = makeDeps()
    const calls = mockDingTalkCard()

    const sent = await notifyToolApprovalPending(deps, actor('u-req', []), request())

    expect(sent).toBe(true)
    const create = calls.find((call) => call.url.includes('/v1.0/card/ai/instances/createAndDeliver'))
    expect(create?.body.openSpaceId).toBe('dtv1.card//im_robot.staff_admin')
    expect(create?.body.a2uiMessages.some((message: string) => message.includes('工具执行审批'))).toBe(true)
    expect(create?.body.a2uiMessages.some((message: string) => message.includes('允许一次'))).toBe(true)
  })

  it('申请人是管理员但没绑钉钉时，回退发给其他有权限的管理员，而不是直接失败', async () => {
    process.env.EAB_TEST_DING_SECRET = 'secret_test'
    const { deps } = makeDeps()
    const calls = mockDingTalkCard()

    const sent = await notifyToolApprovalPending(deps, actor('u-req', ['approval:decide']), request())

    expect(sent).toBe(true)
    const create = calls.find((call) => call.url.includes('/v1.0/card/ai/instances/createAndDeliver'))
    expect(create?.body.openSpaceId).toBe('dtv1.card//im_robot.staff_admin')
  })
})

describe('审批就地长在回复卡里', () => {
  it('申请人有审批权时不再另发审批卡，结论只交给这一轮自己收口', async () => {
    process.env.EAB_TEST_DING_SECRET = 'secret_test'
    const { db, deps } = makeDeps()
    const calls = mockDingTalkCard()
    const settled: string[] = []
    const now = Date.now()
    db.prepare(
      `INSERT INTO approvals (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('ap-inline', 'c1', 'u-admin', 'tool:project.exec', 'tool', 'sha', '{}', 'pending', now + 300_000, now)

    const sent = await notifyToolApprovalPending(
      deps,
      actor('u-admin', ['approval:decide']),
      { ...request(), approvalId: 'ap-inline' },
      {
        show: () => ({ outTrackId: 'eab_a2ui_turncard', settle: (mode) => settled.push(mode) }),
      },
    )

    expect(sent).toBe(true)
    // 关键：一条审批不再产生一张新卡。
    expect(calls.some((call) => call.url.includes('/v1.0/card/ai/instances/createAndDeliver'))).toBe(false)

    // 投递位置仍要记下来，网页端点了之后才知道回来折哪一行。
    const payload = JSON.parse(
      (db.prepare('SELECT payload_json FROM approvals WHERE id = ?').get('ap-inline') as { payload_json: string }).payload_json,
    )
    expect(payload.dingtalkCards[0].outTrackId).toBe('eab_a2ui_turncard')

    // 跨端同步不能对这张对话卡走 completeClarify（会把正在跑的回复卡锁成终态）。
    expect(await syncToolApprovalToDingTalk(deps, 'c1', 'ap-inline', 'approved')).toBe(true)
    expect(settled).toEqual(['approved'])
    expect(calls.some((call) => call.url.includes('/v1.0/card/ai/instances/update'))).toBe(false)
  })
})

describe('审批结论跨端同步', () => {
  function insertApproval(db: ReturnType<typeof makeDeps>['db'], id: string) {
    const now = Date.now()
    db.prepare(
      `INSERT INTO approvals (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, 'c1', 'u-req', 'tool:project.exec', 'tool', 'sha', '{}', 'pending', now + 300_000, now)
  }

  it('钉钉卡投递位置会记进审批单，网页端点允许后回写同一张卡', async () => {
    process.env.EAB_TEST_DING_SECRET = 'secret_test'
    const { db, deps } = makeDeps()
    const calls = mockDingTalkCard()
    insertApproval(db, 'ap-1')

    expect(await notifyToolApprovalPending(deps, actor('u-admin', ['approval:decide']), request())).toBe(true)
    const payload = JSON.parse(
      (db.prepare('SELECT payload_json FROM approvals WHERE id = ?').get('ap-1') as { payload_json: string }).payload_json,
    )
    expect(payload.dingtalkCards).toHaveLength(1)
    const outTrackId = payload.dingtalkCards[0].outTrackId
    expect(payload.dingtalkCards[0].externalId).toBe('staff_admin')

    // 网页端 / 控制台点了允许：审批单先落结论，再把钉钉那张卡收口。
    db.prepare('UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?')
      .run('approved', 'u-admin', Date.now(), 'ap-1')
    calls.length = 0

    expect(await syncToolApprovalToDingTalk(deps, 'c1', 'ap-1', 'approved')).toBe(true)
    const update = calls.find((call) => call.url.includes('/v1.0/card/ai/instances/update'))
    expect(update?.body.outTrackId).toBe(outTrackId)
    expect(JSON.stringify(update?.body)).toContain('已允许一次执行')
  })

  it('钉钉里已经点过的单，网页端再同步不会重复报成功', async () => {
    process.env.EAB_TEST_DING_SECRET = 'secret_test'
    const { db, deps } = makeDeps()
    mockDingTalkCard()
    insertApproval(db, 'ap-2')

    // 没有投递记录（例如审批人根本没绑钉钉）：同步直接返回 false，交给单卡兜底。
    expect(await syncToolApprovalToDingTalk(deps, 'c1', 'ap-2', 'rejected')).toBe(false)
  })
})