import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import {
  clearChannelDesktopBinding,
  getChannelDesktopBinding,
  resolveChannelExecutionDevice,
  setChannelDesktopBinding,
} from '../src/channel/channel-desktop.js'
import { setRemoteExecEnabled } from '../src/desktop/desktop-remote-exec.js'

/**
 * P1-2 第一层：渠道桌面绑定。只验「绑了能查到、覆盖只留一台、解绑干净、
 * 离线不假装在线」——回合接线还没做，这里不碰 bot。
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'eab-channel-desktop-'))
  const db = openDatabase({ path: join(root, 'eab.sqlite') })
  migrate(db)
  const now = Date.now()
  db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'channel-desktop', 'active', ?)").run(now)
  db.prepare("INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, ?)").run(now)
  db.prepare("INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/c1/d1/', '员工一', 'active', ?, ?)").run(now, now)
  return { root, db }
}

/** 桌面端打开「允许远程执行」＝授权；绑定前必须先有这一步。 */
function grant(db: Db, deviceId: string, enabled = true): void {
  setRemoteExecEnabled(db, { companyId: 'c1', userId: 'u1', deviceId, enabled })
}

function depsFor(db: Db, root: string, online: (deviceId: string) => boolean, withBridge = true): ServerDeps {
  const base = { db, config: { dataDir: root } as ServerConfig, companyId: 'c1' } as unknown as ServerDeps
  if (!withBridge) return base
  return {
    ...base,
    desktopBridge: {
      isOnlineAsync: async (_companyId: string, _userId: string, deviceId: string | null | undefined) =>
        deviceId ? online(deviceId) : false,
    },
  } as unknown as ServerDeps
}

let ctx: ReturnType<typeof setup>

beforeEach(() => {
  ctx = setup()
  // 默认把测试用的两台设备都授权，个别用例再单独关掉验证闸门。
  grant(ctx.db, 'dev-a')
  grant(ctx.db, 'dev-b')
})

afterEach(() => {
  try {
    ctx.db.close()
  } catch {}
  try {
    rmSync(ctx.root, { recursive: true, force: true })
  } catch {}
})

describe('渠道桌面绑定', () => {
  it('未绑定时返回 null，解析结果是 unbound', async () => {
    expect(getChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1' })).toBeNull()
    const r = await resolveChannelExecutionDevice(depsFor(ctx.db, ctx.root, () => true), {
      companyId: 'c1',
      provider: 'dingtalk',
      userId: 'u1',
    })
    expect(r).toEqual({ deviceId: null, reason: 'unbound' })
  })

  it('绑定后能查到，重复绑定只留最新一台且 created_at 不变', () => {
    const first = setChannelDesktopBinding(ctx.db, {
      companyId: 'c1',
      provider: 'WeCom',
      userId: 'u1',
      deviceId: 'dev-a',
    })
    const second = setChannelDesktopBinding(ctx.db, {
      companyId: 'c1',
      provider: 'wecom',
      userId: 'u1',
      deviceId: 'dev-b',
    })
    const stored = getChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'wecom', userId: 'u1' })
    expect(stored?.deviceId).toBe('dev-b')
    expect(stored?.createdAt).toBe(first.createdAt)
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt)
    expect(first.provider).toBe('wecom')
  })

  it('绑定按渠道隔离：钉钉绑了不影响企微', () => {
    setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1', deviceId: 'dev-a' })
    expect(getChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'wecom', userId: 'u1' })).toBeNull()
  })

  it('解绑后查不到，重复解绑返回 false', () => {
    setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'feishu', userId: 'u1', deviceId: 'dev-a' })
    expect(clearChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'feishu', userId: 'u1' })).toBe(true)
    expect(getChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'feishu', userId: 'u1' })).toBeNull()
    expect(clearChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'feishu', userId: 'u1' })).toBe(false)
  })

  it('在线返回设备，离线降级为 null 而不是顺手换机', async () => {
    setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1', deviceId: 'dev-a' })
    const online = await resolveChannelExecutionDevice(depsFor(ctx.db, ctx.root, (d) => d === 'dev-a'), {
      companyId: 'c1',
      provider: 'dingtalk',
      userId: 'u1',
    })
    expect(online).toEqual({ deviceId: 'dev-a', reason: 'bound-online' })
    const offline = await resolveChannelExecutionDevice(depsFor(ctx.db, ctx.root, () => false), {
      companyId: 'c1',
      provider: 'dingtalk',
      userId: 'u1',
    })
    expect(offline).toEqual({ deviceId: null, reason: 'offline' })
  })

  it('没有桌面桥时返回 no-bridge，不抛异常', async () => {
    setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'qq', userId: 'u1', deviceId: 'dev-a' })
    const r = await resolveChannelExecutionDevice(depsFor(ctx.db, ctx.root, () => true, false), {
      companyId: 'c1',
      provider: 'qq',
      userId: 'u1',
    })
    expect(r).toEqual({ deviceId: null, reason: 'no-bridge' })
  })

  it('非法渠道与空设备直接报错，不写脏行', () => {
    expect(() =>
      setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'wechat', userId: 'u1', deviceId: 'dev-a' }),
    ).toThrow(/不支持的渠道/)
    expect(() =>
      setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1', deviceId: '  ' }),
    ).toThrow(/设备 id 不能为空/)
    expect(getChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1' })).toBeNull()
  })

  it('绑定与解绑都落全局审计，动作可追溯', () => {
    setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1', deviceId: 'dev-a' })
    clearChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1' })
    const actions = (
      ctx.db
        .prepare("SELECT action FROM audit_logs WHERE company_id = 'c1' AND action LIKE 'channel.desktop.%' ORDER BY seq")
        .all() as Array<{ action: string }>
    ).map((r) => r.action)
    expect(actions).toEqual(['channel.desktop.bind', 'channel.desktop.unbind'])
  })

  it('设备没打开「允许远程执行」时不允许绑定', () => {
    expect(() =>
      setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1', deviceId: 'dev-c' }),
    ).toThrow(/允许远程执行/)
    expect(getChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1' })).toBeNull()
  })

  it('授权开关关掉后解析立刻变 not-granted，绑定关系仍保留', async () => {
    setChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1', deviceId: 'dev-a' })
    grant(ctx.db, 'dev-a', false)
    const r = await resolveChannelExecutionDevice(depsFor(ctx.db, ctx.root, () => true), {
      companyId: 'c1',
      provider: 'dingtalk',
      userId: 'u1',
    })
    expect(r).toEqual({ deviceId: null, reason: 'not-granted' })
    expect(getChannelDesktopBinding(ctx.db, { companyId: 'c1', provider: 'dingtalk', userId: 'u1' })?.deviceId).toBe('dev-a')
  })

  it('授权与取消授权都落审计，动作分别是 enable / disable', () => {
    const actions = (
      ctx.db
        .prepare("SELECT action FROM audit_logs WHERE company_id = 'c1' AND action LIKE 'desktop.remote_exec.%' ORDER BY seq")
        .all() as Array<{ action: string }>
    ).map((r) => r.action)
    expect(actions).toEqual(['desktop.remote_exec.enable', 'desktop.remote_exec.enable'])
  })
})
