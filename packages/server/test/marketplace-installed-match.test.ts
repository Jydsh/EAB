import { describe, expect, it } from 'vitest'
import { collectInstallKeys, externalSourceKey, isInstalled } from '../src/marketplace/routes.js'

describe('externalSourceKey', () => {
  it('解析 npm 包名（含 scoped 包）', () => {
    expect(externalSourceKey('npm', 'npm:foo@1.2.3?registry=foo')).toBe('foo')
    expect(externalSourceKey('npm', 'npm:@scope/bar@2.0.0')).toBe('@scope/bar')
  })

  it('解析 GitHub owner/repo，去掉 ref 与子目录', () => {
    expect(externalSourceKey('github', 'github:owner/repo#main?dir=sub')).toBe('owner/repo')
    expect(externalSourceKey('git', 'github:owner/repo')).toBe('owner/repo')
  })

  it('无法解析的来源与空值返回空串', () => {
    expect(externalSourceKey('http', 'url:https://example.com/a')).toBe('')
    expect(externalSourceKey(null, null)).toBe('')
    expect(externalSourceKey('npm', '')).toBe('')
  })
})

describe('collectInstallKeys', () => {
  it('同时收本地派生 id 与解析出的外部源标识', () => {
    const keys = new Set<string>()
    collectInstallKeys(keys, { id: 'scope-foo', source: 'npm', sourceRef: 'npm:@scope/foo@1.0.0?registry=x' })
    expect(keys.has('scope-foo')).toBe(true)
    expect(keys.has('@scope/foo')).toBe(true)
  })

  it('连接器额外纳入展示名作为匹配键', () => {
    const keys = new Set<string>()
    collectInstallKeys(keys, { id: '01H...', source: 'mcp', sourceRef: '01H...' }, 'Redis')
    expect(keys.has('Redis')).toBe(true)
  })

  it('外部标识解析不出时只保留本地 id', () => {
    const keys = new Set<string>()
    collectInstallKeys(keys, { id: 'local-dir', source: 'local-dir', sourceRef: '/tmp/foo' })
    expect([...keys]).toEqual(['local-dir'])
  })
})

describe('isInstalled', () => {
  const installed = new Set(['@scope/foo', 'Redis'])

  it('外部源标识命中即视为已安装', () => {
    expect(isInstalled(installed, { id: '@scope/foo', sourceRef: '@scope/foo', name: 'foo' })).toBe(true)
  })

  it('连接器展示名命中即视为已安装', () => {
    expect(isInstalled(installed, { id: '01H...', sourceRef: '01H...', name: 'Redis' })).toBe(true)
  })

  it('任一匹配键都不含则未安装', () => {
    expect(isInstalled(installed, { id: 'other', sourceRef: 'other', name: 'Other' })).toBe(false)
  })
})
