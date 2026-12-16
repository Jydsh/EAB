import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'
import { createDesktopBridgeHub, normalizeCapabilities } from '../src/desktop/desktop-bridge.js'
import { toolSpecsForActor, toolSpecsForAgent } from '../src/routes/tools.js'

const dbs: Array<{ close: () => void }> = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function memoryDb() {
  const db = openDatabase({ path: ':memory:' })
  dbs.push(db)
  return db
}

function actor() {
  return {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      scopes: new Set([SC.AGENT_TOOL_INVOKE]),
    },
  } as never
}

describe('能力包上报', () => {
  it('收干净客户端上报的字段，缺 id 丢掉，同 id 只留第一个', () => {
    const items = normalizeCapabilities([
      { id: 'eab-demo-cli', name: '示例', publisher: 'EAB', description: ' 做点小事 ', activeVersion: '1.0.0', present: true },
      { id: 'eab-demo-cli', name: '重复' },
      { name: '没有 id' },
      { id: '  ', name: '空白 id' },
      { id: 'x', name: '', present: false, permissions: { fs: ['C:\\work', 1], net: ['https://a'], allowChildren: true } },
    ])
    expect(items.map((item) => item.id)).toEqual(['eab-demo-cli', 'x'])
    expect(items[0].version).toBe('1.0.0')
    expect(items[0].present).toBe(true)
    // 空白 name 回落成 id，`present:false` 要保留（目录被手删的包仍要能显示）
    expect(items[1].name).toBe('x')
    expect(items[1].present).toBe(false)
    expect(items[1].permissions?.fs).toEqual(['C:\\work'])
    expect(items[1].permissions?.net).toEqual(['https://a'])
    expect(items[1].permissions?.allowChildren).toBe(true)
  })

  it('设备注册后能按最近心跳取到能力包，重新注册以新清单为准', () => {
    const hub = createDesktopBridgeHub()
    hub.register('c1', 'u1', {
      deviceId: 'dev-test-0001',
      name: '测试机',
      platform: 'win32',
      capabilities: [{ id: 'eab-demo-cli', name: '示例', activeVersion: '1.0.0', present: true }],
    })
    expect(hub.capabilitiesFor('c1', 'u1')).toHaveLength(1)
    expect(hub.capabilitiesFor('c1', 'u1', 'dev-test-0001')[0].id).toBe('eab-demo-cli')
    // 卸掉之后上报空数组：这就是“现在一个都没有”的答案，不能保留旧值
    hub.register('c1', 'u1', { deviceId: 'dev-test-0001', capabilities: [] })
    expect(hub.capabilitiesFor('c1', 'u1')).toHaveLength(0)
    // 别的账号看不到这台机器的包
    expect(hub.capabilitiesFor('c1', 'u2')).toHaveLength(0)
  })

  it('capability_run 只在桌面端可见', () => {
    const db = memoryDb()
    const names = (options: { desktopOrigin?: boolean }) =>
      toolSpecsForActor(db, actor(), { kind: 'cloud' }, '', options).map((spec) => spec.function.name)
    expect(names({ desktopOrigin: true })).toContain('capability_run')
    expect(names({ desktopOrigin: false })).not.toContain('capability_run')
    expect(names({})).not.toContain('capability_run')
  })

  it('桌面端对话的工具表常驻 capability_run（能力路由里没有这一组，靠关键词命中不到）', () => {
    const db = memoryDb()
    const desktopNames = toolSpecsForAgent(db, actor(), { kind: 'cloud' }, '帮我跑一下我装的那个能力包', {
      desktopOrigin: true,
    }).map((spec) => spec.function.name)
    expect(desktopNames).toContain('capability_run')
    const webNames = toolSpecsForAgent(db, actor(), { kind: 'cloud' }, '帮我跑一下我装的那个能力包', {
      desktopOrigin: false,
    }).map((spec) => spec.function.name)
    expect(webNames).not.toContain('capability_run')
  })

  it('桌面端常驻本机办公工具：普通对话也带 office / fs / workspace / computer', () => {
    const db = memoryDb()
    // 这句不含 文档/改写/窗口/鼠标 任何关键词，属于普通对话
    const query = '帮我看看今天有什么安排'
    // 云空间工具要 WORKSPACE_READ / WORKSPACE_WRITE 权限；真实桌面会话有，这里补上再验证常驻。
    const desktopActor = {
      subject: {
        companyId: 'c1',
        userId: 'u1',
        scopes: new Set([SC.AGENT_TOOL_INVOKE, SC.WORKSPACE_READ, SC.WORKSPACE_WRITE]),
      },
    } as never
    const desktop = new Set(
      toolSpecsForAgent(db, desktopActor, { kind: 'cloud' }, query, { desktopOrigin: true })
        .map((spec) => spec.function.name),
    )
    for (const name of [
      'office_read_outline',
      'office_read_range',
      'office_find',
      'office_replace',
      'office_create',
      'fs_search',
      'workspace_list',
      'workspace_read',
      'workspace_write',
    ]) {
      expect(desktop.has(name), name).toBe(true)
    }
    // computer 仍不常驻（§5.50 撤回的教训：5.8k 字符的 schema 会压上下文），
    // 命中「操作电脑/窗口/鼠标」的轮次才下发。
    expect(desktop.has('computer')).toBe(false)
    const hit = new Set(
      toolSpecsForAgent(db, desktopActor, { kind: 'cloud' }, '帮我操作电脑点一下计算器', { desktopOrigin: true })
        .map((spec) => spec.function.name),
    )
    expect(hit.has('computer')).toBe(true)
    // 同一个问题在网页端不该出现本机工具：没有桌面桥，给了也只会报「未连接」
    const web = new Set(
      toolSpecsForAgent(db, actor(), { kind: 'cloud' }, query, { desktopOrigin: false })
        .map((spec) => spec.function.name),
    )
    expect(web.has('computer')).toBe(false)
    expect(web.has('fs_search')).toBe(false)
  })
})
