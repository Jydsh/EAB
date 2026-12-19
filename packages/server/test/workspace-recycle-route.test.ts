import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, migrate } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { RequestActor } from '../src/auth/session.js'
import {
  deleteUserWorkspaceFile,
  listUserWorkspaceRecycle,
  purgeUserWorkspaceRecycle,
  restoreUserWorkspaceFile,
  userScopeDir,
} from '../src/routes/workspace.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function testDeps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-workspace-recycle-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  // 外键默认是关的，这里按生产环境打开：`workspace_files` 上挂着共享、版本、
  // GUI 兜底、Office 刷新水位四个 NO ACTION 外键，关掉就测不出删主行时的约束冲突。
  db.exec('PRAGMA foreign_keys = ON')
  db.prepare(`INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'test', 'active', ?)`).run(Date.now())
  const config = { dbPath: join(dir, 'eab.db'), dataDir: dir } as ServerConfig
  const deps: ServerDeps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' }
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u_test',
      status: 'active',
      deptId: 'd_test',
      deptPath: '/d_test',
      deptChain: [],
      roles: [],
      scopes: new Set([SC.WORKSPACE_READ, SC.WORKSPACE_WRITE]),
    },
    person: {
      id: 'u_test',
      name: '测试员工',
      title: null,
      deptId: 'd_test',
      deptPath: '/d_test',
      deptName: '测试部门',
      companyId: 'c1',
      companyName: '测试公司',
    },
  } as unknown as RequestActor
  return { dir, db, deps, actor }
}

let fileSeq = 0

