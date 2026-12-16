import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createLogArchiveUploader } from '../src/log/log-archive.js'
import type { ServerConfig } from '../src/config.js'

const dirs: string[] = []
const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('createLogArchiveUploader', () => {
  it('把归档写到独立日志桶的 archive 键', async () => {
    const captured: Array<{ url: string; body: string; contentType: string; sse: string }> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += String(chunk) })
      req.on('end', () => {
        captured.push({
          url: req.url ?? '',
          body,
          contentType: String(req.headers['content-type'] ?? ''),
          sse: String(req.headers['x-amz-server-side-encryption'] ?? ''),
        })
        res.statusCode = 200
        res.setHeader('etag', '"etag-1"')
        res.end()
      })
    })
    servers.push(server)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const port = (server.address() as { port: number }).port

    const dir = mkdtempSync(join(tmpdir(), 'eab-log-archive-'))
    dirs.push(dir)
    const file = join(dir, 'eab-2026-12-02.jsonl')
    writeFileSync(file, '{"msg":"archive"}\n')

    const config = {
      objectStorage: {
        driver: 's3',
        endpoint: `http://127.0.0.1:${port}`,
        bucket: 'workspace',
        region: 'us-east-1',
        accessKey: 'ak',
        secretKey: 'sk',
        prefix: 'workspace',
        forcePathStyle: true,
        required: true,
      },
      logS3Bucket: 'eab-logs',
      logS3Prefix: 'prod',
      logS3Sse: 'AES256',
    } as unknown as ServerConfig
    const uploader = createLogArchiveUploader(config)
    expect(uploader).toBeTruthy()
    await uploader!(file, '2026-12-02/eab-2026-12-02.jsonl')

    expect(captured).toHaveLength(1)
    expect(captured[0]!.url).toContain('/eab-logs/prod/archive/2026-12-02/eab-2026-12-02.jsonl')
    expect(captured[0]!.body).toContain('"archive"')
    expect(captured[0]!.contentType).toContain('application/x-ndjson')
    expect(captured[0]!.sse).toBe('AES256')
  })
})
