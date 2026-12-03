import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '@eab/storage'
import { LocalStoragePool } from '../src/backends/storage-pool.js'
import {
  reconcileWorkspaceStorage,
  repairWorkspaceQuotaLedger,
} from '../src/backends/workspace-storage-reconcile.js'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `eab-reconcile-${prefix}-`))
  dirs.push(dir)
  return dir
}

function insertCompany(db: ReturnType<typeof openDatabase>, id: string, now: number): void {
  db.prepare('INSERT INTO companies (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    id,
    id,
    now,
  )
}

describe('workspace storage reconcile', () => {
  it('reports quota drift, missing/mismatched objects, soft-deleted, orphans and duplicates', async () => {
    const root = await tempDir('root')
    const remote = await tempDir('remote')
    const db = openDatabase({ path: ':memory:' })
    migrate(db)
    const now = Date.now()
    insertCompany(db, 'c1', now)

    const scopeRoot = join(root, 'c1', 'user-u1')
    await mkdir(scopeRoot, { recursive: true })
    const pool = new LocalStoragePool({ root: remote })

    const activeKey = 'c1/user-u1/报告.txt'
    const versionKey = 'c1/user-u1/_versions/f1/报告-1.txt'
    const recycledKey = 'c1/user-u1/_recycle/f4-旧文件.txt'
    const orphanKey = 'c1/user-u1/orphan.bin'
    const duplicateA = 'c1/user-u1/dup-a.bin'
    const duplicateB = 'c1/user-u1/dup-b.bin'
    const write = (key: string, body: string) => pool.put(key, Buffer.from(body), { contentType: 'text/plain' })

    await write(activeKey, '12345')
    await write(versionKey, '12345')
    await write(recycledKey, '1234')
    await write(orphanKey, 'orphan-data')
    await write(duplicateA, 'aaa')
    await write(duplicateB, 'aaa')
    const stamp = now / 1000
    await utimes(join(remote, 'c1', 'user-u1', 'dup-a.bin'), stamp, stamp)
    await utimes(join(remote, 'c1', 'user-u1', 'dup-b.bin'), stamp, stamp)

    db.prepare(
      `INSERT INTO workspace_files (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, created_at, updated_at, deleted_at, recycled_path, storage_path)
       VALUES (?, 'c1', 'user', 'u1', 'u1', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'f1',
      '报告.txt',
      '报告.txt',
      5,
      now,
      now,
      null,
      null,
      join(scopeRoot, '报告.txt'),
    )
    db.prepare(
      `INSERT INTO workspace_files (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, created_at, updated_at)
       VALUES (?, 'c1', 'user', 'u1', 'u1', ?, ?, ?, ?, ?)`,
    ).run('f2', '缺失.txt', '缺失.txt', 10, now, now)
    db.prepare(
      `INSERT INTO workspace_files (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, created_at, updated_at)
       VALUES (?, 'c1', 'user', 'u1', 'u1', ?, ?, ?, ?, ?)`,
    ).run('f3', '大小不符.txt', '大小不符.txt', 3, now, now)
    db.prepare(
      `INSERT INTO workspace_files (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, created_at, updated_at, deleted_at, recycled_path)
       VALUES (?, 'c1', 'user', 'u1', 'u1', ?, ?, ?, ?, ?, ?, ?)`,
    ).run('f4', '旧文件.txt', '旧文件.txt', 4, now, now, now, join(scopeRoot, '_recycle', 'f4-旧文件.txt'))
    await write('c1/user-u1/大小不符.txt', '123456')
    db.prepare(
      `INSERT INTO workspace_file_versions (id, company_id, file_id, version, size, storage_path, source, created_by, created_at)
       VALUES (?, 'c1', 'f1', 1, 5, ?, 'workspace.save', 'u1', ?)`,
    ).run('v1', join(scopeRoot, '_versions', 'f1', '报告-1.txt'), now)

    db.prepare(
      `INSERT INTO storage_quotas (company_id, scope_type, scope_id, limit_bytes, used_bytes, updated_at)
       VALUES ('c1', 'company', 'c1', 100, 50, ?)`,
    ).run(now)
    db.prepare(
      `INSERT INTO storage_quotas (company_id, scope_type, scope_id, limit_bytes, used_bytes, updated_at)
       VALUES ('c1', 'user', 'u1', 50, 100, ?)`,
    ).run(now)

    const report = await reconcileWorkspaceStorage({
      db,
      pool,
      root,
      companyId: 'c1',
      sampleLimit: 10,
    })
    expect(report.activeFiles).toBe(3)
    expect(report.deletedFiles).toBe(1)
    expect(report.dbActiveBytes).toBe(18)
    expect(report.activeObjectBytes).toBe(11)
    expect(report.missingObjects).toBe(1)
    expect(report.sizeMismatches).toBe(1)
    expect(report.softDeletedObjects).toBe(1)
    expect(report.softDeletedBytes).toBe(4)
    expect(report.orphanObjects).toBeGreaterThanOrEqual(3)
    expect(report.duplicateGroups).toBeGreaterThanOrEqual(1)
    expect(report.quotas.find((line) => line.scopeId === 'u1')?.ledgerDriftBytes).toBe(82)
    const companyLine = report.quotas.find((line) => line.scopeType === 'company')
    // 公司配额是全部活跃文件的汇总，不能只统计 company scope 自身。
    expect(companyLine?.dbUsedBytes).toBe(18)
    expect(companyLine?.ledgerDriftBytes).toBe(32)
    expect(report.company.objectBytes).toBeGreaterThan(report.activeObjectBytes)

    const repair = repairWorkspaceQuotaLedger(db, report)
    expect(repair.updated).toHaveLength(2)
    const user = db
      .prepare("SELECT used_bytes FROM storage_quotas WHERE scope_type = 'user' AND scope_id = 'u1'")
      .get() as { used_bytes: number }
    expect(user.used_bytes).toBe(18)

    db.close()
  })
})
