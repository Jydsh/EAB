import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearPluginSandboxPolicyObservation,
  pluginSandboxAccessDecision,
  pluginSandboxPathWithin,
  pluginSandboxPolicyForRecord,
  pluginSandboxPolicyObservation,
  recordPluginSandboxPolicyObservation,
} from '../src/plugin/plugin-sandbox-policy.js'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // Windows 清理偶发占用不影响断言
    }
  }
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'eab-policy-'))
  roots.push(root)
  const pluginDir = join(root, 'plugin')
  const dataDir = join(root, 'data')
  const tempDir = join(root, 'temp')
  mkdirSync(pluginDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(tempDir, { recursive: true })
  return { root, pluginDir, dataDir, tempDir }
}

describe('插件能力到真实路径的策略映射', () => {
  it('未声明 capabilities 的旧插件不进入预检', () => {
    const { pluginDir, dataDir } = fixture()
    const policy = pluginSandboxPolicyForRecord({
      dir: pluginDir,
      capabilities: { declared: false, network: 'none', fileRead: [], fileWrite: [], childProcess: false },
    }, dataDir)
    expect(policy).toBeNull()
  })

  it('声明的 plugin / data / temp 映射到实例真实目录', () => {
    const { pluginDir, dataDir, tempDir } = fixture()
    const policy = pluginSandboxPolicyForRecord({
      dir: pluginDir,
      capabilities: {
        declared: true,
        network: 'outbound',
        fileRead: ['plugin', 'data', 'temp'],
        fileWrite: ['data', 'temp'],
        childProcess: true,
      },
    }, dataDir, tempDir)
    expect(policy?.roots).toEqual({ plugin: pluginDir, data: dataDir, temp: tempDir })
    expect(policy?.readRoots).toEqual([pluginDir, dataDir, tempDir])
    expect(policy?.writeRoots).toEqual([dataDir, tempDir])
    expect(policy?.network).toBe('outbound')
    expect(policy?.childProcess).toBe(true)
  })

  it('读写在允许根内放行，根外和同前缀兄弟目录拒绝', () => {
    const { root, pluginDir, dataDir } = fixture()
    const policy = pluginSandboxPolicyForRecord({
      dir: pluginDir,
      capabilities: {
        declared: true,
        network: 'none',
        fileRead: ['plugin', 'data'],
        fileWrite: ['data'],
        childProcess: false,
      },
    }, dataDir)!
    expect(pluginSandboxAccessDecision(policy, 'read', join(pluginDir, 'index.js')).allowed).toBe(true)
    expect(pluginSandboxAccessDecision(policy, 'write', join(dataDir, 'state.json')).allowed).toBe(true)
    expect(pluginSandboxAccessDecision(policy, 'read', join(root, 'secret.txt')).allowed).toBe(false)
    expect(pluginSandboxAccessDecision(policy, 'write', join(pluginDir, 'index.js')).allowed).toBe(false)
    expect(pluginSandboxAccessDecision(policy, 'read', `${dataDir}-other`).allowed).toBe(false)
    expect(pluginSandboxPathWithin(dataDir, join(dataDir, 'a', 'b.txt'))).toBe(true)
    expect(pluginSandboxPathWithin(dataDir, `${dataDir}-other`)).toBe(false)
  })

  it('网络和子进程按能力开关判断', () => {
    const { pluginDir, dataDir } = fixture()
    const denied = pluginSandboxPolicyForRecord({
      dir: pluginDir,
      capabilities: { declared: true, network: 'none', fileRead: [], fileWrite: [], childProcess: false },
    }, dataDir)!
    expect(pluginSandboxAccessDecision(denied, 'network', 'api.example.com:443').allowed).toBe(false)
    expect(pluginSandboxAccessDecision(denied, 'child-process', 'node').allowed).toBe(false)

    for (const network of ['outbound', 'private', 'any'] as const) {
      const allowed = pluginSandboxPolicyForRecord({
        dir: pluginDir,
        capabilities: { declared: true, network, fileRead: [], fileWrite: [], childProcess: true },
      }, dataDir)!
      expect(pluginSandboxAccessDecision(allowed, 'network', 'api.example.com:443').allowed).toBe(true)
      expect(pluginSandboxAccessDecision(allowed, 'child-process', 'node').allowed).toBe(true)
    }
  })

  it('父进程按实例累计并去重最近的本应拒绝事件', () => {
    const key = 'c1:policy-test:company'
    recordPluginSandboxPolicyObservation(key, {
      calls: 1,
      checks: 4,
      wouldDeny: 2,
      lastAt: 100,
      events: [
        { access: 'read', operation: 'readFileSync', target: 'C:\\secret\\a.txt', at: 100 },
        { access: 'network', operation: 'net.connect', target: 'api.example.com:443', at: 100 },
      ],
      truncated: false,
    })
    recordPluginSandboxPolicyObservation(key, {
      calls: 1,
      checks: 2,
      wouldDeny: 1,
      lastAt: 200,
      events: [{ access: 'read', operation: 'readFileSync', target: 'C:\\secret\\a.txt', at: 200 }],
      truncated: false,
    })
    const summary = pluginSandboxPolicyObservation(key)!
    expect(summary.calls).toBe(2)
    expect(summary.checks).toBe(6)
    expect(summary.wouldDeny).toBe(3)
    expect(summary.events).toHaveLength(2)
    expect(summary.events[1]?.at).toBe(200)
    clearPluginSandboxPolicyObservation(key)
    expect(pluginSandboxPolicyObservation(key)).toBeNull()
  })
})
