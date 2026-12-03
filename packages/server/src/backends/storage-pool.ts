/**
 * 统一存储池（P3a）。
 *
 * 这一层只定义对象语义，不把业务代码立刻改成异步：LocalStoragePool 包装现有
 * `workspacesDir`，保留同一套目录和文件；工作区路由仍可继续用 fs 直达，
 * 等 P3c 再逐条切换。S3/MinIO provider 在 P3b 实现。
 *
 * 键统一用相对对象键（正斜杠），不允许绝对路径、`..`、盘符和目录流。
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import type { Readable } from 'node:stream'
import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { dirname, join, resolve } from 'node:path'
import { EC, EabError } from '@eab/domain'
import { isWithinRoot, normalizeRelativePath } from '@eab/workspace'
import type { BackendStatus } from './types.js'

export type StoragePoolDriver = 'local' | 's3'

export interface StorageObjectInfo {
  /** 相对对象键，正斜杠。 */
  readonly key: string
  readonly size: number
  readonly lastModified: number
  /** 本地 provider 用 size+mtime 生成；S3 provider 返回服务端 ETag。 */
  readonly etag: string
  readonly contentType?: string
}

export interface StoragePutOptions {
  readonly contentType?: string
  /** 额外请求头；S3 的 SSE/KMS 等在这里透传。 */
  readonly headers?: Record<string, string>
  /** false 时目标已存在则拒绝；默认覆盖，保持现有 writeFileSync 行为。 */
  readonly overwrite?: boolean
}

export interface StorageGetOptions {
  readonly range?: {
    readonly start: number
    readonly end?: number
  }
}

export interface StorageReadResult {
  readonly body: Buffer
  readonly size: number
  /** 本次实际读取的字节数。 */
  readonly contentLength: number
  readonly contentRange?: string
}

export interface StorageStreamResult {
  readonly stream: Readable
  readonly size: number
  readonly contentLength: number
  readonly contentRange?: string
}

export interface StorageListOptions {
  /** 默认递归，和对象存储“按前缀列出全部对象”的语义一致。 */
  readonly recursive?: boolean
  readonly limit?: number
  /** 上一页最后一条 key；下一页从它之后开始。 */
  readonly cursor?: string
}

export interface StorageListResult {
  readonly entries: StorageObjectInfo[]
  readonly nextCursor?: string
}

export interface StorageSignedUrl {
  readonly url: string
  readonly method: 'GET' | 'PUT'
  readonly expiresAt: number
  readonly headers?: Readonly<Record<string, string>>
}

export interface StorageCopyOptions {
  /** 默认覆盖，保持 copyFileSync 行为。 */
  readonly overwrite?: boolean
}

export interface StoragePool {
  readonly id: StoragePoolDriver
  readonly label: string
  readonly supportsPresign: boolean
  readonly supportsStreaming: boolean
  /** 仅本地 provider 暴露；S3 provider 不返回本地路径。 */
  readonly localRoot?: string
  status(): BackendStatus
  put(key: string, body: Buffer | Readable, options?: StoragePutOptions): Promise<StorageObjectInfo>
  get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | null>
  getStream(key: string, options?: StorageGetOptions): Promise<StorageStreamResult | null>
  stat(key: string): Promise<StorageObjectInfo | null>
  delete(key: string): Promise<boolean>
  copy(sourceKey: string, targetKey: string, options?: StorageCopyOptions): Promise<StorageObjectInfo>
  list(prefix?: string, options?: StorageListOptions): Promise<StorageListResult>
  /** 本地 provider 没有公网签名地址，返回 null；S3 provider 才会返回预签名 URL。 */
  presign(key: string, options?: { method?: 'GET' | 'PUT'; expiresInSec?: number; contentType?: string }): Promise<StorageSignedUrl | null>
  close?(): Promise<void>
}

function normalizeKey(input: string): string {
  return normalizeRelativePath(input)
}

function normalizePrefix(input: string | undefined): string {
  const value = String(input ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!value) return ''
  return normalizeRelativePath(value)
}

