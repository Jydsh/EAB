/**
 * 改动台账的「改前 / 改后」指纹：写文件的两个真实入口都要把 sha256 带出来，
 * 否则台账只能记路径和大小，判断不了这次写入是不是真改了内容。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SC } from '@eab/domain'
import { executeTool } from '../src/routes/tools.js'
import { contentDigest, editProjectText, writeProjectText } from '../src/project/project-files.js'
import { createCloudProject } from '../src/project/local-project.js'

const sha256 = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

describe('台账指纹：sha256 口径', () => {
  it('文本与二进制都按字节算，和标准 sha256 一致', () => {
    expect(contentDigest('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(contentDigest(Buffer.from('abc', 'utf8'))).toBe(contentDigest('abc'))
  })
})

describe('台账指纹：写文件的入口都带出改前改后', () => {
  let db: Db
  let root: string
  let deps: any
  let actor: any
  let project: any

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'eab-change-hash-'))
    const workspacesDir = join(root, 'workspaces')
    mkdirSync(join(workspacesDir, 'c1', 'user-u1'), { recursive: true })
    db = openDatabase({ path: join(root, 'eab.sqlite') })
    migrate(db)
    db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'hash', 'active', 1)").run()
    db.prepare("INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES ('d1', 'c1', '测试部门', '/d1', 0, 0, 1)").run()
    db.prepare("INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES ('u1', 'c1', 'd1', '/d1', '测试员工', 'active', 1, 1)").run()
    deps = { db, config: { dbPath: join(root, 'eab.sqlite'), workspacesDir }, companyId: 'c1' }
    actor = {
      subject: {
        companyId: 'c1',
        userId: 'u1',
        status: 'active',
        deptId: 'd1',
        deptPath: '/d1',
        deptChain: [],
        roles: [],
        scopes: new Set(Object.values(SC)),
      },
      person: { id: 'u1', name: '测试员工', title: null, deptId: 'd1', deptPath: '/d1', deptName: '测试部门', companyId: 'c1', companyName: '测试公司' },
    }
    const { project: cloudProject } = createCloudProject(db, 'c1', 'u1', join(workspacesDir, 'c1', 'user-u1'), { name: '指纹验证' })
    project = cloudProject
  })

  afterEach(() => {
    try {
      db.close()
      rmSync(root, { recursive: true, force: true })
    } catch {
      // Windows 上 SQLite 句柄释放可能延迟，临时目录残留不影响测试结论。
    }
  })

  it('workspace.write：新建时没有改前指纹，覆盖时改前等于上一次改后', async () => {
    const first = await executeTool(
      deps,
      actor,
      'workspace.write',
      { path: '指纹/甲.md', text: '第一版\n' },
      { kind: 'cloud' },
      { sessionId: 's1', turnId: 't1' },
    ) as { beforeHash: string; afterHash: string; size: number }

    expect(first.beforeHash).toBe('')
    expect(first.afterHash).toBe(sha256('第一版\n'))
    expect(first.size).toBe(Buffer.byteLength('第一版\n', 'utf8'))

    const second = await executeTool(
      deps,
      actor,
      'workspace.write',
      { path: '指纹/甲.md', text: '第二版\n' },
      { kind: 'cloud' },
      { sessionId: 's1', turnId: 't1' },
    ) as { beforeHash: string; afterHash: string }

    expect(second.beforeHash).toBe(first.afterHash)
    expect(second.afterHash).toBe(sha256('第二版\n'))
  })

  it('workspace.edit：改前是原文指纹，改后是替换后的指纹', async () => {
    await executeTool(
      deps,
      actor,
      'workspace.write',
      { path: '指纹/乙.md', text: '甲 乙 丙\n' },
      { kind: 'cloud' },
      { sessionId: 's1', turnId: 't1' },
    )
    const edited = await executeTool(
      deps,
      actor,
      'workspace.edit',
      { path: '指纹/乙.md', edits: [{ find: '乙', replace: '丁' }] },
      { kind: 'cloud' },
      { sessionId: 's1', turnId: 't1' },
    ) as { beforeHash: string; afterHash: string; edited: boolean }

    expect(edited.edited).toBe(true)
    expect(edited.beforeHash).toBe(sha256('甲 乙 丙\n'))
    expect(edited.afterHash).toBe(sha256('甲 丁 丙\n'))
  })

  it('project.write / project.edit：本机目录项目同样带出指纹', async () => {
    const written = await writeProjectText(deps, project, 'c1', 'u1', '说明.md', '一\n')
    expect(written.created).toBe(true)
    expect(written.beforeHash).toBe('')
    expect(written.afterHash).toBe(sha256('一\n'))

    const overwritten = await writeProjectText(deps, project, 'c1', 'u1', '说明.md', '二\n')
    expect(overwritten.overwritten).toBe(true)
    expect(overwritten.beforeHash).toBe(written.afterHash)
    expect(overwritten.afterHash).toBe(sha256('二\n'))

    const edited = await editProjectText(deps, project, 'c1', 'u1', '说明.md', [{ find: '二', replace: '三' }])
    expect(edited.beforeHash).toBe(sha256('二\n'))
    expect(edited.afterHash).toBe(sha256('三\n'))
  })
})
