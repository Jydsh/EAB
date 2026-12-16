import { describe, expect, it } from 'vitest'
import {
  cleanApprovalExpiries,
  resolveComputerApprovalOverride,
  resolveOneShotGrant,
  cleanOneShotGrants,
} from '../../desktop/computer-approval.mjs'

const NOW = 1_800_000_000_000

describe('computer approval grant', () => {
  it('会话 approvalMode=allow 且本机登记过才放行', () => {
    const result = resolveComputerApprovalOverride({
      approvalMode: 'allow',
      approvals: { s1: NOW + 3_600_000 },
      sessionId: 's1',
      now: NOW,
    })
    expect(result.override).toBe(true)
    expect(result.expiresAt).toBe(NOW + 3_600_000)
  })

  it('只有服务端 allow、本机没登记时不放行', () => {
    expect(resolveComputerApprovalOverride({
      approvalMode: 'allow',
      approvals: {},
      sessionId: 's1',
      now: NOW,
    }).override).toBe(false)
  })

  it('登记 allow、请求 smart 时放行（smart 为合法档）', () => {
    const result = resolveComputerApprovalOverride({
      approvalMode: 'smart',
      approvals: { s1: NOW + 3_600_000 },
      sessionId: 's1',
      now: NOW,
    })
    expect(result.override).toBe(true)
    expect(result.trust).toBe('allow')
  })

  it('登记 smart 档、请求 allow 不能升权', () => {
    expect(resolveComputerApprovalOverride({
      approvalMode: 'allow',
      approvals: { s1: { expiresAt: NOW + 3_600_000, mode: 'smart' } },
      sessionId: 's1',
      now: NOW,
    }).override).toBe(false)
  })

  it('会话 id 不一致、登记过期都不放行', () => {
    expect(resolveComputerApprovalOverride({
      approvalMode: 'allow',
      approvals: { s1: NOW + 3_600_000 },
      sessionId: 's2',
      now: NOW,
    }).override).toBe(false)
    expect(resolveComputerApprovalOverride({
      approvalMode: 'allow',
      approvals: { s1: NOW - 1 },
      sessionId: 's1',
      now: NOW,
    }).override).toBe(false)
  })

  it('清理时只保留合法且未过期的会话登记', () => {
    expect(cleanApprovalExpiries({
      s1: NOW + 60_000,
      s2: NOW - 1,
      '../bad': NOW + 60_000,
      '': NOW + 60_000,
    }, NOW)).toEqual({ s1: { expiresAt: NOW + 60_000, mode: 'allow' } })
  })
})

describe('one-shot grant（仅本次一次性放行）', () => {
  const grants = {
    g1: { sessionId: 's1', expiresAt: NOW + 60_000, consumed: false },
    g2: { sessionId: 's1', expiresAt: NOW - 1, consumed: false },
    g3: { sessionId: 's1', expiresAt: NOW + 60_000, consumed: true },
  }

  it('凭证命中且会话一致、未过期、未核销时放行', () => {
    const result = resolveOneShotGrant({ grantId: 'g1', oneShotGrants: grants, sessionId: 's1', now: NOW })
    expect(result.override).toBe(true)
    expect(result.grantId).toBe('g1')
  })

  it('凭证不存在、会话不符、过期、已核销都不放行', () => {
    expect(resolveOneShotGrant({ grantId: 'nope', oneShotGrants: grants, sessionId: 's1', now: NOW }).override).toBe(false)
    expect(resolveOneShotGrant({ grantId: 'g1', oneShotGrants: grants, sessionId: 's2', now: NOW }).override).toBe(false)
    expect(resolveOneShotGrant({ grantId: 'g2', oneShotGrants: grants, sessionId: 's1', now: NOW }).override).toBe(false)
    expect(resolveOneShotGrant({ grantId: 'g3', oneShotGrants: grants, sessionId: 's1', now: NOW }).override).toBe(false)
  })

  it('清理时丢弃已核销与过期凭证，保留有效项', () => {
    expect(cleanOneShotGrants(grants, NOW)).toEqual({
      g1: grants.g1,
    })
  })
})
