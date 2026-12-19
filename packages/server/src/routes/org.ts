import type { FastifyInstance } from 'fastify'
import { SC } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { ok, requireScope } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { hotReadVersioned } from '../runtime/hot-cache.js'

interface DeptRow {
  id: string
  name: string
  parent_id: string | null
  path: string
  depth: number
  order_no: number
  manager_user_id: string | null
  manager_name: string | null
  member_count: number
}

interface DeptNode {
  id: string
  name: string
  path: string
  depth: number
  orderNo: number
  /** 部门负责人（控制台部门编辑弹窗要回显） */
  managerUserId: string | null
  managerName: string | null
  /** 直属人数 */
  memberCount: number
  /** 含下级部门的人（点「N 人」筛出来的就是这个数） */
  subtreeMemberCount?: number
  children: DeptNode[]
}

interface MemberRow {
  id: string
  name: string
  title: string | null
  dept_id: string
  dept_path: string
  dept_name: string
  status: string
  employee_no: string | null
  email: string | null
  mobile: string | null
}

interface MemberIdentityRow {
  user_id: string
  provider: string
  external_user_id: string
}

interface MemberRoleRow {
  user_id: string
  code: string
  name: string
}

interface MemberIdentity {
  provider: string
  externalUserId: string
}

interface MemberOut {
  id: string
  name: string
  title: string | null
  deptId: string
  deptPath: string
  deptName: string
  status: string
  employeeNo: string | null
  email: string | null
  mobile: string | null
  identities: MemberIdentity[]
  channelProvider: string | null
  externalUserId: string | null
  roles: Array<{ code: string; name: string }>
}

function parentDeptPath(p: string): string {
  const trailing = p.endsWith('/') ? p.slice(0, -1) : p
  const lastSlash = trailing.lastIndexOf('/')
  return lastSlash <= 0 ? '/' : `${trailing.slice(0, lastSlash + 1)}`
}

/**
 * 计算各部门子树人数（含下级）。用户归属到「最长前缀匹配」的现存部门，再后序累加。
 * 复杂度 O(人数 × 树深)，前缀口径与按 dept_path 前缀 filter 一致。
 */
export function assignSubtreeMemberCounts(
  root: DeptNode | undefined,
  nodes: Map<string, DeptNode>,
  memberPaths: ReadonlyArray<{ dept_path: string }>,
): void {
  if (!root) return
  const nodeByPath = new Map<string, DeptNode>()
  for (const node of nodes.values()) nodeByPath.set(node.path, node)

  const directByNode = new Map<DeptNode, number>()
  for (const row of memberPaths) {
    const current = row.dept_path || ''
    if (!current) continue
    let cursor = current
    let owner: DeptNode | undefined
    while (cursor !== '/') {
      owner = nodeByPath.get(cursor)
      if (owner) break
      const parent = parentDeptPath(cursor)
      if (parent === cursor) break
      cursor = parent
    }
    if (owner) directByNode.set(owner, (directByNode.get(owner) ?? 0) + 1)
  }

  const accumulate = (node: DeptNode): number => {
    let subtree = directByNode.get(node) ?? 0
    for (const child of node.children) subtree += accumulate(child)
    node.subtreeMemberCount = subtree
    return subtree
  }
  accumulate(root)
}

