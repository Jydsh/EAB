import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Db } from '@eab/storage'
import { defaultHomeDir } from '../settings.js'

export type DesktopReleasePlatform = 'win32' | 'darwin' | 'linux' | 'android' | 'ios' | 'harmonyos'
export type DesktopReleaseArch = 'x64' | 'arm64' | 'universal'

export const DESKTOP_RELEASE_PLATFORMS: readonly DesktopReleasePlatform[] = [
  'win32',
  'darwin',
  'linux',
  'android',
  'ios',
  'harmonyos',
]
export const DESKTOP_RELEASE_ARCHES: readonly DesktopReleaseArch[] = ['x64', 'arm64', 'universal']
export const DESKTOP_RELEASE_CHANNELS = ['stable', 'beta'] as const
export type DesktopReleaseChannel = (typeof DESKTOP_RELEASE_CHANNELS)[number]

/** 上传目标必须和公开下载页的平台位置一致，避免后台出现页面无法承接的组合。 */
export interface DesktopReleaseTarget {
  id: string
  label: string
  platform: DesktopReleasePlatform
  arch: DesktopReleaseArch
  accept: string
}

export const DESKTOP_RELEASE_TARGETS: readonly DesktopReleaseTarget[] = [
  { id: 'windows-x64', label: 'Windows x64', platform: 'win32', arch: 'x64', accept: '.exe,.msi' },
  { id: 'windows-arm64', label: 'Windows ARM64', platform: 'win32', arch: 'arm64', accept: '.exe,.msi' },
  { id: 'macos-arm64', label: 'macOS · Apple Silicon', platform: 'darwin', arch: 'arm64', accept: '.dmg,.zip' },
  { id: 'macos-intel', label: 'macOS · Intel', platform: 'darwin', arch: 'x64', accept: '.dmg,.zip' },
  {
    id: 'linux-x64',
    label: 'Linux x64',
    platform: 'linux',
    arch: 'x64',
    accept: '.AppImage,.deb,.rpm,.tar.gz,.tgz,.zip',
  },
  { id: 'android', label: 'Android', platform: 'android', arch: 'universal', accept: '.apk' },
  { id: 'ios', label: 'iOS / iPadOS', platform: 'ios', arch: 'arm64', accept: '.ipa' },
  { id: 'harmony', label: 'HarmonyOS NEXT', platform: 'harmonyos', arch: 'arm64', accept: '.hap,.app' },
]

export function desktopReleaseTarget(
  platform: DesktopReleasePlatform,
  arch: DesktopReleaseArch,
): DesktopReleaseTarget | null {
  return DESKTOP_RELEASE_TARGETS.find((target) => target.platform === platform && target.arch === arch) || null
}

export interface DesktopReleaseDetection {
  ok: boolean
  fileName: string
  reason?: string
  platform?: DesktopReleasePlatform
  arch?: DesktopReleaseArch
  version?: string
  targetId?: string
  label?: string
}

/**
 * 从安装包文件头识别真实平台与架构。
 * 文件名可以改名，PE / ELF / Mach-O 头不会，上传时用来兜住文件名没写架构的情况。
 */
