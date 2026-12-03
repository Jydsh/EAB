#!/usr/bin/env node
/**
 * Windows 构建产物可选签名。
 *
 * 通过 EAB_SIGN_CERT 指向 PFX 开启；未设置时直接跳过，保证本地构建不依赖证书。
 * 签名对象：EAB.exe（打包进安装器）与最终安装包。构建机需安装 Windows SDK，
 * 或者用 EAB_SIGNTOOL 指定 signtool.exe。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

function commandPath(name) {
  try {
    const out = execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true }).trim()
    return out.split(/\r?\n/)[0] || ''
  } catch {
    return ''
  }
}

function findSignTool() {
  const explicit = String(process.env.EAB_SIGNTOOL || '').trim()
  if (explicit && existsSync(explicit)) return explicit
  const command = commandPath('signtool.exe')
  if (command) return command
  const kitsRoot = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin')
  if (!existsSync(kitsRoot)) return ''
  for (const version of readdirSync(kitsRoot).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    for (const arch of ['x64', 'x86']) {
      const candidate = path.join(kitsRoot, version, arch, 'signtool.exe')
      if (existsSync(candidate)) return candidate
    }
  }
  return ''
}

export function codeSigningEnabled() {
  return Boolean(String(process.env.EAB_SIGN_CERT || '').trim())
}

export function signFileIfConfigured(file) {
  const cert = String(process.env.EAB_SIGN_CERT || '').trim()
  if (!cert) {
    console.log(`Code signing: skipped ${path.basename(file)} (EAB_SIGN_CERT not set)`)
    return false
  }
  if (!existsSync(cert)) throw new Error(`EAB_SIGN_CERT 不存在：${cert}`)
  const signtool = findSignTool()
  if (!signtool) throw new Error('未找到 signtool.exe。请安装 Windows SDK，或设置 EAB_SIGNTOOL')
  const args = ['sign', '/fd', 'sha256', '/f', cert]
  const password = String(process.env.EAB_SIGN_PASSWORD || '')
  if (password) args.push('/p', password)
  const timestamp = String(process.env.EAB_SIGN_TIMESTAMP_URL || 'http://timestamp.digicert.com')
  args.push('/tr', timestamp, '/td', 'sha256', file)
  console.log(`Code signing: ${path.basename(file)}`)
  const result = spawnSync(signtool, args, { stdio: 'inherit', windowsHide: false })
  if (result.status !== 0) throw new Error(`signtool 签名失败，退出码 ${result.status ?? 'unknown'}`)
  return true
}