export function registerOrgRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/org/tree', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    requireScope(subject, SC.ORG_DEPT_READ)

    // 部门树与人数统计是组织域慢变快照，按公司走 org 版本化缓存；鉴权不进缓存。
    const tree = await hotReadVersioned<{ root: DeptNode | undefined; total: number }>(
      'org',
      `tree:${subject.companyId}`,
      15,
      () => {
        const rows = deps.db
          .prepare(
            `SELECT d.id, d.name, d.parent_id, d.path, d.depth, d.order_no, d.manager_user_id,
                    (SELECT name FROM users mu WHERE mu.id = d.manager_user_id) AS manager_name,
                    (SELECT COUNT(*) FROM users u WHERE u.dept_id = d.id AND u.deleted_at IS NULL) AS member_count
               FROM departments d
              WHERE d.company_id = ? AND d.deleted_at IS NULL
              ORDER BY d.path`,
          )
          .all(subject.companyId) as unknown as DeptRow[]

        const nodes = new Map<string, DeptNode>()
        for (const row of rows) {
          nodes.set(row.id, {
            id: row.id,
            name: row.name,
            path: row.path,
            depth: row.depth,
            orderNo: Number(row.order_no ?? 0),
            managerUserId: row.manager_user_id,
            managerName: row.manager_name,
            memberCount: Number(row.member_count),
            children: [],
          })
        }

        let root: DeptNode | undefined
        for (const row of rows) {
          const node = nodes.get(row.id)
          if (!node) continue
          if (row.parent_id === null) {
            root = node
            continue
          }
          nodes.get(row.parent_id)?.children.push(node)
        }

        /**
         * 子树叶数。
         * 组织树上的「N 人」必须和"点进去看到的成员数"一致：点进去是按成员 `dept_path` 前缀筛的（含下级），
         * 所以这里也用同一条口径去数成员，而不是把各部门的直属人数相加 —— 一旦有成员的部门已被回收
         * （例如上游把人删了、部门只剩成员身上的历史路径），相加就会比点进去出来的行数少。
         * 直属人数留在 memberCount 里，给 tooltip 用。
         */
        const memberPaths = deps.db
          .prepare(`SELECT dept_path FROM users WHERE company_id = ? AND deleted_at IS NULL`)
          .all(subject.companyId) as unknown as { dept_path: string }[]

        assignSubtreeMemberCounts(root, nodes, memberPaths)

        return { root, total: rows.length }
      },
    )

    return ok({ root: tree.root ?? null, total: tree.total })
  })

  app.get('/api/org/members', async (req) => {
    const { subject } = resolveActor(deps.db, deps.config, req)
    requireScope(subject, SC.ORG_MEMBER_READ)

    // 成员目录、渠道身份与角色绑定都是组织域慢变快照，按公司走 org 版本化缓存；鉴权不进缓存。
    const members = await hotReadVersioned<MemberOut[]>(
      'org',
      `members:${subject.companyId}`,
      15,
      () => {
        const rows = deps.db
          .prepare(
            `SELECT u.id, u.name, u.title, u.dept_id, u.dept_path, d.name AS dept_name, u.status,
                    u.employee_no, u.email, u.mobile
               FROM users u
               JOIN departments d ON d.id = u.dept_id
              WHERE u.company_id = ? AND u.deleted_at IS NULL
              ORDER BY d.path, u.name`,
          )
          .all(subject.companyId) as unknown as MemberRow[]

        const identityRows = deps.db
          .prepare(
            `SELECT ui.user_id, ui.provider, ui.external_user_id
               FROM user_identities ui
               JOIN users u ON u.id = ui.user_id
              WHERE u.company_id = ? AND u.deleted_at IS NULL AND ui.status <> 'revoked'
              ORDER BY ui.user_id,
                       CASE ui.provider WHEN 'dingtalk' THEN 0 WHEN 'feishu' THEN 1 WHEN 'wecom' THEN 2 ELSE 3 END,
                       ui.id`,
          )
          .all(subject.companyId) as unknown as MemberIdentityRow[]

        const identitiesByUser = new Map<string, MemberIdentity[]>()
        for (const row of identityRows) {
          const list = identitiesByUser.get(row.user_id) ?? []
          list.push({ provider: row.provider, externalUserId: row.external_user_id })
          identitiesByUser.set(row.user_id, list)
        }

        const roleRows = deps.db
          .prepare(
            `SELECT ur.user_id AS user_id, r.code AS code, r.name AS name
               FROM user_roles ur
               JOIN roles r ON r.id = ur.role_id AND r.company_id = ?
              ORDER BY r.code`,
          )
          .all(subject.companyId) as unknown as MemberRoleRow[]

        const rolesByUser = new Map<string, Array<{ code: string; name: string }>>()
        for (const row of roleRows) {
          const list = rolesByUser.get(row.user_id) ?? []
          list.push({ code: row.code, name: row.name })
          rolesByUser.set(row.user_id, list)
        }

        return rows.map((member): MemberOut => {
          const identities = identitiesByUser.get(member.id) ?? []
          return {
            id: member.id,
            name: member.name,
            title: member.title,
            deptId: member.dept_id,
            deptPath: member.dept_path,
            deptName: member.dept_name,
            status: member.status,
            employeeNo: member.employee_no,
            email: member.email,
            mobile: member.mobile,
            identities,
            channelProvider: identities[0]?.provider ?? null,
            externalUserId: identities[0]?.externalUserId ?? null,
            roles: rolesByUser.get(member.id) ?? [],
          }
        })
      },
    )

    return ok({ members })
  })
}
