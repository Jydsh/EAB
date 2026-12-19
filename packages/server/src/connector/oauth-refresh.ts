/**
 * OAuth 连接令牌自动刷新调度。
 *
 * 边界：
 * - 只处理个人连接记录里 active、持有刷新令牌且临近/已过期的条目；
 * - 单条刷新失败不阻断其他条目：记 lastError 与连续失败计数；未达上限按是否过期降级 active/expired，
 *   达连续失败上限则主动解绑（清令牌引用、置 revoked、记 unbind 审计）；
 * - 多实例部署经 `runAsLeader` 选主，只由 leader 副本执行；
 * - 外部 HTTP 经可注入 FetchFn 接缝，生产缺省走全局 fetch；
 * - 不做 PKCE、不接站外通知渠道。
 */
import { EC, EabError } from '@eab/domain'
import { appendAudit, type Db } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { resolveSecret } from '../auth/secrets.js'
import { runAsLeader } from '../backends/coordination.js'
import { loadProvider, refreshToken, type FetchFn } from './oauth-flow.js'
import {
  listConnectionsDueRefresh,
  revokeConnection,
  updateConnectionToken,
  type ConnectionRecord,
} from './connections.js'
import { notifyConnectorUnbind } from './connector-notify.js'

/** 提前多久视为临近过期，提前续期。 */
const REFRESH_SKEW_MS = 5 * 60_000
/** 默认扫描间隔。 */
const REFRESH_INTERVAL_MS = 15 * 60_000
/** 选主租约有效期。 */
const LEADER_TTL_MS = 10 * 60_000
/** 连续刷新失败上限；达到后主动解绑，避免长期持有失效授权。 */
export const MAX_FAILURES = 5

export interface RefreshOutcome {
  readonly record: ConnectionRecord
  readonly ok: boolean
  readonly error?: string
  readonly unbound?: boolean
}

async function refreshOne(
  db: Db,
  dbPath: string,
  companyId: string,
  record: ConnectionRecord,
  fetch: FetchFn,
  now: number,
): Promise<ConnectionRecord> {
  const provider = loadProvider(db, companyId, record.connectorId)
  const refreshTokenValue = resolveSecret(dbPath, record.refreshRef)
  if (!refreshTokenValue) throw new EabError(EC.VALIDATION, '缺少刷新令牌')

  const exchanged = await refreshToken(provider, dbPath, refreshTokenValue, fetch, now)
  return updateConnectionToken(db, dbPath, companyId, record.userId, record.id, {
    accessToken: exchanged.accessToken,
    refreshToken: exchanged.refreshToken,
    expiresAt: exchanged.expiresAt,
    scopes: exchanged.scopes,
    status: 'active',
    lastError: '',
    failureCount: 0,
  })
}

/**
 * 扫描并续期一批到期连接。逐条隔离：成功写新令牌并记审计，失败记 lastError/降级并记审计。
 * 返回每条结果供调度层汇总，不向外抛出单条失败。
 */
export async function refreshDueConnections(
  deps: ServerDeps,
  now: number,
  fetch?: FetchFn,
  skewMs: number = REFRESH_SKEW_MS,
): Promise<RefreshOutcome[]> {
  const db = deps.db
  const companyId = deps.companyId
  const fetcher: FetchFn = fetch ?? deps.oauthFetch ?? globalThis.fetch
  const due = listConnectionsDueRefresh(db, companyId, now, skewMs)
  const outcomes: RefreshOutcome[] = []

  for (const record of due) {
    try {
      const refreshed = await refreshOne(db, deps.config.dbPath, companyId, record, fetcher, now)
      appendAudit(db, {
        companyId,
        actorUserId: record.userId,
        action: 'connector.oauth.refresh',
        resourceType: 'connector',
        resourceId: record.id,
        result: 'success',
        detail: { provider: record.provider, account: record.externalAccountId },
        channel: 'console',
      })
      outcomes.push({ record: refreshed, ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failureCount = record.failureCount + 1
      if (failureCount >= MAX_FAILURES) {
        // 连续失败达上限：主动解绑，清令牌引用并记审计，不再保留失效授权。
        const revoked = revokeConnection(db, deps.config.dbPath, companyId, record.userId, record.id)
        const notifyChannel = await notifyConnectorUnbind(db, deps.config.dbPath, companyId, {
          userId: record.userId,
          provider: record.provider,
          account: record.externalAccountName || record.externalAccountId,
          failures: failureCount,
          error: message.slice(0, 300),
        })
        appendAudit(db, {
          companyId,
          actorUserId: record.userId,
          action: 'connector.oauth.unbind',
          resourceType: 'connector',
          resourceId: record.id,
          result: 'failure',
          detail: {
            provider: record.provider,
            account: record.externalAccountId,
            failures: failureCount,
            error: message.slice(0, 300),
            notifyChannel,
          },
          channel: 'console',
        })
        outcomes.push({ record: revoked, ok: false, error: message, unbound: true })
      } else {
        const expired = record.expiresAt !== null && record.expiresAt < now
        updateConnectionToken(db, deps.config.dbPath, companyId, record.userId, record.id, {
          status: expired ? 'expired' : 'active',
          lastError: message,
          failureCount,
        })
        appendAudit(db, {
          companyId,
          actorUserId: record.userId,
          action: 'connector.oauth.refresh',
          resourceType: 'connector',
          resourceId: record.id,
          result: 'failure',
          detail: { provider: record.provider, error: message.slice(0, 300), failures: failureCount },
          channel: 'console',
        })
        outcomes.push({ record, ok: false, error: message })
      }
    }
  }
  return outcomes
}

export interface StartOAuthRefreshOptions {
  readonly intervalMs?: number
  readonly initialDelayMs?: number
}

/**
 * 启动后台定时刷新。首轮在 initialDelayMs 后执行，之后每 intervalMs 一次；
 * 多实例经选主只跑一份。返回停止函数，shutdown 时必须调用。
 */
export function startOAuthRefreshScheduler(
  deps: ServerDeps,
  options: StartOAuthRefreshOptions = {},
): () => void {
  const intervalMs = Math.max(60_000, options.intervalMs ?? REFRESH_INTERVAL_MS)
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 60_000)
  let stopped = false
  let running = false
  let timer: NodeJS.Timeout | undefined

  const schedule = (delayMs: number) => {
    if (stopped) return
    timer = setTimeout(() => void run(), delayMs)
    timer.unref?.()
  }

  const run = async (): Promise<void> => {
    if (stopped || running) return
    running = true
    try {
      await runAsLeader('connector-oauth-refresh', LEADER_TTL_MS, async () => {
        await refreshDueConnections(deps, Date.now(), undefined, REFRESH_SKEW_MS)
      })
    } catch (error) {
      console.warn('[eab] OAuth 令牌刷新任务失败：', (error as Error).message)
    } finally {
      running = false
      if (!stopped) schedule(intervalMs)
    }
  }

  schedule(initialDelayMs)
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
