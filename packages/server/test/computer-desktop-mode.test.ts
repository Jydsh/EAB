import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { executeTool } from '../src/routes/tools.js'

const handles: Db[] = []

afterEach(() => {
  for (const db of handles.splice(0)) db.close()
})

function setup(desktopMode: 'current' | 'virtual', terminalApprovalMode: 'smart' | 'allow' = 'smart') {
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'computer-desktop-mode', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare(
    `INSERT INTO chat_sessions
       (id, company_id, user_id, title, created_at, updated_at, environment, device_id, desktop_mode, terminal_approval_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('s1', 'c1', 'u1', '桌面模式测试', now, now, 'local', 'dev-1', desktopMode, terminalApprovalMode)
  const calls: Array<{ op: string; args: Record<string, unknown> }> = []
  const deps = {
    db,
    config: { dbPath: ':memory:', dataDir: process.cwd() } as ServerConfig,
    companyId: 'c1',
    migrations: [],
    consoleToken: '',
    desktopBridge: {
      async resolveOnlineDeviceAsync() {
        return 'dev-1'
      },
      async isOnlineAsync() {
        return true
      },
      async computerCall(
        _company: string,
        _user: string,
        _device: string,
        args: Record<string, unknown>,
      ) {
        calls.push({ op: String(args.action || ''), args })
        return { ok: true, action: args.action, desktop: args.desktop }
      },
    },
  } as unknown as ServerDeps
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      status: 'active',
      deptId: 'd1',
      deptPath: '/d1',
      deptChain: [],
      roles: [],
      scopes: new Set([SC.AGENT_TOOL_INVOKE]),
    },
    person: {
      id: 'u1',
      name: '测试员工',
      title: null,
      deptId: 'd1',
      deptPath: '/d1',
      deptName: '测试部门',
      companyId: 'c1',
      companyName: '测试公司',
    },
  }
  return { deps, actor, calls }
}

describe('computer 自动虚拟桌面', () => {
  it('模型不传 desktop 时自动落到 isolated，不再依赖会话是否存在虚拟模式', async () => {
    const { deps, actor, calls } = setup('current')
    await executeTool(
      deps,
      actor as never,
      'computer',
      { action: 'windows' },
      { kind: 'cloud' },
      { sessionId: 's1' },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].op).toBe('virtualStatus')
    expect(calls[0].args.desktop).toBe('isolated')
    expect(calls[0].args.sessionId).toBe('s1')
  })

  it('默认虚拟桌面时模型误用 launch 也改走 virtualLaunch', async () => {
    const { deps, actor, calls } = setup('current')
    await executeTool(
      deps,
      actor as never,
      'computer',
      { action: 'launch', target: 'C:\\Windows\\System32\\notepad.exe' },
      { kind: 'cloud' },
      { sessionId: 's1' },
    )
    expect(calls[0].op).toBe('virtualLaunch')
    expect(calls[0].args.desktop).toBe('isolated')
  })

  it('用户明确要看当前屏幕时，显式 current 仍允许一次性落到用户桌面', async () => {
    const { deps, actor, calls } = setup('virtual')
    await executeTool(
      deps,
      actor as never,
      'computer',
      { action: 'windows', desktop: 'current' },
      { kind: 'cloud' },
      { sessionId: 's1' },
    )
    expect(calls[0].op).toBe('windows')
    expect(calls[0].args.desktop).toBe('current')
  })

  it('会话操作授权是全部允许时，把 allow 随电脑请求下发', async () => {
    const { deps, actor, calls } = setup('current', 'allow')
    await executeTool(
      deps,
      actor as never,
      'computer',
      { action: 'status' },
      { kind: 'cloud' },
      { sessionId: 's1' },
    )
    expect(calls[0].args.approvalMode).toBe('allow')
  })
})
