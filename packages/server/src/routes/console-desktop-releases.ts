import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import '@fastify/multipart'
import { EC, EabError, ulid } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { isConsoleRequest } from '../console/console-auth.js'
import {
  DESKTOP_RELEASE_ARCHES,
  DESKTOP_RELEASE_CHANNELS,
  DESKTOP_RELEASE_PLATFORMS,
  DESKTOP_RELEASE_TARGETS,
  allowedDesktopExtensions,
  deleteDesktopRelease,
  desktopContentType,
  desktopReleaseDownloadUrl,
  desktopReleaseRoot,
  desktopReleaseTarget,
  detectDesktopRelease,
  ensureDesktopUploadDir,
  ensureUploadTempDir,
  findDesktopRelease,
  findDesktopReleaseSlot,
  insertDesktopRelease,
  listDesktopReleaseRecords,
  notifyDesktopReleaseChanged,
  removeDesktopReleaseFile,
  updateDesktopRelease,
  type DesktopReleaseArch,
  type DesktopReleaseChannel,
  type DesktopReleasePlatform,
  type DesktopReleaseRecord,
} from '../desktop/desktop-releases.js'

const MAX_NOTES_LENGTH = 500
const DETECT_PREFIX_BYTES = 4096

/**
 * 先取文件头做架构识别，再把文件头拼回可读流写盘。
 * 只缓存 4KB，不把整个安装包读进内存。
 */
async function readDesktopReleasePrefix(stream: AsyncIterable<Buffer>): Promise<{
  header: Buffer
  replay: Readable
}> {
  const iterator = stream[Symbol.asyncIterator]()
  const chunks: Buffer[] = []
  let total = 0
  let done = false
  while (total < DETECT_PREFIX_BYTES) {
    const next = await iterator.next()
    if (next.done) {
      done = true
      break
    }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
    chunks.push(chunk)
    total += chunk.length
  }
  const header = Buffer.concat(chunks)
  const replay = Readable.from((async function* () {
    for (const chunk of chunks) yield chunk
    if (done) return
    while (true) {
      const next = await iterator.next()
      if (next.done) return
      yield next.value
    }
  })())
  return { header, replay }
}

function requireConsole(req: FastifyRequest, deps: ServerDeps): void {
  if (!isConsoleRequest(req, deps.config)) {
    throw new EabError(EC.AUTH_REQUIRED, '需要控制台会话（请先在 /admin 登录）')
  }
}

function audit(
  deps: ServerDeps,
  req: FastifyRequest,
  action: string,
  resourceId: string,
  detail?: Record<string, unknown>,
): void {
  appendAudit(deps.db, {
    companyId: deps.companyId,
    actorUserId: 'console-operator',
    action,
    resourceType: 'desktop_release',
    resourceId,
    result: 'success',
    ip: req.ip,
    channel: 'console',
    detail,
  })
}

function normalizeVersion(value: unknown): string {
  const version = String(value || '').trim().replace(/^v/i, '')
  if (!/^[0-9][0-9A-Za-z._-]{0,31}$/.test(version)) {
    throw new EabError(EC.VALIDATION, '版本号格式不正确，请使用 2026.11.30 这类版本号')
  }
  return version
}

function normalizePlatform(value: unknown): DesktopReleasePlatform {
  const platform = String(value || '').trim()
  if (!DESKTOP_RELEASE_PLATFORMS.includes(platform as DesktopReleasePlatform)) {
    throw new EabError(EC.VALIDATION, `平台只支持 ${DESKTOP_RELEASE_PLATFORMS.join(' / ')}`)
  }
  return platform as DesktopReleasePlatform
}

function normalizeArch(value: unknown): DesktopReleaseArch {
  const arch = String(value || '').trim()
  if (!DESKTOP_RELEASE_ARCHES.includes(arch as DesktopReleaseArch)) {
    throw new EabError(EC.VALIDATION, '架构只支持 x64 / arm64 / universal')
  }
  return arch as DesktopReleaseArch
}

