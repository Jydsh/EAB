/**
 * 模式 B 路径引用派发：服务端授权与桥接入参收口。
 * 真正的路径边界在桌面端；这份测试只验服务端不缺归属、不漏会话标识，且会话 id 落到 projectId 槽位。
 */
import { describe, expect, it } from 'vitest'
import type { ServerDeps } from '../src/deps.js'
import { callLocalRefOp, readProjectText } from '../src/project/project-files.js'
import { localRefLocalProject, localRefProjectFromAttachments, localRefActiveSpace, resolveSessionLocalProject } from '../src/project/local-project.js'

function fakeBridge() {
  const calls: Array<{ op: string; projectId: string; args: Record<string, unknown> }> = []
  const bridge = {
    calls,
    async call(
      _company: string,
      _user: string,
      _device: string,
      op: string,
      projectId: string,
      args: Record<string, unknown>,
    ) {
      calls.push({ op, projectId, args })
      return { ok: true }
    },
  }
  return bridge
}

function makeDeps(bridge: unknown): ServerDeps {
  return { desktopBridge: bridge } as ServerDeps
}

describe('callLocalRefOp 模式 B 派发授权', () => {
  it('把会话 id 放进 projectId 槽位，透传 op 与 args 到对应设备', async () => {
    const bridge = fakeBridge()
    const result = await callLocalRefOp(makeDeps(bridge), 'c1', 'u1', 'dev-1', 'conv-1', 'read', {
      path: '台账.txt',
    })
    expect(result).toEqual({ ok: true })
    expect(bridge.calls).toEqual([{ op: 'read', projectId: 'conv-1', args: { path: '台账.txt' } }])
  })

  it('缺少归属设备时拒绝派发，不进入桥接', async () => {
    const bridge = fakeBridge()
    await expect(callLocalRefOp(makeDeps(bridge), 'c1', 'u1', '', 'conv-1', 'read', {})).rejects.toThrow()
    expect(bridge.calls).toHaveLength(0)
  })

  it('缺少会话标识时拒绝派发，不进入桥接', async () => {
    const bridge = fakeBridge()
    await expect(callLocalRefOp(makeDeps(bridge), 'c1', 'u1', 'dev-1', '', 'read', {})).rejects.toThrow()
    expect(bridge.calls).toHaveLength(0)
  })
})

describe('localRefLocalProject 引用根项目形态', () => {
  it('把会话引用条目映射成本地项目，会话 id 落 id 槽位、设备与根路径齐全', () => {
    const project = localRefLocalProject({
      conversationId: 'conv-1',
      deviceId: 'dev-1',
      rootPath: 'D:/项目/周报',
      name: '周报',
    })
    expect(project.id).toBe('conv-1')
    expect(project.deviceId).toBe('dev-1')
    expect(project.rootPath).toBe('D:/项目/周报')
    expect(project.rootRealPath).toBe('D:/项目/周报')
    expect(project.name).toBe('周报')
    expect(project.origin).toBe('local')
    expect(project.mode).toBe('read_write')
    expect(project.allowSensitive).toBe(false)
  })

  it('未给名称时取根路径末段', () => {
    const project = localRefLocalProject({ conversationId: 'conv-2', deviceId: 'dev-2', rootPath: 'E:/资料/台账' })
    expect(project.name).toBe('台账')
  })

  it('缺会话标识 / 设备 / 根路径分别抛校验错', () => {
    expect(() => localRefLocalProject({ conversationId: '', deviceId: 'd', rootPath: 'R' })).toThrow()
    expect(() => localRefLocalProject({ conversationId: 'c', deviceId: '', rootPath: 'R' })).toThrow()
    expect(() => localRefLocalProject({ conversationId: 'c', deviceId: 'd', rootPath: '' })).toThrow()
  })
})

