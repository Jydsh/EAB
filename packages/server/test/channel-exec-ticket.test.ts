import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerDeps } from '../src/deps.js'
import {
  CHANNEL_TICKET_TTL_MS,
  checkChannelExecTicket,
  consumeChannelExecTicket,
  issueChannelExecTicket,
  purgeExpiredChannelTickets,
} from '../src/channel/channel-exec-ticket.js'
import { resolveDesktopDeviceForContext } from '../src/desktop/desktop-device-resolve.js'

/**
 * 短时票据：一个回合一张、5 分钟、回合结束作废。
 * 渠道回合必须「设备 + 有效票」同时成立才准用桌面，任一不成立就退回服务器。
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'eab-channel-ticket-'))
  const db = openDatabase({ path: join(root, 'eab.sqlite') })
  migrate(db)
  return { root, db }
}

function depsFor(db: Db, onlineDevices: string[]): ServerDeps {
  return {
    db,
    desktopBridge: {
      isOnlineAsync: async (_c: string, _u: string, deviceId: string | null | undefined) =>
        Boolean(deviceId) && onlineDevices.includes(String(deviceId)),
      resolveOnlineDeviceAsync: async () => onlineDevices[0] ?? null,
    },
  } as unknown as ServerDeps
}

let ctx: ReturnType<typeof setup>
const who = { companyId: 'c1', userId: 'u1' }

beforeEach(() => {
  ctx = setup()
})

afterEach(() => {
  try {
    ctx.db.close()
  } catch {}
  try {
    rmSync(ctx.root, { recursive: true, force: true })
  } catch {}
})

describe('渠道执行票据', () => {
  it('发票后校验通过，默认 TTL 是 5 分钟', () => {
    const ticket = issueChannelExecTicket(ctx.db, {
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev-a',
      provider: 'dingtalk',
      turnId: 'turn-1',
    })
    expect(ticket.expiresAt - ticket.issuedAt).toBe(CHANNEL_TICKET_TTL_MS)
    expect(
      checkChannelExecTicket(ctx.db, { ticketId: ticket.id, companyId: 'c1', userId: 'u1', deviceId: 'dev-a' }),
    ).toBe('ok')
  })

  it('换人、换设备都不认；空票直接 missing', () => {
    const ticket = issueChannelExecTicket(ctx.db, {
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev-a',
      provider: 'dingtalk',
      turnId: 'turn-1',
    })
    expect(
      checkChannelExecTicket(ctx.db, { ticketId: ticket.id, companyId: 'c1', userId: 'u2', deviceId: 'dev-a' }),
    ).toBe('mismatch')
    expect(
      checkChannelExecTicket(ctx.db, { ticketId: ticket.id, companyId: 'c1', userId: 'u1', deviceId: 'dev-b' }),
    ).toBe('mismatch')
    expect(checkChannelExecTicket(ctx.db, { ticketId: '', companyId: 'c1', userId: 'u1', deviceId: 'dev-a' })).toBe(
      'missing',
    )
    expect(
      checkChannelExecTicket(ctx.db, { ticketId: 'ct_nope', companyId: 'c1', userId: 'u1', deviceId: 'dev-a' }),
    ).toBe('not-found')
  })

  it('作废后变 consumed，重复作废不再改状态', () => {
    const ticket = issueChannelExecTicket(ctx.db, {
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev-a',
      provider: 'wecom',
      turnId: 'turn-2',
    })
    expect(consumeChannelExecTicket(ctx.db, ticket.id)).toBe(true)
    expect(
      checkChannelExecTicket(ctx.db, { ticketId: ticket.id, companyId: 'c1', userId: 'u1', deviceId: 'dev-a' }),
    ).toBe('consumed')
    expect(consumeChannelExecTicket(ctx.db, ticket.id)).toBe(false)
  })

  it('过期票失效，清理能删掉过期行', async () => {
    const ticket = issueChannelExecTicket(ctx.db, {
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev-a',
      provider: 'feishu',
      turnId: 'turn-3',
      ttlMs: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(
      checkChannelExecTicket(ctx.db, { ticketId: ticket.id, companyId: 'c1', userId: 'u1', deviceId: 'dev-a' }),
    ).toBe('expired')
    // 默认保留 1 小时宽限（便于事后查账），测试里用 0 宽限验证能删干净。
    expect(purgeExpiredChannelTickets(ctx.db, 0)).toBe(1)
  })
})

describe('票据参与设备解析', () => {
  async function resolveWith(ticketId: string | undefined, deviceId = 'dev-a') {
    return resolveDesktopDeviceForContext(depsFor(ctx.db, ['dev-a']), who, {
      desktopDeviceId: deviceId,
      desktopTicketId: ticketId,
      desktopAutoPick: false,
    })
  }

  it('设备在线 + 有效票才给设备', async () => {
    const ticket = issueChannelExecTicket(ctx.db, {
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev-a',
      provider: 'dingtalk',
      turnId: 'turn-4',
    })
    expect(await resolveWith(ticket.id)).toBe('dev-a')
  })

  it('没有票、票作废、票过期都不给设备', async () => {
    expect(await resolveWith(undefined)).toBeNull()
    const consumed = issueChannelExecTicket(ctx.db, {
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev-a',
      provider: 'dingtalk',
      turnId: 'turn-5',
    })
    consumeChannelExecTicket(ctx.db, consumed.id)
    expect(await resolveWith(consumed.id)).toBeNull()
    const shortLived = issueChannelExecTicket(ctx.db, {
      companyId: 'c1',
      userId: 'u1',
      deviceId: 'dev-a',
      provider: 'dingtalk',
      turnId: 'turn-6',
      ttlMs: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await resolveWith(shortLived.id)).toBeNull()
  })
})
