/**
 * P3c：工作区对象存储镜像 + 本地读写缓存。
 *
 * 工作区业务仍以本地目录为工作副本（同步 fs、Agent 工具可直接复用），
 * 但对象键统一映射到 StoragePool。启用 S3 后：
 * - 每次写入后把文件镜像到 `workspace/<company>/<scope>-<id>/<相对路径>`；
 * - 本地缺失时从对象存储回填；
 * - 后台按 mtime/size 双向对账，处理另一 API 节点的写入；
 * - 迁移工具按文件大小与 SHA-256 对账。
 *
 * 这里刻意不把工作区所有同步函数改成 async：版本快照、OnlyOffice 回调、
 * Agent 文档编辑都共享同一批同步函数，直接异步化会波及几十个调用方。
 * 本地缓存 + 对象镜像先保证跨节点最终一致，P4 再把元数据与业务全面异步化。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { isWithinRoot, normalizeRelativePath } from '@eab/workspace'
import type { StoragePool, StorageObjectInfo, StorageSignedUrl } from './storage-pool.js'

export const WORKSPACE_OBJECT_PREFIX = 'workspace/'

export interface WorkspaceStorageCacheOptions {
  readonly pool: StoragePool
  /** 本地工作副本根目录；生产是 workspacesDir。 */
  readonly root: string | (() => string)
  /** 本地 provider 默认不启用；测试或特殊部署可强制。 */
  readonly enabled?: boolean
  readonly onError?: (error: unknown, context: string) => void
}

export interface WorkspaceMigrationOptions {
  /** 上传后重新下载并比对 SHA-256；默认 true。 */
  readonly verify?: boolean
  /** 只迁移某个公司目录（workspace 根下的第一级目录）。 */
  readonly companyId?: string
  /** 迁移时并发上传数，默认 1，避免小带宽下打满对象存储。 */
  readonly concurrency?: number
}

export interface WorkspaceMigrationStats {
  scanned: number
  uploaded: number
  skipped: number
  verified: number
  mismatch: number
  failed: number
  bytes: number
  errors: Array<{ key: string; message: string }>
}

export interface WorkspaceSyncStats {
  pushed: number
  pulled: number
  unchanged: number
  failed: number
}

function contentTypeOf(name: string): string | undefined {
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  switch (ext) {
    case '.txt':
    case '.md':
      return 'text/plain; charset=utf-8'
    case '.json':
      return 'application/json'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    case '.pdf':
      return 'application/pdf'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    case '.svg':
      return 'image/svg+xml'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    default:
      return undefined
  }
}

/**
 * 把工作区相对路径拼成对象键。
 * 与本地目录布局保持一一对应，迁移时不需要额外映射表。
 */
export function workspaceObjectKey(workspaceRelativePath: string): string {
  const normalized = normalizeRelativePath(workspaceRelativePath.replace(/\\/g, '/'))
  return `${WORKSPACE_OBJECT_PREFIX}${normalized}`
}

/** 从对象键还原为工作区相对路径；非 workspace 前缀返回 null。 */
export function workspaceRelativePathOfKey(key: string): string | null {
  const normalized = normalizeRelativePath(key.replace(/\\/g, '/'))
  if (!normalized.startsWith(WORKSPACE_OBJECT_PREFIX)) return null
  const rest = normalized.slice(WORKSPACE_OBJECT_PREFIX.length)
  return rest || null
}

export class WorkspaceStorageCache {
  readonly pool: StoragePool
  readonly enabled: boolean
  private readonly rootOf: () => string
  private readonly onError?: (error: unknown, context: string) => void
  private readonly pending = new Set<Promise<unknown>>()
  private closed = false

  constructor(options: WorkspaceStorageCacheOptions) {
    this.pool = options.pool
    this.rootOf = typeof options.root === 'string' ? () => options.root as string : options.root
    this.enabled = options.enabled ?? options.pool.id === 's3'
    this.onError = options.onError
  }

  get root(): string {
    return resolve(this.rootOf())
  }

  /** 绝对路径转对象键；路径不在工作区根内时拒绝。 */
  keyOfPath(absolutePath: string): string {
    const root = this.root
    const target = resolve(absolutePath)
    if (!isWithinRoot(root, target)) {
      throw new Error(`工作区路径逃出根目录：${absolutePath}`)
    }
    const rel = relative(root, target).split(sep).join('/')
    if (!rel || rel.startsWith('..')) throw new Error(`工作区路径无效：${absolutePath}`)
    return workspaceObjectKey(rel)
  }