function normalizeChannel(value: unknown): DesktopReleaseChannel {
  const channel = String(value || 'stable').trim()
  if (!DESKTOP_RELEASE_CHANNELS.includes(channel as DesktopReleaseChannel)) {
    throw new EabError(EC.VALIDATION, '发布通道只支持 stable / beta')
  }
  return channel as DesktopReleaseChannel
}

function normalizeFileName(value: string, platform: DesktopReleasePlatform): string {
  const name = path.basename(String(value || '').replace(/\\/g, '/')).trim()
  if (!name || name === '.' || name.length > 180) {
    throw new EabError(EC.VALIDATION, '安装包文件名无效')
  }
  if (/[\u0000-\u001f<>:"|?*]/.test(name)) {
    throw new EabError(EC.VALIDATION, '安装包文件名包含不允许的字符')
  }
  const lower = name.toLowerCase()
  if (!allowedDesktopExtensions(platform).some((ext) => lower.endsWith(ext))) {
    throw new EabError(EC.VALIDATION, `该平台只接受 ${allowedDesktopExtensions(platform).join(' / ')} 文件`)
  }
  return name
}

function toAdminRelease(record: DesktopReleaseRecord) {
  return {
    id: record.id,
    platform: record.platform,
    arch: record.arch,
    version: record.version,
    channel: record.channel,
    fileName: record.fileName,
    size: record.size,
    sha256: record.sha256,
    notes: record.notes,
    enabled: record.enabled,
    createdBy: record.createdBy,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    downloadUrl: desktopReleaseDownloadUrl(record.id),
  }
}

export function registerConsoleDesktopReleaseRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/console/desktop-releases', async (req) => {
    requireConsole(req, deps)
    const items = listDesktopReleaseRecords(deps.db, { includeDisabled: true }).map(toAdminRelease)
    return ok({
      items,
      limits: {
        targets: DESKTOP_RELEASE_TARGETS,
        platforms: DESKTOP_RELEASE_PLATFORMS,
        arches: DESKTOP_RELEASE_ARCHES,
        channels: DESKTOP_RELEASE_CHANNELS,
      },
      enabledCount: items.filter((item) => item.enabled).length,
      totalBytes: items.reduce((sum, item) => sum + item.size, 0),
    })
  })

  /**
   * 安装包上传只接一个文件：平台、架构、版本由文件名与文件头自动识别；
   * query 元数据仅作为旧接口与测试的兜底，不进入后台页面。
   */
  app.post(
    '/api/console/desktop-releases',
    { bodyLimit: Number.MAX_SAFE_INTEGER },
    async (req) => {
      requireConsole(req, deps)
      const query = (req.query || {}) as Record<string, unknown>
      const notes = String(query.notes || '').trim().slice(0, MAX_NOTES_LENGTH)
      const part = await req.file({
        limits: { files: 1, fileSize: Number.MAX_SAFE_INTEGER },
      })
      if (!part || !part.file) {
        throw new EabError(EC.VALIDATION, '请选择要上传的安装包文件')
      }
      const { header, replay } = await readDesktopReleasePrefix(part.file)
      const detection = detectDesktopRelease(part.filename, header)
      let platform = detection.platform
      let arch = detection.arch
      if (!platform) {
        try {
          platform = normalizePlatform(query.platform)
        } catch {
          throw new EabError(EC.VALIDATION, detection.reason || '无法识别安装包平台')
        }
      }
      if (!arch) {
        try {
          arch = normalizeArch(query.arch)
        } catch {
          throw new EabError(EC.VALIDATION, detection.reason || '无法识别安装包架构')
        }
      }
      if (!desktopReleaseTarget(platform, arch)) {
        throw new EabError(EC.VALIDATION, detection.reason || '该平台与架构组合不在当前下载页的目标列表中')
      }
      let version = detection.version
      if (!version) {
        try {
          version = normalizeVersion(query.version)
        } catch {
          throw new EabError(EC.VALIDATION, detection.reason || '无法识别安装包版本号')
        }
      }
      const channel = normalizeChannel(query.channel)
      const fileName = normalizeFileName(part.filename, platform)
      const id = `desktop_${ulid()}`
      const tempDir = ensureUploadTempDir()
      const tempPath = path.join(tempDir, `${id}.part`)
      const finalDir = path.join(ensureDesktopUploadDir(), id)
      const finalPath = path.join(finalDir, fileName)
      const hasher = createHash('sha256')
      let size = 0
      const tap = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hasher.update(chunk)
          size += chunk.length
          callback(null, chunk)
        },
      })
      try {
        await pipeline(replay, tap, createWriteStream(tempPath))
        if (part.file.truncated || size === 0) {
          throw new EabError(EC.VALIDATION, '安装包文件不能为空')
        }
        const sha256 = hasher.digest('hex')
        mkdirSync(finalDir, { recursive: true })
        renameSync(tempPath, finalPath)
        const now = Date.now()
        const record: DesktopReleaseRecord = {
          id,
          platform,
          arch,
          version,
          channel,
          fileName,
          storedPath: path.relative(desktopReleaseRoot(), finalPath),
          contentType: desktopContentType(platform, fileName),
          size,
          sha256,
          notes,
          enabled: true,
          createdBy: 'console-operator',
          createdAt: now,
          updatedAt: now,
        }
        const previous = findDesktopReleaseSlot(deps.db, platform, arch, version, channel)
        deps.db.exec('BEGIN IMMEDIATE')
        try {
          if (previous) deleteDesktopRelease(deps.db, previous.id)
          insertDesktopRelease(deps.db, record)
          deps.db.exec('COMMIT')
        } catch (error) {
          deps.db.exec('ROLLBACK')
          throw error
        }
        if (previous) removeDesktopReleaseFile(previous)
        audit(deps, req, 'desktop.release.upload', id, {
          platform,
          arch,
          version,
          channel,
          fileName,
          size,
          replaced: previous?.id || null,
        })
        notifyDesktopReleaseChanged('uploaded')
        return ok({
          release: toAdminRelease(record),
          replaced: previous?.id || null,
          detection,
        })
      } catch (error) {
        rmSync(tempPath, { force: true })
        if (existsSync(finalPath)) {
          removeDesktopReleaseFile({ storedPath: path.relative(desktopReleaseRoot(), finalPath) })
        }
        throw error
      }
    },
  )

  app.patch<{ Params: { id: string }; Body: { enabled?: boolean; notes?: string } }>(
    '/api/console/desktop-releases/:id',
    async (req) => {
      requireConsole(req, deps)
      const id = String(req.params.id || '').trim()
      const current = findDesktopRelease(deps.db, id)
      if (!current) throw new EabError(EC.NOT_FOUND, '安装包不存在')
      const body = req.body || {}
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined
      const notes = body.notes === undefined ? undefined : String(body.notes).slice(0, MAX_NOTES_LENGTH)
      if (enabled === undefined && notes === undefined) {
        throw new EabError(EC.VALIDATION, '没有需要修改的字段')
      }
      updateDesktopRelease(deps.db, id, { enabled, notes })
      audit(deps, req, 'desktop.release.update', id, {
        enabled: enabled ?? current.enabled,
        notes: notes ?? current.notes,
      })
      notifyDesktopReleaseChanged('updated')
      const updated = findDesktopRelease(deps.db, id)
      return ok({ release: updated ? toAdminRelease(updated) : null })
    },
  )

  app.delete<{ Params: { id: string } }>('/api/console/desktop-releases/:id', async (req) => {
    requireConsole(req, deps)
    const id = String(req.params.id || '').trim()
    const current = findDesktopRelease(deps.db, id)
    if (!current) throw new EabError(EC.NOT_FOUND, '安装包不存在')
    if (!deleteDesktopRelease(deps.db, id)) throw new EabError(EC.NOT_FOUND, '安装包不存在')
    removeDesktopReleaseFile(current)
    audit(deps, req, 'desktop.release.delete', id, {
      platform: current.platform,
      arch: current.arch,
      version: current.version,
      fileName: current.fileName,
    })
    notifyDesktopReleaseChanged('deleted')
    return ok({ deleted: true })
  })
}
