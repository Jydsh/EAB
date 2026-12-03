import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'

describe('运行时形态 EAB_RUNTIME_PROFILE', () => {
  it('默认 local，保持单机零运维', () => {
    expect(loadConfig({} as NodeJS.ProcessEnv).runtimeProfile).toBe('local')
  })

  it('允许 hybrid：SQLite 主库 + 可选外部增强', () => {
    expect(loadConfig({ EAB_RUNTIME_PROFILE: 'hybrid' } as NodeJS.ProcessEnv).runtimeProfile).toBe('hybrid')
  })

  it('允许显式声明 distributed，但必须同时是多实例 api/worker', () => {
    expect(
      loadConfig({
        EAB_RUNTIME_PROFILE: 'distributed',
        EAB_MULTI_INSTANCE: '1',
        EAB_SERVER_ROLE: 'api',
      } as NodeJS.ProcessEnv).runtimeProfile,
    ).toBe('distributed')
    expect(() =>
      loadConfig({ EAB_RUNTIME_PROFILE: 'distributed' } as NodeJS.ProcessEnv),
    ).toThrow(/EAB_MULTI_INSTANCE=1/)
  })

  it('非法 profile 直接启动失败', () => {
    expect(() =>
      loadConfig({ EAB_RUNTIME_PROFILE: 'cluster' } as NodeJS.ProcessEnv),
    ).toThrow(/EAB_RUNTIME_PROFILE/)
  })
})