function detectDesktopReleaseHeader(header: Buffer): {
  platform?: DesktopReleasePlatform
  arch?: DesktopReleaseArch | 'unsupported'
} {
  if (!header || header.length < 8) return {}

  // PE：Windows 的 .exe / .msi 包装器
  if (header.length >= 64 && header[0] === 0x4d && header[1] === 0x5a) {
    const peOffset = header.readUInt32LE(0x3c)
    if (peOffset + 6 <= header.length && header.readUInt32LE(peOffset) === 0x00004550) {
      const machine = header.readUInt16LE(peOffset + 4)
      if (machine === 0x8664) return { platform: 'win32', arch: 'x64' }
      if (machine === 0xaa64) return { platform: 'win32', arch: 'arm64' }
      if (machine === 0x014c) return { platform: 'win32', arch: 'unsupported' }
    }
  }

  // ELF：Linux AppImage / 可执行文件
  if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
    const little = header[5] === 1
    if (header.length >= 20) {
      const machine = little ? header.readUInt16LE(0x12) : header.readUInt16BE(0x12)
      if (machine === 0x3e) return { platform: 'linux', arch: 'x64' }
      if (machine === 0xb7) return { platform: 'linux', arch: 'arm64' }
      return { platform: 'linux', arch: 'unsupported' }
    }
  }

  // Mach-O：macOS 可执行文件 / App 包内二进制
  if (header.length >= 8) {
    const magic = header.readUInt32BE(0)
    if (magic === 0xcafebabe) {
      const count = Math.min(header.readUInt32BE(4), 8)
      const arches = new Set<string>()
      for (let index = 0; index < count; index += 1) {
        const offset = 8 + index * 20
        if (offset + 4 > header.length) break
        const cpu = header.readUInt32BE(offset)
        if (cpu === 0x01000007) arches.add('x64')
        if (cpu === 0x0100000c) arches.add('arm64')
      }
      if (arches.has('x64') && arches.has('arm64')) return { platform: 'darwin', arch: 'universal' }
      const only = [...arches][0]
      if (only === 'x64' || only === 'arm64') return { platform: 'darwin', arch: only }
      return { platform: 'darwin', arch: 'unsupported' }
    }
    const thinLittle = magic === 0xfeedfacf || magic === 0xfeedface
    const thinBig = magic === 0xcffaedfe || magic === 0xcefaedfe
    if (thinLittle || thinBig) {
      const cpu = thinLittle ? header.readUInt32LE(4) : header.readUInt32BE(4)
      if (cpu === 0x01000007) return { platform: 'darwin', arch: 'x64' }
      if (cpu === 0x0100000c) return { platform: 'darwin', arch: 'arm64' }
      return { platform: 'darwin', arch: 'unsupported' }
    }
  }

  return {}
}

/**
 * 从安装包文件名和文件头识别平台、架构和版本。
 * 文件头优先，文件名兜底；识别失败时给出可执行的修正提示。
 */
export function detectDesktopRelease(fileName: string, header?: Buffer): DesktopReleaseDetection {
  const name = path.basename(String(fileName || '').replace(/\\/g, '/')).trim()
  const lower = name.toLowerCase()
  if (!name) return { ok: false, fileName: '', reason: '未选择安装包' }

  const versionMatch = lower.match(/(?:^|[^0-9])v?([0-9]{4}[._-][0-9]{1,2}[._-][0-9]{1,2})/)
  const version = versionMatch ? versionMatch[1].replace(/[_-]/g, '.') : ''
  if (!version) {
    return {
      ok: false,
      fileName: name,
      reason: '文件名中未识别到版本号，例如 EAB-Setup-2026.11.28-x64.exe',
    }
  }

  let platform: DesktopReleasePlatform | undefined
  let arch: DesktopReleaseArch | undefined
  const byHeader = header ? detectDesktopReleaseHeader(header) : {}
  if (byHeader.platform) platform = byHeader.platform
  if (byHeader.arch && byHeader.arch !== 'unsupported') arch = byHeader.arch

  if (!platform) {
    if (/\.(exe|msi)$/.test(lower)) platform = 'win32'
    else if (/\.dmg$/.test(lower)) platform = 'darwin'
    else if (/\.(appimage|deb|rpm|tgz)$/.test(lower) || lower.endsWith('.tar.gz')) platform = 'linux'
    else if (lower.endsWith('.apk')) platform = 'android'
    else if (lower.endsWith('.ipa')) platform = 'ios'
    else if (/\.(hap|app)$/.test(lower)) platform = 'harmonyos'
    else if (lower.endsWith('.zip')) {
      if (/(mac|darwin|osx|apple)/.test(lower)) platform = 'darwin'
      else if (/(linux|ubuntu|debian)/.test(lower)) platform = 'linux'
      else if (/(win|windows)/.test(lower)) platform = 'win32'
    }
  }

  if (!platform) {
    return {
      ok: false,
      fileName: name,
      version,
      reason: '无法判断平台，文件名需包含 .exe/.msi/.dmg/.apk/.ipa/.hap/.AppImage/.deb/.rpm 等扩展名',
    }
  }

  // 移动端按一个安装通道分发：Android APK 记 universal，iOS / HarmonyOS 记 arm64。
  if (platform === 'android') arch = 'universal'
  else if (platform === 'ios' || platform === 'harmonyos') arch = 'arm64'

  if (!arch) {
    if (lower.includes('universal')) arch = 'universal'
    else if (/(arm64|aarch64|apple[._-]?silicon|silicon)/.test(lower)) arch = 'arm64'
    else if (/(x64|x86_64|amd64|intel)/.test(lower)) arch = 'x64'
    else if (platform === 'win32' || platform === 'linux') arch = 'x64'
  }

  if (!arch) {
    return {
      ok: false,
      fileName: name,
      platform,
      version,
      reason: '无法识别架构，文件名需包含 arm64、x64、Intel 或 Apple Silicon',
    }
  }

  const target = desktopReleaseTarget(platform, arch)
  if (!target) {
    return {
      ok: false,
      fileName: name,
      platform,
      arch,
      version,
      reason: byHeader.arch === 'unsupported'
        ? '安装包的文件头架构不在当前支持范围'
        : arch === 'universal'
          ? '暂不支持 universal 安装包'
          : '该平台与架构没有对应的下载位',
    }
  }

  return {
    ok: true,
    fileName: name,
    platform,
    arch,
    version,
    targetId: target.id,
    label: target.label,
  }
}

