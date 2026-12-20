/**
 * 员工登录 / 退出 / 会话查询。
 *
 * 与控制台登录（/api/console/login）互不影响：这里签的是组织成员会话。
 * 登录失败 5 次锁 10 分钟，锁定键 = IP + 账号，避免一个账号被全公司试。
 */
import { createHash, randomUUID } from 'node:crypto'
import QRCode from 'qrcode'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { EC, EabError, normalizeMobile } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { wantsSessionToken } from '../auth/client-auth.js'
import { hashClientVerifier, verifyClientVerifier } from '../auth/password.js'
import { resolveSecret } from '../auth/secrets.js'
import {
  SESSION_COOKIE,
  createEmployeeSession,
  readSessionUserId,
  revokeAllSessions,
  revokeCurrentSession,
  sessionExpiryOf,
} from '../auth/employee-session.js'
import { findPerson, roleCodesOf } from '../auth/session.js'
import { refreshDingTalkUserAvatar } from '../dingtalk/dingtalk-avatar.js'
import { clearSessionCookie } from '../console/console-auth.js'
import { createConsoleMemberSession } from '../console/console-member-session.js'
import { hasAnyConsolePagePermission } from '../console/console-permissions.js'
import { effectiveNetwork } from '../network-settings.js'
import { contactViewOf, findUserByLoginAccount } from '../auth/login-identities.js'
import {
  isValidNationalId,
  maskAccount,
  nationalIdDigest,
  nationalIdLast4,
  normalizeNationalId,
} from '../auth/national-id.js'
import { secureLoginPublicKey } from '../auth/secure-login.js'
import { issueEmailCode, verifyEmailCode, assertSendAllowed } from '../auth/email-codes.js'
import { sendMail, isMailConfigured } from '../mailer.js'
import { sendDingTalkText } from '../dingtalk/dingtalk-code-notify.js'
import { readConsoleSettings } from '../settings.js'
import { requestIsSecure } from '../security-headers.js'

const MAX_FAILS = 5
const LOCK_MS = 10 * 60 * 1000
const COOKIE_DAYS = 7

/** 登录响应只返回目录中的公开字段；不把邮箱/手机号等身份属性带进前端。 */
function publicPerson(person: ReturnType<typeof findPerson>) {
  if (!person) return null
  return {
    id: person.id,
    name: person.name,
    title: person.title,
    avatar: person.avatar,
    deptId: person.deptId,
    deptPath: person.deptPath,
    deptName: person.deptName,
    companyId: person.companyId,
    companyName: person.companyName,
  }
}

function failKey(req: FastifyRequest, account: string): string {
  return createHash('sha256').update(`${req.ip ?? '-'}|${account.toLowerCase()}`).digest('hex')
}

function cookieHeader(req: FastifyRequest, value: string, maxAge: number): string {
  const secure = requestIsSecure(req.headers as Record<string, unknown>, req.protocol) ? '; Secure' : ''
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`
}

/* ---------------- 钉钉扫码登录 ---------------- */

const DINGTALK_API = 'https://api.dingtalk.com'
const DINGTALK_OAPI = 'https://oapi.dingtalk.com'
const LOGIN_STATE_TTL_MS = 5 * 60 * 1000

interface DingTalkApp {
  readonly appId: string
  readonly appSecret: string
  readonly tenantId: string | null
  readonly tenantName: string | null
}

interface LoginStateRow {
  readonly id: string
  readonly company_id: string
  readonly provider: string
  readonly state: string
  readonly redirect_path: string
  readonly created_at: number
  readonly expires_at: number
  readonly consumed_at: number | null
}

interface DingTalkMemberRow {
  readonly user_id: string
  readonly name: string
  readonly company_id: string
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 手机端钉钉授权的链路日志。
 *
 * 这条链要跨三次进程（App WebView → 钉钉 → 服务端回调 → App 轮询），真机出问题时
 * 光看数据库只能知道"授权成功了"，看不出 App 到底有没有把结果取走，所以每个节点
 * 都打一行带 ticket 尾号的日志，方便对着时间线排查。
 */
function logMobileAuth(stage: string, detail: Record<string, unknown> = {}): void {
  try {
    console.log(`[mobile-auth] ${stage} ${JSON.stringify(detail)} @${new Date().toISOString()}`)
  } catch {
    /* 日志失败不能影响登录 */
  }
}

function loginErrorPage(message: string, hint = '', title = '钉钉登录未完成', backPath = '/chat'): string {
  // 与「已授权」页同一套版式：钉钉内置 WebView 里来回跳时，两页视觉不该是两套东西。
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" /><meta name="color-scheme" content="light dark" /><title>${escapeHtml(title)}</title>
<style>
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:radial-gradient(120% 80% at 50% 0%,#f3f6f5 0%,#f7f9f8 46%,#f2f5f4 100%);color:#101614;font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
.wrap{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;padding:32px 22px calc(32px + env(safe-area-inset-bottom))}
.card{width:100%;max-width:360px;padding:34px 26px 26px;background:#fff;border:1px solid #eef1ef;border-radius:26px;box-shadow:0 18px 44px rgba(15,107,87,.08),0 2px 6px rgba(16,22,20,.04);animation:rise .4s cubic-bezier(.22,.68,.28,1) both}
@keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
.badge{width:52px;height:52px;margin:0 auto;border-radius:16px;background:#fdf3e7;color:#c47a1e;font:700 26px/52px -apple-system,sans-serif;text-align:center}
h1{margin:18px 0 8px;font-size:19px;line-height:1.35;font-weight:700;letter-spacing:-.3px;text-align:center}
p{margin:0;color:#5f6a67;font-size:14px;line-height:1.72}
.hint{margin-top:10px;font-size:12.5px;color:#9aa3a0}
.btn{display:block;width:100%;margin-top:22px;padding:13px 20px;border-radius:14px;background:#0f6b57;color:#fff;font-size:15px;font-weight:600;text-align:center;text-decoration:none;box-shadow:0 8px 18px rgba(15,107,87,.2);transition:transform .16s ease}
.btn:active{transform:scale(.985)}
.foot{margin:0;color:#b3bab7;font-size:11.5px;letter-spacing:.6px}
@media (prefers-color-scheme:dark){
body{background:radial-gradient(120% 80% at 50% 0%,#132420 0%,#0d1413 52%,#111817 100%);color:#f2f5f4}
.card{background:#161d1b;border-color:#232b29;box-shadow:0 18px 44px rgba(0,0,0,.42)}
.badge{background:#2a2318;color:#e2a44f}
p{color:#b6c0bd}.hint{color:#7f8b88}.foot{color:#5d6764}}
</style></head>
<body><div class="wrap"><div class="card">
<div class="badge">!</div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>${hint ? `<p class="hint">${escapeHtml(hint)}</p>` : ''}
<a class="btn" href="${escapeHtml(backPath)}">返回登录页</a>
</div><p class="foot">EAB · 企业智能体基座</p></div></body></html>`
}

export function publicBaseUrl(req: FastifyRequest, deps: ServerDeps): string {
  // 手机扫码时 OAuth 回调必须能被手机访问，不能落回 127.0.0.1。部署侧只要配置
  // EAB_PUBLIC_URL（局域网 IP 或公网域名），登录二维码和回调就统一走这个地址。
  const configured = process.env.EAB_PUBLIC_URL?.trim()
  if (configured) {
    try {
      return new URL(configured).origin
    } catch {
      // 配置非法时继续按请求 Host 推导，避免登录整体不可用。
    }
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
  const forwardedHost = String(req.headers['x-forwarded-host'] ?? '')
    .split(',')[0]
    .trim()
  const proto = forwardedProto || req.protocol || 'http'
  let host = forwardedHost || String(req.headers.host ?? `127.0.0.1:${deps.config.port}`)
  // 反代（nginx 的 $host）会把端口从 Host / X-Forwarded-Host 里吃掉。手机端实际走
  // :8443 时，回调若落回默认端口 443，钉钉回跳就打到一个手机上打不开的地址，表现为
  // 授权页一直转圈。端口只留在 X-Forwarded-Port 或原始 Host 里时补回来。
  if (!/:\d+$/.test(host)) {
    const forwardedPort = String(req.headers['x-forwarded-port'] ?? '')
      .split(',')[0]
      .trim()
    const hostPort = /:(\d+)$/.exec(String(req.headers.host ?? ''))?.[1] ?? ''
    const port = /^\d+$/.test(forwardedPort) ? forwardedPort : hostPort
    if (port && port !== '80' && port !== '443') host = `${host}:${port}`
  }
  return `${proto}://${host}`
}

/**
 * 手机壳上报的「我连的是哪个地址」（body.origin）。
 *
 * 手机端预置的服务地址可能带端口（https://域名:8443），而反代转发时把端口丢了，
 * 服务端自己推导只能得到 443。回调地址一旦和 App 实际访问的端口不一致，钉钉就把
 * 用户回跳到另一个端口上，登录永远等不到结果。这里只接受同主机、同协议的 origin，
 * 防止被当成任意跳转。
 */
export function reportedClientBase(req: FastifyRequest, deps: ServerDeps, value: unknown): string | undefined {
  const raw = String(value ?? '').trim()
  if (!raw) return undefined
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    return undefined
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return undefined
  if (target.username || target.password || target.pathname !== '/' || target.search || target.hash) return undefined
  let own: URL
  try {
    own = new URL(publicBaseUrl(req, deps))
  } catch {
    return undefined
  }
  if (target.hostname.toLowerCase() !== own.hostname.toLowerCase()) return undefined
  // 只允许 http → https 的升级，不允许把 https 的登录降级成明文
  if (own.protocol === 'https:' && target.protocol !== 'https:') return undefined
  return target.origin
}

function safeRedirectPath(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/chat'
  return raw.slice(0, 200)
}

/**
 * 管理端扫码也复用对话端的钉钉回调（钉钉开放平台只登记了这一个回调地址）。
 * 控制台与对话端是两个端口时，把当前 Host 的端口换成对话端口，避免回调落到
 * 不提供 /api/auth/* 的管理端口上。
 */
function chatCallbackBase(req: FastifyRequest, deps: ServerDeps): string {
  // 显式公网 / 局域网基址原样使用，不再按本机端口改写，避免把 https 域名改成另
  // 一个本地端口。只有按请求 Host 推导时才需要校正到对话端口。
  const configured = process.env.EAB_PUBLIC_URL?.trim()
  if (configured) {
    try {
      return new URL(configured).origin
    } catch {
      // 配置非法时回落到 Host 推导。
    }
  }
  const base = new URL(publicBaseUrl(req, deps))
  const network = effectiveNetwork(deps.config)
  if (base.port && network.chatPort) base.port = String(network.chatPort)
  return base.origin
}

/** 管理端扫码如果走了浏览器重定向回调（不是内嵌 SDK 回调），要把用户送回管理端口。 */
function adminBaseUrl(req: FastifyRequest, deps: ServerDeps): string {
  // 同源 /admin 反代时，后台回调必须回到配置的公网站点根。
  if (deps.config.adminPublicUrl) return new URL(deps.config.adminPublicUrl).origin
  const base = new URL(publicBaseUrl(req, deps))
  const network = effectiveNetwork(deps.config)
  if (base.port && network.adminPort) base.port = String(network.adminPort)
  return base.origin
}

/**
 * 扫码身份确认后，统一签发「成员后台会话」。
 * 内嵌二维码 exchange 与浏览器重定向 callback 共用这一套权限校验和审计。
 */
function completeConsoleMemberLogin(
  reply: FastifyReply,
  deps: ServerDeps,
  req: FastifyRequest,
  companyId: string,
  member: DingTalkMemberRow,
  profile: { unionId?: string },
  externalUserId: string,
  mode: 'console-embedded-qr' | 'console-redirect-qr' | 'console-sso-redirect',
  provider: 'dingtalk' | 'feishu' | 'wecom' = 'dingtalk',
): void {
  const providerLabel = provider === 'feishu' ? '飞书' : provider === 'wecom' ? '企业微信' : '钉钉'
  const companyStatus = deps.db.prepare('SELECT status FROM companies WHERE id = ?').get(companyId) as
    | { status?: string }
    | undefined
  if (companyStatus?.status === 'suspended') {
    throw new EabError(EC.FORBIDDEN, '当前公司已停用，暂时不能登录管理后台')
  }
  if (!hasAnyConsolePagePermission(deps.db, companyId, member.user_id)) {
    throw new EabError(EC.FORBIDDEN, `你没有权限进入管理后台：该${providerLabel}成员还没有开通后台页面权限`, {
      hint: '请联系平台管理员，在「成员管理 → 角色权限 → 后台访问」给角色配置至少一个页面，或保留该成员的个人页面配置。',
    })
  }
  const session = createConsoleMemberSession(deps.db, member.user_id, companyId, req)
  // 清掉平台超管 Cookie，避免同一个浏览器把两种身份叠在一起。
  reply.header('set-cookie', [clearSessionCookie(), session.cookie])
  appendAudit(deps.db, {
    companyId,
    actorUserId: member.user_id,
    action: 'console.member.login',
    resourceType: 'session',
    result: 'success',
    ip: req.ip ?? null,
    channel: provider,
    detail: {
      provider,
      externalUserId,
      ...(profile.unionId ? { unionId: profile.unionId } : {}),
      mode,
    },
  })
}

function dingtalkAppOf(deps: ServerDeps, companyId: string): DingTalkApp {
  const row = deps.db
    .prepare(
      `SELECT app_id, secret_ref, tenant_id, tenant_name, enabled, status
         FROM channel_configs
        WHERE company_id = ? AND provider = 'dingtalk'`,
    )
    .get(companyId) as
    | {
        app_id: string | null
        secret_ref: string | null
        tenant_id: string | null
        tenant_name: string | null
        enabled: number
        status: string
      }
    | undefined
  if (!row?.app_id || !row.secret_ref) {
    throw new EabError(EC.VALIDATION, '这家公司还没有绑定钉钉应用，无法扫码登录', {
      hint: '先让公司管理员在控制台「渠道」里用钉钉 AppKey / AppSecret 完成绑定并同步组织架构。',
    })
  }
  const appSecret = resolveSecret(deps.config.dbPath, row.secret_ref)
  if (!appSecret) {
    throw new EabError(EC.VALIDATION, '钉钉应用密钥没有注入到当前服务器', {
      hint: '检查 .eab-dev/secrets.json 里对应的 secret 引用，或重新保存一次 AppSecret。',
    })
  }
  return {
    appId: row.app_id,
    appSecret,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
  }
}

type SsoProvider = 'dingtalk' | 'feishu' | 'wecom'

interface SsoChannelConfig {
  readonly provider: SsoProvider
  readonly appId: string
  readonly corpId: string
  readonly agentId: string
  readonly appSecret: string
  readonly tenantName: string
}

interface ChannelConfigRow {
  readonly provider: string
  readonly enabled: number
  readonly status: string
  readonly app_id: string | null
  readonly agent_id: string | null
  readonly corp_id: string | null
  readonly secret_ref: string | null
  readonly tenant_name: string | null
}

function channelConfigOf(deps: ServerDeps, companyId: string, provider: SsoProvider): ChannelConfigRow | undefined {
  return deps.db
    .prepare(
      `SELECT provider, enabled, status, app_id, agent_id, corp_id, secret_ref, tenant_name
         FROM channel_configs
        WHERE company_id = ? AND provider = ?`,
    )
    .get(companyId, provider) as ChannelConfigRow | undefined
}

/**
 * 三种渠道的登录配置口径不同：
 * - 钉钉 / 飞书用 AppID + AppSecret；
 * - 企业微信走企业应用 OAuth，用 CorpID + AgentID + Secret，不要求填 AppID。
 */
function ssoChannelOf(deps: ServerDeps, companyId: string, provider: SsoProvider): SsoChannelConfig {
  const row = channelConfigOf(deps, companyId, provider)
  if (!row || !row.enabled || row.status !== 'bound') {
    throw new EabError(EC.VALIDATION, `这家公司还没有绑定${ssoProviderLabel(provider)}，无法扫码登录`, {
      hint: `先让公司管理员在控制台「连接与平台 → 渠道接入」完成${ssoProviderLabel(provider)}绑定并同步组织架构。`,
    })
  }
  const appId = String(row.app_id || '')
  const corpId = String(row.corp_id || '') || appId
  const agentId = String(row.agent_id || '')
  const configured =
    provider === 'wecom' ? Boolean(corpId && agentId && row.secret_ref) : Boolean(appId && row.secret_ref)
  if (!configured) {
    throw new EabError(EC.VALIDATION, `${ssoProviderLabel(provider)}扫码登录配置不完整`, {
      hint:
        provider === 'wecom'
          ? '企业微信需要填写企业 CorpID、应用 AgentID 和 Secret 后才能扫码登录。'
          : `需要填写${ssoProviderLabel(provider)}应用 AppID 和 AppSecret。`,
    })
  }
  const appSecret = resolveSecret(deps.config.dbPath, row.secret_ref)
  if (!appSecret) {
    throw new EabError(EC.VALIDATION, `${ssoProviderLabel(provider)}应用密钥没有注入到当前服务器`, {
      hint: '检查 .eab-dev/secrets.json 里对应的 secret 引用，或重新保存一次应用密钥。',
    })
  }
  return {
    provider,
    appId,
    corpId,
    agentId,
    appSecret,
    tenantName: String(row.tenant_name || '').trim(),
  }
}

function ssoProviderLabel(provider: SsoProvider): string {
  return provider === 'feishu' ? '飞书' : provider === 'wecom' ? '企业微信' : '钉钉'
}

function ssoProviderConfigured(
  deps: ServerDeps,
  row: ChannelConfigRow | undefined,
  provider: SsoProvider,
): boolean {
  if (!row || row.enabled !== 1 || row.status !== 'bound' || !row.secret_ref) return false
  if (!resolveSecret(deps.config.dbPath, row.secret_ref)) return false
  if (provider === 'wecom') return Boolean((row.corp_id || row.app_id) && row.agent_id)
  return Boolean(row.app_id)
}

function ssoMethodPayload(
  req: FastifyRequest,
  deps: ServerDeps,
  companyId: string,
  provider: SsoProvider,
): {
  provider: SsoProvider
  label: string
  configured: boolean
  tenantName: string | null
  appId: string | null
  callback: string
  mode: 'sdk' | 'qrcode'
} {
  const row = channelConfigOf(deps, companyId, provider)
  return {
    provider,
    label: ssoProviderLabel(provider),
    configured: ssoProviderConfigured(deps, row, provider),
    tenantName: row?.tenant_name ?? null,
    appId: row?.app_id ?? null,
    callback: `${chatCallbackBase(req, deps)}/api/auth/${provider}/callback`,
    mode: provider === 'wecom' ? 'qrcode' : 'sdk',
  }
}

async function readSsoJson(
  provider: SsoProvider,
  url: string,
  init?: RequestInit,
  stage = '',
): Promise<Record<string, unknown>> {
  const label = ssoProviderLabel(provider)
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    throw new EabError(EC.INTERNAL, `${label}接口返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`)
  }
  const code = Number(body.code ?? body.errcode ?? 0)
  if (!res.ok || code !== 0) {
    const message = String(body.msg ?? body.message ?? body.error_description ?? body.errmsg ?? text).slice(0, 240)
    throw new EabError(EC.INTERNAL, `${stage ? `${stage}：` : ''}${label}接口失败${code ? `（${code}）` : ''}：${message}`, {
      hint: `检查${label}应用的密钥、回调地址与接口权限是否已生效。`,
      details: { status: res.status, code },
    })
  }
  return body
}

