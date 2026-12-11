/**
 * once（仅本次）一次性放行凭证的纯函数判定与回收。
 * 不碰 Electron 与磁盘：判定在 computer-approval.mjs，main.mjs 只负责登记与核销。
 * 覆盖 §4.6.5 判定口径：命中放行；过期 / 核销 / 会话不符 / 记录缺失一律拒绝；
 * 清理函数只回收过期与已核销条目，保留未过期未核销凭证。
 */
import { describe, expect, it } from 'vitest'
// @ts-ignore -- 桌面端运行时是纯 .mjs，没有单独的类型声明
import { resolveOneShotGrant, cleanOneShotGrants } from '../computer-approval.mjs'

const NOW = 1_700_000_000_000

const grant = (overrides: Partial<{ sessionId: string; expiresAt: number; consumed: boolean }> = {}) => ({
  sessionId: 'conv-1',
  expiresAt: NOW + 60_000,
  consumed: false,
  ...overrides,
})

describe('resolveOneShotGrant', () => {
  it('凭证命中：会话一致、未过期、未核销 → 放行并回传 grantId', () => {
    const grants = { g_abc: grant() }
    const result = resolveOneShotGrant({ grantId: 'g_abc', oneShotGrants: grants, sessionId: 'conv-1', now: NOW })
    expect(result).toEqual({ override: true, grantId: 'g_abc', expiresAt: NOW + 60_000 })
  })

  it('已过期的凭证拒绝放行', () => {
    const grants = { g_old: grant({ expiresAt: NOW - 1 }) }
    const result = resolveOneShotGrant({ grantId: 'g_old', oneShotGrants: grants, sessionId: 'conv-1', now: NOW })
    expect(result.override).toBe(false)
    expect(result.grantId).toBeNull()
  })

  it('已核销（consumed）的凭证二次命中拒绝', () => {
    const grants = { g_used: grant({ consumed: true }) }
    const result = resolveOneShotGrant({ grantId: 'g_used', oneShotGrants: grants, sessionId: 'conv-1', now: NOW })
    expect(result.override).toBe(false)
    expect(result.grantId).toBeNull()
  })

  it('会话标识不符拒绝：换机 / 换会话不认这张凭证', () => {
    const grants = { g_x: grant({ sessionId: 'conv-1' }) }
    const result = resolveOneShotGrant({ grantId: 'g_x', oneShotGrants: grants, sessionId: 'conv-2', now: NOW })
    expect(result.override).toBe(false)
    expect(result.grantId).toBeNull()
  })

  it('grantId 为空或记录缺失拒绝', () => {
    const grants = { g_x: grant() }
    expect(resolveOneShotGrant({ grantId: '', oneShotGrants: grants, sessionId: 'conv-1', now: NOW }).override).toBe(false)
    expect(resolveOneShotGrant({ grantId: 'g_missing', oneShotGrants: grants, sessionId: 'conv-1', now: NOW }).override).toBe(false)
  })

  it('凭证表为空 / 异常输入不抛错并拒绝', () => {
    expect(resolveOneShotGrant({ grantId: 'g_x', oneShotGrants: null, sessionId: 'conv-1', now: NOW }).override).toBe(false)
    expect(resolveOneShotGrant({ grantId: 'g_x', oneShotGrants: undefined, sessionId: 'conv-1', now: NOW }).override).toBe(false)
  })

  it('会话标识非法（空串 / 越界字符）拒绝', () => {
    const grants = { g_x: grant() }
    expect(resolveOneShotGrant({ grantId: 'g_x', oneShotGrants: grants, sessionId: '', now: NOW }).override).toBe(false)
    expect(resolveOneShotGrant({ grantId: 'g_x', oneShotGrants: grants, sessionId: 'a'.repeat(121), now: NOW }).override).toBe(false)
  })
})

describe('cleanOneShotGrants', () => {
  it('回收过期与已核销条目，保留未过期未核销凭证', () => {
    const grants = {
      g_fresh: grant(),
      g_expired: grant({ expiresAt: NOW - 1000 }),
      g_consumed: grant({ consumed: true }),
    }
    const cleaned = cleanOneShotGrants(grants, NOW)
    expect(Object.keys(cleaned)).toEqual(['g_fresh'])
    expect(cleaned.g_fresh).toEqual(grants.g_fresh)
  })

  it('空表 / 异常输入返回空对象，不抛错', () => {
    expect(cleanOneShotGrants({}, NOW)).toEqual({})
    expect(cleanOneShotGrants(null, NOW)).toEqual({})
    expect(cleanOneShotGrants(undefined, NOW)).toEqual({})
  })

  it('非对象记录条目被跳过', () => {
    const grants = { g_bad: 'not-an-object', g_ok: grant() }
    const cleaned = cleanOneShotGrants(grants, NOW)
    expect(Object.keys(cleaned)).toEqual(['g_ok'])
  })
})
