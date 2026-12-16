import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, withTransaction, type Db } from '@eab/storage'
import {
  countDeptBlockers,
  grantRole,
  grantRoles,
  insertDepartment,
  insertMember,
  rebaseDepartmentTree,
  revokeRole,
  revokeRolesForRole,
  revokeRolesForUser,
  softDeleteDepartment,
  softDeleteMember,
  updateDepartment,
  updateMemberDirectory,
} from '../src/org/org-repo.js'

const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) await item()
})

function makeDb(): Db {
  const dir = mkdtempSync(join(tmpdir(), 'eab-org-repo-'))
  const db = openDatabase({ path: join(dir, 'eab.sqlite') })
  migrate(db)
  cleanup.push(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const now = Date.now()
  db.prepare("INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'org-repo', 'active', ?)").run(now)
  db.prepare(
    "INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, created_at) VALUES ('d0', 'c1', NULL, '根部门', '/d0/', 0, 0, ?)",
  ).run(now)
  return db
}

function insertUser(db: Db, id: string, deptId: string, deptPath: string): void {
  const now = Date.now()
  db.prepare(
    'INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, 'c1', deptId, deptPath, `员工${id}`, 'active', now, now)
}

describe('insertDepartment', () => {
  it('在父部门下生成 path/depth/orderNo，同父级 orderNo 递增', () => {
    const db = makeDb()
    const first = insertDepartment(db, {
      id: 'dA',
      companyId: 'c1',
      parentId: 'd0',
      parentPath: '/d0/',
      parentDepth: 0,
      name: 'A部门',
      managerUserId: null,
      now: 1,
    })
    expect(first).toEqual({ path: '/d0/dA/', depth: 1, orderNo: 1 })

    const second = insertDepartment(db, {
      id: 'dB',
      companyId: 'c1',
      parentId: 'd0',
      parentPath: '/d0/',
      parentDepth: 0,
      name: 'B部门',
      managerUserId: 'u1',
      now: 2,
    })
    expect(second.orderNo).toBe(2)

    const row = db.prepare('SELECT path, depth, order_no, manager_user_id FROM departments WHERE id = ?').get('dB') as {
      path: string
      depth: number
      order_no: number
      manager_user_id: string | null
    }
    expect(row.path).toBe('/d0/dB/')
    expect(row.depth).toBe(1)
    expect(row.order_no).toBe(2)
    expect(row.manager_user_id).toBe('u1')
  })
})

describe('countDeptBlockers / softDeleteDepartment', () => {
  it('存在子部门与成员时分别计数，空部门为 0', () => {
    const db = makeDb()
    insertDepartment(db, {
      id: 'dA', companyId: 'c1', parentId: 'd0', parentPath: '/d0/', parentDepth: 0, name: 'A', managerUserId: null, now: 1,
    })
    insertDepartment(db, {
      id: 'dA1', companyId: 'c1', parentId: 'dA', parentPath: '/d0/dA/', parentDepth: 1, name: 'A1', managerUserId: null, now: 2,
    })
    insertUser(db, 'u1', 'dA', '/d0/dA/')

    expect(countDeptBlockers(db, 'dA')).toEqual({ children: 1, users: 1 })
    expect(countDeptBlockers(db, 'd0')).toEqual({ children: 1, users: 0 })
    expect(countDeptBlockers(db, 'dA1')).toEqual({ children: 0, users: 0 })
  })

  it('软删仅置 deleted_at，不改子部门与成员', () => {
    const db = makeDb()
    insertDepartment(db, {
      id: 'dA', companyId: 'c1', parentId: 'd0', parentPath: '/d0/', parentDepth: 0, name: 'A', managerUserId: null, now: 1,
    })
    softDeleteDepartment(db, 'dA', 99)
    const row = db.prepare('SELECT deleted_at FROM departments WHERE id = ?').get('dA') as { deleted_at: number | null }
    expect(row.deleted_at).toBe(99)
  })
})

describe('updateDepartment', () => {
  it('orderNo 为 null 时保留原值，传入数值则覆盖', () => {
    const db = makeDb()
    insertDepartment(db, {
      id: 'dA', companyId: 'c1', parentId: 'd0', parentPath: '/d0/', parentDepth: 0, name: '旧名', managerUserId: null, now: 1,
    })
    updateDepartment(db, {
      id: 'dA', name: '新名', parentId: 'd0', path: '/d0/dA/', depth: 1, orderNo: null, managerUserId: null,
    })
    let row = db.prepare('SELECT name, order_no FROM departments WHERE id = ?').get('dA') as { name: string; order_no: number }
    expect(row.name).toBe('新名')
    expect(row.order_no).toBe(1)

    updateDepartment(db, {
      id: 'dA', name: '新名', parentId: 'd0', path: '/d0/dA/', depth: 1, orderNo: 5, managerUserId: 'u9',
    })
    const row2 = db.prepare('SELECT order_no, manager_user_id FROM departments WHERE id = ?').get('dA') as {
      order_no: number
      manager_user_id: string | null
    }
    expect(row2.order_no).toBe(5)
    expect(row2.manager_user_id).toBe('u9')
  })
})

describe('rebaseDepartmentTree', () => {
  it('移动部门后后代部门 path 与成员 dept_path 前缀同步替换', () => {
    const db = makeDb()
    // A 及其子 A1，新父 B
    insertDepartment(db, {
      id: 'dA', companyId: 'c1', parentId: 'd0', parentPath: '/d0/', parentDepth: 0, name: 'A', managerUserId: null, now: 1,
    })
    insertDepartment(db, {
      id: 'dA1', companyId: 'c1', parentId: 'dA', parentPath: '/d0/dA/', parentDepth: 1, name: 'A1', managerUserId: null, now: 2,
    })
    insertDepartment(db, {
      id: 'dB', companyId: 'c1', parentId: 'd0', parentPath: '/d0/', parentDepth: 0, name: 'B', managerUserId: null, now: 3,
    })
    insertUser(db, 'u1', 'dA1', '/d0/dA/dA1/')
    insertUser(db, 'u2', 'dA', '/d0/dA/')

    updateDepartment(db, {
      id: 'dA', name: 'A', parentId: 'dB', path: '/d0/dB/dA/', depth: 2, orderNo: null, managerUserId: null,
    })
    rebaseDepartmentTree(db, {
      companyId: 'c1', deptId: 'dA', oldPath: '/d0/dA/', newPath: '/d0/dB/dA/',
    })

    const deptPath = (id: string) =>
      (db.prepare('SELECT path FROM departments WHERE id = ?').get(id) as { path: string }).path
    expect(deptPath('dA')).toBe('/d0/dB/dA/')
    expect(deptPath('dA1')).toBe('/d0/dB/dA/dA1/')

    const userPath = (id: string) =>
      (db.prepare('SELECT dept_path FROM users WHERE id = ?').get(id) as { dept_path: string }).dept_path
    expect(userPath('u1')).toBe('/d0/dB/dA/dA1/')
    expect(userPath('u2')).toBe('/d0/dB/dA/')
  })

  it('事务回滚时级联改动不持久化', () => {
    const db = makeDb()
    insertDepartment(db, {
      id: 'dA', companyId: 'c1', parentId: 'd0', parentPath: '/d0/', parentDepth: 0, name: 'A', managerUserId: null, now: 1,
    })
    insertDepartment(db, {
      id: 'dA1', companyId: 'c1', parentId: 'dA', parentPath: '/d0/dA/', parentDepth: 1, name: 'A1', managerUserId: null, now: 2,
    })
    insertUser(db, 'u1', 'dA1', '/d0/dA/dA1/')

    expect(() =>
      withTransaction(db, () => {
        updateDepartment(db, {
          id: 'dA', name: 'A', parentId: 'd0', path: '/x/dA/', depth: 1, orderNo: null, managerUserId: null,
        })
        rebaseDepartmentTree(db, { companyId: 'c1', deptId: 'dA', oldPath: '/d0/dA/', newPath: '/x/dA/' })
        throw new Error('boom')
      }),
    ).toThrow('boom')

    const deptPath = (id: string) =>
      (db.prepare('SELECT path FROM departments WHERE id = ?').get(id) as { path: string }).path
    const userPath = (id: string) =>
      (db.prepare('SELECT dept_path FROM users WHERE id = ?').get(id) as { dept_path: string }).dept_path
    expect(deptPath('dA')).toBe('/d0/dA/')
    expect(deptPath('dA1')).toBe('/d0/dA/dA1/')
    expect(userPath('u1')).toBe('/d0/dA/dA1/')
  })
})

describe('insertMember', () => {
  it('落目录字段与密码哈希，无密码时哈希与置空时间为 null', () => {
    const db = makeDb()
    insertMember(db, {
      id: 'u1', companyId: 'c1', deptId: 'd0', deptPath: '/d0/', name: '张三',
      employeeNo: 'E001', title: '工程师', email: 'z@eab.cn', mobile: '13800000000',
      status: 'active', passwordHash: 'hash-x', passwordSetAt: 99, now: 1,
    })
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get('u1') as Record<string, unknown>
    expect(row.name).toBe('张三')
    expect(row.employee_no).toBe('E001')
    expect(row.title).toBe('工程师')
    expect(row.email).toBe('z@eab.cn')
    expect(row.mobile).toBe('13800000000')
    expect(row.status).toBe('active')
    expect(row.password_hash).toBe('hash-x')
    expect(row.password_set_at).toBe(99)

    insertMember(db, {
      id: 'u2', companyId: 'c1', deptId: 'd0', deptPath: '/d0/', name: '李四',
      employeeNo: 'E002', title: null, email: null, mobile: null,
      status: 'invited', passwordHash: null, passwordSetAt: null, now: 2,
    })
    const empty = db.prepare('SELECT password_hash, password_set_at, title FROM users WHERE id = ?').get('u2') as Record<string, unknown>
    expect(empty.password_hash).toBeNull()
    expect(empty.password_set_at).toBeNull()
  })
})

describe('updateMemberDirectory', () => {
  it('未传的目录字段 COALESCE 保留原值，调岗更新部门路径，停用落 disabled_at、启用清空', () => {
    const db = makeDb()
    insertMember(db, {
      id: 'u1', companyId: 'c1', deptId: 'd0', deptPath: '/d0/', name: '张三',
      employeeNo: 'E001', title: '旧岗位', email: null, mobile: '138',
      status: 'active', passwordHash: null, passwordSetAt: null, now: 1,
    })

    updateMemberDirectory(db, {
      id: 'u1', name: null, title: '新岗位', email: 'z@eab.cn', mobile: null,
      deptId: 'd0', deptPath: '/d0/', status: 'active', now: 2,
    })
    let row = db.prepare('SELECT name, title, email, mobile, status, disabled_at FROM users WHERE id = ?').get('u1') as Record<string, unknown>
    expect(row.name).toBe('张三')
    expect(row.title).toBe('新岗位')
    expect(row.email).toBe('z@eab.cn')
    expect(row.mobile).toBe('138')
    expect(row.disabled_at).toBeNull()

    updateMemberDirectory(db, {
      id: 'u1', name: null, title: null, email: null, mobile: null,
      deptId: 'd0', deptPath: '/d0/', status: 'disabled', now: 3,
    })
    row = db.prepare('SELECT status, disabled_at FROM users WHERE id = ?').get('u1') as Record<string, unknown>
    expect(row.status).toBe('disabled')
    expect(row.disabled_at).toBe(3)

    updateMemberDirectory(db, {
      id: 'u1', name: null, title: null, email: null, mobile: null,
      deptId: 'd0', deptPath: '/d0/', status: 'active', now: 4,
    })
    row = db.prepare('SELECT status, disabled_at FROM users WHERE id = ?').get('u1') as Record<string, unknown>
    expect(row.status).toBe('active')
    expect(row.disabled_at).toBeNull()
  })
})

describe('softDeleteMember', () => {
  it('置 deleted_at 并把状态改为 disabled', () => {
    const db = makeDb()
    insertMember(db, {
      id: 'u1', companyId: 'c1', deptId: 'd0', deptPath: '/d0/', name: '张三',
      employeeNo: 'E001', title: null, email: null, mobile: null,
      status: 'active', passwordHash: null, passwordSetAt: null, now: 1,
    })
    softDeleteMember(db, 'u1', 88)
    const row = db.prepare('SELECT deleted_at, status FROM users WHERE id = ?').get('u1') as Record<string, unknown>
    expect(row.deleted_at).toBe(88)
    expect(row.status).toBe('disabled')
  })
})

function seedRole(db: Db, id: string, code: string): void {
  db.prepare(
    'INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
  ).run(id, 'c1', code, code, 'self', Date.now())
}

describe('grantRole / grantRoles / revokeRolesForUser', () => {
  it('授权落库，重复授权 OR IGNORE 不报错且不重复；批量返回条数；撤销清空', () => {
    const db = makeDb()
    insertMember(db, {
      id: 'u1', companyId: 'c1', deptId: 'd0', deptPath: '/d0/', name: '张三',
      employeeNo: 'E001', title: null, email: null, mobile: null,
      status: 'active', passwordHash: null, passwordSetAt: null, now: 1,
    })
    seedRole(db, 'r1', 'member')
    seedRole(db, 'r2', 'admin')

    grantRole(db, { userId: 'u1', roleId: 'r1', grantedBy: 'console-operator', now: 10 })
    grantRole(db, { userId: 'u1', roleId: 'r1', grantedBy: 'console-operator', now: 11 })
    const rows = db.prepare('SELECT user_id, role_id, granted_by, granted_at FROM user_roles WHERE user_id = ?').all('u1') as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0].granted_by).toBe('console-operator')
    expect(rows[0].granted_at).toBe(10)

    const granted = grantRoles(db, [
      { userId: 'u1', roleId: 'r2', grantedBy: 'console-operator', now: 12 },
      { userId: 'u1', roleId: 'r1', grantedBy: 'console-operator', now: 12 },
    ])
    expect(granted).toBe(2)
    expect((db.prepare('SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ?').get('u1') as { n: number }).n).toBe(2)

    revokeRolesForUser(db, 'u1')
    expect((db.prepare('SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ?').get('u1') as { n: number }).n).toBe(0)
  })

  it('revokeRole 只移除指定成员-角色对；revokeRolesForRole 清空该角色全部绑定', () => {
    const db = makeDb()
    insertMember(db, {
      id: 'u1', companyId: 'c1', deptId: 'd0', deptPath: '/d0/', name: '张三',
      employeeNo: 'E001', title: null, email: null, mobile: null,
      status: 'active', passwordHash: null, passwordSetAt: null, now: 1,
    })
    insertMember(db, {
      id: 'u2', companyId: 'c1', deptId: 'd0', deptPath: '/d0/', name: '李四',
      employeeNo: 'E002', title: null, email: null, mobile: null,
      status: 'active', passwordHash: null, passwordSetAt: null, now: 1,
    })
    seedRole(db, 'r1', 'member')
    seedRole(db, 'r2', 'admin')
    grantRoles(db, [
      { userId: 'u1', roleId: 'r1', grantedBy: 'console-operator', now: 2 },
      { userId: 'u1', roleId: 'r2', grantedBy: 'console-operator', now: 2 },
      { userId: 'u2', roleId: 'r1', grantedBy: 'console-operator', now: 2 },
    ])

    revokeRole(db, 'r1', 'u1')
    let left = db.prepare('SELECT role_id FROM user_roles WHERE user_id = ?').all('u1') as Array<Record<string, unknown>>
    expect(left.map((r) => r.role_id)).toEqual(['r2'])

    revokeRolesForRole(db, 'r1')
    expect((db.prepare('SELECT COUNT(*) AS n FROM user_roles WHERE role_id = ?').get('r1') as { n: number }).n).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS n FROM user_roles WHERE role_id = ?').get('r2') as { n: number }).n).toBe(1)
  })
})