/** 渠道身份登录：优先按同步时写入的 external_user_id 精确匹配，飞书再用 union_id 兜底。 */
function findSsoMember(
  deps: ServerDeps,
  companyId: string,
  provider: SsoProvider,
  externalUserId: string,
  unionId = '',
): DingTalkMemberRow | undefined {
  const base = `
    SELECT ui.user_id, u.name, u.company_id
      FROM user_identities ui
      JOIN users u ON u.id = ui.user_id
     WHERE ui.provider = ?
       AND u.company_id = ?
       AND u.deleted_at IS NULL
       AND u.disabled_at IS NULL
       AND u.status = 'active'`
  if (externalUserId) {
    const exact = deps.db
      .prepare(`${base} AND ui.external_user_id = ? LIMIT 1`)
      .get(provider, companyId, externalUserId) as DingTalkMemberRow | undefined
    if (exact) return exact
  }
  if (unionId) {
    return deps.db
      .prepare(`${base} AND ui.union_id = ? LIMIT 1`)
      .get(provider, companyId, unionId) as DingTalkMemberRow | undefined
  }
  return undefined
}

async function feishuIdentityByCode(
  config: SsoChannelConfig,
  code: string,
  redirectUri: string,
): Promise<{ externalUserId: string; unionId: string; name: string }> {
  const tokenBody = await readSsoJson(
    'feishu',
    'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: config.appId,
        client_secret: config.appSecret,
        code,
        redirect_uri: redirectUri,
      }),
    },
    '换取飞书用户令牌',
  )
  const accessToken = String(tokenBody.access_token || '')
  if (!accessToken) throw new EabError(EC.INTERNAL, '飞书没有返回 user_access_token')

  const profileBody = await readSsoJson(
    'feishu',
    'https://open.feishu.cn/open-apis/authen/v1/user_info',
    { headers: { authorization: `Bearer ${accessToken}` } },
    '读取飞书用户信息',
  )
  const data = (profileBody.data ?? {}) as { open_id?: unknown; union_id?: unknown; name?: unknown }
  const openId = typeof data.open_id === 'string' ? data.open_id : ''
  if (!openId) throw new EabError(EC.INTERNAL, '飞书用户信息里没有 open_id，无法定位企业成员')
  return {
    externalUserId: openId,
    unionId: typeof data.union_id === 'string' ? data.union_id : '',
    name: typeof data.name === 'string' ? data.name : '',
  }
}

async function wecomIdentityByCode(
  config: SsoChannelConfig,
  code: string,
): Promise<{ externalUserId: string; name: string }> {
  const tokenUrl = new URL('https://qyapi.weixin.qq.com/cgi-bin/gettoken')
  tokenUrl.searchParams.set('corpid', config.corpId)
  tokenUrl.searchParams.set('corpsecret', config.appSecret)
  const tokenBody = await readSsoJson('wecom', tokenUrl.toString(), undefined, '获取企业微信 access_token')
  const accessToken = String(tokenBody.access_token || '')
  if (!accessToken) throw new EabError(EC.INTERNAL, '企业微信没有返回 access_token')

  const infoUrl = new URL('https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo')
  infoUrl.searchParams.set('access_token', accessToken)
  infoUrl.searchParams.set('code', code)
  const infoBody = await readSsoJson('wecom', infoUrl.toString(), undefined, '读取企业微信用户身份')
  const userInfo = (infoBody.user_info ?? {}) as { userid?: unknown; UserId?: unknown }
  const userId =
    (typeof infoBody.userid === 'string' && infoBody.userid) ||
    (typeof infoBody.UserId === 'string' && infoBody.UserId) ||
    (typeof userInfo.userid === 'string' && userInfo.userid) ||
    (typeof userInfo.UserId === 'string' && userInfo.UserId) ||
    ''
  if (!userId) {
    throw new EabError(EC.INTERNAL, '企业微信没有返回 userid，无法定位企业成员', {
      hint: '确认扫码成员属于该企业应用可见范围，而不是外部联系人。',
    })
  }
  return { externalUserId: userId, name: typeof infoBody.name === 'string' ? infoBody.name : '' }
}

async function readDingTalkJson(
  url: string,
  init?: RequestInit,
  stage = '',
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    throw new EabError(EC.INTERNAL, `钉钉接口返回非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`)
  }
  if (!res.ok) {
    const message = String(body.message ?? body.errmsg ?? text).slice(0, 240)
    const denied = (body.AccessDeniedDetail ?? body.accessDeniedDetail) as
      | { requiredScopes?: unknown }
      | undefined
    const required = Array.isArray(denied?.requiredScopes)
      ? denied.requiredScopes.map((item) => String(item)).filter(Boolean)
      : []
    const code = typeof body.code === 'string' ? body.code : ''
    const parts = [
      stage ? `${stage}：` : '',
      `钉钉接口 HTTP ${res.status}：${message}`,
      code ? `（${code}）` : '',
      required.length ? `，缺少权限点 ${required.join('、')}` : '',
    ]
    throw new EabError(EC.INTERNAL, parts.join(''), {
      hint: required.length
        ? `在钉钉开放平台「权限管理」搜索 ${required.join('、')} 并开通，然后发布一个新版本让权限生效。`
        : '检查钉钉应用的接口权限与版本是否已发布生效。',
      details: { status: res.status, code, requiredScopes: required },
    })
  }
  return body
}

async function dingtalkAppAccessToken(app: DingTalkApp): Promise<string> {
  const body = await readDingTalkJson(
    `${DINGTALK_API}/v1.0/oauth2/accessToken`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: app.appId, appSecret: app.appSecret }),
    },
    '获取应用 accessToken',
  )
  const token = typeof body.accessToken === 'string' ? body.accessToken : ''
  if (!token) throw new EabError(EC.INTERNAL, '钉钉没有返回应用 accessToken')
  return token
}

async function dingtalkUserAccessToken(app: DingTalkApp, code: string): Promise<string> {
  const body = await readDingTalkJson(
    `${DINGTALK_API}/v1.0/oauth2/userAccessToken`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: app.appId,
        clientSecret: app.appSecret,
        code,
        grantType: 'authorization_code',
      }),
    },
    '换取用户 accessToken',
  )
  const token = typeof body.accessToken === 'string' ? body.accessToken : ''
  if (!token) throw new EabError(EC.INTERNAL, '钉钉没有返回用户 accessToken')
  return token
}

async function dingtalkUserProfile(userAccessToken: string): Promise<{ unionId: string; openId: string; nick: string }> {
  const body = await readDingTalkJson(
    `${DINGTALK_API}/v1.0/contact/users/me`,
    { headers: { 'x-acs-dingtalk-access-token': userAccessToken } },
    '读取钉钉用户信息',
  )
  const unionId = typeof body.unionId === 'string' ? body.unionId : typeof body.unionid === 'string' ? body.unionid : ''
  const openId = typeof body.openId === 'string' ? body.openId : typeof body.openid === 'string' ? body.openid : ''
  const nick = typeof body.nick === 'string' ? body.nick : ''
  if (!unionId) throw new EabError(EC.INTERNAL, '钉钉用户信息里没有 unionId，无法定位企业成员')
  return { unionId, openId, nick }
}

async function dingtalkUserProfileBySns(
  app: DingTalkApp,
  code: string,
): Promise<{ unionId: string; openId: string; nick: string }> {
  /**
   * 换机器人后新应用常常没有「通讯录个人信息读权限」（/contact/users/me 直接 403）。
   * 这个老 SNS 接口只要应用本身能登录就能拿到 unionId，再用组织同步时存下的 union_id
   * 定位成员；这样换机器人不会把扫码登录一起弄坏。
   */
  const appToken = await dingtalkAppAccessToken(app)
  const body = await readDingTalkJson(
    `${DINGTALK_OAPI}/sns/getuserinfo_bycode?access_token=${encodeURIComponent(appToken)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tmp_auth_code: code }),
    },
    '读取钉钉扫码用户信息',
  )
  const errcode = Number(body.errcode ?? 0)
  if (errcode !== 0) {
    throw new EabError(EC.INTERNAL, `钉钉 SNS 登录失败 ${errcode}：${String(body.errmsg ?? '')}`)
  }
  const info = (body.user_info ?? {}) as { unionid?: unknown; openid?: unknown; nick?: unknown }
  const unionId = typeof info.unionid === 'string' ? info.unionid : ''
  const openId = typeof info.openid === 'string' ? info.openid : ''
  const nick = typeof info.nick === 'string' ? info.nick : ''
  if (!unionId) throw new EabError(EC.INTERNAL, '钉钉 SNS 用户信息里没有 unionId')
  return { unionId, openId, nick }
}

function dingtalkPermissionDenied(error: unknown): boolean {
  if (!(error instanceof EabError)) return false
  const details = error.details as { status?: number } | undefined
  return (
    details?.status === 403 ||
    /HTTP 403|AccessTokenPermissionDenied|没有调用该接口的权限/.test(error.message)
  )
}

async function dingtalkUserIdByUnionId(appToken: string, unionId: string): Promise<string> {
  const body = await readDingTalkJson(
    `${DINGTALK_OAPI}/topapi/user/getbyunionid?access_token=${encodeURIComponent(appToken)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unionid: unionId }),
    },
    '按 unionId 查企业 UserID',
  )
  const errcode = Number(body.errcode ?? 0)
  if (errcode !== 0) {
    throw new EabError(EC.INTERNAL, `钉钉 getbyunionid 失败 ${errcode}：${String(body.errmsg ?? '')}`)
  }
  const result = (body.result ?? {}) as { userid?: unknown }
  const userId = typeof result.userid === 'string' ? result.userid : ''
  if (!userId) throw new EabError(EC.INTERNAL, '钉钉没有返回企业 UserID')
  return userId
}

