/**
 * D4 原生文件桥的纯逻辑部分。
 *
 * 设计边界：
 * - 只把「产物目录」与「已绑定的项目根」里的文件往外送（另存为 / 拖出），
 *   不接受任意绝对路径，避免网页侧诱导把 C:\Windows 或用户私密目录拖出去；
 * - 写盘一律先落 `<目标>.part-<random>`，一边写一边算 SHA256，写完比对大小与
 *   摘要再原子改名；任何失败（取消、磁盘满、网络断）都在 finally 里删掉临时文件；
 * - 中文名、空格、括号都原样保留，只挡路径分隔符、控制字符和 Windows 保留名。
 *
 * 这里不 import electron，方便单独跑脚本自检。
 */
import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  realpathSync,
  rmSync,
  renameSync,
  statSync,
} from 'node:fs'
import { mkdirSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const FILE_BRIDGE_MAX_BYTES = 200 * 1024 * 1024
export const FILE_BRIDGE_DOWNLOAD_TIMEOUT_MS = 60_000

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const MAX_NAME_CHARS = 120

export class FileBridgeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FileBridgeError'
    this.code = code
  }
}

function fail(code, message) {
  throw new FileBridgeError(code, message)
}

/** 中文、空格、括号保留；只去掉路径分隔符、控制字符和 Windows 保留字符。 */
export function sanitizeFileName(raw) {
  let name = String(raw ?? '')
    .replace(/[\\/]+/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
  if (!name || name === '.' || name === '..') fail('validation', '文件名不能为空')
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`
  while (name.endsWith('.') || name.endsWith(' ')) name = name.slice(0, -1)
  if (!name) fail('validation', '文件名不能为空')
  const base = basename(name, extname(name))
  if (base.length > MAX_NAME_CHARS) {
    const ext = extname(name).slice(0, 16)
    name = `${base.slice(0, MAX_NAME_CHARS)}${ext}`
  }
  return name
}

/** 目录里已有同名文件时补 (2)(3)，不覆盖用户已有产物。 */
export function uniqueTargetPath(dir, name) {
  const safe = sanitizeFileName(name)
  const ext = extname(safe)
  const base = safe.slice(0, safe.length - ext.length)
  let target = join(dir, safe)
  if (!existsSync(target)) return target
  for (let index = 2; index < 1000; index += 1) {
    target = join(dir, `${base} (${index})${ext}`)
    if (!existsSync(target)) return target
  }
  fail('conflict', '同名文件太多，请换个名字')
}

/** 真实路径必须落在根目录之内（前后缀按分隔符对齐，`..` 逃逸会被 realpath 消掉）。 */
export function isInsideRoot(realPath, rootRealPath) {
  const target = resolve(realPath)
  const root = resolve(rootRealPath)
  const rel = relative(root, target)
  if (!rel) return true
  if (isAbsolute(rel)) return false
  if (rel === '..' || rel.startsWith(`..${sep}`)) return false
  return true
}

/**
 * 把卡片里的绝对路径收窄到「产物目录 / 项目根」。
 * roots 是已绑定项目根的真实路径数组，artifactDir 是桌面端产物目录。
 */
export function resolveSourceFile(rawPath, { roots = [], artifactDir = '' } = {}) {
  const text = String(rawPath ?? '').trim()
  if (!text) fail('validation', '文件路径不能为空')
  if (!/^[a-zA-Z]:[\\/]/.test(text) && !text.startsWith('\\\\')) fail('validation', '只支持本机绝对路径')
  if (!existsSync(text)) fail('not_found', '文件不存在或已被移动')
  const stat = statSync(text)
  if (!stat.isFile()) fail('validation', '只能保存文件，不能保存文件夹')
  if (stat.size > FILE_BRIDGE_MAX_BYTES) fail('too_large', '文件超过 200 MB，暂不支持另存为')
  let realPath
  try {
    realPath = realpathSync(text)
  } catch {
    fail('not_found', '文件无法访问')
  }
  const allowedRoots = [...roots, artifactDir].filter(Boolean)
  const hit = allowedRoots.find((root) => {
    if (!existsSync(root)) return false
    try {
      return isInsideRoot(realPath, realpathSync(root))
    } catch {
      return false
    }
  })
  if (!hit) fail('forbidden', '只允许保存项目目录或 EAB 产物目录里的文件')
  return { absPath: realPath, name: basename(realPath), size: stat.size, root: hit }
}

function hashFile(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('error', rejectHash)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

/**
 * 复制到目标路径：`.part` 临时文件 + 边写边算摘要 + 比对大小和摘要 + 原子改名。
 * 调用方负责最后确认目标不存在或允许覆盖：这里只在 rename 前删掉旧目标。
 */
export async function copyFileVerified(sourcePath, targetPath, options = {}) {
  const maxBytes = Number(options.maxBytes) || FILE_BRIDGE_MAX_BYTES
  const sourceStat = statSync(sourcePath)
  if (!sourceStat.isFile()) fail('validation', '源文件不是普通文件')
  if (sourceStat.size > maxBytes) fail('too_large', '文件超过允许的大小')
  const sourceHash = await hashFile(sourcePath)
  mkdirSync(dirname(targetPath), { recursive: true })
  const partPath = `${targetPath}.part-${Math.random().toString(36).slice(2, 8)}`
  let written = 0
  let targetHash = ''
  try {
    await new Promise((resolveCopy, rejectCopy) => {
      const hash = createHash('sha256')
      const read = createReadStream(sourcePath)
      const write = createWriteStream(partPath, { flags: 'wx' })
      read.on('error', rejectCopy)
      write.on('error', rejectCopy)
      read.on('data', (chunk) => {
        written += chunk.length
        if (written > maxBytes) {
          read.destroy(new FileBridgeError('too_large', '文件超过允许的大小'))
          return
        }
        hash.update(chunk)
      })
      write.on('finish', () => {
        targetHash = hash.digest('hex')
        resolveCopy()
      })
      read.pipe(write)
    })
    if (written !== sourceStat.size) fail('broken', '写入字节数与源文件不一致')
    if (targetHash !== sourceHash) fail('broken', 'SHA256 校验不一致，已放弃保存')
    rmSync(targetPath, { force: true })
    renameSync(partPath, targetPath)
    return { ok: true, path: targetPath, size: written, sha256: targetHash }
  } finally {
    rmSync(partPath, { force: true })
  }
}

/** 产物目录按天分文件夹：`<artifactDir>/YYYY-MM-DD`。 */
export function artifactDayDir(artifactDir, now = new Date()) {
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-')
  const dir = join(artifactDir, stamp)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 只允许 http/https，且必须落到产物目录里；文件名从响应头或调用方给的名字取。 */
export async function downloadToArtifact(rawUrl, artifactDir, options = {}) {
  let parsed
  try {
    parsed = new URL(String(rawUrl ?? '').trim())
  } catch {
    fail('validation', '下载地址不正确')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail('validation', '只支持 http/https 下载')
  const maxBytes = Number(options.maxBytes) || FILE_BRIDGE_MAX_BYTES
  const timeoutMs = Number(options.timeoutMs) || FILE_BRIDGE_DOWNLOAD_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const dayDir = artifactDayDir(artifactDir)
  const urlName = (() => {
    try {
      const last = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '')
      return last || 'download.bin'
    } catch {
      return 'download.bin'
    }
  })()
  const requested = String(options.name || '').trim() || urlName
  const targetPath = uniqueTargetPath(dayDir, requested)
  const partPath = `${targetPath}.part-${Math.random().toString(36).slice(2, 8)}`
  let written = 0
  try {
    const response = await fetch(parsed.href, { signal: controller.signal, redirect: 'follow' })
    if (!response.ok) fail('network', `下载失败：HTTP ${response.status}`)
    const length = Number(response.headers.get('content-length') || 0)
    if (length && length > maxBytes) fail('too_large', '文件超过允许的大小')
    if (!response.body) fail('network', '下载失败：响应为空')
    const hash = createHash('sha256')
    const write = createWriteStream(partPath, { flags: 'wx' })
    const reader = response.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        written += value.length
        if (written > maxBytes) fail('too_large', '文件超过允许的大小')
        hash.update(value)
        if (!write.write(Buffer.from(value))) await new Promise((r) => write.once('drain', r))
      }
    } finally {
      await new Promise((r) => write.end(r))
    }
    const sha256 = hash.digest('hex')
    if (length && written !== length) fail('broken', '下载字节数与响应声明不一致')
    renameSync(partPath, targetPath)
    return { ok: true, path: targetPath, name: basename(targetPath), size: written, sha256 }
  } finally {
    clearTimeout(timer)
    rmSync(partPath, { force: true })
  }
}
