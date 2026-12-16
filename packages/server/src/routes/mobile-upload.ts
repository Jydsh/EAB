import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { EC, EabError } from '@eab/domain'
import { defaultHomeDir } from '../settings.js'

/**
 * 手机端分片上传。
 *
 * 为什么单独做一套：手机相册里的原图和录音动辄十几 MB，一次性 base64 塞进 JSON
 * 既看不到进度、断网就得从头再来。这里把文件切成固定大小的片，逐片 PUT：
 *   - 每片独立成功，断了只补没到的那几片（GET /status 拿到已收列表）；
 *   - 前端拿每片的 XHR upload.onprogress 就能算出整体百分比；
 *   - 拼装完成后仍然走 /api/workspace/files 那一条保存链路（配额、审计、对象存储、
 *     附件安全检查全都在那边），这里只负责"把片收齐并拼成一个 buffer"。
 *
 * 拼装用 app.inject 调内部路由，而不是复制一份保存逻辑：那份逻辑里有配额、版本、
 * 附件安全检查、S3 镜像回滚，任何一处复制出来都会和主链路慢慢跑偏。
 */

const MAX_UPLOAD_BYTES = 80 * 1024 * 1024
const CHUNK_SIZE = 2 * 1024 * 1024
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000
const ID_RE = /^[a-z0-9-]{8,64}$/

interface UploadMeta {
  id: string
  relPath: string
  mime: string
  size: number
  chunkSize: number
  totalChunks: number
  createdAt: number
  userId: string
}

function uploadRoot(): string {
  const explicit = (process.env.EAB_MOBILE_UPLOAD_DIR || '').trim()
  return explicit ? path.resolve(explicit) : path.join(defaultHomeDir(), 'mobile-upload')
}

function uploadDir(id: string): string {
  if (!ID_RE.test(id)) throw new EabError(EC.VALIDATION, '上传标识不合法')
  return path.join(uploadRoot(), id)
}

/** 24 小时没动过的半截上传直接清掉，避免磁盘被"传了一半就再没回来"的文件占满 */
function sweepStaleUploads(): void {
  const root = uploadRoot()
  if (!existsSync(root)) return
  const cutoff = Date.now() - UPLOAD_TTL_MS
  for (const name of readdirSync(root)) {
    if (!ID_RE.test(name)) continue
    const dir = path.join(root, name)
    try {
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true })
    } catch {
      // 正好被其它请求删掉了，忽略
    }
  }
}

function readMeta(id: string): UploadMeta {
  const dir = uploadDir(id)
  const metaPath = path.join(dir, 'meta.json')
  if (!existsSync(metaPath)) throw new EabError(EC.NOT_FOUND, '这次上传已过期，请重新选择文件')
  return JSON.parse(readFileSync(metaPath, 'utf8')) as UploadMeta
}

function receivedIndexes(id: string): number[] {
  const dir = uploadDir(id)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((name) => /^chunk-(\d+)\.bin$/.exec(name))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => Number(match[1]))
    .sort((a, b) => a - b)
}

function relPathOf(value: unknown): string {
  const raw = String(value || '').trim().replace(/\\/g, '/')
  if (!raw) throw new EabError(EC.VALIDATION, '文件名不能为空')
  if (raw.startsWith('/') || raw.includes('..')) throw new EabError(EC.VALIDATION, '路径不合法')
  return raw
}

/** 透传原始请求的鉴权头：inject 出去的那次调用和用户这次是同一个身份 */
function forwardHeaders(req: FastifyRequest): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const key of ['cookie', 'authorization', 'x-eab-client', 'x-eab-device', 'user-agent']) {
    const value = req.headers[key]
    if (typeof value === 'string' && value) headers[key] = value
  }
  return headers
}

