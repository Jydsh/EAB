/**
 * S3 / MinIO 存储池（P3b）。
 *
 * 复用 EAB_S3_* 旧配置，不引入 AWS SDK；SigV4 在这里统一实现，避开依赖体积。
 *
 * 设计边界：
 * - 键仍是相对对象键，真实对象键为 `<prefix>/<key>`；
 * - 小对象一次 PUT，大对象走 CreateMultipartUpload / UploadPart / Complete；
 * - `presign` 返回带 SigV4 的临时 URL，供 OnlyOffice / 浏览器直接读写；
 * - 本地缓存、容量查询和 `/readyz` 深检查留在 P3d/P3c 接入业务时补齐。
 */
import { createHash, createHmac } from 'node:crypto'
import { Readable } from 'node:stream'
import { EC, EabError } from '@eab/domain'
import { normalizeRelativePath } from '@eab/workspace'
import type { ObjectStorageConfig } from '../config.js'
import type {
  StorageCopyOptions,
  StorageGetOptions,
  StorageListOptions,
  StorageListResult,
  StorageObjectInfo,
  StoragePool,
  StoragePutOptions,
  StorageReadResult,
  StorageSignedUrl,
  StorageStreamResult,
} from './storage-pool.js'
import type { BackendStatus } from './types.js'

const REQUEST_TIMEOUT_MS = 20_000
const ERROR_BODY_LIMIT = 300
const MULTIPART_THRESHOLD = 8 * 1024 * 1024
const PART_SIZE = 8 * 1024 * 1024
const EMPTY_SHA256 = createHash('sha256').update(Buffer.alloc(0)).digest('hex')
const MAX_LIST_KEYS = 1000

type QueryValue = string | number | undefined
type Query = Record<string, QueryValue>

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest()
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

function encodePath(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map(encodeRfc3986)
    .join('/')
}

function canonicalQuery(query: Query): string {
  return Object.entries(query)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(String(value))] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
}

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function xmlBlocks(xml: string, tag: string): string[] {
  const matches: string[] = []
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g')
  for (const match of xml.matchAll(pattern)) matches.push(match[1])
  return matches
}

function xmlValue(xml: string, tag: string): string | undefined {
  const block = xmlBlocks(xml, tag)[0]
  return block === undefined ? undefined : decodeXml(block)
}