function entryOf(key: string, size: number, mtimeMs: number): StorageObjectInfo {
  return {
    key,
    size,
    lastModified: Math.trunc(mtimeMs),
    etag: `local-${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}`,
  }
}

function localNotFound(key: string): EabError {
  return new EabError(EC.NOT_FOUND, `存储对象不存在：${key}`)
}

function normalizeRange(size: number, options?: StorageGetOptions): { start: number; end: number } | null {
  const range = options?.range
  if (!range) return null
  const start = Number(range.start)
  const end = range.end === undefined ? size - 1 : Number(range.end)
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(end) || end < start || start >= size) {
    throw new EabError(EC.VALIDATION, '读取范围无效')
  }
  return { start, end: Math.min(end, size - 1) }
}

export interface LocalStoragePoolOptions {
  /** 用 getter 而不是固定字符串，控制台切换存储位置后仍指向新目录。 */
  readonly root: string | (() => string)
}

/**
 * 本地对象存储：键直接映射到 root 下的相对路径。
 * 写入先落同目录临时文件再 rename，避免进程中断留下半文件。
 */
export class LocalStoragePool implements StoragePool {
  readonly id = 'local' as const
  readonly label = '本地存储池'
  readonly supportsPresign = false
  readonly supportsStreaming = true
  private readonly rootOf: () => string

  constructor(options: LocalStoragePoolOptions) {
    this.rootOf = typeof options.root === 'string' ? () => options.root as string : options.root
  }

  get localRoot(): string {
    return resolve(this.rootOf())
  }

  private pathOf(key: string): string {
    const normalized = normalizeKey(key)
    const root = this.localRoot
    const target = resolve(join(root, normalized))
    if (!isWithinRoot(root, target)) {
      throw new EabError(EC.VALIDATION, `存储键逃出根目录：${key}`)
    }
    return target
  }

  status(): BackendStatus {
    return {
      id: 'storage-pool',
      kind: 'storage',
      label: this.label,
      mode: 'builtin',
      state: 'ready',
      detail: `本地对象存储；根目录 ${this.localRoot}`,
      capabilities: ['put', 'get', 'stat', 'delete', 'copy', 'list', 'stream'],
    }
  }

  async put(
    key: string,
    body: Buffer | Readable,
    options: StoragePutOptions = {},
  ): Promise<StorageObjectInfo> {
    const target = this.pathOf(key)
    const overwrite = options.overwrite !== false
    if (!overwrite) {
      const existing = await this.stat(key).catch(() => null)
      if (existing) throw new EabError(EC.CONFLICT, `存储对象已存在：${key}`)
    }
    await mkdir(dirname(target), { recursive: true })
    const temp = `${target}.eab-tmp-${randomUUID()}`
    try {
      if (Buffer.isBuffer(body)) {
        await writeFile(temp, body)
      } else {
        await pipeline(body, createWriteStream(temp))
      }
      if (!overwrite) {
        const existing = await this.stat(key).catch(() => null)
        if (existing) throw new EabError(EC.CONFLICT, `存储对象已存在：${key}`)
      }
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => undefined)
      throw error
    }
    const info = await stat(target)
    const entry = entryOf(normalizeKey(key), info.size, info.mtimeMs)
    return options.contentType ? { ...entry, contentType: options.contentType } : entry
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | null> {
    const target = this.pathOf(key)
    let info
    try {
      info = await stat(target)
    } catch {
      return null
    }
    if (!info.isFile()) return null
    const range = normalizeRange(info.size, options)
    if (!range) {
      const body = await readFile(target)
      return { body, size: info.size, contentLength: body.byteLength }
    }
    const handle = await open(target, 'r')
    try {
      const buffer = Buffer.alloc(range.end - range.start + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, range.start)
      const body = buffer.subarray(0, bytesRead)
      return {
        body,
        size: info.size,
        contentLength: body.byteLength,
        contentRange: `bytes ${range.start}-${range.start + bytesRead - 1}/${info.size}`,
      }
    } finally {
      await handle.close()
    }
  }