export interface DesktopReleaseRecord {
  id: string
  platform: DesktopReleasePlatform
  arch: DesktopReleaseArch
  version: string
  channel: DesktopReleaseChannel
  fileName: string
  storedPath: string
  contentType: string
  size: number
  sha256: string
  notes: string
  enabled: boolean
  createdBy: string
  createdAt: number
  updatedAt: number
}

export interface DesktopReleaseFile extends DesktopReleaseRecord {
  downloadUrl: string
}

interface DesktopReleaseRow {
  id: string
  platform: string
  arch: string
  version: string
  channel: string
  file_name: string
  stored_path: string
  content_type: string
  size: number
  sha256: string
  notes: string | null
  enabled: number
  created_by: string | null
  created_at: number
  updated_at: number
}

/** 上传产物与历史构建共用同一个数据目录，部署时只需持久化这一处。 */
export function desktopReleaseRoot(): string {
  const explicit = (process.env.EAB_DESKTOP_RELEASE_DIR || '').trim()
  return explicit ? path.resolve(explicit) : path.join(defaultHomeDir(), 'desktop-release')
}

export function desktopUploadDir(): string {
  return path.join(desktopReleaseRoot(), 'uploads')
}

export function ensureDesktopUploadDir(): string {
  const dir = desktopUploadDir()
  mkdirSync(dir, { recursive: true })
  return dir
}

export function resolveDesktopStoredPath(storedPath: string): string {
  const root = desktopReleaseRoot()
  const target = path.resolve(root, storedPath)
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error('安装包路径越界')
  }
  return target
}

export function desktopReleaseDownloadUrl(id: string): string {
  return `/download/desktop/artifact/${encodeURIComponent(id)}`
}

export function versionParts(value: string): number[] {
  const parts = String(value || '').match(/\d+/g)
  return parts ? parts.map((part) => Number(part)) : []
}