function findDingTalkMember(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  unionId: string,
): DingTalkMemberRow | undefined {
  const base = `
    SELECT ui.user_id, u.name, u.company_id
      FROM user_identities ui
      JOIN users u ON u.id = ui.user_id
     WHERE ui.provider = 'dingtalk'
       AND u.company_id = ?
       AND u.deleted_at IS NULL
       AND u.disabled_at IS NULL
       AND u.status = 'active'`
  if (userId) {
    const exact = deps.db
      .prepare(`${base} AND ui.external_user_id = ? LIMIT 1`)
      .get(companyId, userId) as DingTalkMemberRow | undefined
    if (exact) return exact
  }
  if (unionId) {
    return deps.db
      .prepare(`${base} AND ui.union_id = ? LIMIT 1`)
      .get(companyId, unionId) as DingTalkMemberRow | undefined
  }
  return undefined
}

function dingtalkPermissionApplyUrl(appId: string): string {
  return `https://open-dev.dingtalk.com/appscope/apply?content=${encodeURIComponent(`${appId}#Contact.User.Read`)}`
}

/** 用钉钉授权码换出 unionId / 企业 UserID，并定位到本公司的成员。 */
async function dingtalkIdentityByCode(
  deps: ServerDeps,
  companyId: string,
  code: string,
): Promise<{
  profile: { unionId: string; openId: string; nick: string }
  externalUserId: string
  member: DingTalkMemberRow | undefined
}> {
  const app = dingtalkAppOf(deps, companyId)
  const userAccessToken = await dingtalkUserAccessToken(app, code)
  let profile: { unionId: string; openId: string; nick: string }
  try {
    profile = await dingtalkUserProfile(userAccessToken)
  } catch (error) {
    /**
     * 新机器人经常没有 Contact.User.Read，/contact/users/me 会直接 403。
     * 不论这里是什么错误，都先尝试老 SNS 接口换 unionId；SNS 成功就不再把
     * 权限问题暴露给扫码用户。SNS 也失败时，403 才转成可行动提示。
     */
    try {
      console.info('[eab] 钉钉 /contact/users/me 不可用，改用 SNS 换 unionId')
      profile = await dingtalkUserProfileBySns(app, code)
    } catch {
      if (!dingtalkPermissionDenied(error)) throw error
      throw new EabError(
        EC.FORBIDDEN,
        '扫码登录需要钉钉「通讯录个人信息读权限（Contact.User.Read）」，请开通并发布新版本后再扫。',
        {
          hint: '开通权限后必须发布一个新版本，权限才会对线上应用生效。',
          details: { applyUrl: dingtalkPermissionApplyUrl(app.appId) },
        },
      )
    }
  }
  let externalUserId = ''
  try {
    const appToken = await dingtalkAppAccessToken(app)
    externalUserId = await dingtalkUserIdByUnionId(appToken, profile.unionId)
  } catch (error) {
    /**
     * 新机器人可能没有通讯录权限（getbyunionid 返回 60011 时仍是 HTTP 200，
     * 在这里表现为错误码而不是 403）。登录只依赖 unionId + 同步时写入的
     * user_identities.union_id，因此这一步拿不到企业 UserID 也不应中断登录。
     */
    console.warn('[eab] 钉钉按 unionId 反查 UserID 失败，改用 union_id 匹配：', (error as Error).message)
  }
  return {
    profile,
    externalUserId,
    member: findDingTalkMember(deps, companyId, externalUserId, profile.unionId),
  }
}

/** 校验并一次性消费扫码登录 state，避免同一个授权码被重放。 */
function consumeLoginState(
  deps: ServerDeps,
  companyId: string,
  state: string,
): { redirect_path: string | null } {
  const row = deps.db
    .prepare(
      `SELECT id, redirect_path, expires_at, consumed_at
         FROM auth_login_states
        WHERE company_id = ? AND provider = 'dingtalk' AND state = ?
        LIMIT 1`,
    )
    .get(companyId, state) as
    | { id: string; redirect_path: string | null; expires_at: number; consumed_at: number | null }
    | undefined
  if (!row) throw new EabError(EC.NOT_FOUND, '登录状态不存在或已失效，请重新扫码')
  if (row.consumed_at) throw new EabError(EC.VALIDATION, '这个二维码已经使用过，请重新扫码')
  if (Date.now() > row.expires_at) throw new EabError(EC.VALIDATION, '二维码已过期，请重新扫码')
  deps.db
    .prepare('UPDATE auth_login_states SET consumed_at = ? WHERE id = ?')
    .run(Date.now(), row.id)
  return { redirect_path: row.redirect_path }
}

function checkLock(db: ServerDeps['db'], key: string): void {
  const row = db
    .prepare('SELECT fail_count, locked_until FROM login_attempts WHERE key = ?')
    .get(key) as { fail_count: number; locked_until: number | null } | undefined
  if (row?.locked_until && row.locked_until > Date.now()) {
    const minutes = Math.ceil((row.locked_until - Date.now()) / 60_000)
    throw new EabError(EC.RATE_LIMITED, `登录失败次数过多，请 ${minutes} 分钟后再试`, {
      hint: '忘记密码请联系管理员重置；管理员可在控制台「组织架构」重置成员密码',
    })
  }
}

function recordFail(db: ServerDeps['db'], key: string): void {
  const now = Date.now()
  const row = db
    .prepare('SELECT fail_count FROM login_attempts WHERE key = ?')
    .get(key) as { fail_count: number } | undefined
  const count = (row?.fail_count ?? 0) + 1
  const lockedUntil = count >= MAX_FAILS ? now + LOCK_MS : null
  db.prepare(
    `INSERT INTO login_attempts (key, fail_count, locked_until, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET fail_count = excluded.fail_count,
       locked_until = excluded.locked_until, updated_at = excluded.updated_at`,
  ).run(key, count, lockedUntil, now)
}

function clearFails(db: ServerDeps['db'], key: string): void {
  db.prepare('DELETE FROM login_attempts WHERE key = ?').run(key)
}

/**
 * 钉钉授权地址的唯一口径：网页扫码、管理台跳转、手机 App 深链全都走这里。
 *
 * 钉钉官方只支持两种 scope（`openid` / `openid corpid`）。配了企业 corpId 时一并要组织：
 * 授权页会锁到这家企业，回调换 token 也带回 corpId；不配就只取用户身份。
 * 两端口径必须一致 —— 否则同一家公司在网页端要「组织授权」、在手机端只认「用户身份」，
 * 授权页长得不一样，后续想用组织信息时手机端的授权还不够用。
 */
export const DINGTALK_AUTH_ENDPOINT = 'https://login.dingtalk.com/oauth2/auth'
/** scope 含 corpid 时钉钉要求同时给 org_type 与 corpId；线上一直是这个值（钉钉按内部组织处理） */
export const DINGTALK_ORG_TYPE = 'internal'

export function dingtalkAuthorizeScope(corpId: string | null | undefined): string {
  return String(corpId ?? '').trim() ? 'openid corpid' : 'openid'
}

export function dingtalkAuthorizeUrl(input: {
  appId: string
  corpId?: string | null
  callback: string
  state: string
}): string {
  const corpId = String(input.corpId ?? '').trim()
  const url = new URL(DINGTALK_AUTH_ENDPOINT)
  url.searchParams.set('redirect_uri', input.callback)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.appId)
  url.searchParams.set('scope', dingtalkAuthorizeScope(corpId))
  url.searchParams.set('state', input.state)
  url.searchParams.set('prompt', 'consent')
  if (corpId) {
    url.searchParams.set('corpId', corpId)
    url.searchParams.set('org_type', DINGTALK_ORG_TYPE)
  }
  // searchParams 把空格编成 +，钉钉那边按 %20 认得更稳
  return url.toString().replace('scope=openid+corpid', 'scope=openid%20corpid')
}

/**
 * 生成一次扫码登录的 state 与授权地址。
 *
 * 抽出来给两个入口共用：/start（管理台跳转）和 /qr（直接出二维码图片）。
 * 回调地址按当前请求的 Host 推导，因此本地 127.0.0.1、局域网 IP、公网域名
 * 都会自动使用“用户此刻访问的那个地址”，不需要额外配置域名。
 */
function beginDingTalkLogin(
  req: FastifyRequest,
  deps: ServerDeps,
  companyId: string,
  redirectPath: string,
  callbackBaseUrl?: string,
  callbackPath = '/api/auth/dingtalk/callback',
): {
  url: string
  state: string
  companyId: string
  companyName: string
  appId: string
  corpId: string | null
  expiresAt: number
  expiresIn: number
  callback: string
} {
  const company = deps.db.prepare('SELECT id FROM companies WHERE id = ? AND deleted_at IS NULL').get(companyId)
  if (!company) throw new EabError(EC.NOT_FOUND, '公司不存在或已删除')
  const app = dingtalkAppOf(deps, companyId)

  const now = Date.now()
  const state = `dts_${randomUUID().replace(/-/g, '')}`
  const id = `als_${randomUUID().replace(/-/g, '')}`
  deps.db
    .prepare(
      `INSERT INTO auth_login_states
         (id, company_id, provider, state, redirect_path, created_at, expires_at, consumed_at)
       VALUES (?, ?, 'dingtalk', ?, ?, ?, ?, NULL)`,
    )
    .run(id, companyId, state, redirectPath, now, now + LOGIN_STATE_TTL_MS)

  // 同一家公司只保留最近 20 条待扫 state，避免表无限增长
  deps.db
    .prepare(
      `DELETE FROM auth_login_states
        WHERE company_id = ? AND provider = 'dingtalk' AND consumed_at IS NULL
          AND id NOT IN (
            SELECT id FROM auth_login_states
             WHERE company_id = ? AND provider = 'dingtalk' AND consumed_at IS NULL
             ORDER BY created_at DESC LIMIT 20
          )`,
    )
    .run(companyId, companyId)

  const callback = `${callbackBaseUrl || publicBaseUrl(req, deps)}${callbackPath}`
  const corpId = String(app.tenantId ?? '').trim()
  const url = dingtalkAuthorizeUrl({ appId: app.appId, corpId, callback, state })

  return {
    url: url.toString(),
    state,
    companyId,
    companyName: app.tenantName ?? '',
    appId: app.appId,
    corpId: app.tenantId,
    expiresAt: now + LOGIN_STATE_TTL_MS,
    expiresIn: LOGIN_STATE_TTL_MS,
    callback,
  }
}

