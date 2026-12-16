import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { hardenRuntimeDir } from '../src/runtime/runtime-permissions.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(process.platform !== 'win32')('hardenRuntimeDir（Windows）', () => {
  it('真实收紧目录 ACL：只保留当前账号、SYSTEM、Administrators，并写标记文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eab-runtime-acl-'))
    dirs.push(dir)

    hardenRuntimeDir(dir)

    const output = execFileSync('icacls', [dir], { encoding: 'utf8' })
    expect(output).toContain('BUILTIN\\Administrators')
    expect(output).toContain('NT AUTHORITY\\SYSTEM')
    expect(output).toContain(`${process.env.USERDOMAIN}\\${process.env.USERNAME}`)
    // 继承的 BUILTIN\Users / AppContainer SID 必须已经被切断。
    expect(output).not.toContain('BUILTIN\\Users')
    expect(output).not.toMatch(/S-1-15-2-/)
    expect(existsSync(join(dir, '.runtime-acl-v1'))).toBe(true)
  })
})
