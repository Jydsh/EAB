import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import type { ObjectStorageConfig } from '../src/config.js'
import { createS3StoragePool } from '../src/backends/s3-storage-pool.js'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

function etagOf(body: Buffer): string {
  return `"${createHash('sha1').update(body).digest('hex')}"`
}

interface ObjectRecord {
  body: Buffer
  contentType: string
  lastModified: number
  etag: string
}

async function mockS3(): Promise<{
  endpoint: string
  objects: Map<string, ObjectRecord>
  requests: Array<{ method: string; url: string; auth?: string }>
}> {
  const objects = new Map<string, ObjectRecord>()
  const uploads = new Map<string, Buffer[]>()
  const requests: Array<{ method: string; url: string; auth?: string }> = []
  const server = createServer(async (req, res) => {
    const url = new URL(String(req.url || ''), 'http://127.0.0.1')
    const key = decodeURIComponent(url.pathname.replace(/^\/eab-test\/?/, ''))
    requests.push({ method: String(req.method), url: req.url || '', auth: req.headers.authorization })
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks)

    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const uploadId = `upload-${uploads.size + 1}`
      uploads.set(uploadId, [])
      res.statusCode = 200
      res.setHeader('content-type', 'application/xml')
      res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
      return
    }
    if (req.method === 'PUT' && url.searchParams.has('uploadId')) {
      const uploadId = url.searchParams.get('uploadId')!
      const partNumber = Number(url.searchParams.get('partNumber'))
      const parts = uploads.get(uploadId)
      if (!parts) {
        res.statusCode = 404
        res.end('no upload')
        return
      }
      parts[partNumber - 1] = body
      const etag = etagOf(body)
      res.statusCode = 200
      res.setHeader('etag', etag)
      res.end()
      return
    }
    if (req.method === 'POST' && url.searchParams.has('uploadId')) {
      const uploadId = url.searchParams.get('uploadId')!
      const parts = uploads.get(uploadId) || []
      const combined = Buffer.concat(parts.filter(Boolean))
      const contentType = req.headers['content-type'] || 'application/octet-stream'
      objects.set(key, { body: combined, contentType: String(contentType), lastModified: Date.now(), etag: etagOf(combined) })
      uploads.delete(uploadId)
      res.statusCode = 200
      res.setHeader('content-type', 'application/xml')
      res.end(`<CompleteMultipartUploadResult><ETag>${etagOf(combined)}</ETag></CompleteMultipartUploadResult>`)
      return
    }
    if (req.method === 'DELETE') {
      const uploadId = url.searchParams.get('uploadId')
      if (uploadId) {
        uploads.delete(uploadId)
        res.statusCode = 204
        res.end()
        return
      }
      const existed = objects.delete(key)
      res.statusCode = existed ? 204 : 404
      res.end()
      return
    }
    if (req.method === 'PUT') {
      const copySource = req.headers['x-amz-copy-source']
      if (copySource) {
        const sourceKey = decodeURIComponent(String(copySource).replace(/^\/eab-test\/?/, ''))
        const source = objects.get(sourceKey)
        if (!source) {
          res.statusCode = 404
          res.end('<Error><Code>NoSuchKey</Code></Error>')
          return
        }
        objects.set(key, { ...source, lastModified: Date.now() })
        res.statusCode = 200
        res.end('<CopyObjectResult><ETag>' + source.etag + '</ETag></CopyObjectResult>')
        return
      }
      objects.set(key, {
        body,
        contentType: String(req.headers['content-type'] || 'application/octet-stream'),
        lastModified: Date.now(),
        etag: etagOf(body),
      })
      res.statusCode = 200
      res.setHeader('etag', etagOf(body))
      res.end()
      return
    }
    if (req.method === 'HEAD') {
      const object = objects.get(key)
      if (!object) {
        res.statusCode = 404
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('content-length', String(object.body.byteLength))
      res.setHeader('content-type', object.contentType)
      res.setHeader('last-modified', new Date(object.lastModified).toUTCString())
      res.setHeader('etag', object.etag)
      res.end()
      return
    }
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || ''
      const delimiter = url.searchParams.get('delimiter') || ''
      const maxKeys = Number(url.searchParams.get('max-keys') || 1000)
      const offset = Number(url.searchParams.get('continuation-token') || 0)
      const keys = [...objects.keys()].filter((item) => item.startsWith(prefix)).sort()
      const contents: string[] = []
      const common: string[] = []
      for (const item of keys.slice(offset, offset + maxKeys)) {
        const rest = item.slice(prefix.length)
        if (delimiter && rest.includes('/')) {
          common.push(prefix + rest.slice(0, rest.indexOf('/') + 1))
          continue
        }
        const object = objects.get(item)!
        contents.push(
          `<Contents><Key>${item}</Key><Size>${object.body.byteLength}</Size>` +
            `<LastModified>${new Date(object.lastModified).toISOString()}</LastModified>` +
            `<ETag>${object.etag}</ETag></Contents>`,
        )
      }
      const next = offset + maxKeys < keys.length ? String(offset + maxKeys) : ''
      res.statusCode = 200
      res.setHeader('content-type', 'application/xml')
      res.end(
        `<ListBucketResult><IsTruncated>${next ? 'true' : 'false'}</IsTruncated>` +
          (next ? `<NextContinuationToken>${next}</NextContinuationToken>` : '') +
          contents.join('') +
          common.map((item) => `<CommonPrefixes><Prefix>${item}</Prefix></CommonPrefixes>`).join('') +
          '</ListBucketResult>',
      )
      return
    }
    if (req.method === 'GET') {
      const object = objects.get(key)
      if (!object) {
        res.statusCode = 404
        res.end('not found')
        return
      }
      const range = String(req.headers.range || '')
      const match = /^bytes=(\d+)-(\d*)$/.exec(range)
      if (match) {
        const start = Number(match[1])
        const end = match[2] ? Number(match[2]) : object.body.byteLength - 1
        const slice = object.body.subarray(start, Math.min(end + 1, object.body.byteLength))
        res.statusCode = 206
        res.setHeader('content-range', `bytes ${start}-${start + slice.byteLength - 1}/${object.body.byteLength}`)
        res.setHeader('content-length', String(slice.byteLength))
        res.setHeader('content-type', object.contentType)
        res.end(slice)
        return
      }
      res.statusCode = 200
      res.setHeader('content-length', String(object.body.byteLength))
      res.setHeader('content-type', object.contentType)
      res.end(object.body)
      return
    }
    res.statusCode = 405
    res.end()
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { endpoint: `http://127.0.0.1:${port}`, objects, requests }
}

