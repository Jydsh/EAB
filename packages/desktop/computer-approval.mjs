// 「操作授权：全部允许」在本机会话里的授权判断。
// 不依赖 Electron，便于单测；main.mjs 只负责把本地 IPC 登记结果和请求里的 approvalMode 传进来。
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,120}$/

export function cleanApprovalExpiries(raw, now = Date.now()) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const clean = {}
  for (const [sessionId, expiresAt] of Object.entries(source)) {
    if (!SESSION_ID_RE.test(sessionId)) continue
    const expires = Number(expiresAt)
    if (Number.isFinite(expires) && expires > now) clean[sessionId] = expires
  }
  return clean
}

/**
 * 只有同时满足三条才放行：
 * 1. 本次 computer 请求携带的会话授权是 allow；
 * 2. 用户在本机 IPC 为同一个会话登记过 allow；
 * 3. 登记还没过期。
 *
 * 这样网页端或服务端单独把会话改成 allow，不会绕过本机「电脑接管」开关。
 */
export function resolveComputerApprovalOverride({ approvalMode, approvals, sessionId, now = Date.now() }) {
  const target = String(sessionId || '').trim()
  if (!SESSION_ID_RE.test(target)) return { override: false, expiresAt: 0 }
  if (String(approvalMode || '').trim().toLowerCase() !== 'allow') return { override: false, expiresAt: 0 }
  const expiresAt = Number((approvals || {})[target]) || 0
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return { override: false, expiresAt: 0 }
  return { override: true, expiresAt }
}

/**
 * once（仅本次）一次性放行凭证判定。与会话级 approvals 并列：
 * grantId 命中本机内存表、sessionId 一致、未过期、未核销才放行；命中后由动作收口处核销，不能复用。
 *
 * @param {{ grantId?: string, oneShotGrants?: Object, sessionId?: string, now?: number }} input
 * @returns {{ override: boolean, grantId: string | null, expiresAt: number }}
 */
export function resolveOneShotGrant({ grantId, oneShotGrants, sessionId, now = Date.now() }) {
  const target = String(sessionId || '').trim()
  const id = String(grantId || '').trim()
  if (!SESSION_ID_RE.test(target) || !id) return { override: false, grantId: null, expiresAt: 0 }
  const record = oneShotGrants && typeof oneShotGrants === 'object' ? oneShotGrants[id] : null
  if (!record || typeof record !== 'object') return { override: false, grantId: null, expiresAt: 0 }
  if (String(record.sessionId || '') !== target) return { override: false, grantId: null, expiresAt: 0 }
  const expiresAt = Number(record.expiresAt) || 0
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return { override: false, grantId: null, expiresAt: 0 }
  if (record.consumed === true) return { override: false, grantId: null, expiresAt: 0 }
  return { override: true, grantId: id, expiresAt }
}

/** 清理过期 / 已核销的一次性凭证，避免内存表只增不减。 */
export function cleanOneShotGrants(oneShotGrants, now = Date.now()) {
  const source = oneShotGrants && typeof oneShotGrants === 'object' ? oneShotGrants : {}
  const clean = {}
  for (const [grantId, record] of Object.entries(source)) {
    if (!record || typeof record !== 'object') continue
    if (record.consumed === true) continue
    const expires = Number(record.expiresAt)
    if (Number.isFinite(expires) && expires > now) clean[grantId] = record
  }
  return clean
}