function storeSsoLoginState(
  deps: ServerDeps,
  companyId: string,
  provider: SsoProvider,
  state: string,
  redirectPath: string,
): void {
  const now = Date.now()
  deps.db
    .prepare(
      `INSERT INTO auth_login_states
         (id, company_id, provider, state, redirect_path, created_at, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(`als_${randomUUID().replace(/-/g, '')}`, companyId, provider, state, redirectPath, now, now + LOGIN_STATE_TTL_MS)
  deps.db
    .prepare(
      `DELETE FROM auth_login_states
        WHERE company_id = ? AND provider = ? AND consumed_at IS NULL
          AND id NOT IN (
            SELECT id FROM auth_login_states
             WHERE company_id = ? AND provider = ? AND consumed_at IS NULL
             ORDER BY created_at DESC LIMIT 20
          )`,
    )
    .run(companyId, provider, companyId, provider)
}

function beginFeishuLogin(
  req: FastifyRequest,
  deps: ServerDeps,
  companyId: string,
  redirectPath: string,
  callbackBaseUrl?: string,
): { url: string; state: string; appId: string; callback: string; expiresAt: number; tenantName: string } {
  const config = ssoChannelOf(deps, companyId, 'feishu')
  const state = `fss_${randomUUID().replace(/-/g, '')}`
  storeSsoLoginState(deps, companyId, 'feishu', state, redirectPath)
  const callback = `${callbackBaseUrl || publicBaseUrl(req, deps)}/api/auth/feishu/callback`
  const url = new URL('https://passport.feishu.cn/suite/passport/oauth/authorize')
  url.searchParams.set('client_id', config.appId)
  url.searchParams.set('redirect_uri', callback)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', state)
  return {
    url: url.toString(),
    state,
    appId: config.appId,
    callback,
    expiresAt: Date.now() + LOGIN_STATE_TTL_MS,
    tenantName: config.tenantName,
  }
}

function beginWecomLogin(
  req: FastifyRequest,
  deps: ServerDeps,
  companyId: string,
  redirectPath: string,
  callbackBaseUrl?: string,
): { url: string; state: string; callback: string; expiresAt: number; tenantName: string } {
  const config = ssoChannelOf(deps, companyId, 'wecom')
  const state = `wcs_${randomUUID().replace(/-/g, '')}`
  storeSsoLoginState(deps, companyId, 'wecom', state, redirectPath)
  const callback = `${callbackBaseUrl || publicBaseUrl(req, deps)}/api/auth/wecom/callback`
  const url = new URL('https://open.work.weixin.qq.com/wwopen/sso/qrConnect')
  url.searchParams.set('appid', config.corpId)
  url.searchParams.set('agentid', config.agentId)
  url.searchParams.set('redirect_uri', callback)
  url.searchParams.set('state', state)
  return {
    url: url.toString(),
    state,
    callback,
    expiresAt: Date.now() + LOGIN_STATE_TTL_MS,
    tenantName: config.tenantName,
  }
}

export function registerAuthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const QR_TICKET_TTL_MS = 5 * 60 * 1000
  const ssoQrTickets = new Map<
    string,
    {
      provider: SsoProvider
      token: string
      person: unknown
      expiresAt: number
      createdAt: number
      error: string
    }
  >()
  const pruneSsoQrTickets = (now = Date.now()) => {
    for (const [key, item] of ssoQrTickets) {
      if (now - item.createdAt > QR_TICKET_TTL_MS) ssoQrTickets.delete(key)
    }
  }
  const qrTicketKey = (redirectPath: string): string =>
    redirectPath.startsWith('qr:') ? redirectPath.slice('qr:'.length) : ''
  const rememberQrTicket = (ticket: string, provider: SsoProvider, expiresAt: number) => {
    ssoQrTickets.set(ticket, {
      provider,
      token: '',
      person: null,
      expiresAt,
      createdAt: Date.now(),
      error: '',
    })
  }
  const completeQrTicket = (
    redirectPath: string,
    token: string,
    person: unknown,
    expiresAt: number,
  ): boolean => {
    const ticket = qrTicketKey(redirectPath)
    if (!ticket) return false
    const current = ssoQrTickets.get(ticket)
    if (!current) return false
    ssoQrTickets.set(ticket, { ...current, token, person, expiresAt })
    return true
  }
  const failQrTicket = (redirectPath: string, message: string): boolean => {
    const ticket = qrTicketKey(redirectPath)
    if (!ticket) return false
    const current = ssoQrTickets.get(ticket)
    if (!current) return false
    ssoQrTickets.set(ticket, { ...current, error: message })
    return true
  }
  const qrLoginDonePage = (provider: SsoProvider) =>
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />` +
    `<meta name="viewport" content="width=device-width,initial-scale=1" /><title>扫码成功</title>` +
    `<style>html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;` +
    `background:#f7f8f9;font:16px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2329}` +
    `.card{max-width:330px;padding:32px 28px;text-align:center;background:#fff;border:1px solid #e5e6eb;border-radius:20px}` +
    `.mark{width:56px;height:56px;margin:0 auto 18px;border-radius:16px;background:#0f6b57;color:#fff;` +
    `font:700 18px/56px -apple-system,sans-serif}h1{margin:0 0 8px;font-size:19px}` +
    `p{margin:0;color:#666;font-size:14px}.hint{margin-top:10px;color:#8a8f99;font-size:13px}` +
    `</style></head><body><div class="card"><div class="mark">EAB</div>` +
    `<h1>${ssoProviderLabel(provider)}授权成功</h1><p>登录页正在完成登录，请回到原来的设备。</p>` +
    `<p class="hint">这个页面可以直接关闭。</p></div></body></html>`

  /**
   * 内嵌扫码票据：二维码由登录页自己的 iframe 渲染，授权码直接回这个页面换会话。
   *
   * 走这条路径时手机只在钉钉里确认授权，不需要手机能打开 EAB，
   * 因此本机 / 内网 / 没有 IPv6 的部署也能扫码登录。
   */
  const EMBED_TICKET_TTL_MS = 6 * 60 * 1000
  const ssoEmbedTickets = new Map<
    string,
    {
      state: string
      appId: string
      corpId: string | null
      callback: string
      expiresAt: number
    }
  >()
  const pruneEmbedTickets = (now = Date.now()) => {
    for (const [key, item] of ssoEmbedTickets) {
      if (now > item.expiresAt + EMBED_TICKET_TTL_MS) ssoEmbedTickets.delete(key)
    }
  }

  /** 内嵌扫码页：只放二维码本体，失败文案用一行灰字。 */
  const dingTalkEmbedPage = (payload: {
    state: string
    appId: string
    corpId: string | null
    callback: string
  }): string => {
    const config = JSON.stringify({
      state: payload.state,
      appId: payload.appId,
      corpId: payload.corpId ?? '',
      callback: payload.callback,
      // 与手机 App 的授权地址共用同一口径（见 dingtalkAuthorizeScope）
      scope: dingtalkAuthorizeScope(payload.corpId),
      orgType: DINGTALK_ORG_TYPE,
    }).replace(/</g, '\\u003c')
    return (
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />` +
      `<meta name="viewport" content="width=device-width,initial-scale=1" /><title>钉钉扫码登录</title>` +
      `<style>html,body{margin:0;height:100%;background:transparent}` +
      `body{display:flex;align-items:center;justify-content:center;` +
      `font:13px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#667085}` +
      `#qr{width:100%;height:100%;display:flex;align-items:center;justify-content:center}` +
      `#qr iframe{width:100%!important;height:100%!important;border:0}` +
      `.qr-msg{margin:0;padding:0 12px;text-align:center}</style></head><body>` +
      `<div id="qr"><p class="qr-msg">正在生成二维码…</p></div>` +
      `<script>(function(){var config=${config};var box=document.getElementById('qr');` +
      `function show(text){box.innerHTML='';var p=document.createElement('p');p.className='qr-msg';p.textContent=text;box.appendChild(p)}` +
      `function finish(){box.innerHTML=''}` +
      `function submit(authCode){fetch('/api/auth/dingtalk/exchange',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({authCode:authCode,state:config.state})}).then(function(res){return res.json().catch(function(){return null}).then(function(body){if(!res.ok||!body||body.ok!==true){throw new Error((body&&body.error&&body.error.message)||(body&&body.message)||'钉钉登录没有完成')}return body})}).then(finish).catch(function(err){show((err&&err.message)||'钉钉登录没有完成')})}` +
      `function loadSdk(){var s=document.createElement('script');s.src='https://g.alicdn.com/dingding/h5-dingtalk-login/0.21.0/ddlogin.js';s.async=true;` +
      `s.onload=function(){if(typeof window.DTFrameLogin!=='function'){show('钉钉扫码组件没有加载成功');return}` +
      `var params={redirect_uri:encodeURIComponent(config.callback),client_id:config.appId,scope:config.scope,response_type:'code',state:config.state,prompt:'consent'};` +
      `if(config.corpId){params.corpId=config.corpId;params.org_type=config.orgType}` +
      `box.innerHTML='';var size=Math.max(180,Math.min(window.innerWidth||260,window.innerHeight||260));` +
      `window.DTFrameLogin({id:'qr',width:size,height:size},params,` +
      `function(result){if(!result||!result.authCode){show('没有拿到钉钉授权码，请重新扫码');return}submit(result.authCode)},` +
      `function(msg){show(msg?'钉钉扫码登录没有完成：'+msg:'钉钉扫码登录没有完成')})};` +
      `s.onerror=function(){show('钉钉扫码组件加载失败，请检查网络')};document.head.appendChild(s)}loadSdk()})();</script>` +
      `</body></html>`
    )
  }

  /**
   * 内嵌扫码页。钉钉只在页面里的 iframe 中渲染二维码，
   * 授权结果回到本页换会话，全程不需要手机访问 EAB。
   */
  app.get<{ Querystring: { t?: string } }>('/auth/dingtalk-embed', async (req, reply) => {
    pruneEmbedTickets()
    const id = String(req.query.t ?? '').trim()
    const item = id ? ssoEmbedTickets.get(id) : undefined
    reply.header('cache-control', 'no-store')
    reply.type('text/html; charset=utf-8')
    if (!item) return reply.status(410).send('<!doctype html><meta charset="utf-8" /><p>二维码已过期，请刷新重试。</p>')
    return reply.send(dingTalkEmbedPage(item))
  })

  /** 登录页只拿公钥，不需要会话；私钥永远不出进程。 */
  app.get('/api/security/public-key', async (_req, reply) => {
    reply.header('cache-control', 'no-store')
    return ok(secureLoginPublicKey())
  })

  app.post<{ Body: { account?: string; password?: string } }>(
    '/api/auth/login',
    async (req, reply) => {
      const body = (req.body ?? {}) as { account?: unknown; verifier?: unknown }
      const account = String(body.account ?? '').trim()
      const verifier = String(body.verifier ?? '')
      if (!account || !verifier) {
        throw new EabError(EC.VALIDATION, '请输入账号和密码')
      }
      const key = failKey(req, account)
      checkLock(deps.db, key)

      const row = findUserByLoginAccount(deps.db, account, deps.config.dbPath)
      if (!row || !verifyClientVerifier(row.password_hash, verifier)) {
        // 钉钉同步进来的员工只有历史 scrypt 口令，没有「App 密码」。
        // 这种人不是密码错了，而是压根没设过 —— 直接误导用户去钉钉授权更省事。
        const legacy = Boolean(row?.password_hash?.startsWith('scrypt$'))
        recordFail(deps.db, key)
        throw new EabError(
          EC.AUTH_REQUIRED,
          legacy ? '这个账号还没有设置登录密码' : '账号或密码不正确',
          {
            hint: legacy
              ? '钉钉同步的员工默认用「钉钉授权登录」；也可以让管理员在后台重置一次密码。'
              : '账号是工号、邮箱、手机号或身份证号；连续错 5 次会锁定 10 分钟',
          },
        )
      }
      if (row.status !== 'active' || row.disabled_at !== null || row.deleted_at !== null) {
        throw new EabError(EC.FORBIDDEN, '该账号已停用，请联系管理员', {
          hint: '停用后所有会话立即失效，数据保留',
        })
      }
      if (row.company_id !== deps.companyId) {
        throw new EabError(EC.FORBIDDEN, '该账号不属于当前实例的唯一公司', {
          hint: '本实例只允许一家公司、一个组织架构；旧的多公司账号不能再登录。',
          details: { accountCompany: row.company_id, instanceCompany: deps.companyId },
        })
      }
      const companyStatus = deps.db
        .prepare('SELECT status FROM companies WHERE id = ?')
        .get(deps.companyId) as { status?: string } | undefined
      if (companyStatus?.status === 'suspended') {
        throw new EabError(EC.FORBIDDEN, '当前公司已停用，员工暂时不能登录', {
          hint: '管理员可在管理控制台「公司信息」恢复启用。',
        })
      }

      clearFails(deps.db, key)
      const session = createEmployeeSession(deps.db, row.id, req)
      reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
      reply.header('cache-control', 'no-store')
      let person = findPerson(deps.db, row.id)
      // 每次登录都主动拉一次钉钉实时头像；失败时 refresh 内部保留库里旧值。
      const avatar = await refreshDingTalkUserAvatar(deps.db, deps.config.dbPath, row.company_id, row.id)
      if (person && avatar !== null) person = { ...person, avatar }
      appendAudit(deps.db, {
        companyId: row.company_id,
        actorUserId: row.id,
        action: 'auth.login',
        resourceType: 'session',
        result: 'success',
        ip: req.ip ?? null,
        channel: 'web',
        detail: { account: maskAccount(account) },
      })
      return ok({
        person: publicPerson(person),
        roles: roleCodesOf(deps.db, row.id),
        // 桌面 / 手机：同一份员工会话用 Bearer 带走；网页端仍只依赖 HttpOnly Cookie。
        ...(wantsSessionToken(req) ? { token: session.cookie, expiresAt: session.expiresAt } : {}),
      })
    },
  )

  /**
   * 登录页需要知道这家公司配置了哪些扫码登录方式。
   * 未配置的渠道不展示为可点入口，避免用户点了才发现走不通。
   */
  app.get<{ Querystring: { company?: string } }>('/api/auth/methods', async (req) => {
    /** 单公司实例：登录页只查唯一公司的扫码配置，不接受 URL 指定别家公司 */
    const companyId = deps.companyId
    const providers = (['dingtalk', 'feishu', 'wecom'] as SsoProvider[]).map((provider) =>
      ssoMethodPayload(req, deps, companyId, provider),
    )
    const company = deps.db.prepare('SELECT name FROM companies WHERE id = ?').get(companyId) as
      | { name: string | null }
      | undefined
    const dingtalk = providers.find((item) => item.provider === 'dingtalk')
    const feishu = providers.find((item) => item.provider === 'feishu')
    const wecom = providers.find((item) => item.provider === 'wecom')
    return ok({
      companyId,
      companyName: company?.name ?? dingtalk?.tenantName ?? null,
      providers,
      dingtalk,
      feishu,
      wecom,
      mail: { configured: isMailConfigured(readConsoleSettings().mail) },
      defaultMethod: providers.find((item) => item.configured)?.provider ?? null,
    })
  })

  /**
   * 发起钉钉扫码登录。
   *
   * 二维码用“这家公司自己的钉钉应用”生成；扫码后拿到的 unionId / userid 只在这家公司
   * 的 user_identities 里查，查到就直接签员工会话。没有同步过的人不会进任何公司。
   */
  app.get<{ Querystring: { company?: string; redirect?: string } }>(
    '/api/auth/dingtalk/start',
    async (req) => {
      const companyId = deps.companyId
      const redirectPath = safeRedirectPath(req.query.redirect)
      return ok(beginDingTalkLogin(req, deps, companyId, redirectPath))
    },
  )

  /**
   * 内嵌二维码登录：前端拿到 authCode 后直接 POST 到这里换会话。
   *
   * 这条路径不要求手机访问 EAB 的回调地址，127.0.0.1 本地部署也能扫码登录。
   */
  app.post<{
    Body: { company?: string; authCode?: string; state?: string }
  }>('/api/auth/dingtalk/exchange', async (req, reply) => {
    const companyId = deps.companyId
    const authCode = String(req.body?.authCode ?? '').trim()
    const state = String(req.body?.state ?? '').trim()
    if (!authCode || !state) throw new EabError(EC.VALIDATION, '缺少钉钉授权码，请重新扫码')

    const loginState = consumeLoginState(deps, companyId, state)
    const loginRedirectPath = loginState.redirect_path ?? ''
    let identity: Awaited<ReturnType<typeof dingtalkIdentityByCode>>
    try {
      identity = await dingtalkIdentityByCode(deps, companyId, authCode)
    } catch (error) {
      // 登录页是轮询拿结果的，失败也要落在票据上，否则页面会一直停在“等待扫码”。
      failQrTicket(
        loginRedirectPath,
        error instanceof EabError ? error.message : '钉钉授权失败，请重新扫码',
      )
      throw error
    }
    const { profile, externalUserId, member } = identity
    if (!member) {
      const message = `你的钉钉账号（UserID：${externalUserId}）还没有同步到这家 EAB 公司`
      failQrTicket(loginRedirectPath, message)
      throw new EabError(
        EC.FORBIDDEN,
        message,
        {
          hint: '请让公司管理员在控制台「渠道」里重新同步一次组织架构；同步完成后回来重新扫码。也可以先用工号、邮箱或手机号登录。',
        },
      )
    }

    const session = createEmployeeSession(deps.db, member.user_id, req)
    reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
    let person = findPerson(deps.db, member.user_id)
    const avatar = await refreshDingTalkUserAvatar(deps.db, deps.config.dbPath, companyId, member.user_id)
    if (person && avatar !== null) person = { ...person, avatar }
    appendAudit(deps.db, {
      companyId,
      actorUserId: member.user_id,
      action: 'auth.login',
      resourceType: 'session',
      result: 'success',
      ip: req.ip ?? null,
      channel: 'dingtalk',
      detail: { provider: 'dingtalk', externalUserId, unionId: profile.unionId, mode: 'embedded-qr' },
    })
    return ok({
      person: publicPerson(person),
      roles: roleCodesOf(deps.db, member.user_id),
      redirectPath: safeRedirectPath(loginState.redirect_path),
      // 登录页（桌面 / 网页）在内嵌二维码里扫码时，结果通过票据回传，
      // 这里把换好的会话写进 ticket，父页面照旧轮询 + 领取。
      qrCompleted: completeQrTicket(
        loginRedirectPath,
        session.cookie,
        publicPerson(person),
        session.expiresAt,
      ),
      // 手机/桌面壳：跨源没有 Cookie，内嵌二维码换完也要把 Bearer 一起带走。
      ...(wantsSessionToken(req) ? { token: session.cookie, expiresAt: session.expiresAt } : {}),
    })
  })

  /**
   * 终端通用扫码登录：网页、桌面都先用同一张服务端二维码。
   *
   * 二维码内容不是前端 SDK 的内部票据，而是各渠道标准 OAuth / qrConnect 地址；
   * 手机扫码后的回调把员工会话放进一次性 ticket，桌面轮询后换成 Bearer，
   * 网页轮询后由 claim 接口补发 HttpOnly Cookie。
   */
  app.post<{ Body: { provider?: unknown } }>('/api/auth/sso/qr/start', async (req) => {
    const provider = String((req.body as { provider?: unknown })?.provider ?? '').trim().toLowerCase()
    if (provider !== 'dingtalk' && provider !== 'feishu' && provider !== 'wecom') {
      throw new EabError(EC.VALIDATION, '不支持的扫码登录渠道')
    }
    const ssoProvider = provider as SsoProvider
    const row = channelConfigOf(deps, deps.companyId, ssoProvider)
    if (!ssoProviderConfigured(deps, row, ssoProvider)) {
      throw new EabError(EC.VALIDATION, `这家公司还没有绑定${ssoProviderLabel(ssoProvider)}，无法扫码登录`, {
        hint: `让公司管理员先在控制台「连接与平台 → 渠道接入」完成${ssoProviderLabel(ssoProvider)}绑定。`,
      })
    }

    pruneSsoQrTickets()
    const ticket = `qrs_${randomUUID().replace(/-/g, '')}`
    const redirectPath = `qr:${ticket}`
    const started =
      ssoProvider === 'dingtalk'
        ? beginDingTalkLogin(req, deps, deps.companyId, redirectPath)
        : ssoProvider === 'feishu'
          ? beginFeishuLogin(req, deps, deps.companyId, redirectPath)
          : beginWecomLogin(req, deps, deps.companyId, redirectPath)
    rememberQrTicket(ticket, ssoProvider, started.expiresAt)

    const qrSvg = await QRCode.toString(started.url, {
      type: 'svg',
      margin: 1,
      width: 260,
      errorCorrectionLevel: 'M',
      color: { dark: '#1f2329', light: '#ffffff' },
    })
    // 钉钉额外给一份内嵌扫码页地址：页面里的二维码扫完直接把授权码换会话，
    // 不要求手机能回连 EAB，本机 / 内网 / 无 IPv6 部署也能登录。
    let embedUrl = ''
    if (ssoProvider === 'dingtalk') {
      const begun = started as { state?: string; appId?: string; corpId?: string | null }
      if (begun.state && begun.appId) {
        const embedId = `dte_${randomUUID().replace(/-/g, '')}`
        ssoEmbedTickets.set(embedId, {
          state: begun.state,
          appId: begun.appId,
          corpId: begun.corpId ?? null,
          callback: started.callback,
          expiresAt: started.expiresAt,
        })
        embedUrl = `/auth/dingtalk-embed?t=${embedId}`
      }
    }
    return ok({
      ticket,
      provider: ssoProvider,
      label: ssoProviderLabel(ssoProvider),
      url: started.url,
      callback: started.callback,
      ...(embedUrl ? { embedUrl } : {}),
      qrSvg,
      expiresAt: started.expiresAt,
      expiresIn: Math.max(1, Math.floor((started.expiresAt - Date.now()) / 1000)),
    })
  })

  /** 登录页轮询扫码结果；只返回状态，不把 Bearer 提前暴露给未领取的页面。 */
  app.post<{ Body: { ticket?: unknown } }>('/api/auth/sso/qr/poll', async (req) => {
    const ticket = String((req.body as { ticket?: unknown })?.ticket ?? '').trim()
    if (!ticket) throw new EabError(EC.VALIDATION, '缺少扫码登录票据')
    pruneSsoQrTickets()
    const item = ssoQrTickets.get(ticket)
    if (!item) {
      throw new EabError(EC.NOT_FOUND, '这次扫码已过期，请刷新二维码重新扫码', {
        hint: '二维码 5 分钟内有效；超时后重新生成即可。',
      })
    }
    if (item.error) return ok({ status: 'failed', message: item.error, provider: item.provider })
    if (!item.token) return ok({ status: 'pending', provider: item.provider, expiresAt: item.expiresAt })
    return ok({
      status: 'ready',
      provider: item.provider,
      person: item.person,
      expiresAt: item.expiresAt,
    })
  })

  /**
   * 领取扫码结果：网页端在这里拿到 Cookie，桌面端在这里拿到 Bearer。
   * ticket 领取后立即删除，避免同一个二维码结果被重复使用。
   */
  app.post<{ Body: { ticket?: unknown } }>('/api/auth/sso/qr/claim', async (req, reply) => {
    const ticket = String((req.body as { ticket?: unknown })?.ticket ?? '').trim()
    if (!ticket) throw new EabError(EC.VALIDATION, '缺少扫码登录票据')
    pruneSsoQrTickets()
    const item = ssoQrTickets.get(ticket)
    if (!item || !item.token) {
      throw new EabError(EC.NOT_FOUND, '扫码结果已经过期或已被使用，请重新扫码')
    }
    ssoQrTickets.delete(ticket)
    reply.header('set-cookie', cookieHeader(req, item.token, COOKIE_DAYS * 24 * 60 * 60))
    reply.header('cache-control', 'no-store')
    return ok({
      provider: item.provider,
      person: item.person,
      expiresAt: item.expiresAt,
      redirectPath: '/chat',
      ...(wantsSessionToken(req) ? { token: item.token } : {}),
    })
  })

  /**
   * 手机 App 的「钉钉授权登录」第一步：签一张票 + 给出授权地址。
   *
   * App 用系统浏览器/钉钉打开返回的 url；授权完成后钉钉回跳本服务
   * /api/auth/dingtalk/callback，服务端签好员工会话并把 Bearer 放进票据，
   * App 再调 /poll 取走。这样不依赖 WebView 内 Cookie，也不需要把 token 拼进 URL。
   */
  app.post('/api/auth/mobile/dingtalk/start', async (req) => {
    const companyId = deps.companyId
    pruneMobileTickets()
    const ticket = `dtm_${randomUUID().replace(/-/g, '')}`
    // 回调优先跟着 App 实际连的那个 origin 走（带端口），推导值只是兜底
    const clientBase = reportedClientBase(req, deps, (req.body as { origin?: unknown })?.origin)
    const begun = beginDingTalkLogin(req, deps, companyId, `mobile:${ticket}`, clientBase)
    mobileDingTalkTickets.set(ticket, {
      token: '',
      person: null,
      expiresAt: begun.expiresAt,
      createdAt: Date.now(),
    })
    // body 里也可能带 deviceId：手机壳不再发 x-eab-device 头（老服务端 CORS 不认它）
    const device = deviceIdOf(req, req.body)
    if (device) mobileDeviceTickets.set(device, { ticket, expiresAt: begun.expiresAt })
    logMobileAuth('start', {
      ticket: ticket.slice(-8),
      device: device.slice(-6),
      host: String(req.headers.host ?? ''),
      origin: String(req.headers.origin ?? ''),
      clientBase: clientBase ?? '',
      ua: String(req.headers['user-agent'] ?? '').slice(0, 40),
      ip: req.ip,
      callback: begun.callback,
    })
    return ok({
      ticket,
      url: begun.url,
      callback: begun.callback,
      companyName: begun.companyName,
      expiresIn: begun.expiresIn,
      expiresAt: begun.expiresAt,
    })
  })

  /** 第二步：App 轮询这张票，拿到 Bearer 即为登录成功。 */
  app.post<{ Body: { ticket?: unknown } }>('/api/auth/mobile/dingtalk/poll', async (req) => {
    const ticket = String((req.body as { ticket?: unknown })?.ticket ?? '').trim()
    if (!ticket) throw new EabError(EC.VALIDATION, '缺少登录票据，请重新发起钉钉登录')
    pruneMobileTickets()
    const item = mobileDingTalkTickets.get(ticket)
    if (!item) {
      logMobileAuth('poll-miss', { ticket: ticket.slice(-8), known: mobileDingTalkTickets.size, host: String(req.headers.host ?? '') })
      throw new EabError(EC.NOT_FOUND, '这次钉钉授权已过期，请重新点一次「钉钉登录」', {
        hint: '授权要在 3 分钟内完成；超时后重新发起即可。',
      })
    }
    if (!item.token) {
      logMobileAuth('poll-pending', { ticket: ticket.slice(-8) })
      return ok({ status: 'pending', expiresAt: item.expiresAt })
    }
    // 票据是随机的不可猜测串，5 分钟内可重复读取同一个 token。
    // 早先是「一票一次」：原生线程和网页会互相抢票，App 进程被系统回收后重开更是永远取不到，
    // 表现为「钉钉授权成功但回到 App 仍停在登录页」。这里改为 TTL 内幂等，谁读都拿到同一份结果。
    logMobileAuth('poll-ready', {
      ticket: ticket.slice(-8),
      host: String(req.headers.host ?? ''),
      ua: String(req.headers['user-agent'] ?? '').slice(0, 30),
      ip: req.ip,
    })
    return ok({
      status: 'ready',
      token: item.token,
      person: item.person,
      expiresAt: item.expiresAt,
    })
  })

  /**
   * 按设备补查：App 回到前台时先问一句"我这台机器最近那次授权成没成"。
   *
   * 不依赖 App 手里那张票，专门兜两种真机常见情况：连着点两下生了多张票、
   * 页面被系统回收后重开导致本地票丢失。
   */
  app.post('/api/auth/mobile/dingtalk/resume', async (req) => {
    pruneMobileTickets()
    const device = deviceIdOf(req, req.body)
    if (!device) throw new EabError(EC.VALIDATION, '缺少设备标识')
    const ref = mobileDeviceTickets.get(device)
    const item = ref ? mobileDingTalkTickets.get(ref.ticket) : undefined
    if (!item) {
      logMobileAuth('resume-none', { device: device.slice(-6) })
      return ok({ status: 'none' })
    }
    if (!item.token) {
      logMobileAuth('resume-pending', { device: device.slice(-6), ticket: ref!.ticket.slice(-8) })
      return ok({ status: 'pending', expiresAt: item.expiresAt })
    }
    logMobileAuth('resume-ready', { device: device.slice(-6), ticket: ref!.ticket.slice(-8) })
    return ok({
      status: 'ready',
      token: item.token,
      person: item.person,
      expiresAt: item.expiresAt,
    })
  })

  /**
   * 管理端扫码配置：管理端口不提供 `/api/auth/*`，这里单独给登录页一个只读入口。
   * 钉钉、飞书、企业微信都只在“已绑定且密钥已注入”时展示，未绑定渠道不出现。
   */
  app.get('/api/console/member/sso/methods', async (req) => {
    const companyId = deps.companyId
    const providers = (['dingtalk', 'feishu', 'wecom'] as SsoProvider[]).map((provider) =>
      ssoMethodPayload(req, deps, companyId, provider),
    )
    const company = deps.db.prepare('SELECT name FROM companies WHERE id = ?').get(companyId) as
      | { name: string | null }
      | undefined
    return ok({
      companyId,
      companyName: company?.name ?? null,
      providers,
      defaultProvider: providers.find((item) => item.configured)?.provider ?? null,
      dingtalk: providers.find((item) => item.provider === 'dingtalk'),
      feishu: providers.find((item) => item.provider === 'feishu'),
      wecom: providers.find((item) => item.provider === 'wecom'),
    })
  })

  /**
   * 扫码登录状态：登录页在二维码展示期间轮询，用于兜住“SDK 回调没触发，
   * 但浏览器已经通过回调地址建立了成员会话”的情况，也用于把无权限、未同步
   * 成员等失败从二维码页明确说出来，而不是一直停在二维码上。
   */
  app.get<{ Querystring: { state?: string } }>(
    '/api/console/member/sso/status',
    async (req) => {
      const state = String(req.query.state ?? '').trim()
      if (!state) throw new EabError(EC.VALIDATION, '缺少扫码 state')
      const row = deps.db
        .prepare(
          `SELECT provider, state, created_at, expires_at, consumed_at
             FROM auth_login_states WHERE company_id = ? AND state = ?`,
        )
        .get(deps.companyId, state) as LoginStateRow | undefined
      if (!row) return ok({ status: 'unknown' })
      const now = Date.now()
      if (row.consumed_at) {
        if (now - row.consumed_at > 10_000) {
          return ok({
            status: 'failed',
            message:
              '扫码已经处理，但没有建立后台会话：该账号可能还没有同步到当前公司，或者没有开通后台页面权限。',
          })
        }
        return ok({ status: 'processing' })
      }
      if (row.expires_at < now) {
        return ok({ status: 'expired', message: '二维码已过期，请刷新后重新扫码' })
      }
      return ok({ status: 'pending' })
    },
  )

  /** 兼容旧登录页：保留原名，内容改为三渠道统一结构。 */
  app.get('/api/console/member/dingtalk/methods', async (req) => {
    const companyId = deps.companyId
    const providers = (['dingtalk', 'feishu', 'wecom'] as SsoProvider[]).map((provider) =>
      ssoMethodPayload(req, deps, companyId, provider),
    )
    return ok({
      companyId,
      providers,
      defaultProvider: providers.find((item) => item.configured)?.provider ?? null,
      dingtalk: providers.find((item) => item.provider === 'dingtalk'),
      feishu: providers.find((item) => item.provider === 'feishu'),
      wecom: providers.find((item) => item.provider === 'wecom'),
    })
  })

  /** 管理端钉钉扫码：生成 state 与授权地址，二维码由前端内嵌 SDK 渲染。 */
  app.get('/api/console/member/dingtalk/start', async (req) => {
    return ok(
      beginDingTalkLogin(
        req,
        deps,
        deps.companyId,
        'console:/admin',
        adminBaseUrl(req, deps),
        '/api/console/auth/dingtalk/callback',
      ),
    )
  })

  /** 管理端飞书扫码：二维码由飞书官方 QRLogin SDK 内嵌渲染，回调签发后台成员会话。 */
  app.get('/api/console/member/feishu/start', async (req) => {
    return ok(beginFeishuLogin(req, deps, deps.companyId, 'console:/admin', chatCallbackBase(req, deps)))
  })

  /** 管理端企业微信扫码：官方 qrConnect 地址由服务端生成二维码 SVG，前端只展示图片。 */
  app.get('/api/console/member/wecom/start', async (req) => {
    const started = beginWecomLogin(req, deps, deps.companyId, 'console:/admin', chatCallbackBase(req, deps))
    const qrSvg = await QRCode.toString(started.url, { type: 'svg', margin: 1, width: 260 })
    return ok({ ...started, qrSvg })
  })

  /**
   * 管理后台钉钉扫码登录：与对话页共用一次扫码授权，但签发的是「成员后台会话」。
   *
   * 扫码只负责证明“这个钉钉账号是谁”；还必须已经同步到当前公司，并且被配置了至少一个
   * 后台页面权限，才会下发 console_member 会话。平台管理员仍走账号密码入口。
   */
  app.post<{
    Body: { company?: string; authCode?: string; state?: string }
  }>('/api/console/member/dingtalk/exchange', async (req, reply) => {
    const companyId = deps.companyId
    const authCode = String(req.body?.authCode ?? '').trim()
    const state = String(req.body?.state ?? '').trim()
    if (!authCode || !state) throw new EabError(EC.VALIDATION, '缺少钉钉授权码，请重新扫码')

    consumeLoginState(deps, companyId, state)
    const { profile, externalUserId, member } = await dingtalkIdentityByCode(deps, companyId, authCode)
    if (!member) {
      throw new EabError(
        EC.FORBIDDEN,
        `你的钉钉账号（UserID：${externalUserId || '未知'}）还没有同步到这家 EAB 公司`,
        {
          hint: '请让公司管理员在控制台「渠道」里重新同步一次组织架构；同步完成后回来重新扫码。也可以改用账号密码登录。',
        },
      )
    }
    const companyStatus = deps.db.prepare('SELECT status FROM companies WHERE id = ?').get(companyId) as
      | { status?: string }
      | undefined
    if (companyStatus?.status === 'suspended') {
      throw new EabError(EC.FORBIDDEN, '当前公司已停用，暂时不能登录管理后台')
    }
    if (!hasAnyConsolePagePermission(deps.db, companyId, member.user_id)) {
      // 没有后台页面权限不拦死：给员工会话，直接落到对话页。
      const session = createEmployeeSession(deps.db, member.user_id, req)
      reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
      return ok({
        kind: 'employee',
        name: member.name,
        denied: true,
        redirect: `${chatCallbackBase(req, deps)}/chat?console_denied=1&eab_boot=full`,
      })
    }
    completeConsoleMemberLogin(reply, deps, req, companyId, member, profile, externalUserId, 'console-embedded-qr')
    return ok({
      kind: 'member',
      name: member.name,
      redirect: `/admin?company=${encodeURIComponent(companyId)}&eab_boot=full`,
    })
  })

  /**
   * 手机 App 的钉钉授权：跨源拿不到 Cookie，只能"浏览器授权 → 服务端签会话 → App 取票"。
   *
   * 票据只活在内存里，5 分钟自动丢弃；一个票据只能取一次（取到就删）。
   */
  const MOBILE_TICKET_TTL_MS = 5 * 60 * 1000
  const mobileDingTalkTickets = new Map<
    string,
    { token: string; person: unknown; expiresAt: number; createdAt: number }
  >()
  /**
   * 设备 → 最近一次发起的票据。
   *
   * 为什么要多这一层：手机上很容易出现「连着点两下」「页面被系统回收后重开」，
   * App 本地记住的那张票和钉钉真正回填的那张可能不是同一张，于是它拿着 B 票问 A 票的结果，
   * 永远 pending 直到超时。按设备号补查一次，就能把这种情况兜住。
   */
  const mobileDeviceTickets = new Map<string, { ticket: string; expiresAt: number }>()
  const deviceIdOf = (req: FastifyRequest, body?: unknown): string => {
    const fromHeader = String(req.headers['x-eab-device'] ?? '').trim()
    const fromBody = String((body as { deviceId?: unknown })?.deviceId ?? '').trim()
    return (fromHeader || fromBody).slice(0, 80)
  }
  const pruneMobileTickets = (now = Date.now()) => {
    for (const [key, item] of mobileDingTalkTickets) {
      if (now - item.createdAt > MOBILE_TICKET_TTL_MS) mobileDingTalkTickets.delete(key)
    }
    for (const [key, item] of mobileDeviceTickets) {
      if (now > item.expiresAt) mobileDeviceTickets.delete(key)
    }
  }
  /**
   * 授权完成后钉钉内置浏览器会停在这个页面，它只干一件事：把用户送回 App。
   *
   * 这一页必须存在 —— 钉钉只能把 code 回跳到 redirect_uri，没有这个端点整条登录就断；
   * 但不该让用户在它上面读任何东西：App 在后台每 1.2 秒轮询票据，授权一到手就已经登录好了。
   * 所以这里只有一屏一句话：转圈 + “正在返回工作台”，2.2 秒后退化成
   * “已授权，返回工作台即可”。不放按钮（真机结论：钉钉 WebView 不放行 eab:// ，
   * 摆了也是死按钮），不放卡片、渐变和引导文案。
   *
   * 自动回去三条路一起试：eab:// 打三次 → 钉钉 JSAPI 关掉这一页 → 用户按一次返回键。
   */
  const mobileLoginDonePage = () =>
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />` +
    `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />` +
    `<meta name="color-scheme" content="light dark" />` +
    `<title>已授权</title>` +
    `<style>` +
    `*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}` +
    `html,body{height:100%;margin:0}` +
    `body{background:#fff;color:#101614;display:flex;align-items:center;justify-content:center;` +
    `padding:24px;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;` +
    `-webkit-font-smoothing:antialiased}` +
    `.box{display:flex;flex-direction:column;align-items:center;gap:16px}` +
    `.ring{width:24px;height:24px;border-radius:50%;border:2px solid #eceeed;` +
    `border-top-color:#0f6b5c;animation:spin .8s linear infinite}` +
    `@keyframes spin{to{transform:rotate(360deg)}}` +
    `p{margin:0;color:#7f8b88;font-size:14px}` +
    `@media (prefers-color-scheme:dark){body{background:#0d1413;color:#f2f5f4}` +
    `.ring{border-color:#232b29}p{color:#8f9b98}}` +
    `</style></head><body><div class="box">` +
    `<i class="ring" id="ring"></i><p id="tip">正在返回工作台</p>` +
    `</div>` +
    `<script>` +
    `function jump(){try{location.href='eab://login/done'}catch(e){}}` +
    `jump();setTimeout(jump,600);setTimeout(jump,1400);` +
    `setTimeout(function(){var r=document.getElementById('ring'),t=document.getElementById('tip');` +
    `if(r)r.style.display='none';if(t)t.textContent='已授权，返回工作台即可'},2200);` +
    `(function(){var s=document.createElement('script');` +
    `s.src='https://g.alicdn.com/dingding/dingtalk-jsapi/2.10.3/dingtalk.open.js';` +
    `s.onload=function(){try{dd.ready(function(){setTimeout(function(){try{dd.biz.navigation.close({})}catch(e){}},1900)})}catch(e){}};` +
    `s.onerror=function(){};document.head.appendChild(s)})();` +
    `</script></body></html>`

  /**
   * 钉钉扫码回调：code → 用户 accessToken → unionId → 企业 userid → user_identities。
   *
   * 判定顺序：先按钉钉 userid 精确匹配，再按 unionId 兜底；都查不到就明确告诉用户
   * “还没有同步到这家公司”，不偷偷创建账号。
   */
  const handleDingTalkCallback = async (
    req: FastifyRequest<{ Querystring: { code?: string; state?: string } }>,
    reply: FastifyReply,
  ): Promise<unknown> => {
      const code = String(req.query.code ?? '').trim()
      const state = String(req.query.state ?? '').trim()
      if (!code || !state) {
        return reply
          .status(400)
          .type('text/html; charset=utf-8')
          .send(loginErrorPage('钉钉回调缺少 code 或 state，请重新扫码。'))
      }

      const row = deps.db
        .prepare(
          `SELECT id, company_id, provider, state, redirect_path, created_at, expires_at, consumed_at
             FROM auth_login_states WHERE state = ?`,
        )
        .get(state) as LoginStateRow | undefined
      if (!row || row.provider !== 'dingtalk') {
        return reply
          .status(400)
          .type('text/html; charset=utf-8')
          .send(loginErrorPage('登录状态不存在或已失效，请重新扫码。'))
      }
      if (row.consumed_at !== null) {
        return reply
          .status(400)
          .type('text/html; charset=utf-8')
          .send(loginErrorPage('这个二维码已经使用过，请重新扫码。'))
      }
      if (Date.now() > row.expires_at) {
        return reply
          .status(400)
          .type('text/html; charset=utf-8')
          .send(loginErrorPage('二维码已过期，请重新扫码。'))
      }

      // 先消费 state，避免同一个回调被重放
      deps.db
        .prepare('UPDATE auth_login_states SET consumed_at = ? WHERE id = ?')
        .run(Date.now(), row.id)

      // 管理端二维码如果走了浏览器重定向（而不是内嵌 SDK 回调），仍要签后台成员会话
      const consoleLogin = row.redirect_path.startsWith('console:')

      try {
        const { profile, externalUserId, member } = await dingtalkIdentityByCode(deps, row.company_id, code)

        if (!member) {
          const message = `你的钉钉账号（UserID：${externalUserId}）还没有同步到这家 EAB 公司。`
          failQrTicket(row.redirect_path, message)
          const backPath = consoleLogin
            ? `${adminBaseUrl(req, deps)}/admin?company=${encodeURIComponent(row.company_id)}`
            : '/chat'
          return reply
            .status(403)
            .type('text/html; charset=utf-8')
            .send(
              loginErrorPage(
                message,
                '请让公司管理员在控制台「渠道」里重新同步一次组织架构；同步完成后回来重新扫码。也可以先用工号、邮箱或手机号登录。',
                consoleLogin ? '管理后台登录未完成' : '钉钉登录未完成',
                backPath,
              ),
            )
        }

        if (consoleLogin && !hasAnyConsolePagePermission(deps.db, row.company_id, member.user_id)) {
          // 没有后台页面权限：不展示错误页，直接签发员工会话并落到对话页。
          const session = createEmployeeSession(deps.db, member.user_id, req)
          reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
          return reply.redirect(`${chatCallbackBase(req, deps)}/chat?console_denied=1&eab_boot=full`)
        }

        if (consoleLogin) {
          completeConsoleMemberLogin(reply, deps, req, row.company_id, member, profile, externalUserId, 'console-redirect-qr')
          return reply.redirect(
            `${adminBaseUrl(req, deps)}/admin?company=${encodeURIComponent(row.company_id)}&eab_boot=full`,
          )
        }

        const session = createEmployeeSession(deps.db, member.user_id, req)
        reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
        // 扫码登录同样主动拉一次实时头像，避免钉钉换头像后网页长期用旧图。
        await refreshDingTalkUserAvatar(deps.db, deps.config.dbPath, row.company_id, member.user_id)
        appendAudit(deps.db, {
          companyId: row.company_id,
          actorUserId: member.user_id,
          action: 'auth.login',
          resourceType: 'session',
          result: 'success',
          ip: req.ip ?? null,
          channel: 'dingtalk',
          detail: { provider: 'dingtalk', externalUserId, unionId: profile.unionId },
        })
        // 手机 App 发起的授权：把刚签好的会话塞进票据，App 用 poll 取走 Bearer。
        if (row.redirect_path.startsWith('mobile:')) {
          const ticket = row.redirect_path.slice('mobile:'.length)
          mobileDingTalkTickets.set(ticket, {
            token: session.cookie,
            person: publicPerson(findPerson(deps.db, member.user_id)),
            expiresAt: session.expiresAt,
            createdAt: Date.now(),
          })
          logMobileAuth('callback-ready', {
            ticket: ticket.slice(-8),
            userId: member.user_id,
            ip: req.ip,
          })
          return reply.type('text/html; charset=utf-8').send(mobileLoginDonePage())
        }
        if (
          completeQrTicket(
            row.redirect_path,
            session.cookie,
            publicPerson(findPerson(deps.db, member.user_id)),
            session.expiresAt,
          )
        ) {
          return reply.type('text/html; charset=utf-8').send(qrLoginDonePage('dingtalk'))
        }
        return reply.redirect(row.redirect_path || '/chat')
      } catch (err) {
        const message = err instanceof EabError ? err.message : '钉钉登录失败，请稍后重试。'
        failQrTicket(row.redirect_path, message)
        const hint =
          err instanceof EabError && err.hint
            ? err.hint
            : '如果反复失败，请检查钉钉应用的 AppKey / AppSecret 与「重定向URL」是否和当前访问地址一致。'
        const backPath = consoleLogin
          ? `${adminBaseUrl(req, deps)}/admin?company=${encodeURIComponent(row.company_id)}`
          : '/chat'
        return reply
          .status(400)
          .type('text/html; charset=utf-8')
          .send(
            loginErrorPage(
              message,
              hint,
              consoleLogin ? '管理后台登录未完成' : '钉钉登录未完成',
              backPath,
            ),
          )
      }
  }

  app.get<{ Querystring: { code?: string; state?: string } }>(
    '/api/auth/dingtalk/callback',
    handleDingTalkCallback,
  )
  // 管理后台的内嵌二维码要求页面与 redirect_uri 同源（协议、域名、端口都相同），
  // 否则钉钉扫码成功后不会把结果回传给父页面。管理端使用 8788 的同源回调。
  app.get<{ Querystring: { code?: string; state?: string } }>(
    '/api/console/auth/dingtalk/callback',
    handleDingTalkCallback,
  )

  /**
   * 飞书扫码回调：code → user_access_token → user_info(open_id/union_id) → 成员。
   * 后台扫码（state 里 redirect_path 以 console: 开头）签发 console_member，否则签员工会话。
   */
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    '/api/auth/feishu/callback',
    async (req, reply) => {
      const code = String(req.query.code ?? '').trim()
      const state = String(req.query.state ?? '').trim()
      if (!code || !state) {
        return reply
          .status(400)
          .type('text/html; charset=utf-8')
          .send(loginErrorPage('飞书回调缺少 code 或 state，请重新扫码。', '', '飞书登录未完成'))
      }
      const row = deps.db
        .prepare(
          `SELECT id, company_id, provider, state, redirect_path, created_at, expires_at, consumed_at
             FROM auth_login_states WHERE state = ?`,
        )
        .get(state) as LoginStateRow | undefined
      const expectedProvider = 'feishu'
      if (!row || row.provider !== expectedProvider) {
        return reply
          .status(400)
          .type('text/html; charset=utf-8')
          .send(loginErrorPage('登录状态不存在或已失效，请重新扫码。', '', '飞书登录未完成'))
      }
      if (row.consumed_at !== null) {
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage('这个二维码已经使用过，请重新扫码。', '', '飞书登录未完成'))
      }
      if (Date.now() > row.expires_at) {
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage('二维码已过期，请重新扫码。', '', '飞书登录未完成'))
      }
      deps.db.prepare('UPDATE auth_login_states SET consumed_at = ? WHERE id = ?').run(Date.now(), row.id)
      const consoleLogin = row.redirect_path.startsWith('console:')
      const backPath = consoleLogin ? '/admin' : '/chat'

      try {
        const config = ssoChannelOf(deps, row.company_id, expectedProvider)
        const callback = `${chatCallbackBase(req, deps)}/api/auth/feishu/callback`
        const profile = await feishuIdentityByCode(config, code, callback)
        const member = findSsoMember(deps, row.company_id, expectedProvider, profile.externalUserId, profile.unionId)
        if (!member) {
          const message = `你的飞书账号（OpenID：${profile.externalUserId}）还没有同步到这家 EAB 公司。`
          failQrTicket(row.redirect_path, message)
          return reply
            .status(403)
            .type('text/html; charset=utf-8')
            .send(
              loginErrorPage(
                message,
                '请让公司管理员在控制台「连接与平台 → 通讯录同步」重新同步一次飞书组织架构；完成后回来重新扫码。也可以先用账号密码登录。',
                '飞书登录未完成',
                backPath,
              ),
            )
        }
        if (consoleLogin) {
          completeConsoleMemberLogin(reply, deps, req, row.company_id, member, profile, profile.externalUserId, 'console-sso-redirect', expectedProvider)
          return reply.redirect(`${adminBaseUrl(req, deps)}/admin?company=${encodeURIComponent(row.company_id)}`)
        }
        const session = createEmployeeSession(deps.db, member.user_id, req)
        reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
        appendAudit(deps.db, {
          companyId: row.company_id,
          actorUserId: member.user_id,
          action: 'auth.login',
          resourceType: 'session',
          result: 'success',
          ip: req.ip ?? null,
          channel: expectedProvider,
          detail: { provider: expectedProvider, externalUserId: profile.externalUserId, unionId: profile.unionId },
        })
        if (
          completeQrTicket(
            row.redirect_path,
            session.cookie,
            publicPerson(findPerson(deps.db, member.user_id)),
            session.expiresAt,
          )
        ) {
          return reply.type('text/html; charset=utf-8').send(qrLoginDonePage('feishu'))
        }
        return reply.redirect(row.redirect_path || '/chat')
      } catch (err) {
        const message = err instanceof EabError ? err.message : '飞书登录失败，请稍后重试。'
        failQrTicket(row.redirect_path, message)
        const hint =
          err instanceof EabError && err.hint
            ? err.hint
            : '如果反复失败，请检查飞书应用的 App ID / App Secret，以及「重定向 URL」是否登记了 /api/auth/feishu/callback。'
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage(message, hint, '飞书登录未完成', backPath))
      }
    },
  )

  /**
   * 企业微信扫码回调：code → corp access_token → getuserinfo(userid) → 成员。
   * 与飞书一致，后台 state 走 console_member，对话 state 走员工会话。
   */
  app.get<{ Querystring: { code?: string; state?: string } }>(
    '/api/auth/wecom/callback',
    async (req, reply) => {
      const code = String(req.query.code ?? '').trim()
      const state = String(req.query.state ?? '').trim()
      if (!code || !state) {
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage('企业微信回调缺少 code 或 state，请重新扫码。', '', '企业微信登录未完成'))
      }
      const row = deps.db
        .prepare(
          `SELECT id, company_id, provider, state, redirect_path, created_at, expires_at, consumed_at
             FROM auth_login_states WHERE state = ?`,
        )
        .get(state) as LoginStateRow | undefined
      const expectedProvider = 'wecom'
      if (!row || row.provider !== expectedProvider) {
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage('登录状态不存在或已失效，请重新扫码。', '', '企业微信登录未完成'))
      }
      if (row.consumed_at !== null) {
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage('这个二维码已经使用过，请重新扫码。', '', '企业微信登录未完成'))
      }
      if (Date.now() > row.expires_at) {
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage('二维码已过期，请重新扫码。', '', '企业微信登录未完成'))
      }
      deps.db.prepare('UPDATE auth_login_states SET consumed_at = ? WHERE id = ?').run(Date.now(), row.id)
      const consoleLogin = row.redirect_path.startsWith('console:')
      const backPath = consoleLogin ? '/admin' : '/chat'

      try {
        const config = ssoChannelOf(deps, row.company_id, expectedProvider)
        const profile = await wecomIdentityByCode(config, code)
        const member = findSsoMember(deps, row.company_id, expectedProvider, profile.externalUserId)
        if (!member) {
          const message = `你的企业微信账号（UserID：${profile.externalUserId}）还没有同步到这家 EAB 公司。`
          failQrTicket(row.redirect_path, message)
          return reply
            .status(403)
            .type('text/html; charset=utf-8')
            .send(
              loginErrorPage(
                message,
                '请让公司管理员在控制台「连接与平台 → 通讯录同步」重新同步一次企业微信组织架构；完成后回来重新扫码。也可以先用账号密码登录。',
                '企业微信登录未完成',
                backPath,
              ),
            )
        }
        if (consoleLogin) {
          completeConsoleMemberLogin(reply, deps, req, row.company_id, member, {}, profile.externalUserId, 'console-sso-redirect', expectedProvider)
          return reply.redirect(`${adminBaseUrl(req, deps)}/admin?company=${encodeURIComponent(row.company_id)}`)
        }
        const session = createEmployeeSession(deps.db, member.user_id, req)
        reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
        appendAudit(deps.db, {
          companyId: row.company_id,
          actorUserId: member.user_id,
          action: 'auth.login',
          resourceType: 'session',
          result: 'success',
          ip: req.ip ?? null,
          channel: expectedProvider,
          detail: { provider: expectedProvider, externalUserId: profile.externalUserId },
        })
        if (
          completeQrTicket(
            row.redirect_path,
            session.cookie,
            publicPerson(findPerson(deps.db, member.user_id)),
            session.expiresAt,
          )
        ) {
          return reply.type('text/html; charset=utf-8').send(qrLoginDonePage('wecom'))
        }
        return reply.redirect(row.redirect_path || '/chat')
      } catch (err) {
        const message = err instanceof EabError ? err.message : '企业微信登录失败，请稍后重试。'
        failQrTicket(row.redirect_path, message)
        const hint =
          err instanceof EabError && err.hint
            ? err.hint
            : '如果反复失败，请检查企业 CorpID、应用 AgentID / Secret，以及应用可信域名是否覆盖当前访问地址。'
        return reply.status(400).type('text/html; charset=utf-8').send(loginErrorPage(message, hint, '企业微信登录未完成', backPath))
      }
    },
  )


  app.post('/api/auth/logout', async (req, reply) => {
    const userId = readSessionUserId(deps.db, req)
    revokeCurrentSession(deps.db, req)
    reply.header('set-cookie', cookieHeader(req, '', 0))
    if (userId) {
      const person = findPerson(deps.db, userId)
      if (person) {
        appendAudit(deps.db, {
          companyId: person.companyId,
          actorUserId: userId,
          action: 'auth.logout',
          resourceType: 'session',
          result: 'success',
          ip: req.ip ?? null,
          channel: 'web',
        })
      }
    }
    return ok({ loggedOut: true })
  })

  /** 当前员工会话；没登录返回 401，前端据此显示登录卡 */
  app.get('/api/auth/me', async (req) => {
    const userId = readSessionUserId(deps.db, req)
    if (!userId) throw new EabError(EC.AUTH_REQUIRED, '未登录')
    const person = findPerson(deps.db, userId)
    if (!person) throw new EabError(EC.AUTH_REQUIRED, '会话对应的成员已不存在')
    const passwordRow = deps.db
      .prepare('SELECT password_set_at FROM users WHERE id = ?')
      .get(userId) as { password_set_at?: number | null } | undefined
    const expiresAt = sessionExpiryOf(deps.db, req)
    return ok({
      person: publicPerson(person),
      roles: roleCodesOf(deps.db, userId),
      company: { id: person.companyId, name: person.companyName },
      passwordConfigured: passwordRow?.password_set_at != null,
      contact: contactViewOf(deps.db, userId),
      // 会话到期时间：客户端据此提前知道「哪天需要重新授权」，也方便排查掉登录
      sessionExpiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    })
  })

  /** 设置页只返回掩码，完整手机号/邮箱/身份证号不回传。 */
  app.get('/api/me/contact', async (req) => {
    const userId = readSessionUserId(deps.db, req)
    if (!userId) throw new EabError(EC.AUTH_REQUIRED, '未登录')
    return ok({ contact: contactViewOf(deps.db, userId) })
  })

  /**
   * 本人绑定登录账号：手机号、邮箱、身份证号都可作为登录账号。
   * 必须带当前登录密码；三个标识在公司内唯一；身份证号只落 HMAC 摘要与后 4 位。
   */
  app.post<{
    Body: {
      phone?: string
      email?: string
      nationalId?: string
      password?: string
      clearPhone?: boolean
      clearEmail?: boolean
      clearNationalId?: boolean
    }
  }>('/api/me/contact', async (req) => {
    const userId = readSessionUserId(deps.db, req)
    if (!userId) throw new EabError(EC.AUTH_REQUIRED, '未登录')
    const body = (req.body ?? {}) as {
      phone?: unknown
      email?: unknown
      nationalId?: unknown
      verifier?: unknown
      clearPhone?: unknown
      clearEmail?: unknown
      clearNationalId?: unknown
    }
    const verifier = String(body.verifier ?? '')
    const key = failKey(req, `contact:${userId}`)
    checkLock(deps.db, key)

    const row = deps.db
      .prepare(
        `SELECT company_id, password_hash, password_set_at,
                login_phone, login_email, national_id_hash, national_id_last4
           FROM users WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(userId) as
      | {
          company_id: string
          password_hash: string | null
          password_set_at: number | null
          login_phone: string | null
          login_email: string | null
          national_id_hash: string | null
          national_id_last4: string | null
        }
      | undefined
    if (!row) throw new EabError(EC.AUTH_REQUIRED, '成员不存在')
    if (row.password_set_at === null || !row.password_hash) {
      throw new EabError(EC.VALIDATION, '请先设置登录密码，再绑定登录账号', {
        hint: '在设置页「账号安全 → 修改密码」里先设置密码；绑定需要密码确认。',
      })
    }
    if (!verifier || !verifyClientVerifier(row.password_hash, verifier)) {
      recordFail(deps.db, key)
      throw new EabError(EC.VALIDATION, '当前密码不正确')
    }

    const has = (field: string) => Object.prototype.hasOwnProperty.call(body, field)
    let phone = row.login_phone ?? ''
    let email = row.login_email ?? ''
    let nationalHash = row.national_id_hash ?? ''
    let nationalLast4 = row.national_id_last4 ?? ''

    if (body.clearPhone === true) {
      phone = ''
    } else if (has('phone')) {
      const raw = String(body.phone ?? '').trim()
      if (raw) {
        phone = normalizeMobile(raw)
        if (!/^\d{6,15}$/.test(phone)) {
          throw new EabError(EC.VALIDATION, '手机号格式不正确', {
            hint: '可以带 +86、空格或横线；系统会统一归一化后再保存。',
          })
        }
      } else {
        phone = ''
      }
    }

    if (body.clearEmail === true) {
      email = ''
    } else if (has('email')) {
      const raw = String(body.email ?? '').trim().toLowerCase()
      if (raw) {
        if (raw.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
          throw new EabError(EC.VALIDATION, '邮箱格式不正确')
        }
        email = raw
      } else {
        email = ''
      }
    }

    if (body.clearNationalId === true) {
      nationalHash = ''
      nationalLast4 = ''
    } else if (has('nationalId')) {
      const raw = String(body.nationalId ?? '').trim()
      if (raw) {
        if (!isValidNationalId(raw)) {
          throw new EabError(EC.VALIDATION, '身份证号格式或校验位不正确')
        }
        const normalized = normalizeNationalId(raw)
        nationalHash = nationalIdDigest(deps.config.dbPath, normalized)
        nationalLast4 = nationalIdLast4(normalized)
      } else {
        nationalHash = ''
        nationalLast4 = ''
      }
    }

    const duplicate = deps.db
      .prepare(
        `SELECT id, name FROM users
          WHERE company_id = ? AND id <> ? AND deleted_at IS NULL AND (
            (? <> '' AND (login_phone = ? OR mobile = ? OR lower(employee_no) = lower(?))) OR
            (? <> '' AND (login_email = ? OR lower(email) = lower(?) OR lower(employee_no) = lower(?))) OR
            (? <> '' AND national_id_hash = ?)
          )
          LIMIT 1`,
      )
      .get(
        row.company_id,
        userId,
        phone,
        phone,
        phone,
        phone,
        email,
        email,
        email,
        email,
        nationalHash,
        nationalHash,
      ) as { id: string; name: string } | undefined
    if (duplicate) {
      throw new EabError(EC.VALIDATION, '这个手机号、邮箱或身份证号已被其他成员绑定', {
        hint: '同一个登录标识只能绑定一个成员；请联系管理员处理历史冲突。',
      })
    }

    const now = Date.now()
    const bound = Boolean(phone || email || nationalHash)
    deps.db
      .prepare(
        `UPDATE users
            SET login_phone = ?, login_email = ?, national_id_hash = ?, national_id_last4 = ?,
                login_contact_bound_at = ?, updated_at = ?
          WHERE id = ? AND company_id = ?`,
      )
      .run(phone, email, nationalHash, nationalLast4, bound ? now : null, now, userId, row.company_id)

    clearFails(deps.db, key)
    appendAudit(deps.db, {
      companyId: row.company_id,
      actorUserId: userId,
      action: 'auth.login_identity.bind',
      resourceType: 'user',
      resourceId: userId,
      result: 'success',
      ip: req.ip ?? null,
      channel: 'web',
      detail: {
        phone: Boolean(phone),
        email: Boolean(email),
        nationalId: Boolean(nationalHash),
      },
    })
    return ok({ contact: contactViewOf(deps.db, userId) })
  })

  /** 改自己的密码：校验旧派生材料 → 换新哈希 → 吊销其它会话 → 给当前浏览器重新签一个 */
  app.post<{ Body: { oldVerifier?: string; newVerifier?: string } }>(
    '/api/auth/password',
    async (req, reply) => {
      const userId = readSessionUserId(deps.db, req)
      if (!userId) throw new EabError(EC.AUTH_REQUIRED, '未登录')
      const body = (req.body ?? {}) as { oldVerifier?: unknown; newVerifier?: unknown }
      const oldVerifier = String(body.oldVerifier ?? '')
      const newVerifier = String(body.newVerifier ?? '')
      if (!newVerifier || newVerifier.length < 32 || newVerifier.length > 128) {
        throw new EabError(EC.VALIDATION, '新密码派生材料无效，请重试')
      }
      const row = deps.db
        .prepare(
          'SELECT password_hash, password_set_at, company_id FROM users WHERE id = ? AND deleted_at IS NULL',
        )
        .get(userId) as
        | { password_hash: string | null; password_set_at: number | null; company_id: string }
        | undefined
      if (!row) throw new EabError(EC.AUTH_REQUIRED, '成员不存在')
      const passwordConfigured = row.password_hash !== null && row.password_set_at !== null
      if (passwordConfigured) {
        if (!oldVerifier) throw new EabError(EC.VALIDATION, '请输入当前密码')
        if (!verifyClientVerifier(row.password_hash, oldVerifier)) {
          throw new EabError(EC.VALIDATION, '当前密码不正确')
        }
      }
      const hash = hashClientVerifier(newVerifier)
      const now = Date.now()
      deps.db
        .prepare('UPDATE users SET password_hash = ?, password_set_at = ?, updated_at = ? WHERE id = ?')
        .run(hash, now, now, userId)
      revokeAllSessions(deps.db, userId)
      const session = createEmployeeSession(deps.db, userId, req)
      reply.header('set-cookie', cookieHeader(req, session.cookie, COOKIE_DAYS * 24 * 60 * 60))
      appendAudit(deps.db, {
        companyId: row.company_id,
        actorUserId: userId,
        action: passwordConfigured ? 'auth.password.change' : 'auth.password.set',
        resourceType: 'user',
        resourceId: userId,
        result: 'success',
        ip: req.ip ?? null,
        channel: 'web',
      })
      return ok({
        changed: true,
        firstSet: !passwordConfigured,
        // 改密会吊销全部会话，手机端是 Bearer 不是 Cookie，必须把新 token 一起给回去
        ...(wantsSessionToken(req) ? { token: session.cookie, expiresAt: session.expiresAt } : {}),
      })
    },
  )

  /** 已登录：仅预检当前旧密码是否正确（不改密、不记审计），供前端输入时实时反馈。 */
  app.post<{ Body: { oldVerifier?: unknown } }>('/api/auth/password/verify', async (req) => {
    const userId = readSessionUserId(deps.db, req)
    if (!userId) throw new EabError(EC.AUTH_REQUIRED, '未登录')
    const oldVerifier = String((req.body as { oldVerifier?: unknown })?.oldVerifier ?? '')
    const row = deps.db
      .prepare('SELECT password_hash FROM users WHERE id = ? AND deleted_at IS NULL')
      .get(userId) as { password_hash: string | null } | undefined
    if (!row) throw new EabError(EC.AUTH_REQUIRED, '成员不存在')
    const matched = verifyClientVerifier(row.password_hash, oldVerifier)
    return ok({ ok: matched })
  })

  /* ---------------- 邮箱绑定验证 ---------------- */

  /** 已登录：向待绑定邮箱发送 6 位验证码。 */
  app.post<{ Body: { email?: unknown } }>('/api/auth/email/code', async (req) => {
    const userId = readSessionUserId(deps.db, req)
    if (!userId) throw new EabError(EC.AUTH_REQUIRED, '未登录')
    const email = String((req.body as { email?: unknown })?.email ?? '').trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new EabError(EC.VALIDATION, '邮箱格式不正确')
    }
    assertSendAllowed(deps.db, { userId, ip: req.ip })

    const code = issueEmailCode(deps.db, {
      companyId: deps.companyId,
      userId,
      emailNorm: email,
      purpose: 'verify_email',
      ip: req.ip ?? null,
      ua: String(req.headers['user-agent'] ?? '').slice(0, 200),
    })
    await sendMail(deps.config.dbPath, readConsoleSettings().mail, {
      to: email,
      subject: '【EAB】邮箱验证验证码',
      text: `你的邮箱验证验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`,
    })
    appendAudit(deps.db, {
      companyId: deps.companyId,
      actorUserId: userId,
      action: 'auth.email.code',
      resourceType: 'user',
      resourceId: userId,
      result: 'success',
      ip: req.ip ?? null,
      channel: 'web',
    })
    return ok({ sent: true })
  })

  /** 已登录：校验验证码通过后，写入绑定邮箱与验证时间。 */
  app.post<{ Body: { email?: unknown; code?: unknown } }>('/api/auth/email/verify', async (req) => {
    const userId = readSessionUserId(deps.db, req)
    if (!userId) throw new EabError(EC.AUTH_REQUIRED, '未登录')
    const body = (req.body ?? {}) as { email?: unknown; code?: unknown }
    const email = String(body.email ?? '').trim().toLowerCase()
    const code = String(body.code ?? '').trim()
    if (!email || !code) throw new EabError(EC.VALIDATION, '请填写邮箱和验证码')
    if (!verifyEmailCode(deps.db, { userId, purpose: 'verify_email', code })) {
      throw new EabError(EC.VALIDATION, '验证码不正确或已过期', { details: { code: 'EMAIL_CODE_INVALID' } })
    }
    const duplicate = deps.db
      .prepare('SELECT id FROM users WHERE company_id = ? AND id <> ? AND lower(login_email) = ? AND deleted_at IS NULL LIMIT 1')
      .get(deps.companyId, userId, email) as { id: string } | undefined
    if (duplicate) throw new EabError(EC.CONFLICT, '该邮箱已被其他成员绑定')

    const now = Date.now()
    deps.db
      .prepare('UPDATE users SET login_email = ?, email_verified_at = ?, updated_at = ? WHERE id = ?')
      .run(email, now, now, userId)
    appendAudit(deps.db, {
      companyId: deps.companyId,
      actorUserId: userId,
      action: 'auth.email.verify',
      resourceType: 'user',
      resourceId: userId,
      result: 'success',
      ip: req.ip ?? null,
      channel: 'web',
    })
    return ok({ contact: contactViewOf(deps.db, userId) })
  })

  /* ---------------- 忘记密码：邮箱验证码重置 ---------------- */

  /**
   * 未登录：按账号解析成员并发重置码。
   * 渠道优先级：已配置 SMTP 且邮箱已验证 → 邮件；邮件服务未配置 → 降级钉钉机器人单发。
   * 统一返回成功文案，避免账号枚举；两渠道都不可达时只记审计、不向前端暴露账号是否存在。
   */
  app.post<{ Body: { account?: unknown } }>('/api/auth/password/reset/request', async (req) => {
    const account = String((req.body as { account?: unknown })?.account ?? '').trim()
    if (account) {
      const row = findUserByLoginAccount(deps.db, account, deps.config.dbPath)
      const email = row?.login_email || row?.email || ''
      const eligible = row && row.status === 'active' && row.disabled_at === null && row.deleted_at === null
      if (eligible) {
        assertSendAllowed(deps.db, { userId: row!.id, ip: req.ip })
        const code = issueEmailCode(deps.db, {
          companyId: row!.company_id,
          userId: row!.id,
          emailNorm: email,
          purpose: 'reset_password',
          ip: req.ip ?? null,
          ua: String(req.headers['user-agent'] ?? '').slice(0, 200),
        })
        const mailReady = isMailConfigured(readConsoleSettings().mail)
        let channel: 'mail' | 'dingtalk' | 'none' = 'none'
        let delivered = false

        if (mailReady && row!.email_verified_at != null) {
          // 邮件服务已配置且邮箱已验证：走 SMTP；发送失败按既有上游错误抛出，不降级钉钉。
          await sendMail(deps.config.dbPath, readConsoleSettings().mail, {
            to: email,
            subject: '【EAB】重置登录密码验证码',
            text: `重置登录密码的验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`,
          })
          channel = 'mail'
          delivered = true
        } else if (!mailReady) {
          // 邮件服务未配置：降级用钉钉机器人给本人单发验证码。
          delivered = await sendDingTalkText(
            deps.db,
            deps.config.dbPath,
            row!.company_id,
            row!.id,
            `【EAB】重置登录密码的验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`,
          )
          channel = delivered ? 'dingtalk' : 'none'
        }

        appendAudit(deps.db, {
          companyId: row!.company_id,
          actorUserId: row!.id,
          action: 'auth.password.reset.request',
          resourceType: 'user',
          resourceId: row!.id,
          result: delivered ? 'success' : 'failure',
          ip: req.ip ?? null,
          channel,
        })
      }
    }
    // 无论账号是否存在、是否已验证邮箱，都返回同一文案，不暴露账号枚举信息。
    return ok({ sent: true, message: '如果该账号可接收验证码，验证码已发送，请留意邮件或钉钉通知。' })
  })

  /** 未登录：校验验证码 + 新派生材料，重置密码并吊销全部会话。 */
  app.post<{ Body: { account?: unknown; code?: unknown; newVerifier?: unknown } }>(
    '/api/auth/password/reset/confirm',
    async (req) => {
      const body = (req.body ?? {}) as { account?: string; code?: string; newVerifier?: string }
      const account = String(body.account ?? '').trim()
      const code = String(body.code ?? '').trim()
      const newVerifier = String(body.newVerifier ?? '')
      if (!account || !code || !newVerifier) {
        throw new EabError(EC.VALIDATION, '请填写账号、验证码和新密码')
      }
      const row = findUserByLoginAccount(deps.db, account, deps.config.dbPath)
      if (!row) throw new EabError(EC.VALIDATION, '验证码不正确或已过期')
      if (row.status !== 'active' || row.disabled_at !== null || row.deleted_at !== null) {
        throw new EabError(EC.FORBIDDEN, '该账号已停用，请联系管理员')
      }
      if (!verifyEmailCode(deps.db, { userId: row.id, purpose: 'reset_password', code })) {
        throw new EabError(EC.VALIDATION, '验证码不正确或已过期', { details: { code: 'EMAIL_CODE_INVALID' } })
      }
      if (newVerifier.length < 32 || newVerifier.length > 128) {
        throw new EabError(EC.VALIDATION, '新密码派生材料无效，请重试')
      }
      const hash = hashClientVerifier(newVerifier)
      const now = Date.now()
      deps.db
        .prepare('UPDATE users SET password_hash = ?, password_set_at = ?, updated_at = ? WHERE id = ?')
        .run(hash, now, now, row.id)
      revokeAllSessions(deps.db, row.id)
      appendAudit(deps.db, {
        companyId: row.company_id,
        actorUserId: row.id,
        action: 'auth.password.reset',
        resourceType: 'user',
        resourceId: row.id,
        result: 'success',
        ip: req.ip ?? null,
        channel: 'web',
      })
      return ok({ reset: true })
    },
  )
}