function config(endpoint: string, overrides: Partial<ObjectStorageConfig> = {}): ObjectStorageConfig {
  return {
    driver: 's3',
    endpoint,
    bucket: 'eab-test',
    region: 'us-east-1',
    accessKey: 'AKIDEXAMPLE',
    secretKey: 'secret-example',
    prefix: 'eab',
    forcePathStyle: true,
    required: false,
    ...overrides,
  }
}

describe('S3StoragePool 契约', () => {
  it('PUT / GET / HEAD / range / stream / copy / delete 走 Path-Style 与 SigV4', async () => {
    const s3 = await mockS3()
    const pool = createS3StoragePool(config(s3.endpoint))!
    const key = 'workspace/c1/u 1/a.txt'
    const put = await pool.put(key, Buffer.from('对象正文'), { contentType: 'text/plain' })
    expect(put.key).toBe('workspace/c1/u 1/a.txt')
    expect(s3.objects.get('eab/workspace/c1/u 1/a.txt')?.body.toString('utf8')).toBe('对象正文')
    expect(s3.requests[0]?.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//)

    const stat = await pool.stat(key)
    expect(stat).toMatchObject({ size: Buffer.byteLength('对象正文'), contentType: 'text/plain' })
    expect(stat?.etag).toBeTruthy()

    expect((await pool.get(key))?.body.toString('utf8')).toBe('对象正文')
    const range = await pool.get(key, { range: { start: 6, end: 11 } })
    expect(range?.body.toString('utf8')).toBe('正文')
    expect(range?.contentRange).toBe('bytes 6-11/12')

    const stream = await pool.getStream(key, { range: { start: 6 } })
    const chunks: Buffer[] = []
    await new Promise<void>((resolve, reject) => {
      stream!.stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream!.stream.on('end', resolve)
      stream!.stream.on('error', reject)
    })
    expect(Buffer.concat(chunks).toString('utf8')).toBe('正文')

    await pool.put(key, Readable.from(['流式', '写入']))
    expect((await pool.get(key))?.body.toString('utf8')).toBe('流式写入')

    await pool.copy(key, 'workspace/c1/u 1/copy.txt')
    expect((await pool.get('workspace/c1/u 1/copy.txt'))?.body.toString('utf8')).toBe('流式写入')
    expect(await pool.delete(key)).toBe(true)
    expect(await pool.get(key)).toBeNull()
    expect(await pool.stat(key)).toBeNull()
  })

  it('列表支持递归、非递归、前缀过滤和游标分页', async () => {
    const s3 = await mockS3()
    const pool = createS3StoragePool(config(s3.endpoint))!
    await pool.put('list/a.txt', Buffer.from('a'))
    await pool.put('list/b.txt', Buffer.from('bb'))
    await pool.put('list/nested/c.txt', Buffer.from('ccc'))
    await pool.put('list2/d.txt', Buffer.from('d'))

    const first = await pool.list('list', { limit: 2 })
    expect(first.entries).toHaveLength(2)
    expect(first.nextCursor).toBeTruthy()
    const second = await pool.list('list', { limit: 2, cursor: first.nextCursor })
    expect(second.entries.every((entry) => entry.key.startsWith('list/'))).toBe(true)
    expect(second.entries.some((entry) => entry.key === first.entries[0]?.key)).toBe(false)

    const direct = await pool.list('list', { recursive: false })
    expect(direct.entries.map((entry) => entry.key)).toEqual(['list/a.txt', 'list/b.txt'])
    const exact = await pool.list('list/a.txt', { recursive: false })
    expect(exact.entries.map((entry) => entry.key)).toEqual(['list/a.txt'])
  })

  it('presign 返回带签名的临时 URL，不额外发请求', async () => {
    const s3 = await mockS3()
    const pool = createS3StoragePool(config(s3.endpoint))!
    await pool.put('workspace/a.txt', Buffer.from('presigned'))
    const before = s3.requests.length
    const signed = await pool.presign('workspace/a.txt', { expiresInSec: 60 })
    expect(signed?.method).toBe('GET')
    expect(signed?.expiresAt).toBeGreaterThan(Date.now())
    const url = new URL(signed!.url)
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy()
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60')
    expect(s3.requests.length).toBe(before)

    const response = await fetch(signed!.url)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).toString('utf8')).toBe('presigned')
  })

  it('presign 可以按 publicEndpoint 生成外部地址，签名 host 与访问地址一致', async () => {
    const s3 = await mockS3()
    const publicEndpoint = s3.endpoint.replace('127.0.0.1', 'localhost')
    const pool = createS3StoragePool(config(s3.endpoint, { publicEndpoint }))!
    await pool.put('workspace/public.txt', Buffer.from('external'))
    const signed = await pool.presign('workspace/public.txt', { expiresInSec: 60 })
    const url = new URL(signed!.url)
    expect(url.origin).toBe(publicEndpoint)
    expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy()

    const response = await fetch(signed!.url)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer()).toString('utf8')).toBe('external')
  })

  it('大对象走 multipart 上传，对象内容保持一致', async () => {
    const s3 = await mockS3()
    const pool = createS3StoragePool(config(s3.endpoint))!
    const body = Buffer.alloc(9 * 1024 * 1024, 'x')
    const info = await pool.put('large.bin', body)
    expect(info.size).toBe(body.byteLength)
    expect((await pool.get('large.bin'))?.body.equals(body)).toBe(true)
    expect(s3.requests.some((request) => request.url.includes('uploads'))).toBe(true)
  })

  it('拒绝路径穿越和覆盖冲突，缺失对象有稳定结果', async () => {
    const s3 = await mockS3()
    const pool = createS3StoragePool(config(s3.endpoint))!
    await expect(pool.put('../escape.txt', Buffer.from('x'))).rejects.toThrow(/非法路径/)
    await expect(pool.copy('missing.txt', 'target.txt')).rejects.toThrow(/不存在/)
    await pool.put('conflict/a.txt', Buffer.from('first'))
    await expect(pool.put('conflict/a.txt', Buffer.from('second'), { overwrite: false })).rejects.toThrow(/已存在/)
    expect(await pool.delete('missing.txt')).toBe(false)
    expect((await pool.list('missing')).entries).toEqual([])
    expect(pool.status()).toMatchObject({ id: 'storage-pool', mode: 'external', state: 'ready' })
    expect(pool.supportsPresign).toBe(true)
    expect(createS3StoragePool(null)).toBeNull()
  })
})