function insertFile(deps: ServerDeps, actor: RequestActor, relPath: string, content: string): string {
  const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
  const target = join(root, relPath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
  const id = `f_${relPath.replace(/[^a-zA-Z0-9]/g, '_')}_${++fileSeq}`
  const now = Date.now()
  deps.db
    .prepare(
      `INSERT INTO workspace_files
         (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, mime, storage_path, created_at, updated_at)
       VALUES (?, ?, 'user', ?, ?, ?, ?, ?, 'text/markdown', ?, ?, ?)`,
    )
    .run(
      id,
      actor.subject.companyId,
      actor.subject.userId,
      actor.subject.userId,
      relPath,
      relPath.split('/').pop() || relPath,
      Buffer.byteLength(content),
      target,
      now,
      now,
    )
  return id
}

function usedBytes(deps: ServerDeps, actor: RequestActor): number {
  const row = deps.db
    .prepare(`SELECT used_bytes FROM storage_quotas WHERE company_id = ? AND scope_type = 'user' AND scope_id = ?`)
    .get(actor.subject.companyId, actor.subject.userId) as { used_bytes: number } | undefined
  return row?.used_bytes ?? 0
}

describe('个人云空间回收区', () => {
  it('删除后进回收区，还原回原路径并回补容量', () => {
    const { deps, actor } = testDeps()
    const id = insertFile(deps, actor, 'projects/云上验收/说明.md', '回收说明')
    const size = Buffer.byteLength('回收说明')
    // 先落一条配额行，删除时才有地方扣。
    deps.db
      .prepare(`INSERT INTO storage_quotas (company_id, scope_type, scope_id, limit_bytes, used_bytes, updated_at) VALUES (?, 'user', ?, ?, ?, ?)`)
      .run(actor.subject.companyId, actor.subject.userId, 1_000_000, size, Date.now())

    deleteUserWorkspaceFile(deps, actor, id)
    expect(existsSync(join(userScopeDir(deps, actor.subject.companyId, actor.subject.userId), 'projects/云上验收/说明.md'))).toBe(false)
    expect(usedBytes(deps, actor)).toBe(0)

    const items = listUserWorkspaceRecycle(deps, actor)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ name: '说明.md', relPath: 'projects/云上验收/说明.md', projectPath: '云上验收' })

    const restored = restoreUserWorkspaceFile(deps, actor, id)
    expect(restored.relPath).toBe('projects/云上验收/说明.md')
    expect(existsSync(join(userScopeDir(deps, actor.subject.companyId, actor.subject.userId), 'projects/云上验收/说明.md'))).toBe(true)
    expect(listUserWorkspaceRecycle(deps, actor)).toHaveLength(0)
    expect(usedBytes(deps, actor)).toBeGreaterThan(0)
  })

  it('原路径已被占用时，还原成「手记（还原）.md」', () => {
    const { deps, actor } = testDeps()
    const id = insertFile(deps, actor, '手记.md', '第一版')
    deleteUserWorkspaceFile(deps, actor, id)
    // 删完又写了一个同名文件，占用原路径。
    insertFile(deps, actor, '手记.md', '第二版')

    const restored = restoreUserWorkspaceFile(deps, actor, id)
    expect(restored.relPath).toBe('手记（还原）.md')
    const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
    expect(existsSync(join(root, '手记.md'))).toBe(true)
    expect(existsSync(join(root, '手记（还原）.md'))).toBe(true)
  })

  it('清空回收区删掉物理文件和元数据，配额不再回补', () => {
    const { deps, actor } = testDeps()
    const a = insertFile(deps, actor, 'projects/验收/a.md', 'aaaaaaaa')
    const b = insertFile(deps, actor, 'projects/验收/b.md', 'bbbb')
    deleteUserWorkspaceFile(deps, actor, a)
    deleteUserWorkspaceFile(deps, actor, b)
    const beforePurge = usedBytes(deps, actor)

    const purged = purgeUserWorkspaceRecycle(deps, actor)
    expect(purged).toMatchObject({ files: 2, bytes: 12 })
    expect(listUserWorkspaceRecycle(deps, actor)).toHaveLength(0)
    const left = deps.db
      .prepare('SELECT COUNT(*) AS n FROM workspace_files WHERE deleted_at IS NOT NULL AND owner_user_id = ?')
      .get(actor.subject.userId) as { n: number }
    expect(left.n).toBe(0)
    expect(usedBytes(deps, actor)).toBe(beforePurge)
    // 二次清空是幂等的空操作。
    expect(purgeUserWorkspaceRecycle(deps, actor)).toMatchObject({ files: 0, bytes: 0 })
  })

  it('清空回收区会连历史版本、共享、GUI 兜底、Office 刷新水位一起删掉', () => {
    const { deps, actor } = testDeps()
    const id = insertFile(deps, actor, 'projects/验收/带依赖.md', 'dependent')
    const now = Date.now()
    const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
    const versionPath = join(root, '_versions', 'x', 'v1.txt')
    mkdirSync(dirname(versionPath), { recursive: true })
    writeFileSync(versionPath, 'v1')
    deps.db
      .prepare(
        `INSERT INTO workspace_file_versions
           (id, company_id, file_id, version, size, storage_path, source, created_by, created_at)
         VALUES ('ver_t1', ?, ?, ?, 2, ?, 'workspace.edit', ?, ?)`,
      )
      .run(actor.subject.companyId, id, now, versionPath, actor.subject.userId, now)
    deps.db
      .prepare(
        `INSERT INTO workspace_shares (id, company_id, file_id, scope_type, scope_id, created_by, created_at)
         VALUES ('shr_t1', ?, ?, 'company', ?, ?, ?)`,
      )
      .run(actor.subject.companyId, id, actor.subject.companyId, actor.subject.userId, now)
    deps.db
      .prepare(
        `INSERT INTO workspace_gui_fallbacks
           (id, company_id, file_id, user_id, gui_action, gui_label, mode, params_json, steps_json, status, attempts, created_at, expires_at)
         VALUES ('gui_t1', ?, ?, ?, 'print', '打印', 'view', '{}', '["打开打印"]', 'prepared', 0, ?, ?)`,
      )
      .run(actor.subject.companyId, id, actor.subject.userId, now, now + 60_000)
    deps.db
      .prepare(
        `INSERT INTO workspace_office_refresh_guards (company_id, file_id, cutoff, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(actor.subject.companyId, id, now, now)

    deleteUserWorkspaceFile(deps, actor, id)
    const purged = purgeUserWorkspaceRecycle(deps, actor)
    expect(purged).toMatchObject({ files: 1, bytes: Buffer.byteLength('dependent') })
    for (const [table, column] of [
      ['workspace_file_versions', 'file_id'],
      ['workspace_shares', 'file_id'],
      ['workspace_gui_fallbacks', 'file_id'],
      ['workspace_office_refresh_guards', 'file_id'],
    ]) {
      const left = deps.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(id) as { n: number }
      expect(left.n, `${table} 应被清掉`).toBe(0)
    }
    expect(existsSync(versionPath)).toBe(false)
  })

  it('别人的文件既看不到也还原不了', () => {
    const { deps, actor } = testDeps()
    const id = insertFile(deps, actor, '项目/自己的.md', 'x')
    deleteUserWorkspaceFile(deps, actor, id)

    const otherActor = {
      ...actor,
      subject: { ...actor.subject, userId: 'u_other' },
      person: { ...actor.person, id: 'u_other' },
    } as unknown as RequestActor
    expect(listUserWorkspaceRecycle(deps, otherActor)).toHaveLength(0)
    expect(() => restoreUserWorkspaceFile(deps, otherActor, id)).toThrow(/只能还原自己的文件/)

    const ownItems = listUserWorkspaceRecycle(deps, actor)
    expect(ownItems).toHaveLength(1)
    expect(purgeUserWorkspaceRecycle(deps, otherActor)).toMatchObject({ files: 0 })
  })
})
