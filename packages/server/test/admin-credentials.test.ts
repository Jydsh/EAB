import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveAdminPassword } from '../src/auth/admin-credentials.js'

const dirs: string[] = []
function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eab-admin-creds-'))
  dirs.push(dir)
  return join(dir, 'admin-credentials.txt')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('控制台管理员凭据', () => {
  it('显式环境变量优先，不读写文件', () => {
    const path = tempPath()
    const result = resolveAdminPassword({ configuredPassword: 'from-env', path })
    expect(result).toEqual({ password: 'from-env', source: 'env' })
    expect(existsSync(path)).toBe(false)
  })

  it('已经存在的凭据由后续进程复用，不会重新生成', () => {
    const path = tempPath()
    writeFileSync(path, 'username=admin\npassword=first-winner\n')
    const result = resolveAdminPassword({ configuredPassword: '', path })
    expect(result.password).toBe('first-winner')
    expect(result.source).toBe('auto')
  })

  it('独占创建失败时读取竞争胜者的口令', () => {
    const path = tempPath()
    const result = resolveAdminPassword({
      configuredPassword: '',
      path,
      generatePassword: () => {
        // 模拟另一个节点在判断“文件不存在”之后、本节点写入之前先写成。
        writeFileSync(path, 'username=other\npassword=other-node\n', { mode: 0o600 })
        return 'this-node-loses'
      },
    })
    expect(result.password).toBe('other-node')
    expect(result.source).toBe('auto')
  })

  it('先启动的进程写入后，后启动的进程读到同一口令', () => {
    const path = tempPath()
    const first = resolveAdminPassword({ configuredPassword: '', path, generatePassword: () => 'same-node' })
    const second = resolveAdminPassword({ configuredPassword: '', path })
    expect(first.password).toBe('same-node')
    expect(second.password).toBe('same-node')
  })
})
