import { afterEach, describe, expect, it } from 'vitest'
import { setBackendRuntimeForTest } from '../src/backends/runtime.js'
import { resetCoordinationForTest } from '../src/backends/coordination.js'
import { installSharedCache } from './helpers/shared-cache.js'
import { createDesktopBridgeHub } from '../src/desktop/desktop-bridge.js'

afterEach(() => {
  setBackendRuntimeForTest(undefined)
  resetCoordinationForTest()
})

describe('桌面文件桥跨实例共享', () => {
  it('A 实例发起、B 实例领取、B 回传后 A 取回结果', async () => {
    installSharedCache()
    const hubA = createDesktopBridgeHub()
    const hubB = createDesktopBridgeHub()
    hubA.register('c1', 'u1', { deviceId: 'dev_shared_001', name: '共享测试设备', platform: 'win32' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await hubB.listOnlineDevices('c1', 'u1')).map((item) => item.deviceId)).toContain('dev_shared_001')
    // 同步判断只看本进程；跨实例必须走共享心跳。
    expect(hubB.isOnline('c1', 'u1', 'dev_shared_001')).toBe(false)
    await expect(hubB.isOnlineAsync('c1', 'u1', 'dev_shared_001')).resolves.toBe(true)
    await expect(hubB.statusAsync('c1', 'u1', 'dev_shared_001')).resolves.toMatchObject({
      online: true,
      name: '共享测试设备',
    })

    const resultPromise = hubB.call<{ value: string }>(
      'c1',
      'u1',
      'dev_shared_001',
      'read',
      'p1',
      {},
      5000,
      'file',
    )

    const job = await hubA.takeJob('c1', 'u1', 'dev_shared_001', 5000)
    expect(job?.op).toBe('read')
    await hubA.complete('c1', 'u1', 'dev_shared_001', job!.id, {
      ok: true,
      result: { value: 'from-desktop' },
    })

    await expect(resultPromise).resolves.toEqual({ value: 'from-desktop' })
    hubA.dispose()
    hubB.dispose()
  })
})
