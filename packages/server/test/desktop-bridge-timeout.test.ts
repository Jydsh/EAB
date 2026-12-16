import { describe, expect, it } from 'vitest'
import { createDesktopBridgeHub } from '../src/desktop/desktop-bridge.js'

describe('桌面文件桥超时清理', () => {
  it('任务超时后从 pending 移除，后续轮询不会再把已超时任务领走', async () => {
    const hub = createDesktopBridgeHub()
    hub.register('c1', 'u_timeout', { deviceId: 'dev_timeout_001', name: '超时测试设备', platform: 'win32' })

    const pending = hub.call('c1', 'u_timeout', 'dev_timeout_001', 'read', 'p1', {}, 5000, 'file')
    await expect(pending).rejects.toThrow(/超时/)
    await expect(hub.takeJob('c1', 'u_timeout', 'dev_timeout_001', 1000)).resolves.toBeNull()
    hub.dispose()
  }, 10_000)
})
