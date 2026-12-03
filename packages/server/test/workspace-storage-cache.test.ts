import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStoragePool, type StoragePool } from '../src/backends/storage-pool.js'
import {
  WorkspaceStorageCache,
  workspaceObjectKey,
  workspaceRelativePathOfKey,
} from '../src/backends/workspace-storage-cache.js'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `eab-${prefix}-`))
  dirs.push(dir)
  return dir
}

function cacheAt(root: string, remoteRoot: string): WorkspaceStorageCache {
  return new WorkspaceStorageCache({
    pool: new LocalStoragePool({ root: remoteRoot }),
    root,
    enabled: true,
  })
}

/** 本地池加一个假的 presign，用来验证缓存层的发布/签名顺序。 */
function presigningPool(root: string): StoragePool {
  const base = new LocalStoragePool({ root })
  return Object.assign(base, {
    supportsPresign: true,
    presign: async (key: string) => ({
      url: `https://signed.example.com/${key}?sig=test`,
      method: 'GET' as const,
      expiresAt: Date.now() + 60_000,
    }),
  }) as unknown as StoragePool
}

describe('workspace object key', () => {
  it('maps workspace relative paths to the workspace prefix', () => {
    expect(workspaceObjectKey('acme/user-u1/a b/报告.txt')).toBe('workspace/acme/user-u1/a b/报告.txt')
    expect(workspaceRelativePathOfKey('workspace/acme/user-u1/报告.txt')).toBe('acme/user-u1/报告.txt')
    expect(workspaceRelativePathOfKey('chat-attachments/acme/u/1')).toBeNull()
  })

  it('rejects paths outside the workspace root', async () => {
    const root = await tempDir('root')
    const remote = await tempDir('remote')
    const cache = cacheAt(root, remote)
    expect(() => cache.keyOfPath(join(root, '..', 'escape.txt'))).toThrow(/逃出根目录/)
    expect(() => cache.pathOfKey('workspace/../escape.txt')).toThrow()
  })
})

describe('workspace storage cache', () => {
  it('pushes a local file and pulls it into another node', async () => {
    const remote = await tempDir('remote')
    const nodeA = await tempDir('node-a')
    const nodeB = await tempDir('node-b')
    const rel = 'acme/user-u1/报告.txt'
    await mkdir(join(nodeA, 'acme', 'user-u1'), { recursive: true })
    await writeFile(join(nodeA, rel), '第一版', 'utf8')

    const cacheA = cacheAt(nodeA, remote)
    await cacheA.pushPath(join(nodeA, rel))
    await cacheA.flush()

    const info = await cacheA.pool.stat(workspaceObjectKey(rel))
    expect(info?.size).toBe(9)

    const cacheB = cacheAt(nodeB, remote)
    expect(await cacheB.ensurePath(join(nodeB, rel))).toBe('remote')
    expect(await readFile(join(nodeB, rel), 'utf8')).toBe('第一版')
  })

  it('syncs missing remote objects into the local cache', async () => {
    const remote = await tempDir('remote')
    const nodeA = await tempDir('node-a')
    const nodeB = await tempDir('node-b')
    const rel = 'acme/user-u1/同步.txt'
    await mkdir(join(nodeA, 'acme', 'user-u1'), { recursive: true })
    await writeFile(join(nodeA, rel), '来自 A', 'utf8')
    const cacheA = cacheAt(nodeA, remote)
    await cacheA.pushPath(join(nodeA, rel))

    const cacheB = cacheAt(nodeB, remote)
    const stats = await cacheB.syncOnce()
    expect(stats.pulled).toBe(1)
    expect(await readFile(join(nodeB, rel), 'utf8')).toBe('来自 A')
  })

  it('moves and deletes whole folder prefixes', async () => {
    const remote = await tempDir('remote')
    const node = await tempDir('node')
    await mkdir(join(node, 'acme', 'user-u1', '旧目录'), { recursive: true })
    await writeFile(join(node, 'acme', 'user-u1', '旧目录', 'a.txt'), 'a', 'utf8')
    const cache = cacheAt(node, remote)
    await cache.pushPath(join(node, 'acme', 'user-u1', '旧目录', 'a.txt'))

    await cache.movePrefixPath(
      join(node, 'acme', 'user-u1', '旧目录'),
      join(node, 'acme', 'user-u1', '新目录'),
    )
    expect(await cache.pool.stat('workspace/acme/user-u1/旧目录/a.txt')).toBeNull()
    expect(await cache.pool.stat('workspace/acme/user-u1/新目录/a.txt')).not.toBeNull()

    expect(await cache.deletePrefixPath(join(node, 'acme', 'user-u1', '新目录'))).toBe(1)
    expect(await cache.pool.stat('workspace/acme/user-u1/新目录/a.txt')).toBeNull()
  })

  it('presignPath 先发布本地文件，再生成外部直读地址', async () => {
    const remote = await tempDir('remote')
    const node = await tempDir('node')
    const rel = 'acme/user-u1/合同.docx'
    await mkdir(join(node, 'acme', 'user-u1'), { recursive: true })
    await writeFile(join(node, rel), 'docx-body', 'utf8')
    const pool = presigningPool(remote)
    const cache = new WorkspaceStorageCache({ pool, root: node, enabled: true })

    const signed = await cache.presignPath(join(node, rel), { expiresInSec: 900 })
    expect(signed?.url).toContain('signed.example.com/workspace/acme/user-u1/合同.docx')
    expect((await pool.stat(workspaceObjectKey(rel)))?.size).toBe(9)

    await rm(join(node, rel))
    const remoteOnly = await cache.presignPath(join(node, rel), { expiresInSec: 900 })
    expect(remoteOnly?.url).toContain('signed.example.com/workspace/acme/user-u1/合同.docx')
  })

  it('migrates local workspace and verifies sha256', async () => {
    const remote = await tempDir('remote')
    const node = await tempDir('node')
    await mkdir(join(node, 'acme', 'user-u1', 'sub'), { recursive: true })
    await writeFile(join(node, 'acme', 'user-u1', 'a.txt'), 'a', 'utf8')
    await writeFile(join(node, 'acme', 'user-u1', 'sub', 'b.txt'), 'bb', 'utf8')
    const cache = cacheAt(node, remote)

    const stats = await cache.migrateFromLocal({ verify: true })
    expect(stats.scanned).toBe(2)
    expect(stats.uploaded).toBe(2)
    expect(stats.verified).toBe(2)
    expect(stats.mismatch).toBe(0)
    expect(await cache.pool.stat('workspace/acme/user-u1/sub/b.txt')).not.toBeNull()
  })
})