export function registerMobileUploadRoutes(app: FastifyInstance, _deps: ServerDeps): void {
  // 分片是原始二进制；只给这个类型挂解析器，不影响其它 JSON 路由
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body)
  })

  /** 开一次上传：只登记元信息，不碰工作区 */
  app.post<{ Body: { path?: string; size?: number; mime?: string } }>(
    '/api/mobile/upload/init',
    async (req) => {
      sweepStaleUploads()
      const body = req.body ?? {}
      const relPath = relPathOf(body.path)
      const size = Number(body.size) || 0
      if (size <= 0) throw new EabError(EC.VALIDATION, '文件是空的')
      if (size > MAX_UPLOAD_BYTES) {
        throw new EabError(EC.VALIDATION, `单个文件不能超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`)
      }
      const id = randomUUID().replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 32)
      const totalChunks = Math.max(1, Math.ceil(size / CHUNK_SIZE))
      const meta: UploadMeta = {
        id,
        relPath,
        mime: String(body.mime || 'application/octet-stream'),
        size,
        chunkSize: CHUNK_SIZE,
        totalChunks,
        createdAt: Date.now(),
        userId: '',
      }
      const dir = uploadDir(id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta))
      return ok({
        uploadId: id,
        chunkSize: CHUNK_SIZE,
        totalChunks,
        received: [] as number[],
      })
    },
  )

  /** 续传入口：连着上次的 uploadId 问"还差哪几片" */
  app.get<{ Querystring: { uploadId?: string } }>('/api/mobile/upload/status', async (req) => {
    const id = String((req.query || {}).uploadId || '')
    const meta = readMeta(id)
    const received = receivedIndexes(id)
    // 带上 relPath / size / mime：客户端换进程后要拿它核对"是不是同一个文件"
    return ok({
      uploadId: meta.id,
      relPath: meta.relPath,
      mime: meta.mime,
      size: meta.size,
      chunkSize: meta.chunkSize,
      totalChunks: meta.totalChunks,
      received,
    })
  })

  /** 收一片。index 从 0 开始，body 是这一片的原始字节 */
  app.put<{ Querystring: { uploadId?: string; index?: string }; Body: Buffer }>(
    '/api/mobile/upload/chunk',
    { bodyLimit: CHUNK_SIZE + 1024 * 1024 },
    async (req) => {
      const query = req.query || {}
      const id = String(query.uploadId || '')
      const meta = readMeta(id)
      const index = Number(query.index)
      if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
        throw new EabError(EC.VALIDATION, '分片序号超出范围')
      }
      const chunk = req.body
      if (!Buffer.isBuffer(chunk) || chunk.length === 0) {
        throw new EabError(EC.VALIDATION, '分片内容为空')
      }
      const lastIndex = meta.totalChunks - 1
      const expectMax = index === lastIndex ? meta.chunkSize + 1024 : meta.chunkSize
      if (chunk.length > expectMax) throw new EabError(EC.VALIDATION, '分片超过约定大小')

      const dir = uploadDir(id)
      writeFileSync(path.join(dir, `chunk-${index}.bin`), chunk)
      const received = receivedIndexes(id)
      return ok({
        uploadId: id,
        index,
        received: received.length,
        totalChunks: meta.totalChunks,
        bytes: chunk.length,
      })
    },
  )

  /** 拼装并交给 /api/workspace/files：配额、审计、对象存储都在那条主链路上 */
  app.post<{ Body: { uploadId?: string } }>('/api/mobile/upload/complete', async (req) => {
    const id = String((req.body || {}).uploadId || '')
    const meta = readMeta(id)
    const received = new Set(receivedIndexes(id))
    const missing: number[] = []
    for (let index = 0; index < meta.totalChunks; index += 1) {
      if (!received.has(index)) missing.push(index)
    }
    if (missing.length) {
      return ok({ ok: false, missing, received: [...received] })
    }

    const dir = uploadDir(id)
    const parts: Buffer[] = []
    let total = 0
    for (let index = 0; index < meta.totalChunks; index += 1) {
      const part = readFileSync(path.join(dir, `chunk-${index}.bin`))
      total += part.length
      parts.push(part)
    }
    if (total !== meta.size) {
      throw new EabError(EC.VALIDATION, `上传内容不完整：收到 ${total} 字节，应为 ${meta.size} 字节`)
    }
    const buffer = Buffer.concat(parts, total)

    const injected = await app.inject({
      method: 'POST',
      url: '/api/workspace/files',
      headers: { ...forwardHeaders(req), 'content-type': 'application/json' },
      payload: JSON.stringify({
        path: meta.relPath,
        contentBase64: buffer.toString('base64'),
        mime: meta.mime,
      }),
    })

    let payload: { ok?: boolean; data?: unknown; error?: unknown } = {}
    try {
      payload = JSON.parse(injected.body || '{}')
    } catch {
      throw new EabError(EC.UPSTREAM, '保存文件时服务返回了无法解析的结果')
    }
    // 失败时保留分片，用户可以直接重试"完成"，不用重传
    if (injected.statusCode >= 400 || payload.ok === false) {
      return { ...payload, status: injected.statusCode }
    }
    rmSync(dir, { recursive: true, force: true })
    return ok({ ...(payload.data as Record<string, unknown> | undefined), bytes: total })
  })

  /** 放弃这次上传 */
  app.post<{ Body: { uploadId?: string } }>('/api/mobile/upload/abort', async (req) => {
    const id = String((req.body || {}).uploadId || '')
    try {
      rmSync(uploadDir(id), { recursive: true, force: true })
    } catch {
      // 已经没了也算成功
    }
    return ok({ aborted: true })
  })
}
