import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { LocalStoragePool, checksumOf } from '../src/backends/storage-pool.js'

let root = ''
let pool: LocalStoragePool

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'eab-storage-pool-'))
  pool = new LocalStoragePool({ root })
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('LocalStoragePool 契约', () => {
  it('put/get/stat 保持原有相对路径，并支持缓冲区和流式写入', async () => {
    const buffer = Buffer.from('hello 存储池')
    const put = await pool.put('workspace/c1/user-u1/a.txt', buffer, { contentType: 'text/plain' })
    expect(put).toMatchObject({ key: 'workspace/c1/user-u1/a.txt', size: buffer.byteLength, contentType: 'text/plain' })

    const got = await pool.get('workspace/c1/user-u1/a.txt')
    expect(got?.body.toString('utf8')).toBe('hello 存储池')
    expect(got?.contentLength).toBe(buffer.byteLength)

    const streamed = await pool.put('workspace/c1/user-u1/b.txt', Readable.from(['流式', '内容']))
    expect(streamed.size).toBe(Buffer.byteLength('流式内容'))
    expect((await pool.get('workspace/c1/user-u1/b.txt'))?.body.toString('utf8')).toBe('流式内容')
    expect(checksumOf(buffer)).toHaveLength(64)
  })

  it('支持范围读取、流式读取和复制', async () => {
    const source = Buffer.from('0123456789')
    await pool.put('versions/c1/a.txt', source)
    const range = await pool.get('versions/c1/a.txt', { range: { start: 2, end: 5 } })
    expect(range?.body.toString('utf8')).toBe('2345')
    expect(range?.contentRange).toBe('bytes 2-5/10')

    const stream = await pool.getStream('versions/c1/a.txt', { range: { start: 7 } })
    const chunks: Buffer[] = []
    await new Promise<void>((resolve, reject) => {
      stream!.stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream!.stream.on('end', resolve)
      stream!.stream.on('error', reject)
    })
    expect(Buffer.concat(chunks).toString('utf8')).toBe('789')

    const copied = await pool.copy('versions/c1/a.txt', 'versions/c1/copy.txt')
    expect(copied.size).toBe(10)
    expect((await pool.get('versions/c1/copy.txt'))?.body.toString('utf8')).toBe('0123456789')
  })

  it('列出前缀下的对象，分页游标可继续', async () => {
    await pool.put('list/a.txt', Buffer.from('a'))
    await pool.put('list/b.txt', Buffer.from('bb'))
    await pool.put('list/nested/c.txt', Buffer.from('ccc'))
    await pool.put('list2/d.txt', Buffer.from('d'))

    const page1 = await pool.list('list', { limit: 1 })
    expect(page1.entries).toHaveLength(1)
    expect(page1.entries[0]?.key.startsWith('list/')).toBe(true)
    expect(page1.nextCursor).toBeTruthy()

    const page2 = await pool.list('list', { limit: 2, cursor: page1.nextCursor })
    expect(page2.entries.length).toBeGreaterThan(0)
    expect(page2.entries.some((item) => item.key === page1.entries[0]?.key)).toBe(false)
    expect((await pool.list('list', { recursive: false })).entries.map((item) => item.key)).toEqual([
      'list/a.txt',
      'list/b.txt',
    ])
  })

  it('删除和缺失对象返回稳定结果', async () => {
    await pool.put('delete/a.txt', Buffer.from('x'))
    expect(await pool.delete('delete/a.txt')).toBe(true)
    expect(await pool.delete('delete/a.txt')).toBe(false)
    expect(await pool.get('delete/a.txt')).toBeNull()
    expect(await pool.stat('delete/a.txt')).toBeNull()
    expect((await pool.list('delete')).entries).toEqual([])
  })

  it('拒绝绝对路径、穿越键和覆盖冲突', async () => {
    await expect(pool.put('../escape.txt', Buffer.from('x'))).rejects.toThrow(/非法路径/)
    await expect(pool.put('C:\\escape.txt', Buffer.from('x'))).rejects.toThrow(/非法路径/)
    await pool.put('conflict/a.txt', Buffer.from('first'))
    await expect(pool.put('conflict/a.txt', Buffer.from('second'), { overwrite: false })).rejects.toThrow(/已存在/)
    expect((await pool.get('conflict/a.txt'))?.body.toString('utf8')).toBe('first')
  })

  it('本地 provider 不返回签名 URL，状态可用于控制台能力汇总', async () => {
    expect(await pool.presign('workspace/c1/user-u1/a.txt')).toBeNull()
    const status = pool.status()
    expect(status.id).toBe('storage-pool')
    expect(status.mode).toBe('builtin')
    expect(status.state).toBe('ready')
    expect(status.capabilities).toContain('stream')
  })

  it('写入先落临时文件再改名，不会在目标目录留下半文件', async () => {
    await pool.put('atomic/a.txt', Buffer.from('ok'))
    const files = readdirSync(join(root, 'atomic'))
    expect(files).toEqual(['a.txt'])
  })
})
