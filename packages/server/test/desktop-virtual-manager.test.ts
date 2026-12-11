import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_VIRTUAL_DESKTOP_NAME,
  createVirtualDesktopManager,
  normalizeVirtualDesktopName,
} from '../../desktop/virtual-desktop-manager.mjs'

type FakeHost = EventEmitter & {
  stdout: PassThrough
  stderr: PassThrough
  exitCode: number | null
  pid: number
  requests: Array<Record<string, unknown>>
  stdin: { write(line: string): boolean }
  kill(): void
}

function fakeHost({ respond }: {
  respond?: (request: Record<string, unknown>) => Record<string, unknown> | null
} = {}): FakeHost {
  const child = new EventEmitter() as FakeHost
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.pid = 4242
  child.requests = []
  child.stdin = {
    write(line: string) {
      const request = JSON.parse(String(line)) as Record<string, unknown>
      child.requests.push(request)
      if (respond) {
        setTimeout(() => {
          const result = respond(request)
          if (result) child.stdout.write(`${JSON.stringify(result)}\n`)
        }, 0)
      }
      return true
    },
  }
  child.kill = () => {
    if (child.exitCode !== null) return
    child.exitCode = 1
    child.emit('exit', 1)
  }
  return child
}

describe('normalizeVirtualDesktopName', () => {
  it('空值落默认名，反斜杠被替换，长度截到 60', () => {
    expect(normalizeVirtualDesktopName('')).toBe(DEFAULT_VIRTUAL_DESKTOP_NAME)
    expect(normalizeVirtualDesktopName(' a\\b ')).toBe('a-b')
    expect(normalizeVirtualDesktopName('x'.repeat(80))).toHaveLength(60)
  })
})

