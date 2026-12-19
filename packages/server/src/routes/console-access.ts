/**
 * 成员后台访问相关接口：
 * - `POST /api/console/unified-login`：统一登录页，先校验平台管理员，再校验公司成员；
 * - `POST /api/console/member/login`：公司成员账号密码登录后台（兼容旧入口）；
 * - `GET /api/console/access`：当前后台身份能看/能管哪些页面；
 * - `GET/PUT /api/console/member-console-permissions/:userId`：平台管理员配置成员的页面权限；
 * - `GET /api/console/overview`：概览聚合，避免只给“概览”权限的成员去读其它页面明细；
 * - `GET /api/me/console-entry`：对话页判断是否显示“管理后台”入口；
 * - `POST /api/me/console-entry/session`：从对话页按当前员工身份签发成员后台会话（SSO），并清掉平台超管 Cookie。
 */
import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { EC, EabError } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { verifyAny } from '../auth/password.js'
import {
  clearMemberSessionCookie,
  clearSessionCookie,
  createSession,
  isConsoleRequest,
  isDirectLoopback,
  memberSessionFromRequest,
  sessionCookie,
  sessionFromRequest,
  verifyAdminCredentials,
} from '../console/console-auth.js'
import { effectiveNetwork } from '../network-settings.js'
import { createConsoleMemberSession, readConsoleMemberSession } from '../console/console-member-session.js'
import { requestIsSecure } from '../security-headers.js'
import {
  canConfigureMemberConsoleAccess,
  consoleActionParentPages,
  consoleActionsByPage,
  consolePermissionCatalog,
  consoleVisibleParentPages,
  hasAnyConsolePagePermission,
  readConsolePagePermissions,
  readMemberConsolePagePermissions,
  readUserRoleConsolePagePermissions,
  saveConsolePagePermissions,
} from '../console/console-permissions.js'
import { findUserByLoginAccount, type LoginUserRow } from '../auth/login-identities.js'
import { maskAccount } from '../auth/national-id.js'
import { readSecurePayload } from '../auth/secure-login.js'
import { CONSOLE_PAGE_KEYS, consolePageActionMetas, consolePageSections } from '../console/console-pages.js'
import { readSessionUserId } from '../auth/employee-session.js'
import { findActivePerson, findPerson, roleCodesOf } from '../auth/session.js'

const FAIL_LIMIT = 5
const LOCK_MS = 10 * 60 * 1000

/**
 * 一次性后台入口票据（桌面端 / 手机壳用）。
 *
 * 这些客户端只带 Bearer、没有后台 Cookie 通道，直接把 /admin 丢给它们会落到后台登录页。
 * 所以按当前员工权限签一张 2 分钟有效的票，票据换后台成员会话 Cookie 后立刻作废。
 * 两个端口在同一个进程里，票据放模块级就够用。
 */
const CONSOLE_ENTRY_TTL_MS = 2 * 60 * 1000
const consoleEntryTickets = new Map<string, { memberId: string; companyId: string; expiresAt: number }>()

function pruneConsoleEntryTickets(now = Date.now()): void {
  for (const [key, item] of consoleEntryTickets) {
    if (now > item.expiresAt) consoleEntryTickets.delete(key)
  }
}

function failKey(req: FastifyRequest, account: string): string {
  return `console-member:${req.ip ?? ''}:${account.toLowerCase()}`
}

function checkLock(db: ServerDeps['db'], key: string): void {
  const row = db.prepare('SELECT locked_until FROM login_attempts WHERE key = ?').get(key) as
    | { locked_until: number | null }
    | undefined
  if (row?.locked_until && row.locked_until > Date.now()) {
    const minutes = Math.max(1, Math.ceil((row.locked_until - Date.now()) / 60_000))
    throw new EabError(EC.RATE_LIMITED, `登录失败次数过多，请 ${minutes} 分钟后再试`)
  }
}

