/**
 * 控制台超级管理员凭据解析。
 *
 * 单机启动时没有配置密码就自动生成一份，写到运行目录；但多 API 节点共用同一
 * 数据卷首次启动时，几个进程会同时判断“文件不存在”，各自生成随机密码并覆盖，
 * 导致各节点签名密钥不同、控制台登录在节点间跳来跳去就失效。这里用 `wx`
 * 独占创建：只有一个进程能写成，其他进程收到 EEXIST 后读取胜者的口令。
 */
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

export interface AdminCredentialInput {
  /** 环境变量 EAB_ADMIN_PASSWORD；为空表示未显式配置。 */
  readonly configuredPassword: string
  /** admin-credentials.txt 的绝对路径。 */
  readonly path: string
  /** 控制台管理员账号名，默认 admin。 */
  readonly username?: string
  /** 测试或自定义口令生成；默认随机 12 字符。 */
  readonly generatePassword?: () => string
}

export interface AdminCredentialResult {
  readonly password: string
  readonly source: 'env' | 'auto'
}

function readPassword(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8')
    const match = text.match(/^password=(.+)$/m)
    return match?.[1]?.trim() || null
  } catch {
    return null
  }
}

function credentialFile(username: string, password: string): string {
  return (
    '# EAB 控制台超级管理员（仅本机/服务器使用）\n' +
    `username=${username}\n` +
    `password=${password}\n` +
    '# 改密码：设置环境变量 EAB_ADMIN_PASSWORD 后重启；不要让这个文件进版本库\n'
  )
}

export function resolveAdminPassword(input: AdminCredentialInput): AdminCredentialResult {
  if (input.configuredPassword.trim()) {
    return { password: input.configuredPassword, source: 'env' }
  }

  const existing = readPassword(input.path)
  if (existing) return { password: existing, source: 'auto' }

  const generated = input.generatePassword?.() ?? randomBytes(9).toString('base64url')
  try {
    writeFileSync(input.path, credentialFile(input.username?.trim() || 'admin', generated), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    })
    return { password: generated, source: 'auto' }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new Error(`无法写入控制台凭据文件 ${input.path}：${(error as Error).message}`, { cause: error })
    }
    const winner = readPassword(input.path)
    if (!winner) throw new Error(`控制台凭据文件已存在但读不到 password：${input.path}`)
    return { password: winner, source: 'auto' }
  }
}