export function compareDesktopVersions(left: string, right: string): number {
  const a = versionParts(left)
  const b = versionParts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function mapRow(row: DesktopReleaseRow): DesktopReleaseRecord {
  return {
    id: row.id,
    platform: row.platform as DesktopReleasePlatform,
    arch: row.arch as DesktopReleaseArch,
    version: row.version,
    channel: row.channel as DesktopReleaseChannel,
    fileName: row.file_name,
    storedPath: row.stored_path,
    contentType: row.content_type,
    size: Number(row.size) || 0,
    sha256: row.sha256,
    notes: row.notes || '',
    enabled: row.enabled === 1,
    createdBy: row.created_by || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function listDesktopReleaseRecords(
  db: Db,
  options: { includeDisabled?: boolean } = {},
): DesktopReleaseRecord[] {
  const rows = db
    .prepare(
      `SELECT id, platform, arch, version, channel, file_name, stored_path, content_type,
              size, sha256, notes, enabled, created_by, created_at, updated_at
         FROM desktop_releases
        ${options.includeDisabled ? '' : 'WHERE enabled = 1'}
        ORDER BY created_at DESC`,
    )
    .all() as unknown as DesktopReleaseRow[]
  return rows.map(mapRow).sort((left, right) => {
    if (left.platform !== right.platform) return left.platform.localeCompare(right.platform)
    if (left.arch !== right.arch) return left.arch.localeCompare(right.arch)
    const byVersion = compareDesktopVersions(right.version, left.version)
    return byVersion || right.createdAt - left.createdAt
  })
}

export function listDesktopReleaseFiles(
  db: Db,
  options: { includeDisabled?: boolean } = {},
): DesktopReleaseFile[] {
  return listDesktopReleaseRecords(db, options).map((record) => ({
    ...record,
    downloadUrl: desktopReleaseDownloadUrl(record.id),
  }))
}

export function latestDesktopRelease(
  db: Db,
  platform: DesktopReleasePlatform,
  arch: DesktopReleaseArch,
  channel: DesktopReleaseChannel = 'stable',
): DesktopReleaseRecord | null {
  const records = listDesktopReleaseRecords(db).filter(
    (record) => record.platform === platform && record.arch === arch && record.channel === channel,
  )
  return records[0] || null
}

export function findDesktopRelease(db: Db, id: string): DesktopReleaseRecord | null {
  const row = db
    .prepare(
      `SELECT id, platform, arch, version, channel, file_name, stored_path, content_type,
              size, sha256, notes, enabled, created_by, created_at, updated_at
         FROM desktop_releases WHERE id = ?`,
    )
    .get(id) as unknown as DesktopReleaseRow | undefined
  return row ? mapRow(row) : null
}

export function findDesktopReleaseSlot(
  db: Db,
  platform: DesktopReleasePlatform,
  arch: DesktopReleaseArch,
  version: string,
  channel: DesktopReleaseChannel,
): DesktopReleaseRecord | null {
  const row = db
    .prepare(
      `SELECT id, platform, arch, version, channel, file_name, stored_path, content_type,
              size, sha256, notes, enabled, created_by, created_at, updated_at
         FROM desktop_releases
        WHERE platform = ? AND arch = ? AND version = ? AND channel = ?`,
    )
    .get(platform, arch, version, channel) as unknown as DesktopReleaseRow | undefined
  return row ? mapRow(row) : null
}

export function insertDesktopRelease(db: Db, record: DesktopReleaseRecord): void {
  db.prepare(
    `INSERT INTO desktop_releases
      (id, platform, arch, version, channel, file_name, stored_path, content_type,
       size, sha256, notes, enabled, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.platform,
    record.arch,
    record.version,
    record.channel,
    record.fileName,
    record.storedPath,
    record.contentType,
    record.size,
    record.sha256,
    record.notes,
    record.enabled ? 1 : 0,
    record.createdBy,
    record.createdAt,
    record.updatedAt,
  )
}

export function updateDesktopRelease(
  db: Db,
  id: string,
  patch: { enabled?: boolean; notes?: string },
  updatedAt = Date.now(),
): boolean {
  const current = findDesktopRelease(db, id)
  if (!current) return false
  db.prepare(
    `UPDATE desktop_releases
        SET enabled = ?, notes = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    patch.enabled === undefined ? (current.enabled ? 1 : 0) : patch.enabled ? 1 : 0,
    patch.notes === undefined ? current.notes : patch.notes,
    updatedAt,
    id,
  )
  return true
}

export function deleteDesktopRelease(db: Db, id: string): boolean {
  const result = db.prepare('DELETE FROM desktop_releases WHERE id = ?').run(id)
  return Number(result.changes) > 0
}

export function removeDesktopReleaseFile(record: Pick<DesktopReleaseRecord, 'storedPath'>): void {
  try {
    const target = resolveDesktopStoredPath(record.storedPath)
    if (existsSync(target)) rmSync(target, { force: true })
    const parent = path.dirname(target)
    const uploads = path.resolve(desktopUploadDir())
    if (parent.startsWith(`${uploads}${path.sep}`)) rmSync(parent, { recursive: true, force: true })
  } catch {
    // 文件已被移走或目录不可用时，数据库仍应可以完成删除。
  }
}

export function desktopReleaseFileExists(record: Pick<DesktopReleaseRecord, 'storedPath' | 'size'>): boolean {
  try {
    const target = resolveDesktopStoredPath(record.storedPath)
    return existsSync(target) && statSync(target).size === record.size
  } catch {
    return false
  }
}

export function desktopContentType(platform: DesktopReleasePlatform, fileName: string): string {
  const ext = path.extname(fileName).toLowerCase()
  if (platform === 'win32' || ext === '.exe' || ext === '.msi') {
    return 'application/vnd.microsoft.portable-executable'
  }
  if (ext === '.dmg') return 'application/x-apple-diskimage'
  if (ext === '.deb') return 'application/vnd.debian.binary-package'
  if (ext === '.rpm') return 'application/x-rpm'
  if (ext === '.appimage') return 'application/octet-stream'
  if (ext === '.apk') return 'application/vnd.android.package-archive'
  if (ext === '.ipa') return 'application/x-itunes-ipa'
  if (ext === '.hap' || ext === '.app') return 'application/octet-stream'
  if (ext === '.zip') return 'application/zip'
  if (ext === '.tar' || ext === '.gz' || ext === '.tgz') return 'application/gzip'
  return 'application/octet-stream'
}

export function allowedDesktopExtensions(platform: DesktopReleasePlatform): string[] {
  if (platform === 'win32') return ['.exe', '.msi']
  if (platform === 'darwin') return ['.dmg', '.zip']
  if (platform === 'linux') return ['.appimage', '.deb', '.rpm', '.tar.gz', '.tgz', '.zip']
  if (platform === 'android') return ['.apk']
  if (platform === 'ios') return ['.ipa']
  return ['.hap', '.app']
}

export function desktopPlatformLabel(platform: string): string {
  if (platform === 'win32') return 'Windows'
  if (platform === 'darwin') return 'macOS'
  if (platform === 'linux') return 'Linux'
  if (platform === 'android') return 'Android'
  if (platform === 'ios') return 'iOS'
  if (platform === 'harmonyos') return 'HarmonyOS'
  return platform
}

export function ensureUploadTempDir(): string {
  const dir = path.join(ensureDesktopUploadDir(), '.tmp')
  mkdirSync(dir, { recursive: true })
  return dir
}

export type DesktopReleaseChangeReason = 'uploaded' | 'updated' | 'deleted'

const releaseChangeListeners = new Set<(reason: DesktopReleaseChangeReason) => void>()

/** 管理端上传、启停、删除后通知公开下载页即时刷新。 */
export function onDesktopReleaseChanged(listener: (reason: DesktopReleaseChangeReason) => void): () => void {
  releaseChangeListeners.add(listener)
  return () => releaseChangeListeners.delete(listener)
}

export function notifyDesktopReleaseChanged(reason: DesktopReleaseChangeReason): void {
  for (const listener of releaseChangeListeners) {
    try {
      listener(reason)
    } catch {
      // 单个订阅者断开不影响其它下载页。
    }
  }
}
