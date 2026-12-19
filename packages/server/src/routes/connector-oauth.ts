/**
 * 员工侧个人 OAuth 授权码流程路由。
 *
 * 链路：
 * 1. GET  authorize：校验身份与权限 → 读取 oauth 提供方配置 → 签发一次性 state → 返回授权页地址；
 * 2. GET  callback：凭 state 还原公司/员工/提供方 → code 换令牌 → 拉远端账号资料 →
 *        落（或刷新）个人连接记录，记审计。
 *
 * 边界：
 * - 权限复用 AGENT_TOOL_LIST，公司 + 员工双重隔离，跨员工的 state 不可消费；
 * - 令牌只经 secrets 引用落库，响应不回显 secret_ref/refresh_ref/明文；
 * - 自动刷新调度、授权续期由调度模块承载；PKCE verifier/challenge 随本链路签发与换码携带。
 */
import type { FastifyInstance } from 'fastify'
import { EC, EabError, SC, scopeAllows } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor } from '../auth/session.js'
import { publicBaseUrl } from './auth.js'
import {
  findConnection,
  createConnection,
  updateConnectionToken,
  type ConnectionRecord,
} from '../connector/connections.js'
import {
  loadProvider,
  buildAuthorizeUrl,
  issueState,
  consumeState,
  exchangeToken,
  fetchProfile,
  type OAuthProviderConfig,
  type ProfileIdentity,
} from '../connector/oauth-flow.js'

/** 授权 state 有效期：10 分钟。 */
const STATE_TTL_MS = 10 * 60_000

function requireToolList(actor: ReturnType<typeof resolveActor>): void {
  if (!scopeAllows(actor.subject.scopes, SC.AGENT_TOOL_LIST)) {
    throw new EabError(EC.SCOPE_DENIED, '当前身份没有查看连接器的权限（agent:tool:list）')
  }
}

function callbackUri(req: Parameters<typeof publicBaseUrl>[0], deps: ServerDeps): string {
  return `${publicBaseUrl(req, deps)}/api/connector-connections/oauth/callback`
}

/** 允许回调后回到的站内路径前缀；其余（外链、协议相对、反斜杠）一律丢弃，回跳缺省 /chat。 */
const RETURN_PREFIXES = ['/chat', '/app.html', '/index.html', '/admin']

function safeReturnTo(raw: unknown): string {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  if (value.startsWith('//') || value.includes('\\') || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return ''
  const hit = RETURN_PREFIXES.some((p) => value === p || value.startsWith(`${p}?`))
  return hit ? value.slice(0, 200) : ''
}

/** 回调落库后 302 回发起端页面；status=connected/error，携带 provider 与可选错误信息。 */
function oauthReturnUrl(
  req: Parameters<typeof publicBaseUrl>[0],
  deps: ServerDeps,
  returnTo: string,
  status: 'connected' | 'error',
  provider: string,
  message: string | null,
): string {
  const url = new URL(`${publicBaseUrl(req, deps)}${returnTo || '/chat'}`)
  url.searchParams.set('connector-oauth', status)
  if (provider) url.searchParams.set('provider', provider)
  if (message) url.searchParams.set('msg', message.slice(0, 200))
  return url.toString()
}

export function registerConnectorOAuthRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 发起第三方授权，返回授权页地址与一次性 state。 */
  app.get('/api/connector-connections/oauth/authorize', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireToolList(actor)
    const connectorId = String((req.query as { connectorId?: unknown }).connectorId ?? '').trim()
    if (!connectorId) throw new EabError(EC.VALIDATION, '缺少连接器标识')
    const returnTo = safeReturnTo((req.query as { returnTo?: unknown }).returnTo)

    const provider = loadProvider(deps.db, actor.subject.companyId, connectorId)
    const now = Date.now()
    const issued = issueState(
      deps.db,
      actor.subject.companyId,
      actor.person.id,
      provider.provider,
      provider.connectorId,
      provider.scopes,
      STATE_TTL_MS,
      now,
      returnTo,
    )
    const authorizeUrl = buildAuthorizeUrl(provider, callbackUri(req, deps), issued.state, issued.codeChallenge)

    appendAudit(deps.db, {
      companyId: actor.subject.companyId,
      actorUserId: actor.person.id,
      action: 'connector.oauth.authorize',
      resourceType: 'connector-connection',
      resourceId: provider.connectorId,
      result: 'success',
      detail: { provider: provider.provider },
      ip: req.ip ?? null,
      channel: 'member',
    })

    return ok({ authorizeUrl, state: issued.state, provider: provider.provider })
  })

  /** 第三方回调：校验 state、换令牌、落连接记录。 */
  app.get('/api/connector-connections/oauth/callback', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    requireToolList(actor)
    const query = req.query as { code?: unknown; state?: unknown }
    const code = String(query.code ?? '').trim()
    const state = String(query.state ?? '').trim()
    if (!code || !state) throw new EabError(EC.VALIDATION, '缺少授权码或授权状态')

    const now = Date.now()
    const issued = consumeState(deps.db, actor.subject.companyId, actor.person.id, state, now)
    const provider: OAuthProviderConfig = loadProvider(deps.db, actor.subject.companyId, issued.connectorId)
    const redirectUri = callbackUri(req, deps)

    let record: ConnectionRecord
    let profile: ProfileIdentity
    try {
      const token = await exchangeToken(provider, deps.config.dbPath, code, redirectUri, deps.oauthFetch ?? globalThis.fetch, now, issued.codeVerifier)
      profile = await fetchProfile(provider, token.accessToken, deps.oauthFetch ?? globalThis.fetch)
      if (!profile.externalAccountId) throw new EabError(EC.VALIDATION, '远端账号标识缺失，无法建立连接')

      const existing = findConnection(deps.db, actor.subject.companyId, actor.person.id, provider.provider, profile.externalAccountId)
      if (existing) {
        record = updateConnectionToken(deps.db, deps.config.dbPath, actor.subject.companyId, actor.person.id, existing.id, {
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
          scopes: token.scopes,
          expiresAt: token.expiresAt,
          status: 'active',
        })
      } else {
        record = createConnection(deps.db, deps.config.dbPath, actor.subject.companyId, actor.person.id, {
          provider: provider.provider,
          connectorId: provider.connectorId,
          externalAccountId: profile.externalAccountId,
          externalAccountName: profile.externalAccountName,
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
          scopes: token.scopes,
          expiresAt: token.expiresAt,
        })
      }
    } catch (failed) {
      const message = failed instanceof EabError ? failed.message : '授权连接失败，请重试'
      return reply.redirect(oauthReturnUrl(req, deps, issued.returnTo, 'error', provider.provider, message))
    }

    appendAudit(deps.db, {
      companyId: actor.subject.companyId,
      actorUserId: actor.person.id,
      action: 'connector.oauth.bind',
      resourceType: 'connector-connection',
      resourceId: record.id,
      result: 'success',
      detail: { provider: provider.provider, externalAccountId: profile.externalAccountId },
      ip: req.ip ?? null,
      channel: 'member',
    })

    return reply.redirect(oauthReturnUrl(req, deps, issued.returnTo, 'connected', provider.provider, null))
  })
}