describe('virtual desktop manager', () => {
  it('create 只发一条带 id 的请求，回包去掉内部 id', async () => {
    const host = fakeHost({
      respond: (request) => ({ id: request.id, ok: true, desktopName: 'EAB-Agent-VD', windowCount: 1 }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const result = await manager.create('EAB-Agent-VD', { target: 'notepad.exe' })
    expect(host.requests).toHaveLength(1)
    expect(host.requests[0]).toMatchObject({ cmd: 'create', target: 'notepad.exe', arguments: '' })
    expect(result).toMatchObject({ ok: true, desktopName: 'EAB-Agent-VD', windowCount: 1 })
    expect(result.id).toBeUndefined()
  })

  it('宿主回 ok=false 时 request 变成 reject，调用方拿到真实错误', async () => {
    const host = fakeHost({
      respond: (request) => ({ id: request.id, ok: false, error: 'CreateDesktop err=5' }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    await expect(manager.create('broken')).rejects.toThrow('CreateDesktop err=5')
  })

  it('请求超时会 reject，不会把 pending 永远挂着', async () => {
    const host = fakeHost()
    const manager = createVirtualDesktopManager({
      spawnHost: () => host,
      requestTimeoutMs: 10,
    })
    await expect(manager.status('slow', 1_000)).rejects.toThrow('虚拟桌面操作超时')
  })

  it('宿主退出时 reject 所有 pending，并清掉会话', async () => {
    const host = fakeHost()
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const pending = manager.status('exit')
    host.exitCode = 1
    host.emit('exit', 1)
    await expect(pending).rejects.toThrow('虚拟桌面宿主已退出')
    expect(manager.has('exit')).toBe(false)
  })

  it('shutdown 会杀掉宿主并清空列表', () => {
    const hosts = [fakeHost(), fakeHost()]
    const manager = createVirtualDesktopManager({ spawnHost: () => hosts.shift() })
    manager.ensure('a')
    manager.ensure('b')
    expect(manager.list()).toHaveLength(2)
    manager.shutdown()
    expect(manager.list()).toHaveLength(0)
  })

  it('frame 只请求画面，不额外起桌面', async () => {
    const host = fakeHost({
      respond: (request) => ({
        id: request.id,
        ok: true,
        windowId: 9,
        title: '无标题 - 记事本',
        width: 1002,
        height: 494,
        mime: 'image/png',
        data: 'AAAA',
      }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const result = await manager.frame('EAB-Agent-VD', { windowId: 9, maxDimension: 800 })
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'frame', windowId: 9, maxDimension: 800 })
    expect(result).toMatchObject({ ok: true, windowId: 9, data: 'AAAA' })
    expect(result.id).toBeUndefined()
  })

  it('menuCommand 只回传窗口和命令号，不重新枚举菜单', async () => {
    const host = fakeHost({
      respond: (request) => ({ id: request.id, ok: true, windowId: 9, commandId: 7, title: '无标题 - 记事本' }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const result = await manager.menuCommand('EAB-Agent-VD', { windowId: 9, commandId: 7 })
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'menuCommand', windowId: 9, commandId: 7 })
    expect(result).toMatchObject({ ok: true, windowId: 9, commandId: 7 })
    expect(result.id).toBeUndefined()
  })

  it('focusWindow 只回传目标窗口，切换不新建桌面', async () => {
    const host = fakeHost({
      respond: (request) => ({ id: request.id, ok: true, windowId: request.windowId, title: '画图', windowCount: 3 }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const result = await manager.focusWindow('EAB-Agent-VD', { windowId: 12 })
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'focusWindow', windowId: 12 })
    expect(result).toMatchObject({ ok: true, windowId: 12, title: '画图', windowCount: 3 })
    expect(result.id).toBeUndefined()
  })

  it('stats 只回传资源读数，不带宿主请求 id', async () => {
    const host = fakeHost({
      respond: (request) => ({ id: request.id, ok: true, cpuPercent: 3.5, memoryBytes: 104857600, processCount: 4 }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const result = await manager.stats('EAB-Agent-VD')
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'stats' })
    expect(result).toMatchObject({ ok: true, cpuPercent: 3.5, memoryBytes: 104857600, processCount: 4 })
    expect(result.id).toBeUndefined()
  })

  it('startApps 只读应用清单，openApp 只回传 AppID 和显示名', async () => {
    const host = fakeHost({
      respond: (request) => {
        if (request.cmd === 'startApps') {
          return { id: request.id, ok: true, apps: [{ name: '记事本', appId: '{1AC14E77}\\notepad.exe' }], count: 1 }
        }
        return { id: request.id, ok: true, appId: request.appId, appName: request.name, openedTitle: '无标题 - 记事本', launched: true }
      },
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const apps = await manager.startApps('EAB-Agent-VD')
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'startApps' })
    expect(apps).toMatchObject({ ok: true, count: 1 })
    expect(apps.id).toBeUndefined()
    const opened = await manager.openApp('EAB-Agent-VD', { appId: '{1AC14E77}\\notepad.exe', name: '记事本' })
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'openApp', appId: '{1AC14E77}\\notepad.exe', name: '记事本' })
    expect(opened).toMatchObject({ ok: true, launched: true, openedTitle: '无标题 - 记事本' })
    expect(opened.id).toBeUndefined()
  })

  it('appIcons 按批只回传请求的 AppID，单批不超过 30 个', async () => {
    const host = fakeHost({
      respond: (request) => {
        const appIds = request.appIds as string[]
        return { id: request.id, ok: true, icons: { [appIds[0]]: 'AAAA' }, requested: appIds.length }
      },
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const result = await manager.appIcons('EAB-Agent-VD', { appIds: Array.from({ length: 40 }, (_, index) => `app-${index}`) })
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'appIcons' })
    expect((host.requests.at(-1) as { appIds: string[] }).appIds).toHaveLength(30)
    expect(result).toMatchObject({ ok: true, requested: 30 })
    expect(result.id).toBeUndefined()
  })

  it('close 会发 close 并回收宿主，即使回包丢失', async () => {
    const host = fakeHost({
      respond: (request) => ({ id: request.id, ok: true, closed: true, desktopName: 'EAB-Agent-VD' }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    manager.ensure('EAB-Agent-VD')
    const result = await manager.close('EAB-Agent-VD')
    expect(result).toMatchObject({ ok: true, closed: true })
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'close' })
    expect(host.exitCode).not.toBeNull()
    expect(manager.has('EAB-Agent-VD')).toBe(false)
  })

  it('复用同一个桌面名，不重复 spawn', () => {
    const hosts = [fakeHost(), fakeHost()]
    const spawnHost = vi.fn(() => hosts.shift())
    const manager = createVirtualDesktopManager({ spawnHost })
    manager.ensure('same')
    manager.ensure('same')
    expect(spawnHost).toHaveBeenCalledTimes(1)
  })

  it('首次启动先清理同名旧宿主，再 spawn 新宿主；复用不重复清', () => {
    const order: string[] = []
    const reapStaleHosts = vi.fn((name: string) => {
      order.push(`cleanup:${name}`)
      return { ok: true, killed: [77], count: 1 }
    })
    const spawnHost = vi.fn(() => {
      order.push('spawn')
      return fakeHost()
    })
    const manager = createVirtualDesktopManager({ spawnHost, reapStaleHosts })
    manager.ensure('EAB-Agent-VD')
    manager.ensure('EAB-Agent-VD')
    expect(order).toEqual(['cleanup:EAB-Agent-VD', 'spawn'])
    expect(manager.list()[0]).toMatchObject({ staleHostsKilled: 1, startupCleanupOk: true })
  })

  it('旧宿主清理失败时只告警，仍继续启动新宿主', () => {
    const warn = vi.fn()
    const manager = createVirtualDesktopManager({
      spawnHost: () => fakeHost(),
      reapStaleHosts: () => { throw new Error('CIM 不可用') },
      log: { warn },
    })
    manager.ensure('broken-cleanup')
    expect(manager.has('broken-cleanup')).toBe(true)
    expect(manager.list()[0]).toMatchObject({ staleHostsKilled: 0, startupCleanupOk: false })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('清理旧虚拟桌面宿主失败'))
  })

  it('probe 只发只读自检命令，回包去掉内部 id', async () => {
    const host = fakeHost({
      respond: (request) => ({
        id: request.id,
        ok: true,
        desktopOpen: true,
        explorerAvailable: true,
        uiaAvailable: true,
        limits: ['Store/UWP 应用进不了隐藏桌面'],
      }),
    })
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    const result = await manager.probe('EAB-Agent-VD')
    expect(host.requests.at(-1)).toMatchObject({ cmd: 'probe' })
    expect(result).toMatchObject({ ok: true, desktopOpen: true, explorerAvailable: true })
    expect(result.id).toBeUndefined()
  })

  it('sweepExpired 回收超过空闲阈值的会话', () => {
    let clock = 1000
    const hosts = [fakeHost(), fakeHost()]
    const manager = createVirtualDesktopManager({ spawnHost: () => hosts.shift(), now: () => clock })
    manager.ensure('old')
    clock = 1000 + 31_000
    const closed = manager.sweepExpired(30_000)
    expect(closed).toEqual(['old'])
    expect(manager.has('old')).toBe(false)
  })

  it('未超时保留，请求会刷新空闲计时', async () => {
    let clock = 1000
    const host = fakeHost({ respond: (request) => ({ id: request.id, ok: true }) })
    const manager = createVirtualDesktopManager({ spawnHost: () => host, now: () => clock })
    manager.ensure('fresh')
    clock = 1000 + 20_000
    await manager.status('fresh')
    clock = 1000 + 25_000
    expect(manager.sweepExpired(30_000)).toEqual([])
    expect(manager.has('fresh')).toBe(true)
  })

  it('空闲阈值非正数时不回收任何会话', () => {
    const host = fakeHost()
    const manager = createVirtualDesktopManager({ spawnHost: () => host })
    manager.ensure('x')
    expect(manager.sweepExpired(0)).toEqual([])
    expect(manager.has('x')).toBe(true)
  })

  it('list 按 idleAfterMs 派生 idle 状态，请求会刷新空闲计时', async () => {    let clock = 1000
    const host = fakeHost({ respond: (request) => ({ id: request.id, ok: true }) })
    const manager = createVirtualDesktopManager({
      spawnHost: () => host,
      now: () => clock,
      idleAfterMs: 30_000,
    })
    manager.ensure('a')
    expect(manager.list()[0].idle).toBe(false)
    clock = 1000 + 31_000
    expect(manager.list()[0].idle).toBe(true)
    await manager.status('a')
    expect(manager.list()[0].idle).toBe(false)
    expect(manager.list()[0].idleForMs).toBe(0)
  })
})
