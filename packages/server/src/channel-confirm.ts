import { EC, EabError, ulid } from '@eab/domain'
import { appendAudit, type Db } from '@eab/storage'

export const CHANNEL_CONFIRM_TTL_MS = 5 * 60_000
const CONFIRM_CODE_LEN = 8

export type ChannelConfirmDecision = 'approve' | 'reject'

export interface ChannelConfirmIntent {
  readonly id: string
  readonly companyId: string
  readonly userId: string
  readonly provider: string
  readonly sessionId: string | null
  readonly approvalId: string
  readonly code: string
  readonly toolId: string
  readonly toolName: string
  readonly argsSummary: string | null
  readonly question: string
  readonly status: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** 确认码取审批 id 尾部 8 位，方便在手机上敲；同用户同渠道撞车时再往前多取一位。 */
export function confirmCodeOf(approvalId: string): string {
  return approvalId.replace(/[^0-9A-Za-z]/g, '').slice(-CONFIRM_CODE_LEN).toUpperCase()
}

/** IM 渠道里高后果动作被审批门拦下时的统一话术。 */
export function channelApprovalRequiredNotice(error: unknown): string | null {
  if (!(error instanceof EabError) || error.code !== EC.APPROVAL_REQUIRED) return null
  const details = (error.details ?? {}) as Record<string, unknown>
  const toolName = typeof details.toolId === 'string' ? String(details.toolId) : ''
  const approvalId = typeof details.approvalId === 'string' ? String(details.approvalId) : ''
  const summary = typeof details.argsSummary === 'string' ? String(details.argsSummary) : ''
  const code = confirmCodeOf(approvalId)
  const lines = ['这条要用到改文件或执行命令的动作，已经拦下等你确认。']
  if (toolName) lines.push(`- 动作：${toolName}${summary ? `（${summary}）` : ''}`)
  lines.push(`- 确认码：${code}`)
  lines.push('')
  lines.push(`回复「确认 ${code}」放行这一次；回复「取消 ${code}」放弃。五分钟内有效，参数改了就失效。`)
  return lines.join('\n')
}

/**
 * 飞书 / 企微暂时没有卡片审批时的确认码闭环。
 *
 * 流程：工具被强制确认拦下 → 记一条意图（带原问题）→ 机器人回确认码 →
 * 用户回复「确认 <码>」→ 凭原审批单重放这一轮。审批单里的参数哈希在生成时
 * 已经冻结，重放时参数不一致会直接 409，不会变成「确认一次，随便改」。
 */

interface IntentRow {
  id: string
  company_id: string
  user_id: string
  provider: string
  session_id: string | null
  approval_id: string
  code: string
  tool_id: string
  tool_name: string
  args_summary: string | null
  question: string
  status: string
  created_at: number
  expires_at: number
}

function asIntent(row: IntentRow): ChannelConfirmIntent {
  return {
    id: row.id,
    companyId: row.company_id,
    userId: row.user_id,
    provider: row.provider,
    sessionId: row.session_id,
    approvalId: row.approval_id,
    code: row.code,
    toolId: row.tool_id,
    toolName: row.tool_name,
    argsSummary: row.args_summary,
    question: row.question,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }
}

export function recordChannelConfirmIntent(
  db: Db,
  input: {
    companyId: string
    userId: string
    provider: string
    sessionId?: string | null
    approvalId: string
    toolId: string
    toolName: string
    argsSummary?: string | null
    question: string
    now?: number
  },
): ChannelConfirmIntent {
  if (!input.approvalId) throw new EabError(EC.VALIDATION, '确认意图必须带审批单号')
  if (!input.question.trim()) throw new EabError(EC.VALIDATION, '确认意图必须带原问题，确认后要重放')
  const now = input.now ?? Date.now()
  // 同一张审批单只留一条待确认意图，重复拦截不会刷出一堆码。
  const existing = db.prepare(
    `SELECT * FROM channel_confirm_intents
      WHERE company_id = ? AND approval_id = ? AND status = 'pending'`,
  ).get(input.companyId, input.approvalId) as IntentRow | undefined
  if (existing) return asIntent({ ...existing, question: input.question })

  let code = confirmCodeOf(input.approvalId)
  let attempt = 0
  while (attempt < 5) {
    const clash = db.prepare(
      `SELECT id FROM channel_confirm_intents
        WHERE company_id = ? AND provider = ? AND user_id = ? AND code = ? AND status = 'pending'`,
    ).get(input.companyId, input.provider, input.userId, code) as { id: string } | undefined
    if (!clash) break
    attempt += 1
    code = input.approvalId.replace(/[^0-9A-Za-z]/g, '').slice(-(CONFIRM_CODE_LEN + attempt)).toUpperCase()
  }

  const id = `ci_${ulid()}`
  db.prepare(
    `INSERT INTO channel_confirm_intents
       (id, company_id, user_id, provider, session_id, approval_id, code, tool_id, tool_name,
        args_summary, question, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(
    id,
    input.companyId,
    input.userId,
    input.provider,
    input.sessionId ?? null,
    input.approvalId,
    code,
    input.toolId,
    input.toolName,
    input.argsSummary ?? null,
    input.question,
    now,
    now + CHANNEL_CONFIRM_TTL_MS,
  )
  return asIntent({
    id,
    company_id: input.companyId,
    user_id: input.userId,
    provider: input.provider,
    session_id: input.sessionId ?? null,
    approval_id: input.approvalId,
    code,
    tool_id: input.toolId,
    tool_name: input.toolName,
    args_summary: input.argsSummary ?? null,
    question: input.question,
    status: 'pending',
    created_at: now,
    expires_at: now + CHANNEL_CONFIRM_TTL_MS,
  })
}

/** 识别「确认 <码>」「取消」「拒绝 <码>」这类回复；不是确认命令就返回 null。 */
export function parseChannelConfirmCommand(text: string): { decision: ChannelConfirmDecision; code: string | null } | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const approve = trimmed.match(/^(?:确认执行|确认|允许|通过|执行)\s*[:：]?\s*([0-9A-Za-z]{6,16})?$/)
  if (approve) return { decision: 'approve', code: approve[1] ? approve[1].toUpperCase() : null }
  const reject = trimmed.match(/^(?:取消|拒绝|不执行|不要执行)\s*[:：]?\s*([0-9A-Za-z]{6,16})?$/)
  if (reject) return { decision: 'reject', code: reject[1] ? reject[1].toUpperCase() : null }
  return null
}

/** 取本人当前待确认的意图；没给码就取最新一条。 */
export function takeChannelConfirmIntent(
  db: Db,
  input: { companyId: string; userId: string; provider: string; code?: string | null; now?: number },
): { intent: ChannelConfirmIntent | null; reason: 'ok' | 'missing' | 'expired' | 'not-found' } {
  const now = input.now ?? Date.now()
  const row = input.code
    ? db.prepare(
      `SELECT * FROM channel_confirm_intents
        WHERE company_id = ? AND provider = ? AND user_id = ? AND code = ?
        ORDER BY created_at DESC LIMIT 1`,
    ).get(input.companyId, input.provider, input.userId, input.code) as IntentRow | undefined
    : db.prepare(
      `SELECT * FROM channel_confirm_intents
        WHERE company_id = ? AND provider = ? AND user_id = ? AND status = 'pending'
        ORDER BY created_at DESC LIMIT 1`,
    ).get(input.companyId, input.provider, input.userId) as IntentRow | undefined
  if (!row) return { intent: null, reason: 'not-found' }
  if (row.status !== 'pending') return { intent: asIntent(row), reason: 'missing' }
  if (row.expires_at <= now) {
    db.prepare(`UPDATE channel_confirm_intents SET status = 'expired' WHERE id = ? AND status = 'pending'`)
      .run(row.id)
    return { intent: asIntent({ ...row, status: 'expired' }), reason: 'expired' }
  }
  return { intent: asIntent(row), reason: 'ok' }
}

/**
 * 落实一次确认：只改本人、仍为 pending、未过期的审批单。
 * 返回 ok=true 表示可以重放这一轮；重放时传 approvalId，由审批门禁核销。
 */
export function decideChannelConfirmIntent(
  db: Db,
  input: {
    intent: ChannelConfirmIntent
    actorUserId: string
    decision: ChannelConfirmDecision
    now?: number
  },
): { ok: boolean; reason?: 'not-owner' | 'already-decided' | 'expired' } {
  const now = input.now ?? Date.now()
  if (input.intent.userId !== input.actorUserId) return { ok: false, reason: 'not-owner' }
  const approval = db.prepare(
    `SELECT id, status, expires_at FROM approvals
      WHERE id = ? AND company_id = ? AND requester_user_id = ?`,
  ).get(input.intent.approvalId, input.intent.companyId, input.actorUserId) as
    | { id: string; status: string; expires_at: number | null }
    | undefined
  if (!approval) return { ok: false, reason: 'already-decided' }
  if (approval.status !== 'pending') return { ok: false, reason: 'already-decided' }
  if (approval.expires_at !== null && approval.expires_at <= now) {
    db.prepare(
      `UPDATE approvals SET status = 'expired', decided_by = 'system:expired', decided_at = ?
        WHERE id = ? AND status = 'pending'`,
    ).run(now, approval.id)
    return { ok: false, reason: 'expired' }
  }

  db.prepare(
    `UPDATE approvals SET status = ?, decided_by = ?, decided_at = ?
      WHERE id = ? AND company_id = ? AND status = 'pending'`,
  ).run(
    input.decision === 'approve' ? 'approved' : 'rejected',
    `channel:${input.actorUserId}`,
    now,
    approval.id,
    input.intent.companyId,
  )
  db.prepare(`UPDATE channel_confirm_intents SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'`)
    .run(input.decision === 'approve' ? 'approved' : 'rejected', now, input.intent.id)
  appendAudit(db, {
    companyId: input.intent.companyId,
    actorUserId: input.actorUserId,
    action: input.decision === 'approve' ? 'channel.confirm.approved' : 'channel.confirm.rejected',
    resourceType: 'tool',
    resourceId: input.intent.toolId,
    result: input.decision === 'approve' ? 'allow' : 'deny',
    detail: {
      approvalId: input.intent.approvalId,
      intentId: input.intent.id,
      code: input.intent.code,
      provider: input.intent.provider,
    },
    channel: input.intent.provider,
  })
  return { ok: true }
}

/** 启动时清掉过期意图，避免表里攒一堆点了也没用的码。 */
export function purgeExpiredChannelConfirmIntents(db: Db, now = Date.now()): number {
  const result = db.prepare(
    `DELETE FROM channel_confirm_intents WHERE status = 'pending' AND expires_at < ?`,
  ).run(now)
  return Number(result.changes ?? 0)
}

/**
 * 把 APPROVAL_REQUIRED 变成「可回复确认码」的一句话：顺手记下意图，
 * 用户按提示回复就能重放原问题。不是审批错误返回 null。
 */
export function recordIntentForApprovalError(
  db: Db,
  input: {
    companyId: string
    userId: string
    provider: string
    sessionId?: string | null
    question: string
    error: unknown
  },
): string | null {
  if (!(input.error instanceof EabError) || input.error.code !== EC.APPROVAL_REQUIRED) return null
  const details = (input.error.details ?? {}) as Record<string, unknown>
  const approvalId = typeof details.approvalId === 'string' ? String(details.approvalId) : ''
  const toolId = typeof details.toolId === 'string' ? String(details.toolId) : ''
  const summary = typeof details.argsSummary === 'string' ? String(details.argsSummary) : ''
  if (!approvalId) return channelApprovalRequiredNotice(input.error)
  const intent = recordChannelConfirmIntent(db, {
    companyId: input.companyId,
    userId: input.userId,
    provider: input.provider,
    sessionId: input.sessionId ?? null,
    approvalId,
    toolId: toolId || 'unknown',
    toolName: toolId || '未知动作',
    argsSummary: summary || null,
    question: input.question,
  })
  const lines = ['这条要用到改文件或执行命令的动作，已经拦下等你确认。']
  if (toolId) lines.push(`- 动作：${toolId}${summary ? `（${summary}）` : ''}`)
  lines.push(`- 确认码：${intent.code}`)
  lines.push('')
  lines.push(`回复「确认 ${intent.code}」放行这一次；回复「取消 ${intent.code}」放弃。五分钟内有效，参数改了就失效。`)
  return lines.join('\n')
}

/** 确认码无效/过期/已用时的统一回话。 */
export function channelConfirmMissText(reason: 'missing' | 'expired' | 'not-found' | 'not-owner' | 'already-decided'): string {
  switch (reason) {
    case 'expired': return '这条确认已经过期（五分钟），请把原来的要求再发一次。'
    case 'not-owner': return '这条确认不是你发起的，不能替你确认。'
    case 'already-decided': return '这条确认已经处理过了，不会再执行第二次。'
    case 'missing': return '这条确认已经用过了；要再执行一次，请把原来的要求重发一遍。'
    case 'not-found': return '没找到待确认的动作。可能已经确认过、取消了，或者是在别的设备上发起的。'
  }
}
