/**
 * 组织域部门仓储：只承载 departments / users 上的 SQL 读写封装。
 *
 * 边界：
 * - 纯函数签名 `(db, ...) => result`，不持有连接、不做鉴权、不做参数规范化、不写审计。
 * - 移动部门的后代部门路径 + users.dept_path 级联必须在同一事务内调用，
 *   事务由调用方用 `withTransaction` 包裹；本模块不自行开事务。
 * - 失效出口不在仓储内：目录缓存失效由服务层在事务提交后统一调用。
 */
import type { Db } from '@eab/storage'

export interface InsertDepartmentInput {
  id: string
  companyId: string
  parentId: string
  parentPath: string
  parentDepth: number
  name: string
  managerUserId: string | null
  now: number
}

export interface InsertDepartmentResult {
  path: string
  depth: number
  orderNo: number
}

/** 在指定父部门下新建部门；orderNo 取同父级 MAX(order_no)+1。 */
export function insertDepartment(db: Db, input: InsertDepartmentInput): InsertDepartmentResult {
  const path = `${input.parentPath}${input.id}/`
  const depth = input.parentDepth + 1
  const row = db
    .prepare('SELECT COALESCE(MAX(order_no), 0) AS n FROM departments WHERE company_id = ? AND parent_id = ?')
    .get(input.companyId, input.parentId) as { n: number }
  const orderNo = Number(row.n) + 1
  db.prepare(
    `INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, manager_user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.companyId,
    input.parentId,
    input.name,
    path,
    depth,
    orderNo,
    input.managerUserId,
    input.now,
  )
  return { path, depth, orderNo }
}

export interface DeptBlockers {
  children: number
  users: number
}

/** 统计待删部门下未删除的子部门数与成员数；>0 时不允许删除（校验留调用方）。 */
export function countDeptBlockers(db: Db, deptId: string): DeptBlockers {
  const children = Number(
    (db
      .prepare('SELECT COUNT(*) AS n FROM departments WHERE parent_id = ? AND deleted_at IS NULL')
      .get(deptId) as { n: number }).n,
  )
  const users = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM users WHERE dept_id = ? AND deleted_at IS NULL').get(deptId) as {
      n: number
    }).n,
  )
  return { children, users }
}

/** 软删部门；仅置 deleted_at，不级联清理子部门与成员。 */
export function softDeleteDepartment(db: Db, id: string, now: number): void {
  db.prepare('UPDATE departments SET deleted_at = ? WHERE id = ?').run(now, id)
}

export interface UpdateDepartmentInput {
  id: string
  name: string
  parentId: string | null
  path: string
  depth: number
  /** null 表示不更新 order_no（沿用原值）；非空则覆盖。 */
  orderNo: number | null
  /** 规范化后的负责人；null 表示清空负责人。 */
  managerUserId: string | null
}

/** 更新本部门字段；order_no 为 null 时保留原值（COALESCE 口径）。 */
export function updateDepartment(db: Db, input: UpdateDepartmentInput): void {
  db.prepare(
    'UPDATE departments SET name = ?, parent_id = ?, path = ?, depth = ?, order_no = COALESCE(?, order_no), manager_user_id = ? WHERE id = ?',
  ).run(
    input.name,
    input.parentId,
    input.path,
    input.depth,
    input.orderNo,
    input.managerUserId,
    input.id,
  )
}

export interface RebaseTreeInput {
  companyId: string
  deptId: string
  oldPath: string
  newPath: string
}

/**
 * 部门移动后的路径重挂：后代部门 path 前缀替换 + users.dept_path 前缀替换。
 * 仅在 `newPath !== oldPath` 时由调用方触发；必须与 `updateDepartment` 同事务。
 * 前缀口径：部门按整段 oldPath 切片；用户 dept_path 按 oldPath 长度 +1 切片（跳过分隔符）。
 */
export function rebaseDepartmentTree(db: Db, input: RebaseTreeInput): void {
  const descendants = db
    .prepare('SELECT id, path FROM departments WHERE company_id = ? AND path LIKE ? AND id <> ?')
    .all(input.companyId, `${input.oldPath}%`, input.deptId) as Array<{ id: string; path: string }>
  const updateDept = db.prepare('UPDATE departments SET path = ? WHERE id = ?')
  for (const child of descendants) {
    updateDept.run(`${input.newPath}${child.path.slice(input.oldPath.length)}`, child.id)
  }
  db.prepare('UPDATE users SET dept_path = ? || substr(dept_path, ?) WHERE company_id = ? AND dept_path LIKE ?').run(
    input.newPath,
    input.oldPath.length + 1,
    input.companyId,
    `${input.oldPath}%`,
  )
}

export interface InsertMemberInput {
  id: string
  companyId: string
  deptId: string
  deptPath: string
  name: string
  employeeNo: string | null
  title: string | null
  email: string | null
  mobile: string | null
  status: string
  /** 已派生好的密码哈希；无密码为 null。仓储不做密码派生。 */
  passwordHash: string | null
  passwordSetAt: number | null
  now: number
}

/** 新建成员；目录字段与密码字段同一条 INSERT，角色授权不在本函数内。 */
export function insertMember(db: Db, input: InsertMemberInput): void {
  db.prepare(
    `INSERT INTO users (id, company_id, dept_id, dept_path, name, employee_no, title, email, mobile, status, password_hash, password_set_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.companyId,
    input.deptId,
    input.deptPath,
    input.name,
    input.employeeNo,
    input.title,
    input.email,
    input.mobile,
    input.status,
    input.passwordHash,
    input.passwordSetAt,
    input.now,
    input.now,
  )
}

export interface MemberDirectoryPatch {
  id: string
  /** 以下目录字段为 null 时保留原值（COALESCE 口径）。 */
  name: string | null
  title: string | null
  email: string | null
  mobile: string | null
  deptId: string
  deptPath: string
  status: string
  now: number
}

/** 更新成员目录字段与状态；停用落 disabled_at，启用清空。会话回收与工作区归档留调用方。 */
export function updateMemberDirectory(db: Db, input: MemberDirectoryPatch): void {
  db.prepare(
    `UPDATE users SET name = COALESCE(?, name), title = COALESCE(?, title), email = COALESCE(?, email),
            mobile = COALESCE(?, mobile), dept_id = ?, dept_path = ?, status = ?,
            disabled_at = CASE WHEN ? = 'disabled' THEN COALESCE(disabled_at, ?) ELSE NULL END,
            updated_at = ?
      WHERE id = ?`,
  ).run(
    input.name,
    input.title,
    input.email,
    input.mobile,
    input.deptId,
    input.deptPath,
    input.status,
    input.status,
    input.now,
    input.now,
    input.id,
  )
}

/** 软删成员：置 deleted_at 并停用；工作区归档与会话回收留调用方。 */
export function softDeleteMember(db: Db, id: string, now: number): void {
  db.prepare('UPDATE users SET deleted_at = ?, status = ? WHERE id = ?').run(now, 'disabled', id)
}

export interface GrantRoleInput {
  userId: string
  roleId: string
  grantedBy: string | null
  now: number
  /** 可选过期时间；不传为长期授权。 */
  expiresAt?: number | null
}

/** 单条授权；主键 (user_id, role_id) 冲突时忽略（OR IGNORE）。 */
export function grantRole(db: Db, input: GrantRoleInput): void {
  db.prepare(
    'INSERT OR IGNORE INTO user_roles (user_id, role_id, granted_by, granted_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(input.userId, input.roleId, input.grantedBy, input.now, input.expiresAt ?? null)
}

/** 批量授权；返回尝试授权条数（与是否已存在无关，口径同原 bulk-roles）。 */
export function grantRoles(db: Db, grants: GrantRoleInput[]): number {
  for (const grant of grants) grantRole(db, grant)
  return grants.length
}

/** 撤销某成员的全部角色授权。 */
export function revokeRolesForUser(db: Db, userId: string): void {
  db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(userId)
}

/** 批量撤销多名成员的角色授权（渠道解绑级联）。 */
export function revokeRolesForUsers(db: Db, userIds: string[]): void {
  if (userIds.length === 0) return
  const placeholders = userIds.map(() => '?').join(', ')
  db.prepare(`DELETE FROM user_roles WHERE user_id IN (${placeholders})`).run(...userIds)
}

/** 撤销指定渠道下多名成员的身份绑定（行保留，供重新绑定恢复）。 */
export function revokeIdentitiesForUsers(db: Db, provider: string, userIds: string[]): void {
  if (userIds.length === 0) return
  const placeholders = userIds.map(() => '?').join(', ')
  db.prepare(
    `UPDATE user_identities SET status = 'revoked' WHERE provider = ? AND user_id IN (${placeholders})`,
  ).run(provider, ...userIds)
}

/** 撤销某成员在指定角色上的授权（角色成员同步时移除单个）。 */
export function revokeRole(db: Db, roleId: string, userId: string): void {
  db.prepare('DELETE FROM user_roles WHERE role_id = ? AND user_id = ?').run(roleId, userId)
}

/** 撤销某角色下全部成员绑定（删除角色级联）。 */
export function revokeRolesForRole(db: Db, roleId: string): void {
  db.prepare('DELETE FROM user_roles WHERE role_id = ?').run(roleId)
}

export interface UpsertTemporaryRoleInput {
  userId: string
  roleId: string
  grantedBy: string
  now: number
  /** 临时授权到期时间；null 表示长期。 */
  expiresAt: number | null
}

/**
 * 审批通过的临时角色授权 upsert：冲突时不降级，到期时间保留更晚的那个；
 * 长期授权（expires_at 为 NULL）不被临时到期覆盖。
 */
export function upsertTemporaryRole(db: Db, input: UpsertTemporaryRoleInput): void {
  db.prepare(
    `INSERT INTO user_roles (user_id, role_id, granted_by, granted_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, role_id) DO UPDATE SET
         granted_by = excluded.granted_by,
         granted_at = excluded.granted_at,
         expires_at = CASE
           WHEN user_roles.expires_at IS NULL THEN NULL
           WHEN excluded.expires_at IS NULL THEN NULL
           ELSE MAX(user_roles.expires_at, excluded.expires_at)
         END`,
  ).run(input.userId, input.roleId, input.grantedBy, input.now, input.expiresAt)
}