function parseLastModified(value: string | undefined): number {
  if (!value) return Date.now()
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function stripEtag(value: string | null | undefined): string {
  return String(value ?? '').replace(/^"|"$/g, '')
}

function keyOf(prefix: string, fullKey: string): string {
  if (!prefix) return fullKey
  return fullKey.startsWith(`${prefix}/`) ? fullKey.slice(prefix.length + 1) : fullKey
}

class S3StoragePool implements StoragePool {
  readonly id = 's3' as const
  readonly label = 'S3 对象存储'
  readonly supportsPresign = true
  readonly supportsStreaming = true
  readonly bucket: string
  private readonly base: URL
  /** presign 给 OnlyOffice/浏览器用的外部地址；签名必须按这个 host/path 计算。 */
  private readonly publicBase: URL
  private readonly prefix: string
  private readonly region: string
  private readonly accessKey: string
  private readonly secretKey: string
  private readonly forcePathStyle: boolean

  constructor(config: ObjectStorageConfig) {
    this.bucket = config.bucket
    this.base = new URL(config.endpoint)
    this.publicBase = new URL(config.publicEndpoint ?? config.endpoint)
    this.prefix = config.prefix.replace(/^\/+|\/+$/g, '')
    this.region = config.region
    this.accessKey = config.accessKey
    this.secretKey = config.secretKey
    this.forcePathStyle = config.forcePathStyle
  }

  status(): BackendStatus {
    return {
      id: 'storage-pool',
      kind: 'storage',
      label: this.label,
      mode: 'external',
      state: 'ready',
      detail: `S3/MinIO 对象存储；bucket=${this.bucket}；prefix=${this.prefix || '（无）'}`,
      capabilities: ['put', 'get', 'stat', 'delete', 'copy', 'list', 'stream', 'presign', 'multipart'],
    }
  }

  private normalizeKey(key: string): string {
    return normalizeRelativePath(key)
  }

  private fullKey(key: string): string {
    return this.prefix ? `${this.prefix}/${key}` : key
  }

  private target(
    key: string,
    query: Query = {},
    rawKey = false,
    base: URL = this.base,
  ): { url: string; host: string; canonicalUri: string; query: string } {
    const basePath = base.pathname.replace(/\/+$/, '')
    const objectPath = encodePath(rawKey ? '' : this.fullKey(key))
    const encodedBucket = encodeRfc3986(this.bucket)
    const pathname = this.forcePathStyle
      ? `${basePath}/${encodedBucket}/${objectPath}`
      : `${basePath}/${objectPath}`
    const host = this.forcePathStyle ? base.host : `${this.bucket}.${base.host}`
    const canonicalUri = pathname || '/'
    const queryString = canonicalQuery(query)
    const url = `${this.forcePathStyle ? base.origin : `${base.protocol}//${host}`}${pathname}${queryString ? `?${queryString}` : ''}`
    return { url, host, canonicalUri, query: queryString }
  }

  private async send(
    method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE',
    key: string,
    options: {
      query?: Query
      body?: Buffer
      headers?: Record<string, string>
      range?: { start: number; end?: number }
      payloadHash?: string
      rawKey?: boolean
      /** 需要纳入 SigV4 的额外请求头，例如 x-amz-copy-source。 */
      signHeaders?: Record<string, string>
    } = {},
  ): Promise<Response> {
    const payload = options.body ?? Buffer.alloc(0)
    const payloadHash = options.payloadHash ?? sha256Hex(payload)
    const target = this.target(key, options.query, options.rawKey === true)
    const now = new Date()
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const extraHeaders = Object.entries(options.signHeaders ?? {}).map(
      ([name, value]) => [name.toLowerCase(), value.trim()] as const,
    )
    const canonicalHeaderEntries = [
      ['host', target.host] as const,
      ['x-amz-content-sha256', payloadHash] as const,
      ['x-amz-date', amzDate] as const,
      ...extraHeaders,
    ].sort((a, b) => a[0].localeCompare(b[0]))
    const canonicalHeaders = canonicalHeaderEntries.map(([name, value]) => `${name}:${value}\n`).join('')
    const signedHeaders = canonicalHeaderEntries.map(([name]) => name).join(';')
    const canonicalRequest = [method, target.canonicalUri, target.query, canonicalHeaders, signedHeaders, payloadHash].join(
      '\n',
    )
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.secretKey}`, dateStamp), this.region), 's3'),
      'aws4_request',
    )
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
    const headers: Record<string, string> = {
      host: target.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
      ...options.signHeaders,
      ...options.headers,
    }
    if (options.range) {
      headers.range = `bytes=${options.range.start}-${options.range.end ?? ''}`
    }
    let response: Response
    try {
      response = await fetch(target.url, {
        method,
        headers,
        body: method === 'PUT' || method === 'POST' ? payload : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw new EabError(EC.UPSTREAM, `对象存储请求失败：${(error as Error).message}`)
    }
    if (response.ok) return response
    if (response.status === 404 && (method === 'GET' || method === 'HEAD' || method === 'DELETE')) return response
    if (response.status === 404) {
      throw new EabError(EC.NOT_FOUND, `对象存储对象不存在：${key || this.bucket}`)
    }
    const text = (await response.text().catch(() => '')).slice(0, ERROR_BODY_LIMIT)
    throw new EabError(EC.UPSTREAM, `对象存储 ${method} 失败（HTTP ${response.status}）${text ? `：${text}` : ''}`)
  }

  /** 大对象走 multipart；小对象一次 PUT。Readable 暂时聚合后上传，避免未签名分块。 */
  async put(
    key: string,
    body: Buffer | Readable,
    options: StoragePutOptions = {},
  ): Promise<StorageObjectInfo> {
    const normalized = this.normalizeKey(key)
    const overwrite = options.overwrite !== false
    if (!overwrite && (await this.stat(normalized).catch(() => null))) {
      throw new EabError(EC.CONFLICT, `存储对象已存在：${normalized}`)
    }
    const buffer = Buffer.isBuffer(body) ? body : await readAll(body)
    if (buffer.byteLength >= MULTIPART_THRESHOLD) {
      return this.putMultipart(normalized, buffer, options.contentType, options.headers)
    }
    const response = await this.send('PUT', normalized, {
      body: buffer,
      headers: {
        ...(options.contentType ? { 'content-type': options.contentType } : {}),
        ...(options.headers ?? {}),
      },
    })
    return {
      key: normalized,
      size: buffer.byteLength,
      lastModified: Date.now(),
      etag: stripEtag(response.headers.get('etag')) || `s3-${sha256Hex(buffer).slice(0, 16)}`,
      ...(options.contentType ? { contentType: options.contentType } : {}),
    }
  }

  private async putMultipart(
    key: string,
    buffer: Buffer,
    contentType?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<StorageObjectInfo> {
    const start = await this.send('POST', key, {
      query: { uploads: '' },
      headers: {
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(extraHeaders ?? {}),
      },
    })
    const uploadXml = await start.text()
    const uploadId = xmlValue(uploadXml, 'UploadId')
    if (!uploadId) throw new EabError(EC.UPSTREAM, '对象存储没有返回 multipart UploadId')
    const parts: Array<{ partNumber: number; etag: string }> = []
    try {
      for (let offset = 0, partNumber = 1; offset < buffer.byteLength; offset += PART_SIZE, partNumber += 1) {
        const chunk = buffer.subarray(offset, Math.min(offset + PART_SIZE, buffer.byteLength))
        const response = await this.send('PUT', key, {
          query: { partNumber: String(partNumber), uploadId },
          body: chunk,
        })
        const etag = response.headers.get('etag')
        if (!etag) throw new EabError(EC.UPSTREAM, `对象存储分片 ${partNumber} 没有返回 ETag`)
        parts.push({ partNumber, etag })
      }
      const completeXml =
        '<CompleteMultipartUpload>' +
        parts
          .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${part.etag}</ETag></Part>`)
          .join('') +
        '</CompleteMultipartUpload>'
      const complete = await this.send('POST', key, {
        query: { uploadId },
        body: Buffer.from(completeXml),
        headers: { 'content-type': 'application/xml' },
      })
      const completeResponse = await complete.text().catch(() => '')
      return {
        key,
        size: buffer.byteLength,
        lastModified: Date.now(),
        etag: stripEtag(xmlValue(completeResponse, 'ETag')) || `s3-multipart-${sha256Hex(buffer).slice(0, 16)}`,
        ...(contentType ? { contentType } : {}),
      }
    } catch (error) {
      await this.send('DELETE', key, { query: { uploadId } }).catch(() => undefined)
      throw error
    }
  }

  async get(key: string, options?: StorageGetOptions): Promise<StorageReadResult | null> {
    const normalized = this.normalizeKey(key)
    const response = await this.send('GET', normalized, options?.range ? { range: options.range } : {})
    if (response.status === 404) return null
    const body = Buffer.from(await response.arrayBuffer())
    const total = response.headers.get('content-range')?.split('/').at(-1)
    return {
      body,
      size: total && /^\d+$/.test(total) ? Number(total) : body.byteLength,
      contentLength: body.byteLength,
      ...(response.headers.get('content-range') ? { contentRange: response.headers.get('content-range')! } : {}),
    }
  }

  async getStream(key: string, options?: StorageGetOptions): Promise<StorageStreamResult | null> {
    const normalized = this.normalizeKey(key)
    const response = await this.send('GET', normalized, options?.range ? { range: options.range } : {})
    if (response.status === 404 || !response.body) return null
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    const total = response.headers.get('content-range')?.split('/').at(-1)
    return {
      stream: Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
      size: total && /^\d+$/.test(total) ? Number(total) : contentLength,
      contentLength,
      ...(response.headers.get('content-range') ? { contentRange: response.headers.get('content-range')! } : {}),
    }
  }

  async stat(key: string): Promise<StorageObjectInfo | null> {
    const normalized = this.normalizeKey(key)
    const response = await this.send('HEAD', normalized)
    if (response.status === 404) return null
    return {
      key: normalized,
      size: Number(response.headers.get('content-length') ?? 0),
      lastModified: Date.parse(response.headers.get('last-modified') ?? '') || Date.now(),
      etag: stripEtag(response.headers.get('etag')) || `s3-${normalized.length}`,
      ...(response.headers.get('content-type') ? { contentType: response.headers.get('content-type')! } : {}),
    }
  }

  async delete(key: string): Promise<boolean> {
    const normalized = this.normalizeKey(key)
    const response = await this.send('DELETE', normalized)
    return response.status !== 404
  }

  async copy(sourceKey: string, targetKey: string, options: StorageCopyOptions = {}): Promise<StorageObjectInfo> {
    const source = this.normalizeKey(sourceKey)
    const target = this.normalizeKey(targetKey)
    if (options.overwrite === false && (await this.stat(target).catch(() => null))) {
      throw new EabError(EC.CONFLICT, `存储对象已存在：${target}`)
    }
    const copySource = `/${encodeRfc3986(this.bucket)}/${encodePath(this.fullKey(source))}`
    await this.send('PUT', target, {
      signHeaders: { 'x-amz-copy-source': copySource },
      payloadHash: EMPTY_SHA256,
    })
    const info = await this.stat(target)
    if (!info) throw new EabError(EC.UPSTREAM, `对象存储复制后找不到目标：${target}`)
    return info
  }

  async list(prefix = '', options: StorageListOptions = {}): Promise<StorageListResult> {
    const normalizedPrefix = prefix
      ? normalizeRelativePath(prefix.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
      : ''
    const recursive = options.recursive !== false
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 1000), MAX_LIST_KEYS))
    const cursor = options.cursor ? this.normalizeKey(options.cursor) : ''
    if (!recursive && normalizedPrefix && !cursor) {
      // 本地 provider 对“前缀正好是一个文件”会返回该文件；S3 列目录用尾部斜杠会漏掉它。
      const exact = await this.stat(normalizedPrefix).catch(() => null)
      if (exact) return { entries: [exact] }
    }
    const entries: StorageObjectInfo[] = []
    let continuationToken: string | undefined
    let truncated = false

    do {
      const fullPrefix = [this.prefix, normalizedPrefix].filter(Boolean).join('/')
      // 非递归列目录时必须带尾部斜杠，否则 S3 会把 `list/` 整个当成 CommonPrefix 返回。
      const queryPrefix = recursive || !fullPrefix ? fullPrefix : `${fullPrefix}/`
      const response = await this.send('GET', '', {
        query: {
          'list-type': '2',
          prefix: queryPrefix || undefined,
          'max-keys': String(Math.min(MAX_LIST_KEYS, limit + 1)),
          delimiter: recursive ? undefined : '/',
          'continuation-token': continuationToken,
        },
        rawKey: true,
      })
      if (response.status === 404) break
      const xml = await response.text()
      for (const block of xmlBlocks(xml, 'Contents')) {
        const fullKey = xmlValue(block, 'Key')
        if (!fullKey) continue
        const key = keyOf(this.prefix, fullKey)
        if (normalizedPrefix && key !== normalizedPrefix && !key.startsWith(`${normalizedPrefix}/`)) continue
        if (cursor && key <= cursor) continue
        entries.push({
          key,
          size: Number(xmlValue(block, 'Size') ?? 0),
          lastModified: parseLastModified(xmlValue(block, 'LastModified')),
          etag: stripEtag(xmlValue(block, 'ETag')),
        })
        if (entries.length > limit) break
      }
      truncated = xmlValue(xml, 'IsTruncated') === 'true'
      continuationToken = xmlValue(xml, 'NextContinuationToken')
      if (entries.length > limit) break
    } while (truncated && continuationToken)

    entries.sort((a, b) => a.key.localeCompare(b.key))
    const page = entries.slice(0, limit)
    return {
      entries: page,
      nextCursor: entries.length > limit || (truncated && page.length > 0) ? page[page.length - 1]?.key : undefined,
    }
  }

  async presign(
    key: string,
    options: { method?: 'GET' | 'PUT'; expiresInSec?: number; contentType?: string } = {},
  ): Promise<StorageSignedUrl | null> {
    const normalized = this.normalizeKey(key)
    const method = options.method ?? 'GET'
    const expiresInSec = Math.max(1, Math.min(Math.trunc(options.expiresInSec ?? 900), 604_800))
    const now = new Date()
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`
    const target = this.target(normalized, {}, false, this.publicBase)
    const payloadHash = 'UNSIGNED-PAYLOAD'
    const query: Query = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.accessKey}/${scope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expiresInSec),
      'X-Amz-SignedHeaders': 'host',
      'X-Amz-Content-Sha256': payloadHash,
    }
    const canonicalHeaders = `host:${target.host}\n`
    const canonicalRequest = [method, target.canonicalUri, canonicalQuery(query), canonicalHeaders, 'host', payloadHash].join(
      '\n',
    )
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.secretKey}`, dateStamp), this.region), 's3'),
      'aws4_request',
    )
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
    return {
      url: `${target.url}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`,
      method,
      expiresAt: Date.now() + expiresInSec * 1000,
      ...(method === 'PUT' && options.contentType
        ? { headers: { 'content-type': options.contentType } }
        : {}),
    }
  }
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

export function createS3StoragePool(config: ObjectStorageConfig | undefined | null): S3StoragePool | null {
  return config ? new S3StoragePool(config) : null
}

export { S3StoragePool }
