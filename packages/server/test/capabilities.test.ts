import { describe, expect, it } from 'vitest'
import type { ServerConfig } from '../src/config.js'
import type { BackendStatus } from '../src/backends/types.js'
import { buildCapabilityStatuses, capabilitiesReady, capabilitySummary } from '../src/backends/capabilities.js'

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    runtimeProfile: 'local',
    backendsStrict: false,
    objectStorage: undefined,
    ...overrides,
  } as ServerConfig
}

function status(id: string, state: BackendStatus['state'], detail = ''): BackendStatus {
  return {
    id,
    kind: 'cache',
    label: id,
    mode: 'external',
    state,
    detail,
    capabilities: [],
  }
}

describe('CapabilityRegistry 能力矩阵', () => {
  it('local 默认全部 ready，存储池仍是本地', () => {
    const caps = buildCapabilityStatuses('local', [], config())
    expect(capabilitiesReady(caps)).toBe(true)
    expect(caps.find((item) => item.id === 'relational')?.provider).toBe('sqlite')
    expect(caps.find((item) => item.id === 'storage-pool')?.provider).toBe('local')
    expect(caps.find((item) => item.id === 'console-session')?.provider).toBe('signed-cookie')
    expect(caps.every((item) => item.state === 'ready')).toBe(true)
  })

  it('hybrid 下 Redis 失败非 strict 只降级，不把单机拖死', () => {
    const caps = buildCapabilityStatuses('hybrid', [status('redis', 'failed', '连接失败')], config({ runtimeProfile: 'hybrid' }))
    const coordination = caps.find((item) => item.id === 'coordination')
    expect(coordination?.provider).toBe('memory')
    expect(coordination?.state).toBe('degraded')
    expect(capabilitiesReady(caps)).toBe(true)
  })

  it('strict 下 Redis 失败算不健康', () => {
    const caps = buildCapabilityStatuses(
      'hybrid',
      [status('redis', 'failed', '连接失败')],
      config({ runtimeProfile: 'hybrid', backendsStrict: true }),
    )
    expect(caps.find((item) => item.id === 'coordination')?.state).toBe('failed')
    expect(capabilitiesReady(caps)).toBe(false)
  })

  it('配置对象存储后存储池显示 s3，但注明当前只覆盖对话附件', () => {
    const caps = buildCapabilityStatuses(
      'hybrid',
      [],
      config({ runtimeProfile: 'hybrid', objectStorage: { driver: 's3', endpoint: 'http://minio', bucket: 'eab', region: 'us-east-1', accessKey: 'a', secretKey: 'b', prefix: 'eab', forcePathStyle: true, required: false } }),
    )
    const storage = caps.find((item) => item.id === 'storage-pool')
    expect(storage?.provider).toBe('s3')
    expect(storage?.detail).toContain('对话附件')
  })

  it('distributed 在 P4 前标记 blocked，不能假装 ready', () => {
    const caps = buildCapabilityStatuses('distributed', [], config({ runtimeProfile: 'distributed' }))
    expect(caps.find((item) => item.id === 'relational')?.state).toBe('blocked')
    expect(caps.find((item) => item.id === 'queue')?.state).toBe('blocked')
    expect(caps.find((item) => item.id === 'storage-pool')?.state).toBe('blocked')
    expect(caps.find((item) => item.id === 'event-bus')?.state).toBe('blocked')
    expect(capabilitiesReady(caps)).toBe(false)
  })

  it('distributed 已接 Redis 与 PG 时，队列/控制台会话/事件总线不再假装未实现', () => {
    const caps = buildCapabilityStatuses(
      'distributed',
      [status('redis', 'ready'), status('redis-pubsub', 'ready'), status('postgres-audit', 'ready')],
      config({
        runtimeProfile: 'distributed',
        relationalStore: 'postgres',
        adminPassword: 'shared-password',
      }),
    )
    expect(caps.find((item) => item.id === 'queue')?.state).toBe('ready')
    expect(caps.find((item) => item.id === 'queue')?.detail).toContain('dead-letter')
    expect(caps.find((item) => item.id === 'console-session')?.state).toBe('ready')
    expect(caps.find((item) => item.id === 'console-session')?.detail).toContain('EAB_ADMIN_PASSWORD')
    expect(caps.find((item) => item.id === 'event-bus')?.state).toBe('ready')
    expect(caps.find((item) => item.id === 'coordination')?.state).toBe('ready')
    // 权限审批主数据与统一存储池仍未收口，整体 readyz 不能提前放行。
    expect(caps.find((item) => item.id === 'relational')?.state).toBe('blocked')
    expect(caps.find((item) => item.id === 'storage-pool')?.state).toBe('blocked')
    expect(capabilitiesReady(caps)).toBe(false)
  })

  it('摘要按能力顺序稳定输出', () => {
    const caps = buildCapabilityStatuses('local', [], config())
    expect(capabilitySummary(caps)).toContain('relational=sqlite:ready')
  })
})
