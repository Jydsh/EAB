/**
 * 桌面桥任务与租约 scope 对齐：能力包是沙箱子进程，和 terminal 同属 shell，
 * 不是普通文件任务；服务端 capabilitiesForJobKind 也按 shell 签发。
 * 这个测试防的是两侧映射再次漂移，日志里出现 "missing" 却没人发现。
 */
import { describe, expect, it } from 'vitest'
// @ts-ignore -- 桌面端运行时是纯 .mjs，没有单独的类型声明
import { createLeaseGuard } from '../lease-guard.mjs'

const lease = (scopes: string[]) => ({ leaseId: 'ls_test', scopes })

describe('桌面桥任务租约 scope', () => {
  it('能力包按 shell 校验，不被误判成 fs', () => {
    const guard = createLeaseGuard({ request: async () => null })
    const result = guard.assertJob({ id: 'dj_cap', kind: 'capability', lease: lease(['shell']) })
    expect(result.scope).toBe('shell')
    expect(result.missing).toBe(false)
  })

  it('能力包只拿到 fs 时仍会标记 missing', () => {
    const guard = createLeaseGuard({ request: async () => null })
    const result = guard.assertJob({ id: 'dj_cap', kind: 'capability', lease: lease(['fs']) })
    expect(result.scope).toBe('shell')
    expect(result.missing).toBe(true)
  })

  it('普通文件任务仍按 fs 校验', () => {
    const guard = createLeaseGuard({ request: async () => null })
    const result = guard.assertJob({ id: 'dj_file', kind: 'file', lease: lease(['fs']) })
    expect(result.scope).toBe('fs')
    expect(result.missing).toBe(false)
  })
})
