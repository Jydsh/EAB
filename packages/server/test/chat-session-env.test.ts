import { describe, expect, it } from 'vitest'
import {
  normalizeSessionEnvironment,
  normalizeSessionDesktopMode,
  sessionEnvironmentOf,
} from '../src/chat/chat-session-env.js'

describe('normalizeSessionEnvironment', () => {
  it('合法环境值原样返回并去除首尾空白', () => {
    expect(normalizeSessionEnvironment('none')).toBe('none')
    expect(normalizeSessionEnvironment('local')).toBe('local')
    expect(normalizeSessionEnvironment('cloud')).toBe('cloud')
    expect(normalizeSessionEnvironment('  local ')).toBe('local')
  })

  it('非法值与空值返回 null', () => {
    expect(normalizeSessionEnvironment('other')).toBe(null)
    expect(normalizeSessionEnvironment('')).toBe(null)
    expect(normalizeSessionEnvironment(null)).toBe(null)
    expect(normalizeSessionEnvironment(undefined)).toBe(null)
  })
})

describe('normalizeSessionDesktopMode', () => {
  it('合法桌面模式原样返回', () => {
    expect(normalizeSessionDesktopMode('current')).toBe('current')
    expect(normalizeSessionDesktopMode('virtual')).toBe('virtual')
  })

  it('非法值与空值返回 null', () => {
    expect(normalizeSessionDesktopMode('x')).toBe(null)
    expect(normalizeSessionDesktopMode('')).toBe(null)
    expect(normalizeSessionDesktopMode(null)).toBe(null)
  })
})

describe('sessionEnvironmentOf', () => {
  it('库内 environment 合法时优先采用', () => {
    expect(sessionEnvironmentOf({ environment: 'cloud', space_kind: 'local' })).toBe('cloud')
    expect(sessionEnvironmentOf({ environment: 'local', project_mode: 'task' })).toBe('local')
  })

  it('旧会话按 project_mode 与 space_kind 推导：任务模式下非本地归云空间', () => {
    expect(sessionEnvironmentOf({ project_mode: 'task', space_kind: 'local' })).toBe('local')
    expect(sessionEnvironmentOf({ project_mode: 'task', space_kind: 'cloud' })).toBe('cloud')
  })

  it('非任务模式：本地会话归本地，其余归 none', () => {
    expect(sessionEnvironmentOf({ project_mode: 'read', space_kind: 'local' })).toBe('local')
    expect(sessionEnvironmentOf({ project_mode: 'read', space_kind: 'cloud' })).toBe('none')
    expect(sessionEnvironmentOf({})).toBe('none')
  })

  it('非法 environment 回退到字段推导', () => {
    expect(sessionEnvironmentOf({ environment: 'bogus', space_kind: 'local' })).toBe('local')
    expect(sessionEnvironmentOf({ environment: 'bogus', project_mode: 'task' })).toBe('cloud')
  })
})
