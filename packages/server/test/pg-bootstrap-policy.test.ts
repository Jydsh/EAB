import { describe, expect, it } from 'vitest'
import { shouldBootstrapPg } from '../src/backends/pg-bootstrap.js'

describe('PostgreSQL 自举策略', () => {
  it('单机 all 角色默认允许自动迁移', () => {
    expect(shouldBootstrapPg({ autoMigrate: true, multiInstance: false, serverRole: 'all' })).toBe(true)
  })

  it('多实例 api/worker 不再各自迁移，交给独立迁移 job', () => {
    expect(shouldBootstrapPg({ autoMigrate: true, multiInstance: true, serverRole: 'api' })).toBe(false)
    expect(shouldBootstrapPg({ autoMigrate: true, multiInstance: true, serverRole: 'worker' })).toBe(false)
  })

  it('显式关闭自动迁移始终生效', () => {
    expect(shouldBootstrapPg({ autoMigrate: false, multiInstance: false, serverRole: 'all' })).toBe(false)
  })
})
