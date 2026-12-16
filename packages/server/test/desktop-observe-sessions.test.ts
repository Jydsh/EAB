import { describe, expect, it } from 'vitest'
import { createDesktopObserveHub, type DesktopObserveLifecycleEvent } from '../src/desktop/desktop-observe-sessions.js'

function frame(seq = 1) {
  return {
    data: Buffer.from(`frame-${seq}`).toString('base64'),
    mime: 'image/jpeg' as const,
    width: 1280,
    height: 720,
  }
}

describe('桌面只读共享会话', () => {
  it('创建会话、推送帧、订阅 ready/frame、关闭发 closed', () => {
    let now = 1_700_000_000_000
    const hub = createDesktopObserveHub({ now: () => now })
    const session = hub.create({
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev1',
      desktopName: 'EAB-Agent-VD',
    })
    expect(session.status).toBe('active')
    expect(session.viewerCount).toBe(0)

    const events: string[] = []
    const unsubscribe = hub.subscribe(session.id, (event) => events.push(event.type))
    expect(events).toEqual(['ready'])
    expect(hub.pushFrame(session.id, { companyId: 'c1', userId: 'u1', deviceId: 'dev1', ...frame(1) }).frameCount).toBe(1)
    expect(events).toEqual(['ready', 'frame'])
    expect(hub.close(session.id, 'test')).toMatchObject({ status: 'closed', closeReason: 'test' })
    expect(events).toEqual(['ready', 'frame', 'closed'])
    unsubscribe()
    hub.dispose()
  })

  it('生命周期事件只带指标不带画面，关闭时帧数与观看峰值准确', () => {
    let now = 1_700_000_000_000
    const lifecycle: DesktopObserveLifecycleEvent[] = []
    const hub = createDesktopObserveHub({ now: () => now, onLifecycle: (event) => lifecycle.push(event) })
    const session = hub.create({ companyId: 'c1', userId: 'u1', deviceId: 'dev1' })
    expect(lifecycle[0]).toMatchObject({ type: 'created', session: { id: session.id, frameCount: 0, viewerPeak: 0 } })

    hub.pushFrame(session.id, { companyId: 'c1', userId: 'u1', deviceId: 'dev1', ...frame(1) })
    now += 1000
    hub.pushFrame(session.id, { companyId: 'c1', userId: 'u1', deviceId: 'dev1', ...frame(2) })

    const unsubscribeA = hub.subscribe(session.id, () => {})
    const unsubscribeB = hub.subscribe(session.id, () => {})
    expect(hub.get(session.id)?.viewerPeak).toBe(2)
    unsubscribeA()
    unsubscribeB()
    expect(hub.get(session.id)?.viewerCount).toBe(0)

    now += 1000
    hub.close(session.id, 'desktop-closed')
    const closed = lifecycle.find((event) => event.type === 'closed')
    expect(closed).toMatchObject({
      type: 'closed',
      reason: 'desktop-closed',
      session: { frameCount: 2, viewerPeak: 2, viewerCount: 0, closeReason: 'desktop-closed' },
    })
    expect(closed?.session.frameBytes).toBeGreaterThan(0)
    expect(JSON.stringify(lifecycle)).not.toContain(frame(1).data)
    expect(JSON.stringify(lifecycle)).not.toContain('ZnJhbWU')
    hub.dispose()
  })

  it('设备、账号不匹配时拒绝推帧', () => {
    const hub = createDesktopObserveHub()
    const session = hub.create({ companyId: 'c1', userId: 'u1', deviceId: 'dev1' })
    expect(() => hub.pushFrame(session.id, { companyId: 'c1', userId: 'u1', deviceId: 'dev2', ...frame() }))
      .toThrow(/不属于当前设备/)
    expect(() => hub.pushFrame(session.id, { companyId: 'c1', userId: 'u2', deviceId: 'dev1', ...frame() }))
      .toThrow(/不属于当前设备/)
    hub.dispose()
  })

  it('TTL 到期后会话转 closed，订阅拿到 closed 并留下过期审计指标', () => {
    let now = 1_700_000_000_000
    const lifecycle: DesktopObserveLifecycleEvent[] = []
    const hub = createDesktopObserveHub({ ttlMs: 60_000, now: () => now, onLifecycle: (event) => lifecycle.push(event) })
    const session = hub.create({ companyId: 'c1', userId: 'u1', deviceId: 'dev1' })
    hub.pushFrame(session.id, { companyId: 'c1', userId: 'u1', deviceId: 'dev1', ...frame() })
    const events: string[] = []
    hub.subscribe(session.id, (event) => events.push(event.type))
    now += 61_000
    expect(hub.get(session.id)?.status).toBe('closed')
    expect(events).toEqual(['ready', 'closed'])
    expect(lifecycle.find((event) => event.type === 'closed')).toMatchObject({
      type: 'closed',
      reason: 'expired',
      session: { frameCount: 1, viewerPeak: 1, status: 'closed' },
    })
    hub.dispose()
  })

  it('同一账号最多保留 3 个活跃会话，超出的最早会话被替换', () => {
    const hub = createDesktopObserveHub({ ttlMs: 600_000 })
    const sessions = Array.from({ length: 4 }, () => hub.create({
      companyId: 'c1', userId: 'u1', deviceId: 'dev1',
    }))
    expect(hub.get(sessions[0].id)?.status).toBe('closed')
    expect(hub.get(sessions[0].id)?.closeReason).toBe('replaced')
    expect(hub.listForUser('c1', 'u1')).toHaveLength(3)
    hub.dispose()
  })

  it('受控操作：单操作者租约、到期释放、输入只由所属设备领取', () => {
    let now = 1_700_000_000_000
    const hub = createDesktopObserveHub({ now: () => now })
    const session = hub.create({ companyId: 'c1', userId: 'u1', deviceId: 'dev1' })
    const events: string[] = []
    hub.subscribe(session.id, (event) => events.push(event.type))

    const lease = hub.acquireControl(session.id, { companyId: 'c1', userId: 'u1', leaseMs: 60_000 })
    expect(lease.control).toMatchObject({ active: true, holderUserId: 'u1', leaseMs: 60_000 })
    expect(() => hub.acquireControl(session.id, { companyId: 'c1', userId: 'u1' })).toThrow(/已有操作端/)

    const input = hub.enqueueInput(session.id, lease.token, {
      kind: 'pointer', action: 'move', xRatio: 0.25, yRatio: 0.75,
    })
    expect(input).toMatchObject({ kind: 'pointer', action: 'move', seq: 1 })
    expect(hub.get(session.id)?.pendingInputs).toBe(1)

    const queuedMove = hub.enqueueInput(session.id, lease.token, {
      kind: 'pointer', action: 'move', xRatio: 0.5, yRatio: 0.6,
    })
    expect(queuedMove).toMatchObject({ seq: 2, xRatio: 0.5, yRatio: 0.6 })
    expect(hub.get(session.id)?.pendingInputs).toBe(1)

    expect(() => hub.pullInputs(session.id, { companyId: 'c1', userId: 'u1', deviceId: 'dev2' }))
      .toThrow(/不属于当前设备/)
    expect(hub.pullInputs(session.id, { companyId: 'c1', userId: 'u1', deviceId: 'dev1' }))
      .toMatchObject([{ seq: 2, action: 'move', xRatio: 0.5, yRatio: 0.6 }])
    expect(hub.get(session.id)?.pendingInputs).toBe(0)

    now += 61_000
    expect(hub.get(session.id)?.control.active).toBe(false)
    expect(() => hub.enqueueInput(session.id, lease.token, { kind: 'pointer', action: 'down' }))
      .toThrow(/操作租约已失效/)

    const next = hub.acquireControl(session.id, { companyId: 'c1', userId: 'u1', leaseMs: 15_000 })
    expect(next.control.active).toBe(true)
    expect(hub.releaseControl(session.id, next.token)).toBe(true)
    expect(hub.get(session.id)?.control.active).toBe(false)
    expect(events.filter((name) => name === 'control').length).toBeGreaterThan(0)
    hub.dispose()
  })

  it('帧格式和尺寸非法时拒绝', () => {
    const hub = createDesktopObserveHub()
    const session = hub.create({ companyId: 'c1', userId: 'u1', deviceId: 'dev1' })
    expect(() => hub.pushFrame(session.id, {
      companyId: 'c1', userId: 'u1', deviceId: 'dev1',
      data: 'not base64!', mime: 'image/jpeg', width: 100, height: 100,
    })).toThrow(/base64/)
    expect(() => hub.pushFrame(session.id, {
      companyId: 'c1', userId: 'u1', deviceId: 'dev1',
      data: frame().data, mime: 'image/gif', width: 100, height: 100,
    })).toThrow(/JPEG\/PNG/)
    expect(() => hub.pushFrame(session.id, {
      companyId: 'c1', userId: 'u1', deviceId: 'dev1',
      data: frame().data, mime: 'image/jpeg', width: 0, height: 100,
    })).toThrow(/尺寸无效/)
    hub.dispose()
  })
})
