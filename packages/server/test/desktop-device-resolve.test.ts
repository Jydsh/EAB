import { describe, expect, it } from 'vitest'
import type { ServerDeps } from '../src/deps.js'
import { resolveDesktopDeviceForContext } from '../src/desktop/desktop-device-resolve.js'
import { channelDesktopTurn } from '../src/channel/channel-desktop-turn.js'

/**
 * 挑机收口：渠道回合（desktopAutoPick=false）不允许自动挑在线设备；
 * 网页端不带这个开关时保持原行为（自动挑最近在线的一台）。
 */
function depsWithBridge(online: string[], autoPickTo: string | null): ServerDeps {
  return {
    desktopBridge: {
      isOnlineAsync: async (_c: string, _u: string, deviceId: string | null | undefined) =>
        Boolean(deviceId) && online.includes(String(deviceId)),
      resolveOnlineDeviceAsync: async () => autoPickTo,
    },
  } as unknown as ServerDeps
}

const who = { companyId: 'c1', userId: 'u1' }

describe('每回合设备解析', () => {
  it('渠道回合：没有显式设备时不自动挑机', async () => {
    const r = await resolveDesktopDeviceForContext(depsWithBridge(['dev-b'], 'dev-b'), who, {
      desktopAutoPick: false,
    })
    expect(r).toBeNull()
  })

  it('渠道回合：设备在线但没票据也不给（票据路径见 channel-exec-ticket 测试）', async () => {
    const r = await resolveDesktopDeviceForContext(depsWithBridge(['dev-a'], 'dev-b'), who, {
      desktopDeviceId: 'dev-a',
      desktopAutoPick: false,
    })
    expect(r).toBeNull()
  })

  it('渠道回合：显式设备离线不回落，直接 null', async () => {
    const r = await resolveDesktopDeviceForContext(depsWithBridge(['dev-b'], 'dev-b'), who, {
      desktopDeviceId: 'dev-a',
      desktopAutoPick: false,
    })
    expect(r).toBeNull()
  })

  it('网页端（未声明开关）保持自动挑机', async () => {
    const r = await resolveDesktopDeviceForContext(depsWithBridge(['dev-b'], 'dev-b'), who, {})
    expect(r).toBe('dev-b')
  })

  it('没有桌面桥时一律 null', async () => {
    const r = await resolveDesktopDeviceForContext({} as unknown as ServerDeps, who, {})
    expect(r).toBeNull()
  })
})

describe('渠道回合决策（含提示语）', () => {
  it('未绑定：不挑机、无提示', async () => {
    const turn = await channelDesktopTurn(
      { db: { prepare: () => ({ get: () => undefined }) }, desktopBridge: depsWithBridge(['dev-a'], 'dev-a').desktopBridge } as unknown as ServerDeps,
      { companyId: 'c1', provider: 'dingtalk', userId: 'u1' },
    )
    expect(turn.reason).toBe('unbound')
    expect(turn.desktopDeviceId).toBeUndefined()
    expect(turn.desktopAutoPick).toBe(false)
    expect(turn.notice).toBe('')
  })
})