describe('localRefProjectFromAttachments 附件提取引用根', () => {
  it('取首个有效 local-ref 条目构造引用根项目', () => {
    const project = localRefProjectFromAttachments(
      [
        { source: 'upload', workspaceFileId: 'wf-1' },
        { source: 'local-ref', deviceId: 'dev-1', rootPath: 'D:/项目/周报', name: '周报', localKind: 'folder' },
      ],
      'conv-1',
    )
    expect(project?.id).toBe('conv-1')
    expect(project?.deviceId).toBe('dev-1')
    expect(project?.rootRealPath).toBe('D:/项目/周报')
    expect(project?.name).toBe('周报')
  })

  it('跳过缺设备 / 缺根路径 / 非引用条目的条目，命中后面的有效项', () => {
    const project = localRefProjectFromAttachments(
      [
        { source: 'local-ref', rootPath: 'D:/无设备' },
        { source: 'local-ref', deviceId: 'dev-2' },
        { source: 'local-ref', deviceId: 'dev-2', rootPath: 'E:/资料/台账' },
      ],
      'conv-2',
    )
    expect(project?.deviceId).toBe('dev-2')
    expect(project?.rootRealPath).toBe('E:/资料/台账')
  })

  it('没有任何有效引用条目时返回 null', () => {
    expect(localRefProjectFromAttachments([{ source: 'upload' }], 'conv-3')).toBeNull()
    expect(localRefProjectFromAttachments([], 'conv-3')).toBeNull()
  })
})

describe('localRefActiveSpace 引用根映射 local 空间', () => {
  it('把引用根项目字段对齐成 local 形态 ActiveSpace', () => {
    const project = localRefLocalProject({ conversationId: 'conv-1', deviceId: 'dev-1', rootPath: 'D:/项目/周报', name: '周报' })
    const space = localRefActiveSpace(project)
    expect(space.kind).toBe('local')
    if (space.kind !== 'local') throw new Error('引用根空间应为 local 形态')
    expect(space.id).toBe('conv-1')
    expect(space.root).toBe('D:/项目/周报')
    expect(space.deviceId).toBe('dev-1')
    expect(space.mode).toBe('read_write')
    expect(space.allowSensitive).toBe(false)
    expect(space.cloudRefs).toEqual([])
  })
})

describe('resolveSessionLocalProject 台账优先 / 引用根兜底', () => {
  const ledger = localRefLocalProject({ conversationId: 'conv-ledger', deviceId: 'dev-ledger', rootPath: 'D:/台账项目' })
  const refAttachments = [
    { source: 'local-ref', deviceId: 'dev-1', rootPath: 'D:/拖入/周报', name: '周报' },
  ]

  it('有台账项目时直接采用台账，忽略附件里的引用根', () => {
    const resolved = resolveSessionLocalProject(ledger, refAttachments, 'conv-1')
    expect(resolved?.source).toBe('ledger')
    expect(resolved?.project.id).toBe('conv-ledger')
  })

  it('台账为空时从附件提取引用根，标记来源为 ref', () => {
    const resolved = resolveSessionLocalProject(null, refAttachments, 'conv-1')
    expect(resolved?.source).toBe('ref')
    expect(resolved?.project.deviceId).toBe('dev-1')
    expect(resolved?.project.rootRealPath).toBe('D:/拖入/周报')
  })

  it('台账与附件引用根都缺失时返回 null', () => {
    expect(resolveSessionLocalProject(null, [{ source: 'upload' }], 'conv-1')).toBeNull()
    expect(resolveSessionLocalProject(null, [], 'conv-1')).toBeNull()
  })
})

describe('引用根项目复用既有桌面桥派发', () => {  it('读取引用根文件时 projectId 槽位落会话 id，设备随桥带到对应电脑', async () => {
    const calls: Array<{ op: string; projectId: string; args: Record<string, unknown> }> = []
    const bridge = {
      async call(_c: string, _u: string, _d: string, op: string, projectId: string, args: Record<string, unknown>) {
        calls.push({ op, projectId, args })
        return { path: '台账.txt' }
      },
    }
    const project = localRefLocalProject({
      conversationId: 'conv-1',
      deviceId: 'dev-1',
      rootPath: 'D:/项目/周报',
    })
    await readProjectText(makeDeps(bridge), project, 'c1', 'u1', '台账.txt')
    expect(calls).toEqual([
      { op: 'read', projectId: 'conv-1', args: expect.objectContaining({ path: '台账.txt', allowSensitive: false }) },
    ])
  })
})