  async getStream(key: string, options?: StorageGetOptions): Promise<StorageStreamResult | null> {
    const target = this.pathOf(key)
    let info
    try {
      info = await stat(target)
    } catch {
      return null
    }
    if (!info.isFile()) return null
    const range = normalizeRange(info.size, options)
    if (!range) {
      return {
        stream: createReadStream(target),
        size: info.size,
        contentLength: info.size,
      }
    }
    return {
      stream: createReadStream(target, { start: range.start, end: range.end }),
      size: info.size,
      contentLength: range.end - range.start + 1,
      contentRange: `bytes ${range.start}-${range.end}/${info.size}`,
    }
  }

  async stat(key: string): Promise<StorageObjectInfo | null> {
    const target = this.pathOf(key)
    try {
      const info = await stat(target)
      if (!info.isFile()) return null
      return entryOf(normalizeKey(key), info.size, info.mtimeMs)
    } catch {
      return null
    }
  }

  async delete(key: string): Promise<boolean> {
    const target = this.pathOf(key)
    try {
      const info = await stat(target)
      if (!info.isFile()) return false
      await unlink(target)
      return true
    } catch {
      return false
    }
  }

  async copy(
    sourceKey: string,
    targetKey: string,
    options: StorageCopyOptions = {},
  ): Promise<StorageObjectInfo> {
    const source = this.pathOf(sourceKey)
    const target = this.pathOf(targetKey)
    let info
    try {
      info = await stat(source)
    } catch {
      throw localNotFound(sourceKey)
    }
    if (!info.isFile()) throw localNotFound(sourceKey)
    if (options.overwrite === false) {
      const existing = await this.stat(targetKey).catch(() => null)
      if (existing) throw new EabError(EC.CONFLICT, `存储对象已存在：${targetKey}`)
    }
    await mkdir(dirname(target), { recursive: true })
    await copyFile(source, target)
    const copied = await stat(target)
    return entryOf(normalizeKey(targetKey), copied.size, copied.mtimeMs)
  }

  async list(prefix = '', options: StorageListOptions = {}): Promise<StorageListResult> {
    const normalizedPrefix = normalizePrefix(prefix)
    const recursive = options.recursive !== false
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 1000), 10_000))
    const cursor = options.cursor ? normalizeKey(options.cursor) : ''
    const entries: StorageObjectInfo[] = []

    const walk = async (relativeDir: string): Promise<void> => {
      const absoluteDir = relativeDir ? this.pathOf(relativeDir) : this.localRoot
      let items
      try {
        items = await readdir(absoluteDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const item of items) {
        if (item.name.includes('.eab-tmp-')) continue
        if (item.isSymbolicLink()) continue
        const rel = relativeDir ? `${relativeDir}/${item.name}` : item.name
        if (
          normalizedPrefix &&
          rel !== normalizedPrefix &&
          !rel.startsWith(`${normalizedPrefix}/`) &&
          !normalizedPrefix.startsWith(`${rel}/`)
        ) {
          continue
        }
        if (item.isDirectory()) {
          if (
            recursive ||
            rel === normalizedPrefix ||
            normalizedPrefix.startsWith(`${rel}/`)
          ) {
            await walk(rel)
          }
          continue
        }
        if (!item.isFile()) continue
        let info
        try {
          info = await stat(this.pathOf(rel))
        } catch {
          continue
        }
        if (cursor && rel <= cursor) continue
        entries.push(entryOf(rel, info.size, info.mtimeMs))
        if (entries.length > limit) return
      }
    }

    await walk('')
    entries.sort((a, b) => a.key.localeCompare(b.key))
    const page = entries.slice(0, limit)
    return {
      entries: page,
      nextCursor: entries.length > limit ? page[page.length - 1]?.key : undefined,
    }
  }

  async presign(
    _key: string,
    _options?: { method?: 'GET' | 'PUT'; expiresInSec?: number; contentType?: string },
  ): Promise<StorageSignedUrl | null> {
    return null
  }
}

/** 内容摘要；P3c 迁移对账用，不参与本地对象键。 */
export function checksumOf(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex')
}
