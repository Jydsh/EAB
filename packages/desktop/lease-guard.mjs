/**
 * D10 能力租约守卫（桌面端）。
 *
 * 职责：
 * 1. 向服务端要一张十几分钟有效的租约（带 7 类能力上限 + 签名 + 过期时间），缓存在主进程；
 * 2. 每个"会动用户电脑"的 IPC 通道进来时先对一次 scope，缺哪个就拒哪个；
 * 3. 每次动作写一行日志，带上 leaseId，便于审计"这步是谁许可的"。
 *
 * 边界：租约是权限上限，不是权限来源。桌面端自己的开关（电脑接管模式、终端开关）仍然独立生效，
 * 两者取交集。
 *
 * 服务端还没有该接口时（老服务端 / 纯本地调试）降级为 legacy 模式：放行但日志标记，
 * 免得把正常功能一起挡死。
 */

export const DESKTOP_CAPABILITIES = ['fs', 'app', 'browser', 'shell', 'net', 'screen', 'clipboard']

/** 通道 → 能力。没登记的通道视为"不碰用户电脑"，不校验。 */
export const LEASE_SCOPE = {
  'eab:terminal-create': 'shell',
  'eab:terminal-adopt': 'shell',
  'eab:terminal-input': 'shell',
  'eab:terminal-resize': 'shell',
  'eab:terminal-close': 'shell',
  'eab:terminal-restart': 'shell',
  'eab:terminal-copy': 'clipboard',
  'eab:terminal-clipboard-read': 'clipboard',
  'eab:computer-control-set': 'app',
  'eab:computer-control-get': 'app',
  'eab:open-path': 'fs',
  'eab:reveal-path': 'fs',
  'eab:pick-directory': 'fs',
  'eab:bind-project': 'fs',
  'eab:unbind-project': 'fs',
  'eab:open-local-preview': 'fs',
  'eab:sync-projects': 'fs',
  'eab:navigate': 'browser',
  'eab:close': 'browser',
  'eab:activate-tab': 'browser',
  'eab:browser-tabs': 'browser',
  'eab:set-browser-session': 'browser',
  'eab:adopt-browser-session': 'browser',
  'eab:open': 'net',
  'eab:open-console': 'net',
}

/** 距过期不足这个时长就提前续，避免动作落到临界点上 */
const REFRESH_LEAD_MS = 60_000
const DEFAULT_TTL_MS = 15 * 60 * 1000

export function scopeForChannel(channel) {
  return LEASE_SCOPE[channel] || ''
}

