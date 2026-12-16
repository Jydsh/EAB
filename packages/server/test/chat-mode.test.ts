import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SC } from '@eab/domain'
import { migrate, openDatabase, type Db } from '@eab/storage'
import {
  CHAT_MODES,
  chatModePrompt,
  normalizeChatMode,
  readChatMode,
  toolAllowedInMode,
  toolClassOf,
  writeChatMode,
} from '../src/chat/chat-mode.js'
import { toolSpecsForActor } from '../src/routes/tools.js'

describe('会话模式与工具硬约束', () => {
  let db: Db
  let now: number

  beforeEach(() => {
    db = openDatabase({ path: ':memory:' })
    migrate(db)
    now = Date.now()
    db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('c1', '测试公司', 'chat-mode', 'active', now)
    db.prepare(
      "INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/d1', 0, 0, ?)",
    ).run(now)
    db.prepare(
      "INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/d1', '何测试', 'active', ?, ?)",
    ).run(now, now)
    db.prepare(
      "INSERT INTO chat_sessions (id, company_id, user_id, title, created_at, updated_at) VALUES ('s1', 'c1', 'u1', '测试会话', ?, ?)",
    ).run(now, now)
  })

  afterEach(() => {
    db.close()
  })

  it('只认三个模式，其余一律回落到执行模式', () => {
    expect(CHAT_MODES).toEqual(['craft', 'plan', 'ask'])
    expect(normalizeChatMode('plan')).toBe('plan')
    expect(normalizeChatMode(' ASK ')).toBe('ask')
    expect(normalizeChatMode('')).toBe('craft')
    expect(normalizeChatMode(null)).toBe('craft')
    expect(normalizeChatMode('chat')).toBe('craft')
  })

  it('内置工具按读 / 写 / 执行分类，未知工具（插件 / MCP）不归类', () => {
    expect(toolClassOf('workspace.read')).toBe('read')
    expect(toolClassOf('tool.search')).toBe('read')
    expect(toolClassOf('office.read_range')).toBe('read')
    expect(toolClassOf('workspace.write')).toBe('write')
    expect(toolClassOf('office.replace')).toBe('write')
    expect(toolClassOf('plan.write')).toBe('write')
    expect(toolClassOf('terminal')).toBe('exec')
    expect(toolClassOf('computer')).toBe('exec')
    expect(toolClassOf('browser')).toBe('exec')
    expect(toolClassOf('weather_now_from_plugin')).toBeNull()
  })

  it('执行模式全放行', () => {
    for (const toolId of ['workspace.write', 'office.replace', 'terminal', 'computer', 'fs.trash']) {
      expect(toolAllowedInMode(toolId, 'craft')).toBe(true)
    }
  })

  it('问答模式只留读类，写类和执行类一律拒绝', () => {
    expect(toolAllowedInMode('workspace.read', 'ask')).toBe(true)
    expect(toolAllowedInMode('kb.search', 'ask')).toBe(true)
    expect(toolAllowedInMode('web.search', 'ask')).toBe(true)
    expect(toolAllowedInMode('workspace.write', 'ask')).toBe(false)
    expect(toolAllowedInMode('office.rewrite', 'ask')).toBe(false)
    expect(toolAllowedInMode('terminal', 'ask')).toBe(false)
    expect(toolAllowedInMode('computer', 'ask')).toBe(false)
    expect(toolAllowedInMode('plan.write', 'ask')).toBe(false)
  })

  it('计划模式只放行计划落盘，其余写类与执行类都挡住', () => {
    expect(toolAllowedInMode('workspace.read', 'plan')).toBe(true)
    expect(toolAllowedInMode('plan.write', 'plan')).toBe(true)
    expect(toolAllowedInMode('plan.step', 'plan')).toBe(true)
    expect(toolAllowedInMode('project.write', 'plan')).toBe(false)
    expect(toolAllowedInMode('office.insert', 'plan')).toBe(false)
    expect(toolAllowedInMode('terminal', 'plan')).toBe(false)
    expect(toolAllowedInMode('plugin.dev', 'plan')).toBe(false)
  })

  it('插件 / MCP 这类外部工具不受模式裁剪', () => {
    expect(toolAllowedInMode('ding_card_send', 'ask')).toBe(true)
    expect(toolAllowedInMode('mcp_weather_now', 'plan')).toBe(true)
  })

  it('模式话术只在计划与问答模式出现', () => {
    expect(chatModePrompt('craft')).toBe('')
    expect(chatModePrompt('plan')).toContain('计划')
    expect(chatModePrompt('plan')).toContain('plan.write')
    expect(chatModePrompt('ask')).toContain('问答')
    expect(chatModePrompt('ask')).toContain('执行')
  })

  it('会话模式可写可读，空值默认执行模式', () => {
    expect(readChatMode(db, 'c1', 's1')).toBe('craft')
    expect(writeChatMode(db, { companyId: 'c1', sessionId: 's1', mode: 'plan' })).toBe('plan')
    expect(readChatMode(db, 'c1', 's1')).toBe('plan')
    const updatedAt = db.prepare("SELECT updated_at FROM chat_sessions WHERE id = 's1'").get() as { updated_at: number }
    // 切模式不顶动会话排序，updated_at 保持不变。
    expect(updatedAt.updated_at).toBe(now)
    expect(writeChatMode(db, { companyId: 'c1', sessionId: 's1', mode: 'ask' })).toBe('ask')
    expect(readChatMode(db, 'c1', 's1')).toBe('ask')
  })

  it('写不存在的会话会报错，读不存在的会话回落执行模式', () => {
    expect(readChatMode(db, 'c1', 'missing')).toBe('craft')
    expect(() => writeChatMode(db, { companyId: 'c1', sessionId: 'missing', mode: 'plan' })).toThrow()
    expect(() => writeChatMode(db, { companyId: 'c2', sessionId: 's1', mode: 'plan' })).toThrow()
  })

  it('下发工具目录时按模式裁剪，模型看不到越界工具', () => {
    const actor = {
      subject: {
        companyId: 'c1',
        userId: 'u1',
        status: 'active',
        deptId: 'd1',
        deptPath: '/d1',
        deptChain: [],
        roles: [],
        scopes: new Set(Object.values(SC)),
      },
      person: {
        id: 'u1',
        name: '何测试',
        title: null,
        deptId: 'd1',
        deptPath: '/d1',
        deptName: '测试部门',
        companyId: 'c1',
        companyName: '测试公司',
      },
    } as unknown as Parameters<typeof toolSpecsForActor>[1]
    const names = (mode: 'craft' | 'plan' | 'ask', desktopOrigin: boolean) =>
      toolSpecsForActor(db, actor, { kind: 'cloud' }, '', { desktopOrigin, mode }).map((spec) => spec.function.name)

    const craft = names('craft', true)
    const plan = names('plan', true)
    const ask = names('ask', true)

    expect(craft).toContain('workspace_write')
    expect(craft).toContain('terminal')
    expect(ask).not.toContain('workspace_write')
    expect(ask).not.toContain('terminal')
    expect(ask).not.toContain('plan_write')
    expect(ask).toContain('workspace_read')
    expect(plan).toContain('plan_write')
    expect(plan).toContain('plan_step')
    expect(plan).not.toContain('workspace_write')
    expect(plan).not.toContain('terminal')
  })
})