function recordFail(db: ServerDeps['db'], key: string): void {
  const now = Date.now()
  const row = db.prepare('SELECT fail_count FROM login_attempts WHERE key = ?').get(key) as
    | { fail_count: number }
    | undefined
  const count = (row?.fail_count ?? 0) + 1
  const lockedUntil = count >= FAIL_LIMIT ? now + LOCK_MS : null
  db.prepare(
    `INSERT INTO login_attempts (key, fail_count, locked_until, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET fail_count = excluded.fail_count,
       locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
  ).run(key, lockedUntil ? 0 : count, lockedUntil, now)
}

function clearFails(db: ServerDeps['db'], key: string): void {
  db.prepare('DELETE FROM login_attempts WHERE key = ?').run(key)
}

function isPlatformRequest(req: FastifyRequest, deps: ServerDeps): boolean {
  if (sessionFromRequest(req)) return true
  if (!isConsoleRequest(req, deps.config)) return false
  // 成员 Cookie 也满足 isConsoleRequest，这里必须排除，避免成员冒充平台管理员。
  const token = String(req.headers['x-eab-console-token'] ?? '').trim()
  const expected = deps.config.consoleToken ?? ''
  if (!token || !expected) return false
  const left = Buffer.from(token)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * 配置成员后台访问的授权入口。
 *
 * 平台管理员始终可以操作；成员账号必须拥有「成员管理 → 后台访问 → 配置后台访问」，
 * 这样这项设置本身就是可授权的，而不是只能由平台管理员代配。
 */
function requireMemberConsoleAdmin(req: FastifyRequest, deps: ServerDeps): { actorUserId: string | null } {
  if (isPlatformRequest(req, deps)) return { actorUserId: null }
  const session = readConsoleMemberSession(deps.db, req)
  if (!session) throw new EabError(EC.AUTH_REQUIRED, '成员后台会话已失效，请重新登录管理后台')
  const permissions = readConsolePagePermissions(deps.db, session.companyId, session.userId)
  if (!canConfigureMemberConsoleAccess(permissions)) {
    throw new EabError(EC.FORBIDDEN, '当前后台账号没有配置成员后台访问的权限', {
      hint: '让平台管理员或有权限的成员在「成员管理」页面勾选可见；成员管理页可见即可配置成员后台访问。',
    })
  }
  return { actorUserId: session.userId }
}

function memberPayload(db: ServerDeps['db'], companyId: string, userId: string) {
  const person = findPerson(db, userId)
  const roles = roleCodesOf(db, userId)
  const account = db
    .prepare('SELECT employee_no, email, mobile FROM users WHERE id = ?')
    .get(userId) as { employee_no: string | null; email: string | null; mobile: string | null } | undefined
  const permissions = readConsolePagePermissions(db, companyId, userId)
  const actionsByPage = consoleActionsByPage(permissions)
  const allowedPages = consoleVisibleParentPages(permissions)
  const managePages = consoleActionParentPages(permissions, 'create')
    .concat(consoleActionParentPages(permissions, 'edit'), consoleActionParentPages(permissions, 'delete'))
  return {
    id: userId,
    name: person?.name ?? '成员',
    account: account?.employee_no || account?.email || account?.mobile || null,
    roles,
    pages: [...permissions.values()],
    allowedPages,
    managePages: [...new Set(managePages)],
    createPages: consoleActionParentPages(permissions, 'create'),
    editPages: consoleActionParentPages(permissions, 'edit'),
    deletePages: consoleActionParentPages(permissions, 'delete'),
    actionsByPage,
    canConfigureAccess: canConfigureMemberConsoleAccess(permissions),
  }
}

function accessPayload(db: ServerDeps['db'], companyId: string) {
  const company = db.prepare('SELECT id, name FROM companies WHERE id = ?').get(companyId) as
    | { id: string; name: string }
    | undefined
  return {
    catalog: consolePermissionCatalog(),
    company: company ?? { id: companyId, name: companyId },
  }
}

/**
 * 账号密码登录成员后台。统一登录页与管理后台成员登录共用这段，
 * 避免两套入口在权限、锁定和审计口径上漂移。
 */
async function loginMemberByPassword(
  deps: ServerDeps,
  req: FastifyRequest,
  reply: FastifyReply,
  account: string,
  password: string,
  verifier: string,
  source: 'web' | 'unified' = 'web',
) {
  if (!account || (!password && !verifier)) throw new EabError(EC.VALIDATION, '请输入账号和密码')
  const key = failKey(req, account)
  checkLock(deps.db, key)

  const row = findUserByLoginAccount(deps.db, account, deps.config.dbPath) as LoginUserRow | undefined

  const secret = String(verifier || password || '')
  if (!row || !row.password_hash || !verifyAny(row.password_hash, secret)) {
    recordFail(deps.db, key)
    throw new EabError(EC.AUTH_REQUIRED, '账号或密码不正确', {
      hint: '账号是工号、邮箱、手机号或身份证号；连续错 5 次会锁定 10 分钟。',
    })
  }
  if (row.status !== 'active' || row.disabled_at !== null || row.deleted_at !== null) {
    throw new EabError(EC.FORBIDDEN, '该账号已停用，请联系管理员')
  }
  if (row.company_id !== deps.companyId) {
    throw new EabError(EC.FORBIDDEN, '该账号不属于当前实例的唯一公司')
  }
  const companyStatus = deps.db.prepare('SELECT status FROM companies WHERE id = ?').get(deps.companyId) as
    | { status?: string }
    | undefined
  if (companyStatus?.status === 'suspended') {
    throw new EabError(EC.FORBIDDEN, '当前公司已停用，暂时不能登录管理后台')
  }
  if (!hasAnyConsolePagePermission(deps.db, row.company_id, row.id)) {
    throw new EabError(EC.FORBIDDEN, '该成员还没有开通后台访问权限', {
      hint: '让平台管理员在「角色管理 → 角色权限 → 后台访问」给角色配置页面，或保留「成员管理 → 角色权限 → 后台访问」的个人配置。',
    })
  }

  clearFails(deps.db, key)
  const session = createConsoleMemberSession(deps.db, row.id, row.company_id, req)
  // 同时清掉平台超管 Cookie，避免成员登录后仍带着旧超管身份。
  reply.header('set-cookie', [clearSessionCookie(), session.cookie])
  appendAudit(deps.db, {
    companyId: row.company_id,
    actorUserId: row.id,
    action: 'console.member.login',
    resourceType: 'session',
    result: 'success',
    ip: req.ip ?? null,
    channel: 'web',
    detail: { account: maskAccount(account), source },
  })
  return ok({ kind: 'member', ...memberPayload(deps.db, row.company_id, row.id), redirect: '/admin' })
}

export function registerConsoleAccessRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 取反代头里的第一个值（多级代理会写成逗号分隔的一串）。 */
  function firstHeader(value: unknown): string {
    const raw = Array.isArray(value) ? value[0] : value
    return String(raw ?? '').split(',')[0]?.trim() ?? ''
  }

  /** IP / localhost 说明是「本机 + 端口」部署；域名（含内网 DNS）才可能是同源反代。 */
  function isLoopbackOrIp(hostname: string): boolean {
    const host = hostname.toLowerCase()
    if (!host || host === 'localhost' || host === '::1') return true
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[')
  }

  /**
   * 对话页「管理后台」的落点地址。
   *
   * 两种部署形态，判定顺序固定：
   * 1. 同源域名部署（推荐，也是用户要的口径）：一个域名一个入口，`/` 或 `/chat` 是工作台、
   *    `/admin` 是后台，由反代把两段分别转给对话端口和后台端口。此时必须回同源 `/admin`，
   *    协议以反代声明的 `X-Forwarded-Proto` 为准——http 反代也一样，不能假设只有 https。
   * 2. 本机 / 内网 IP + 端口部署：后台在独立端口，回 `host:adminPort/admin`。
   *
   * 旧实现只在「转发了 Host 且请求是 https」时才用同源，于是 http 反代、以及只转发 Host
   * 不转发 Proto 的反代都会掉到 `host:adminPort`；而那个端口通常没对外暴露，桌面端开出来的
   * 后台窗口连不上，浏览器里却因为手输 /admin 走反代而是好的。
   */
  function consoleEntryHref(req: FastifyRequest): string {
    // 显式配置优先：跨域部署时由部署方决定唯一入口。
    if (deps.config.adminPublicUrl) return deps.config.adminPublicUrl

    const forwardedHost = firstHeader(req.headers['x-forwarded-host'])
    const forwardedProto = firstHeader(req.headers['x-forwarded-proto'])
    const publicHost = forwardedHost || String(req.headers.host ?? '').trim()
    const secure = forwardedProto
      ? forwardedProto.toLowerCase() === 'https'
      : requestIsSecure(req.headers as Record<string, unknown>, req.protocol)
    const proto = secure ? 'https' : 'http'
    const hostname = publicHost.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1')

    // 同源部署：经过了反代（有 X-Forwarded-Host），或 Host 自身就是域名而不是 IP/localhost。
    if (publicHost && (forwardedHost || !isLoopbackOrIp(hostname))) {
      return `${proto}://${publicHost}/admin`
    }

    // 本机 / 内网 IP 直连：后台在独立端口。
    const host = String(req.headers.host ?? '127.0.0.1').split(':')[0]
    return `${proto}://${host}:${deps.config.adminPort}/admin`
  }

  /**
   * 统一登录入口：先按平台管理员账号校验，不匹配再按公司成员账号校验。
   * 平台管理员仍保留本机/显式放行网络的限制，成员不受影响。
   */
  app.post<{ Body: { account?: string; username?: string; password?: string; verifier?: string } }>(
    '/api/console/unified-login',
    async (req, reply) => {
      const payload = await readSecurePayload<{ account?: unknown; username?: unknown; password?: unknown; verifier?: unknown }>(req, { allowPlaintext: true })
      const account = String(payload.account ?? payload.username ?? '').trim()
      const password = String(payload.password ?? '')
      const verifier = String(payload.verifier ?? '')
      if (!account || (!password && !verifier)) throw new EabError(EC.VALIDATION, '请输入账号和密码')

      if (verifyAdminCredentials(deps.config, account, password)) {
        if (!effectiveNetwork(deps.config).allowRemoteConsole && !isDirectLoopback(req)) {
          throw new EabError(EC.FORBIDDEN, '平台管理员只允许在服务器本机登录', {
            hint: '公司成员请使用工号、邮箱、手机号或身份证号登录；如需远程管理，请配置 EAB_CONSOLE_ALLOW_REMOTE=1 并配合内网或隧道。',
          })
        }
        const session = createSession(account, req.ip ?? '')
        reply.header('set-cookie', [
          clearMemberSessionCookie(),
          sessionCookie(session, requestIsSecure(req.headers as Record<string, unknown>, req.protocol)),
        ])
        return ok({ kind: 'platform', user: session.user, redirect: '/admin' })
      }

      return loginMemberByPassword(deps, req, reply, account, password, verifier, 'unified')
    },
  )

  /**
   * 成员登录后台：和对话页账号密码同一套账号（工号/邮箱/手机号）。
   * 登录成功后签发成员后台 Cookie；没有页面权限的成员即使密码正确也拒绝。
   */
  app.post<{ Body: { account?: string; password?: string; verifier?: string; company?: string } }>(
    '/api/console/member/login',
    async (req, reply) => {
      const payload = await readSecurePayload<{ account?: unknown; password?: unknown; verifier?: unknown }>(req, { allowPlaintext: true })
      const account = String(payload.account ?? '').trim()
      const password = String(payload.password ?? '')
      const verifier = String(payload.verifier ?? '')
      return loginMemberByPassword(deps, req, reply, account, password, verifier, 'web')
    },
  )

  /** 当前后台身份的页面权限；平台管理员返回全量可管理。 */
  app.get('/api/console/access', async (req) => {
    const memberToken = memberSessionFromRequest(req)
    if (memberToken) {
      const session = readConsoleMemberSession(deps.db, req)
      if (!session) throw new EabError(EC.AUTH_REQUIRED, '成员后台会话已失效，请重新登录')
      return ok({
        kind: 'member',
        ...memberPayload(deps.db, session.companyId, session.userId),
        ...accessPayload(deps.db, session.companyId),
      })
    }
    if (isPlatformRequest(req, deps)) {
      const companyId = deps.companyId
      const sections = CONSOLE_PAGE_KEYS.flatMap((page) =>
        consolePageSections(page).map((section) => ({
          page: `${page}:${section.key}`,
          parentPage: page,
          section: section.key,
          canView: true,
          canCreate: true,
          canEdit: true,
          canDelete: true,
          canManage: true,
        })),
      )
      const pages = [
        ...CONSOLE_PAGE_KEYS.map((page) => ({
          page,
          parentPage: page,
          canView: true,
          canCreate: true,
          canEdit: true,
          canDelete: true,
          canManage: true,
        })),
        ...sections,
      ]
      const actionsByPage = {
        ...Object.fromEntries(
          CONSOLE_PAGE_KEYS.map((page) => [page, consolePageActionMetas(page).map((meta) => meta.id)]),
        ),
        ...Object.fromEntries(
          CONSOLE_PAGE_KEYS.flatMap((page) =>
            consolePageSections(page).map((section) => [
              `${page}:${section.key}`,
              section.actions.map((meta) => meta.id),
            ]),
          ),
        ),
      }
      return ok({
        kind: 'platform',
        id: 'console-operator',
        name: '平台管理员',
        displayName: '平台管理员',
        account: deps.config.adminUser,
        roles: ['super_admin'],
        pages,
        allowedPages: [...CONSOLE_PAGE_KEYS],
        managePages: [...CONSOLE_PAGE_KEYS],
        createPages: [...CONSOLE_PAGE_KEYS],
        editPages: [...CONSOLE_PAGE_KEYS],
        deletePages: [...CONSOLE_PAGE_KEYS],
        actionsByPage,
        ...accessPayload(deps.db, companyId),
        canConfigureAccess: true,
      })
    }
    throw new EabError(EC.AUTH_REQUIRED, '请先登录管理后台')
  })

  /** 平台管理员或已授权成员读取某个成员的页面权限。 */
  app.get<{ Params: { userId: string } }>(
    '/api/console/member-console-permissions/:userId',
    async (req) => {
      requireMemberConsoleAdmin(req, deps)
      const userId = req.params.userId
      const person = findPerson(deps.db, userId)
      if (!person) throw new EabError(EC.NOT_FOUND, '成员不存在')
      if (person.companyId !== deps.companyId) throw new EabError(EC.FORBIDDEN, '成员不属于当前实例公司')
      const permissions = readMemberConsolePagePermissions(deps.db, person.companyId, person.id)
      const rolePermissions = readUserRoleConsolePagePermissions(deps.db, person.companyId, person.id)
      return ok({
        user: { id: person.id, name: person.name },
        ...accessPayload(deps.db, person.companyId),
        pages: [...permissions.values()],
        allowedPages: consoleVisibleParentPages(permissions),
        managePages: [...new Set([
          ...consoleActionParentPages(permissions, 'create'),
          ...consoleActionParentPages(permissions, 'edit'),
          ...consoleActionParentPages(permissions, 'delete'),
        ])],
        createPages: consoleActionParentPages(permissions, 'create'),
        editPages: consoleActionParentPages(permissions, 'edit'),
        deletePages: consoleActionParentPages(permissions, 'delete'),
        actionsByPage: consoleActionsByPage(permissions),
        rolePages: [...rolePermissions.values()],
        roleAllowedPages: consoleVisibleParentPages(rolePermissions),
        roleActionsByPage: consoleActionsByPage(rolePermissions),
      })
    },
  )

  /** 平台管理员或已授权成员全量保存某个成员的页面权限；传空数组等于收回全部后台权限。 */
  app.put<{
    Params: { userId: string }
    Body: {
      pages?: Array<{
        page?: string
        section?: string
        canView?: boolean
        canCreate?: boolean
        canEdit?: boolean
        canDelete?: boolean
        canManage?: boolean
      }>
    }
  }>('/api/console/member-console-permissions/:userId', async (req) => {
    const { actorUserId } = requireMemberConsoleAdmin(req, deps)
    const userId = req.params.userId
    const person = findPerson(deps.db, userId)
    if (!person) throw new EabError(EC.NOT_FOUND, '成员不存在')
    if (person.companyId !== deps.companyId) throw new EabError(EC.FORBIDDEN, '成员不属于当前实例公司')
    const entries = Array.isArray(req.body?.pages) ? req.body.pages : []
    const permissions = saveConsolePagePermissions(
      deps.db,
      person.companyId,
      person.id,
      entries.map((item) => ({
        page: String(item.page ?? ''),
        section: item.section ? String(item.section) : undefined,
        canView: item.canView === true,
        canCreate: item.canCreate === true,
        canEdit: item.canEdit === true,
        canDelete: item.canDelete === true,
        canManage: item.canManage === true,
      })),
      actorUserId ?? 'console-operator',
    )
    appendAudit(deps.db, {
      companyId: person.companyId,
      actorUserId,
      action: 'console.member.permissions.update',
      resourceType: 'member',
      resourceId: person.id,
      result: 'success',
      channel: 'web',
      detail: { pages: [...permissions.values()] },
    })
    const rolePermissions = readUserRoleConsolePagePermissions(deps.db, person.companyId, person.id)
    return ok({
      user: { id: person.id, name: person.name },
      ...accessPayload(deps.db, person.companyId),
      pages: [...permissions.values()],
      allowedPages: consoleVisibleParentPages(permissions),
      managePages: [...new Set([
        ...consoleActionParentPages(permissions, 'create'),
        ...consoleActionParentPages(permissions, 'edit'),
        ...consoleActionParentPages(permissions, 'delete'),
      ])],
      createPages: consoleActionParentPages(permissions, 'create'),
      editPages: consoleActionParentPages(permissions, 'edit'),
      deletePages: consoleActionParentPages(permissions, 'delete'),
      actionsByPage: consoleActionsByPage(permissions),
      rolePages: [...rolePermissions.values()],
      roleAllowedPages: consoleVisibleParentPages(rolePermissions),
      roleActionsByPage: consoleActionsByPage(rolePermissions),
    })
  })

  /**
   * 概览聚合：只给概览权限的成员不需要再读 roles/providers/models/channels/plugins 明细。
   */
  app.get('/api/console/overview', async (req) => {
    // 概览里有公司名、成员/部门/模型数、渠道租户名和最近审计动作，不能再匿名返回；
    // 平台超管与服务令牌放行，成员会话由 console-guard 再按 overview 页面权限拦截。
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.AUTH_REQUIRED, '请先登录管理后台')
    }
    const count = (sql: string, ...params: unknown[]): number => {
      try {
        const row = deps.db.prepare(sql).get(...(params as never[])) as { n?: number } | undefined
        return Number(row?.n ?? 0)
      } catch {
        return 0
      }
    }
    const companyId = deps.companyId
    const counts = {
      members: count(
        "SELECT COUNT(*) AS n FROM users WHERE company_id = ? AND deleted_at IS NULL AND status = 'active'",
        companyId,
      ),
      departments: count('SELECT COUNT(*) AS n FROM departments WHERE company_id = ?', companyId),
      roles: count('SELECT COUNT(*) AS n FROM roles WHERE company_id = ?', companyId),
      kbCollections: count('SELECT COUNT(*) AS n FROM kb_collections WHERE company_id = ?', companyId),
      providers: count('SELECT COUNT(*) AS n FROM model_providers WHERE company_id = ?', companyId),
      models: count('SELECT COUNT(*) AS n FROM models WHERE company_id = ?', companyId),
      channels: count('SELECT COUNT(*) AS n FROM channel_configs WHERE company_id = ? AND enabled = 1', companyId),
      plugins: count('SELECT COUNT(*) AS n FROM plugin_installs WHERE removed_at IS NULL'),
      consoleMembers: count('SELECT COUNT(DISTINCT user_id) AS n FROM console_page_permissions WHERE company_id = ?', companyId),
    }
    const channels = deps.db
      .prepare(
        `SELECT provider, enabled, status, tenant_name
           FROM channel_configs WHERE company_id = ?
          ORDER BY provider`,
      )
      .all(companyId) as unknown as Array<{ provider: string; enabled: number; status: string; tenant_name: string | null }>
    let recent: Array<{ action: string; actorName: string | null; result: string; at: number }> = []
    try {
      recent = deps.db
        .prepare(
          `SELECT a.action, a.result, a.created_at AS at, u.name AS actorName
             FROM audit_logs a
             LEFT JOIN users u ON u.id = a.actor_user_id
            WHERE a.company_id = ?
            ORDER BY a.created_at DESC LIMIT 6`,
        )
        .all(companyId) as unknown as typeof recent
    } catch {
      recent = []
    }
    const company = deps.db.prepare('SELECT id, name, status FROM companies WHERE id = ?').get(companyId) as
      | { id: string; name: string; status: string }
      | undefined
    return ok({ company: company ?? null, counts, channels, recent })
  })

  /**
   * 对话页入口：只有成员在当前公司拥有至少一个后台页面权限时才返回 true。
   * 只判断是否显示入口，不签发后台会话；真正进入后台走下面的 SSO 接口。
   */
  app.get('/api/me/console-entry', async (req) => {
    let userId = ''
    try {
      userId = readSessionUserId(deps.db, req) ?? ''
    } catch {
      userId = ''
    }
    const member = userId ? findActivePerson(deps.db, userId) : null
    if (!member || member.companyId !== deps.companyId) {
      return ok({ visible: false, reason: 'not_logged_in' })
    }
    const visible = hasAnyConsolePagePermission(deps.db, member.companyId, member.id)
    return ok({
      visible,
      href: consoleEntryHref(req),
      reason: visible ? 'allowed' : 'no_console_permission',
    })
  })

  /**
   * 从员工对话页直接进入本人管理后台。
   *
   * 员工会话和后台会话是两套 Cookie；只给 `/admin` 链接会把浏览器里残留的
   * 平台管理员身份带过去。这里用当前员工身份签发成员后台会话，并清掉平台
   * 超管 Cookie，保证进入的一定是本人、且只能看到本人被授权的页面。
   */
  app.post('/api/me/console-entry/session', async (req, reply) => {
    if (String(req.headers['x-eab-console-entry'] ?? '') !== '1') {
      throw new EabError(EC.FORBIDDEN, '请从对话页点击“管理后台”进入')
    }
    let userId = ''
    try {
      userId = readSessionUserId(deps.db, req) ?? ''
    } catch {
      userId = ''
    }
    const member = userId ? findActivePerson(deps.db, userId) : null
    if (!member || member.companyId !== deps.companyId) {
      throw new EabError(EC.AUTH_REQUIRED, '员工会话已失效，请重新登录对话页')
    }
    if (!hasAnyConsolePagePermission(deps.db, member.companyId, member.id)) {
      throw new EabError(EC.FORBIDDEN, '当前账号还没有开通管理后台权限', {
        hint: '请联系平台管理员在「成员管理 → 角色权限 → 后台访问」里为你开通页面。',
      })
    }
    const session = createConsoleMemberSession(deps.db, member.id, member.companyId, req)
    reply.header('set-cookie', [clearSessionCookie(), session.cookie])
    appendAudit(deps.db, {
      companyId: member.companyId,
      actorUserId: member.id,
      action: 'console.member.sso',
      resourceType: 'session',
      result: 'success',
      ip: req.ip ?? null,
      channel: 'web',
      detail: { via: 'chat-console-entry' },
    })
    return ok({
      visible: true,
      kind: 'member',
      userId: member.id,
      name: member.name,
      href: consoleEntryHref(req),
    })
  })

  /**
   * 桌面端 / 手机壳的「管理后台」：签发一次性入口地址。
   *
   * 它们没有后台 Cookie，只能拿 Bearer 请求本接口；票据换完即作废，
   * 因此地址泄露也没法复用。
   */
  app.post('/api/me/console-entry/ticket', async (req, reply) => {
    let userId = ''
    try {
      userId = readSessionUserId(deps.db, req) ?? ''
    } catch {
      userId = ''
    }
    const member = userId ? findActivePerson(deps.db, userId) : null
    if (!member || member.companyId !== deps.companyId) {
      throw new EabError(EC.AUTH_REQUIRED, '员工会话已失效，请重新登录对话页')
    }
    if (!hasAnyConsolePagePermission(deps.db, member.companyId, member.id)) {
      throw new EabError(EC.FORBIDDEN, '当前账号还没有开通管理后台权限', {
        hint: '请联系平台管理员在「成员管理 → 角色权限 → 后台访问」里为你开通页面。',
      })
    }
    pruneConsoleEntryTickets()
    const ticket = `cet_${randomUUID().replace(/-/g, '')}`
    const expiresAt = Date.now() + CONSOLE_ENTRY_TTL_MS
    consoleEntryTickets.set(ticket, { memberId: member.id, companyId: member.companyId, expiresAt })
    let url = ''
    try {
      const target = new URL(consoleEntryHref(req))
      target.pathname = '/api/console/entry'
      target.search = `?ticket=${ticket}`
      url = target.toString()
    } catch {
      throw new EabError(EC.VALIDATION, '管理后台地址配置异常，暂时无法打开')
    }
    reply.header('cache-control', 'no-store')
    return ok({ url, expiresAt })
  })

  /** 入口票据换后台会话：成功后直接进 /admin，失败退回后台登录页。 */
  app.get<{ Querystring: { ticket?: string } }>('/api/console/entry', async (req, reply) => {
    pruneConsoleEntryTickets()
    const ticket = String(req.query.ticket ?? '').trim()
    const item = ticket ? consoleEntryTickets.get(ticket) : undefined
    if (ticket) consoleEntryTickets.delete(ticket)
    if (!item || Date.now() > item.expiresAt) return reply.redirect('/admin', 302)
    const member = findActivePerson(deps.db, item.memberId)
    if (!member || member.companyId !== item.companyId) return reply.redirect('/admin', 302)
    const session = createConsoleMemberSession(deps.db, member.id, member.companyId, req)
    reply.header('set-cookie', [clearSessionCookie(), session.cookie])
    appendAudit(deps.db, {
      companyId: member.companyId,
      actorUserId: member.id,
      action: 'console.member.sso',
      resourceType: 'session',
      result: 'success',
      ip: req.ip ?? null,
      channel: 'desktop',
      detail: { via: 'desktop-console-entry' },
    })
    return reply.redirect('/admin', 302)
  })
}