export function createLeaseGuard({ request, log = () => undefined, now = () => Date.now() }) {
  let lease = null
  let sessionId = ''
  let mode = 'unknown' // unknown | active | legacy | unauthenticated
  let lastError = ''
  let inflight = null

  function logLine(level, message, extra) {
    try {
      log(level, message, extra)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  function expired(target = lease) {
    return !target || Number(target.expiresAt) <= now() + 1000
  }

  function state() {
    return {
      mode,
      leaseId: lease?.leaseId || '',
      scopes: Array.isArray(lease?.scopes) ? lease.scopes.slice() : [],
      issuedAt: Number(lease?.issuedAt) || 0,
      expiresAt: Number(lease?.expiresAt) || 0,
      sessionId,
      lastError,
    }
  }

  async function fetchLease(options = {}) {
    const body = {
      sessionId: String(options.sessionId ?? sessionId ?? ''),
      ttlMs: Number(options.ttlMs) || DEFAULT_TTL_MS,
    }
    if (Array.isArray(options.requested) && options.requested.length > 0) {
      body.requested = options.requested
    }
    const payload = await request('api/desktop/lease', { method: 'POST', body, timeoutMs: 8000 })
    const next = payload?.lease
    if (!next || typeof next.leaseId !== 'string' || !Array.isArray(next.scopes)) {
      throw new Error('服务端返回的租约格式不正确')
    }
    return next
  }

  /**
   * 拿一张可用租约：缓存命中直接用，快过期或强制刷新才打服务端。
   * 失败不抛，只在返回值里说明原因，由调用方决定放不放行。
   */
  async function ensure(options = {}) {
    const wantedSession = String(options.sessionId || sessionId || '')
    if (options.sessionId) sessionId = wantedSession
    const cacheHit =
      lease &&
      !options.force &&
      !options.requested &&
      lease.sessionId === sessionId &&
      Number(lease.expiresAt) - now() > REFRESH_LEAD_MS
    if (cacheHit) return { ok: true, lease, mode: 'active' }
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const next = await fetchLease({ ...options, sessionId })
        lease = next
        mode = 'active'
        lastError = ''
        logLine('info', 'lease issued', {
          leaseId: next.leaseId,
          scopes: next.scopes,
          expiresInMs: next.expiresAt - now(),
        })
        return { ok: true, lease: next, mode: 'active' }
      } catch (error) {
        const message = String(error?.message || error)
        lastError = message
        const code = String(error?.payload?.code || error?.code || '')
        const status = Number(error?.status) || 0
        // 老服务端没有这个接口：降级放行，日志里明确标记，方便排查"为什么没拦住"。
        if (status === 404 || code === 'EAB_NOT_FOUND' || /接口不存在/.test(message)) {
          mode = 'legacy'
          logLine('warn', 'lease endpoint missing, degrade to legacy', { error: message })
          return { ok: true, lease: null, mode: 'legacy' }
        }
        if (code === 'UNAUTHORIZED' || status === 401 || status === 403) {
          mode = 'unauthenticated'
          logLine('warn', 'lease unavailable: not signed in', { error: message })
          return { ok: false, lease: null, mode: 'unauthenticated', error: message }
        }
        logLine('warn', 'lease issue failed', { error: message })
        // 网络抖动时，手上那张还没过期的旧租约继续用，比直接拦死更合理。
        if (lease && Number(lease.expiresAt) > now()) {
          return { ok: true, lease, mode: 'active', stale: true }
        }
        return { ok: false, lease: null, mode, error: message }
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  /**
   * 通道级校验。返回 { ok, scope, leaseId, mode }；不 ok 时调用方必须拒绝执行。
   */
  async function assert(channel, options = {}) {
    const scope = scopeForChannel(channel)
    if (!scope) return { ok: true, scope: '', leaseId: '', mode }
    // 缓存里已有的能力继续保留，只把这次动作缺的那一类补进去。
    // 否则 UI 按动作逐类申请租约时，后一次会把前一次的能力覆盖掉，
    // 标签页/文件/终端会互相把对方挤掉。
    const currentScopes = Array.isArray(lease?.scopes) ? lease.scopes : []
    const hasScope = currentScopes.includes(scope) && !expired()
    const wanted = hasScope
      ? undefined
      : Array.from(new Set([...currentScopes, scope])).filter((item) => DESKTOP_CAPABILITIES.includes(item))
    const ensured = await ensure({ ...options, ...(wanted ? { requested: wanted } : {}) })
    if (ensured.mode === 'legacy') {
      logLine('info', 'lease action (legacy)', { channel, scope, leaseId: '' })
      return { ok: true, scope, leaseId: '', mode: 'legacy' }
    }
    if (!ensured.ok) {
      logLine('warn', 'lease action denied: no valid lease', {
        channel,
        scope,
        mode: ensured.mode,
        error: ensured.error || lastError,
      })
      return {
        ok: false,
        scope,
        leaseId: '',
        mode: ensured.mode,
        reason: 'no-lease',
        message: ensured.mode === 'unauthenticated' ? '桌面端尚未登录，无法获取能力租约' : '暂时无法获取能力租约',
      }
    }
    let current = ensured.lease
    if (expired(current)) {
      const refreshed = await ensure({ ...options, force: true })
      if (!refreshed.ok || expired(refreshed.lease)) {
        logLine('warn', 'lease action denied: expired', { channel, scope, leaseId: current?.leaseId || '' })
        return {
          ok: false,
          scope,
          leaseId: current?.leaseId || '',
          mode: 'active',
          reason: 'expired',
          message: '能力租约已过期',
        }
      }
      current = refreshed.lease
    }
    if (!current.scopes.includes(scope)) {
      logLine('warn', 'lease action denied: scope', {
        channel,
        scope,
        leaseId: current.leaseId,
        scopes: current.scopes,
      })
      return {
        ok: false,
        scope,
        leaseId: current.leaseId,
        mode: 'active',
        reason: 'scope',
        message: `当前租约不包含「${scope}」能力`,
      }
    }
    logLine('info', 'lease action', { channel, scope, leaseId: current.leaseId })
    return { ok: true, scope, leaseId: current.leaseId, mode: 'active' }
  }

  /**
   * 同步快判断：给 ipcMain.on 这种"不能 await"的通道用。
   * true 表示可以立刻放行；false 表示得走异步 assert 再决定。
   */
  function peek(channel) {
    const scope = scopeForChannel(channel)
    if (!scope) return true
    if (mode === 'legacy') return true
    return Boolean(lease && Number(lease.expiresAt) > now() + 1000 && lease.scopes.includes(scope))
  }

  /**
   * 桥任务（服务端派下来）自带一张窄租约，桌面端只做归属记录 + 自校验，不做鉴权决策：
   * 派任务的接口在服务端已经过了 requireScope，这里再拦会变成双重真相。
   */
  function assertJob(job) {
    const incoming = job?.lease
    const scope = job?.kind === 'terminal' || job?.kind === 'capability' ? 'shell' : job?.kind === 'browser' ? 'browser' : job?.kind === 'computer' ? 'app' : 'fs'
    if (!incoming?.leaseId) {
      logLine('warn', 'bridge job without lease', { jobId: job?.id || '', kind: job?.kind || '', scope })
      return { ok: true, scope, leaseId: '', mode: 'legacy' }
    }
    const scopes = Array.isArray(incoming.scopes) ? incoming.scopes : []
    const missing = !scopes.includes(scope)
    logLine(missing ? 'warn' : 'info', 'bridge job lease', {
      jobId: job?.id || '',
      kind: job?.kind || '',
      scope,
      leaseId: incoming.leaseId,
      missing,
    })
    return { ok: true, scope, leaseId: incoming.leaseId, mode: 'job', missing }
  }

  /** 自检用：把当前租约换成指定收窄范围，验证越权是否被拒 */
  async function narrowTo(requested) {
    lease = null
    return ensure({ requested, force: true })
  }

  /** 自检用：拿到当前租约原始对象（含签名），用于向服务端复核过期与 scope */
  function current() {
    return lease
  }

  function reset() {
    lease = null
    mode = 'unknown'
    lastError = ''
    sessionId = ''
  }

  return { assert, assertJob, current, ensure, narrowTo, peek, reset, state, scopeForChannel }
}
