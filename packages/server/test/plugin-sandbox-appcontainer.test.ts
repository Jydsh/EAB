import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appContainerProfileName,
  appContainerStagingRootForDb,
  cleanupWindowsAppContainerState,
  copyPluginTree,
  sweepWindowsAppContainerStaging,
  windowsAppContainerWrapperPath,
} from '../src/plugin/plugin-sandbox-appcontainer.js'
import { windowsPowerShellPath } from '../src/plugin/plugin-sandbox-job.js'

const roots: string[] = []

function tempRoot(): string {
  const path = mkdtempSync(join(tmpdir(), 'eab-appcontainer-test-'))
  roots.push(path)
  return path
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Windows AppContainer staging', () => {
  it('复制插件目录时保留嵌套文件和内容', () => {
    const root = tempRoot()
    const source = join(root, 'source')
    const target = join(root, 'target')
    mkdirSync(join(source, 'lib', 'nested'), { recursive: true })
    mkdirSync(join(source, 'empty'), { recursive: true })
    writeFileSync(join(source, 'index.js'), 'export default 1\n')
    writeFileSync(join(source, 'lib', 'nested', 'data.json'), '{"ok":true}\n')

    copyPluginTree(source, target)

    expect(readFileSync(join(target, 'index.js'), 'utf8')).toBe('export default 1\n')
    expect(readFileSync(join(target, 'lib', 'nested', 'data.json'), 'utf8')).toBe('{"ok":true}\n')
  })

  it('清理实例时删除自己的 staging，不影响其他 profile', () => {
    const root = tempRoot()
    const key = 'plugin:c1:demo:user:u1'
    const own = appContainerProfileName(key)
    const other = appContainerProfileName('plugin:c1:demo:user:u2')
    for (const profile of [own, other]) {
      mkdirSync(join(root, profile, 'v1', 'plugin'), { recursive: true })
      writeFileSync(join(root, profile, 'v1', 'plugin', 'marker.txt'), 'x')
    }

    const result = cleanupWindowsAppContainerState(key, { stagingRoot: root, deleteProfile: false })

    expect(result.stagingRemoved).toBe(true)
    expect(result.profileDeleted).toBe(false)
    expect(result.error).toBeNull()
    expect(() => readFileSync(join(root, own, 'v1', 'plugin', 'marker.txt'))).toThrow()
    expect(readFileSync(join(root, other, 'v1', 'plugin', 'marker.txt'), 'utf8')).toBe('x')
  })

  it('清扫时保留活跃 profile，删除孤儿 staging', () => {
    const root = tempRoot()
    const activeKey = 'plugin:c1:demo:user:u1'
    const orphanKey = 'plugin:c1:demo:user:u2'
    const active = appContainerProfileName(activeKey)
    const orphan = appContainerProfileName(orphanKey)
    for (const profile of [active, orphan]) {
      mkdirSync(join(root, profile, 'v1', 'plugin'), { recursive: true })
      writeFileSync(join(root, profile, 'v1', 'plugin', 'marker.txt'), 'x')
    }

    const result = sweepWindowsAppContainerStaging(new Set([activeKey]), {
      stagingRoot: root,
      deleteProfiles: false,
    })

    expect(result.removed).toEqual([orphan])
    expect(result.failed).toEqual([])
    expect(readFileSync(join(root, active, 'v1', 'plugin', 'marker.txt'), 'utf8')).toBe('x')
    expect(() => readFileSync(join(root, orphan, 'v1', 'plugin', 'marker.txt'))).toThrow()
  })

  it('同一实例的 profile 名稳定且不暴露实例明文', () => {
    const key = 'plugin:c1:demo:user:u1'
    expect(appContainerProfileName(key)).toBe(appContainerProfileName(key))
    expect(appContainerProfileName(key)).toMatch(/^eab-p-[0-9a-f]{24}$/)
    expect(appContainerProfileName(key)).not.toContain('u1')
  })

  it('staging 根跟随数据库目录，内存库回退到数据根', () => {
    const root = tempRoot()
    expect(appContainerStagingRootForDb(join(root, 'eab.db'))).toBe(
      join(root, 'sandbox-staging'),
    )
    expect(appContainerStagingRootForDb(':memory:', join(root, 'home'))).toBe(
      join(root, 'home', 'sandbox-staging'),
    )
  })

  it.skipIf(process.platform !== 'win32')('清理实例时撤掉 data/temp 根上的 SID ACE', () => {
    const root = tempRoot()
    const key = 'plugin:c1:acl:user:u1'
    const profile = appContainerProfileName(key)
    const powershell = windowsPowerShellPath()
    if (!powershell) throw new Error('Windows PowerShell 不可用')
    const created = spawnSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', windowsAppContainerWrapperPath()],
      {
        env: {
          ...process.env,
          EAB_APPCONTAINER_PROFILE: profile,
          EAB_APPCONTAINER_PRINT_SID: '1',
        },
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
      },
    )
    const sid = String(created.stdout || '').trim()
    expect(sid).toMatch(/^S-1-15-2-/)
    const dataRoot = join(root, 'data')
    mkdirSync(dataRoot, { recursive: true })
    expect(spawnSync('icacls.exe', [dataRoot, '/grant', `*${sid}:(OI)(CI)(RX)`, '/Q']).status).toBe(0)
    expect(String(spawnSync('icacls.exe', [dataRoot], { encoding: 'utf8' }).stdout)).toContain(sid)

    const result = cleanupWindowsAppContainerState(key, {
      stagingRoot: root,
      aclRoots: [dataRoot],
    })

    expect(result.aclRootsCleaned).toBe(1)
    expect(result.aclErrors).toEqual([])
    expect(result.profileDeleted).toBe(true)
    expect(result.error).toBeNull()
    expect(String(spawnSync('icacls.exe', [dataRoot], { encoding: 'utf8' }).stdout)).not.toContain(sid)
  })
})