  /** 对象键还原成本地工作副本路径；仍然做根内校验。 */
  pathOfKey(key: string): string | null {
    const rel = workspaceRelativePathOfKey(key)
    if (!rel) return null
    const root = this.root
    const target = resolve(join(root, ...rel.split('/')))
    if (!isWithinRoot(root, target)) throw new Error(`对象键逃出工作区根目录：${key}`)
    return target
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise)
    void promise.finally(() => this.pending.delete(promise))
    return promise
  }

  /** 等待当前进程内所有后台镜像结束；测试与优雅关闭使用。 */
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending])
  }

  async close(): Promise<void> {
    this.closed = true
    await this.flush()
  }

  /** 把单个本地文件推到对象存储；文件不存在返回 null。 */
  async pushPath(absolutePath: string, contentType?: string): Promise<StorageObjectInfo | null> {
    if (!this.enabled) return null
    const key = this.keyOfPath(absolutePath)
    try {
      const info = await stat(absolutePath)
      if (!info.isFile()) return null
      return await this.pool.put(key, await readFile(absolutePath), {
        contentType: contentType ?? contentTypeOf(absolutePath),
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /**
   * 镜像失败不阻断主业务；错误交给调用方 logger。
   * 版本快照、Agent 编辑这类同步函数只能走这条路。
   */
  pushSoon(absolutePath: string, contentType?: string): void {
    if (!this.enabled || this.closed) return
    const task = this.pushPath(absolutePath, contentType).catch((error) => {
      this.onError?.(error, `workspace.storage.push:${absolutePath}`)
    })
    this.track(task)
  }

  /** 本地文件改名/移动后，把新路径推送并删除旧对象。 */
  async movePath(fromPath: string, toPath: string): Promise<void> {
    if (!this.enabled) return
    const fromKey = this.keyOfPath(fromPath)
    const toKey = this.keyOfPath(toPath)
    await this.pool.copy(fromKey, toKey).catch(async () => {
      // 对象存储 copy 不可用时退回读本地再写。
      await this.pushPath(toPath)
    })
    await this.pool.delete(fromKey)
  }

  moveSoon(fromPath: string, toPath: string): void {
    if (!this.enabled || this.closed) return
    const task = this.movePath(fromPath, toPath).catch((error) => {
      this.onError?.(error, `workspace.storage.move:${fromPath}`)
    })
    this.track(task)
  }

  /** 删除单个对象；本地缺失不报错。 */
  async deletePath(absolutePath: string): Promise<boolean> {
    if (!this.enabled) return false
    return this.pool.delete(this.keyOfPath(absolutePath))
  }

  deleteSoon(absolutePath: string): void {
    if (!this.enabled || this.closed) return
    const task = this.deletePath(absolutePath).catch((error) => {
      this.onError?.(error, `workspace.storage.delete:${absolutePath}`)
    })
    this.track(task)
  }

  /** 删除整个目录前缀下的对象；文件夹删除/改名使用。 */
  async deletePrefixPath(absoluteDir: string): Promise<number> {
    if (!this.enabled) return 0
    const dirKey = this.keyOfPath(absoluteDir)
    const prefix = `${dirKey.replace(/\/+$/, '')}/`
    let deleted = 0
    let cursor: string | undefined
    do {
      const page = await this.pool.list(prefix, { recursive: true, limit: 1000, cursor })
      for (const entry of page.entries) {
        if (await this.pool.delete(entry.key)) deleted += 1
      }
      cursor = page.nextCursor
    } while (cursor)
    return deleted
  }

  deletePrefixSoon(absoluteDir: string): void {
    if (!this.enabled || this.closed) return
    const task = this.deletePrefixPath(absoluteDir).catch((error) => {
      this.onError?.(error, `workspace.storage.deletePrefix:${absoluteDir}`)
    })
    this.track(task)
  }

  /** 文件夹整体改名：复制旧前缀下全部对象到新前缀，再删除旧对象。 */
  async movePrefixPath(fromDir: string, toDir: string): Promise<number> {
    if (!this.enabled) return 0
    const fromKey = this.keyOfPath(fromDir)
    const toKey = this.keyOfPath(toDir)
    const fromPrefix = `${fromKey.replace(/\/+$/, '')}/`
    const toPrefix = `${toKey.replace(/\/+$/, '')}/`
    let moved = 0
    let cursor: string | undefined
    do {
      const page = await this.pool.list(fromPrefix, { recursive: true, limit: 1000, cursor })
      for (const entry of page.entries) {
        const suffix = entry.key.slice(fromPrefix.length)
        await this.pool.copy(entry.key, `${toPrefix}${suffix}`)
        await this.pool.delete(entry.key)
        moved += 1
      }
      cursor = page.nextCursor
    } while (cursor)
    return moved
  }

  movePrefixSoon(fromDir: string, toDir: string): void {
    if (!this.enabled || this.closed) return
    const task = this.movePrefixPath(fromDir, toDir).catch((error) => {
      this.onError?.(error, `workspace.storage.movePrefix:${fromDir}`)
    })
    this.track(task)
  }

  /**
   * 本地缺失时从对象存储回填。
   * 返回 null 表示对象存储里也没有；ENOENT 以外的本地错误仍然抛出。
   */
  async ensurePath(absolutePath: string): Promise<'local' | 'remote' | null> {
    try {
      const info = await stat(absolutePath)
      if (info.isFile()) return 'local'
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!this.enabled) return null
    return this.pullPath(absolutePath)
  }

  async pullPath(absolutePath: string): Promise<'remote' | null> {
    if (!this.enabled) return null
    const key = this.keyOfPath(absolutePath)
    const object = await this.pool.get(key)
    if (!object) return null
    await mkdir(dirname(absolutePath), { recursive: true })
    const temp = `${absolutePath}.eab-cache-${randomUUID()}`
    await writeFile(temp, object.body)
    await rename(temp, absolutePath).catch(async (error) => {
      await unlink(temp).catch(() => undefined)
      throw error
    })
    // 保留对象时间，避免下一轮对账把“刚回填的本地副本”误判成更新。
    const remoteInfo = await this.pool.stat(key).catch(() => null)
    if (remoteInfo) {
      await utimes(absolutePath, remoteInfo.lastModified, remoteInfo.lastModified).catch(() => undefined)
    }
    return 'remote'
  }

  /**
   * 给 OnlyOffice 这类外部服务生成对象直读 URL。
   * 生成前先确认对象存在，并优先保留较新的本地内容；远端更新时直接用远端，
   * 不把旧本地副本推回去。
   */
  async presignPath(
    absolutePath: string,
    options: { method?: 'GET' | 'PUT'; expiresInSec?: number; contentType?: string } = {},
  ): Promise<StorageSignedUrl | null> {
    if (!this.enabled || !this.pool.supportsPresign) return null
    const key = this.keyOfPath(absolutePath)
    const remote = await this.pool.stat(key).catch(() => null)
    let local: Awaited<ReturnType<typeof stat>> | null = null
    try {
      local = await stat(absolutePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const localFile = local?.isFile() ? local : null
    if (
      localFile &&
      (!remote ||
        localFile.size !== remote.size ||
        localFile.mtimeMs > remote.lastModified + 1000)
    ) {
      await this.pushPath(absolutePath, options.contentType)
    } else if (!localFile && !remote) {
      return null
    }
    return this.pool.presign(key, options)
  }

  /**
   * 双向对账一次。
   * - 本地有、远端没有 → 推送；
   * - 本地比远端新或大小不同 → 推送；
   * - 远端比本地新 → 回填；
   * - 远端有、本地没有 → 回填。
   *
   * 不做远端删除传播：没有 tombstone 时删除传播会误删另一节点的有效文件，
   * 删除仍由业务侧 `deleteSoon` 显式同步。
   */
  async syncOnce(): Promise<WorkspaceSyncStats> {
    const stats = { pushed: 0, pulled: 0, unchanged: 0, failed: 0 }
    if (!this.enabled || this.closed) return stats

    const remote = new Map<string, StorageObjectInfo>()
    let cursor: string | undefined
    do {
      const page = await this.pool.list(WORKSPACE_OBJECT_PREFIX, {
        recursive: true,
        limit: 1000,
        cursor,
      })
      for (const entry of page.entries) remote.set(entry.key, entry)
      cursor = page.nextCursor
    } while (cursor)

    const local = new Map<string, { path: string; size: number; mtimeMs: number }>()
    await this.walkLocal(this.root, local)

    for (const [key, info] of local) {
      const object = remote.get(key)
      if (object) {
        // 远端更新 → 回填本地，不能把旧本地副本推回去覆盖另一节点的写入。
        if (object.lastModified > info.mtimeMs + 1000) {
          try {
            await this.pullPath(info.path)
            stats.pulled += 1
          } catch (error) {
            stats.failed += 1
            this.onError?.(error, `workspace.storage.sync.pull:${key}`)
          }
          continue
        }
        // 本地更新或大小不同 → 推送；同一秒内同大小视为未变化。
        if (
          object.size === info.size &&
          Math.abs(object.lastModified - info.mtimeMs) <= 1000
        ) {
          stats.unchanged += 1
          continue
        }
      }
      try {
        await this.pool.put(key, await readFile(info.path), {
          contentType: contentTypeOf(info.path),
        })
        stats.pushed += 1
      } catch (error) {
        stats.failed += 1
        this.onError?.(error, `workspace.storage.sync.push:${key}`)
      }
    }

    for (const key of remote.keys()) {
      if (local.has(key)) continue
      const path = this.pathOfKey(key)
      if (!path) continue
      try {
        await this.pullPath(path)
        stats.pulled += 1
      } catch (error) {
        stats.failed += 1
        this.onError?.(error, `workspace.storage.sync.pull:${key}`)
      }
    }
    return stats
  }

  private async walkLocal(
    dir: string,
    out: Map<string, { path: string; size: number; mtimeMs: number }>,
  ): Promise<void> {
    let items
    try {
      items = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (item.name.includes('.eab-cache-') || item.name.includes('.eab-tmp-')) continue
      if (item.isSymbolicLink()) continue
      const path = join(dir, item.name)
      if (item.isDirectory()) {
        await this.walkLocal(path, out)
        continue
      }
      if (!item.isFile()) continue
      try {
        const info = await stat(path)
        out.set(this.keyOfPath(path), { path, size: info.size, mtimeMs: info.mtimeMs })
      } catch {
        // 扫描期间被删除的文件跳过。
      }
    }
  }

  /**
   * 存量迁移：把本地工作区全部推到对象存储，并按内容 SHA-256 对账。
   * 已存在且大小相同的对象默认跳过；verify 只核对上传过的对象。
   */
  async migrateFromLocal(options: WorkspaceMigrationOptions = {}): Promise<WorkspaceMigrationStats> {
    const verify = options.verify !== false
    const concurrency = Math.max(1, Math.min(options.concurrency ?? 1, 8))
    const stats: WorkspaceMigrationStats = {
      scanned: 0,
      uploaded: 0,
      skipped: 0,
      verified: 0,
      mismatch: 0,
      failed: 0,
      bytes: 0,
      errors: [],
    }
    if (!this.enabled) {
      throw new Error('对象存储未启用，无法迁移')
    }

    const local = new Map<string, { path: string; size: number; mtimeMs: number }>()
    const scanRoot = options.companyId
      ? resolve(join(this.root, ...normalizeRelativePath(options.companyId).split('/')))
      : this.root
    if (!isWithinRoot(this.root, scanRoot)) throw new Error('迁移目录逃出工作区根目录')
    await this.walkLocal(scanRoot, local)
    stats.scanned = local.size

    const queue = [...local.entries()]
    const workers = Array.from({ length: concurrency }, async () => {
      while (queue.length) {
        const item = queue.shift()
        if (!item) return
        const [key, info] = item
        try {
          const existing = await this.pool.stat(key)
          if (existing && existing.size === info.size) {
            stats.skipped += 1
            continue
          }
          const body = await readFile(info.path)
          await this.pool.put(key, body, { contentType: contentTypeOf(info.path) })
          stats.uploaded += 1
          stats.bytes += body.byteLength
          if (!verify) continue
          const remote = await this.pool.get(key)
          if (!remote) {
            stats.mismatch += 1
            continue
          }
          const localHash = createHash('sha256').update(body).digest('hex')
          const remoteHash = createHash('sha256').update(remote.body).digest('hex')
          if (localHash === remoteHash) stats.verified += 1
          else stats.mismatch += 1
        } catch (error) {
          stats.failed += 1
          stats.errors.push({ key, message: error instanceof Error ? error.message : String(error) })
        }
      }
    })
    await Promise.all(workers)
    return stats
  }
}

export function workspaceStorageCacheOf(
  pool: StoragePool | undefined,
  root: string,
  onError?: (error: unknown, context: string) => void,
): WorkspaceStorageCache | null {
  if (!pool || pool.id !== 's3') return null
  return new WorkspaceStorageCache({ pool, root, onError })
}
