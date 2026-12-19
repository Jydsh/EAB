/**
 * 钉钉里的工具执行审批（AGT-05 渠道补充）。
 *
 * 默认优先「就地」：申请人自己有 `approval:decide` 时，审批块直接长在这一轮的
 * 回复卡里（pending 是两个可点方向，决定后折成一行状态），一条提问只留一条回复。
 * 只有申请人没有审批权、必须交给别人时，才单独发一张 A2UI 卡给有权限的成员。
 * 卡片按钮回调只读 approvals 表校验，不依赖进程内登记表；原工具轮次仍在等待，
 * 审批通过后自动续跑。
 *
 * 这不是权限审批卡：权限申请有自己的多级流程。这里只处理 `tool:<toolId>` 的
 * 单次执行审批，审批和参数哈希绑定，通过后仍只能核销一次。
 */
import { randomUUID } from 'node:crypto'
import { SC, scopeAllows, type Scope } from '@eab/domain'
import { appendAudit, type Db } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { DingTalkAICardStream, type DingTalkRichCardState } from '../dingtalk/dingtalk-card.js'
import { dingTalkRecipientOf, sendDingTalkRichTextToUser } from '../dingtalk/dingtalk-outbound.js'
import { resolveSecret } from '../auth/secrets.js'
import { actorFor, findActivePerson } from '../auth/session.js'
import { publishChatEvent } from '../chat/chat-events.js'
import {
  riskLabel,
  type ToolApprovalRequest,
  type ToolRisk,
} from './tool-approval.js'

const TOOL_APPROVAL_PREFIX = 'toolapproval:'
const OUT_TRACK_PREFIX = 'eab_a2ui_'
const MAX_APPROVER_CARDS = 5

interface ChannelRow {
  app_id: string
  secret_ref: string | null
  robot_code: string | null
  status: string
  enabled: number
}

interface ApprovalPayload {
  toolId?: string
  toolName?: string
  risk?: string
  argsSummary?: string
  sessionId?: string
  messageId?: string
  expiresAt?: number
}

interface ApprovalRow {
  id: string
  company_id: string
  requester_user_id: string
  action: string
  resource_id: string
  payload_json: string | null
  status: string
  expires_at: number | null
  used_at: number | null
}

function channelOf(db: Db, companyId: string): ChannelRow | null {
  const row = db
    .prepare(
      `SELECT app_id, secret_ref, robot_code, status, enabled
         FROM channel_configs
        WHERE company_id = ? AND provider = 'dingtalk'
        LIMIT 1`,
    )
    .get(companyId) as ChannelRow | undefined
  return row ?? null
}

function streamForTarget(
  deps: ServerDeps,
  companyId: string,
  target: string,
): DingTalkAICardStream | null {
  const cfg = channelOf(deps.db, companyId)
  if (!cfg?.app_id || cfg.status !== 'bound' || Number(cfg.enabled) !== 1) return null
  const secret = cfg.secret_ref ? resolveSecret(deps.config.dbPath, cfg.secret_ref) : null
  if (!secret) return null
  if (!target) return null
  return new DingTalkAICardStream(cfg.app_id, secret, target, cfg.robot_code || cfg.app_id)
}

function streamFor(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  externalId?: string,
): DingTalkAICardStream | null {
  let target = String(externalId ?? '').trim()
  if (!target) {
    try {
      target = dingTalkRecipientOf(deps, companyId, userId)
    } catch {
      return null
    }
  }
  return streamForTarget(deps, companyId, target)
}

/** 已经投出去的钉钉审批卡：决定发生在任何一端时都要按这张表回写。 */
interface DingTalkApprovalCardRef {
  outTrackId: string
  externalId: string
}

function cardsOfPayload(raw: string | null): DingTalkApprovalCardRef[] {
  const payload = payloadOf(raw) as ApprovalPayload & { dingtalkCards?: unknown }
  const list = Array.isArray(payload.dingtalkCards) ? payload.dingtalkCards : []
  return list
    .map((item) => {
      const value = item as { outTrackId?: unknown; externalId?: unknown }
      return {
        outTrackId: String(value?.outTrackId ?? '').trim(),
        externalId: String(value?.externalId ?? '').trim(),
      }
    })
    .filter((card) => card.outTrackId.startsWith(OUT_TRACK_PREFIX) && card.externalId)
}

/**
 * 记下这张审批卡的投递位置。跨端同步全靠它：网页点完允许要回来把钉钉那张卡收口。
 * 只改 payload_json 里的 `dingtalkCards`，其余字段原样保留。
 */
function rememberCardRef(
  db: Db,
  companyId: string,
  approvalId: string,
  card: DingTalkApprovalCardRef,
): void {
  const row = db
    .prepare('SELECT payload_json FROM approvals WHERE id = ? AND company_id = ? LIMIT 1')
    .get(approvalId, companyId) as { payload_json: string | null } | undefined
  if (!row) return
  let payload: Record<string, unknown> = {}
  try {
    const parsed = row.payload_json ? JSON.parse(row.payload_json) as unknown : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>
  } catch {
    payload = {}
  }
  const cards = cardsOfPayload(row.payload_json).filter((item) => item.outTrackId !== card.outTrackId)
  cards.push(card)
  payload.dingtalkCards = cards.slice(-8)
  db.prepare('UPDATE approvals SET payload_json = ? WHERE id = ? AND company_id = ?').run(
    JSON.stringify(payload),
    approvalId,
    companyId,
  )
}

/**
 * 长在对话卡里的审批：不发独立卡，审批块直接挂在这一轮的回复卡上。
 * 决定发生（钉钉点击 / 网页工作台 / 超时）时，由回合自己把那一行状态改掉；
 * 绝不能对这张卡走 completeClarify——那会把正在跑的回复卡锁成终态。
 */
export type InlineApprovalSettle = (
  mode: 'approved' | 'rejected' | 'expired' | 'conflict' | 'no-permission',
) => void

const inlineApprovalCards = new Map<string, { outTrackId: string; settle: InlineApprovalSettle }>()

export function registerInlineApprovalCard(
  approvalId: string,
  outTrackId: string,
  settle: InlineApprovalSettle,
): void {
  inlineApprovalCards.set(approvalId, { outTrackId, settle })
}

export function forgetInlineApprovalCard(approvalId: string): void {
  inlineApprovalCards.delete(approvalId)
}

function settleInlineApproval(
  approvalId: string,
  mode: 'approved' | 'rejected' | 'expired' | 'conflict' | 'no-permission',
): boolean {
  const inline = inlineApprovalCards.get(approvalId)
  if (!inline) return false
  inlineApprovalCards.delete(approvalId)
  try {
    inline.settle(mode)
  } catch (error) {
    console.warn('[eab] 对话卡内审批收口失败：', (error as Error).message)
  }
  return true
}

/**
 * 把同一张审批单在所有端（网页 / 桌面端 / 钉钉）收口到同一个结论。
 * 返回是否真的更新了至少一张钉钉卡；没卡时调用方可以退回单卡更新。
 */
export async function syncToolApprovalToDingTalk(
  deps: ServerDeps,
  companyId: string,
  approvalId: string,
  mode: 'approved' | 'rejected' | 'expired',
): Promise<boolean> {
  const row = approvalOf(deps.db, companyId, approvalId)
  if (!row) return false
  // 审批块长在对话卡里：交给回合自己折成一行状态，不能整卡收口。
  if (settleInlineApproval(approvalId, mode)) return true
  const cards = cardsOfPayload(row.payload_json)
  if (cards.length === 0) return false
  const payload = payloadOf(row.payload_json)
  const request: ToolApprovalRequest = {
    approvalId: row.id,
    toolId: payload.toolId ?? '',
    toolName: payload.toolName ?? '高危工具',
    risk: riskOf(payload.risk),
    argsSummary: payload.argsSummary ?? '',
    expiresAt: row.expires_at ?? Date.now(),
  }
  const requester = requesterNameOf(deps.db, row.requester_user_id)
  let updated = false
  for (const card of cards) {
    const stream = streamForTarget(deps, companyId, card.externalId)
    if (!stream) continue
    try {
      // 已经收口过的卡会返回 false，属于正常情况，不算失败。
      if (await stream.completeClarify(card.outTrackId, cardState(request, requester, mode))) updated = true
    } catch (error) {
      console.warn('[eab] 钉钉审批卡跨端收口失败：', (error as Error).message)
    }
  }
  return updated
}

function payloadOf(raw: string | null): ApprovalPayload {
  try {
    const value = JSON.parse(String(raw ?? '')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as ApprovalPayload
      : {}
  } catch {
    return {}
  }
}

function riskOf(value: string | undefined): ToolRisk {
  return value === 'read' || value === 'write' || value === 'exec' || value === 'irreversible'
    ? value
    : 'write'
}

function requesterNameOf(db: Db, userId: string): string {
  return (db.prepare('SELECT name FROM users WHERE id = ? LIMIT 1').get(userId) as { name: string } | undefined)?.name ?? userId
}

function formatDeadline(expiresAt: number): string {
  const left = Math.max(0, expiresAt - Date.now())
  const minutes = Math.max(1, Math.ceil(left / 60_000))
  return `${minutes} 分钟内有效`
}

function cardState(
  request: ToolApprovalRequest,
  requester: string,
  mode: 'pending' | 'approved' | 'rejected' | 'expired' | 'conflict' | 'no-permission',
): DingTalkRichCardState {
  const risk = riskLabel(request.risk)
  // 云空间删除是软删（进回收区可还原），审批卡里说清楚，避免用户以为点了就彻底没了。
  const recycleHint =
    request.toolId.startsWith('workspace.delete')
      ? '删除的文件会进「云空间 → 回收区」，需要时可以还原。'
      : ''
  const header = [
    '### 工具执行审批',
    `**工具**：${request.toolName}（${request.toolId}）`,
    `**风险等级**：${risk}`,
    `**申请人**：${requester}`,
    `**参数摘要**：${request.argsSummary || '—'}`,
    `**有效期**：${formatDeadline(request.expiresAt)}`,
    ...(recycleHint ? [recycleHint] : []),
  ]
  const tail =
    mode === 'approved'
      ? '已允许一次执行，审批已核销，工具会继续运行。'
      : mode === 'rejected'
        ? '已拒绝本次执行，工具不会运行。'
        : mode === 'expired'
          ? '审批已过期，工具没有执行；需要时请重新发起。'
          : mode === 'conflict'
            ? '这张审批已经被其他管理员处理，本次点击未生效。'
            : mode === 'no-permission'
              ? '当前钉钉账号没有审批决定权限，请让具备权限的管理员处理。'
              : ''
  return {
    answer: [...header, ...(tail ? ['', tail] : [])].join('\n\n'),
    reasoning: '',
    tools: [],
    thinkingDone: true,
    toolDetails: [],
    clarify: mode === 'pending'
      ? {
          sessionId: `${TOOL_APPROVAL_PREFIX}${request.approvalId}`,
          question: '是否允许这次工具执行？',
          options: [
            {
              id: 'approve',
              label: '允许一次',
              description: '只放行本次参数；执行后审批立即失效',
            },
            {
              id: 'reject',
              label: '拒绝',
              description: '工具不会运行，模型会收到拒绝结果',
            },
          ],
          kind: 'single',
          allowCustom: false,
          step: 1,
        }
      : null,
  }
}

function approverIdsOf(db: Db, companyId: string, now: number): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT u.id
         FROM users u
         JOIN user_roles ur ON ur.user_id = u.id
         JOIN role_scopes rs ON rs.role_id = ur.role_id
        WHERE u.company_id = ? AND u.status = 'active' AND rs.scope = ?
          AND (ur.expires_at IS NULL OR ur.expires_at > ?)
        ORDER BY u.created_at, u.id
        LIMIT ?`,
    )
    .all(companyId, SC.APPROVAL_DECIDE, now, MAX_APPROVER_CARDS) as Array<{ id: string }>
  return rows.map((row) => row.id)
}

async function sendCard(
  deps: ServerDeps,
  companyId: string,
  userId: string,
  request: ToolApprovalRequest,
  requester: string,
): Promise<boolean> {
  let target = ''
  try {
    target = dingTalkRecipientOf(deps, companyId, userId)
  } catch {
    return false
  }
  const stream = streamForTarget(deps, companyId, target)
  if (!stream) return false
  const outTrackId = `${OUT_TRACK_PREFIX}${randomUUID().replace(/-/g, '')}`
  try {
    const sent = await stream.start(
      cardState(request, requester, 'pending'),
      `工具审批：${request.toolName}`,
      { outTrackId },
    )
    // 记下投递位置：之后不管在哪一端点确认，都要回来把这张卡收口。
    if (sent) rememberCardRef(deps.db, companyId, request.approvalId, { outTrackId, externalId: target })
    return sent
  } catch (error) {
    console.warn('[eab] 钉钉工具审批卡发送失败：', (error as Error).message)
    return false
  }
}

/**
 * 工具执行前由 runAgentTurn 调用：给能审批的人投卡。
 * 返回 false 表示一张卡都没送达；调用方会立即失败，保留控制台待办，不空等。
 *
 * `inline` 由钉钉机器人传入：申请人自己就有审批权时，审批块直接长在这一轮的
 * 回复卡里，不再另发一条「工具执行审批」，避免一次删除摊成两三条消息。
 */
export async function notifyToolApprovalPending(
  deps: ServerDeps,
  actor: { subject: { companyId: string; userId: string; scopes: ReadonlySet<Scope> }; person: { id: string; name?: string } },
  request: ToolApprovalRequest,
  inline?: {
    /** 把审批块画进当前回复卡；返回 null 表示这张卡承载不了（例如回退成了文字消息）。 */
    show: (request: ToolApprovalRequest) =>
      | { outTrackId: string; settle: InlineApprovalSettle }
      | null
  },
): Promise<boolean> {
  const requester = requesterNameOf(deps.db, actor.subject.userId)
  const canDecide = scopeAllows(actor.subject.scopes, SC.APPROVAL_DECIDE)
  // 申请人自己能审批：优先就地交互，一条提问只留一条回复。
  if (canDecide && inline) {
    const shown = inline.show(request)
    if (shown?.outTrackId) {
      registerInlineApprovalCard(request.approvalId, shown.outTrackId, shown.settle)
      try {
        const target = dingTalkRecipientOf(deps, actor.subject.companyId, actor.subject.userId)
        rememberCardRef(deps.db, actor.subject.companyId, request.approvalId, {
          outTrackId: shown.outTrackId,
          externalId: target,
        })
      } catch {
        // 没绑钉钉只影响「网页点了之后回来折这行」，不影响卡内点击。
      }
      return true
    }
  }
  const otherApprovers = () =>
    approverIdsOf(deps.db, actor.subject.companyId, Date.now())
      .filter((id) => id !== actor.subject.userId)
  let targets = canDecide
    ? [actor.subject.userId]
    : otherApprovers()
  let sent = false
  for (const target of targets) {
    if (await sendCard(deps, actor.subject.companyId, target, request, requester)) sent = true
  }
  // 申请人自己有权审批但没绑钉钉时，不能因此让整单没有卡；改发给其他有权限的管理员。
  if (!sent && canDecide) {
    targets = otherApprovers()
    for (const target of targets) {
      if (await sendCard(deps, actor.subject.companyId, target, request, requester)) sent = true
    }
  }
  if (sent) return true

  // 没有审批人可投卡时，至少让申请人知道待办在哪处理。
  try {
    await sendDingTalkRichTextToUser(deps, {
      companyId: actor.subject.companyId,
      userId: actor.subject.userId,
      title: '工具执行待审批',
      text: [
        '### 工具执行待审批',
        `**工具**：${request.toolName}（${request.toolId}）`,
        `**风险等级**：${riskLabel(request.risk)}`,
        `**参数摘要**：${request.argsSummary || '—'}`,
        '',
        '没有可用的钉钉审批人接收审批卡。请管理员打开 EAB 工作台，在「审批」页处理这条待办。',
      ].join('\n'),
    })
  } catch (error) {
    console.warn('[eab] 钉钉工具审批兜底通知失败：', (error as Error).message)
  }
  return false
}

function localUserOf(db: Db, externalId: string): string | null {
  const channel = db
    .prepare(
      `SELECT user_id FROM channel_identities
        WHERE provider = 'dingtalk' AND external_id = ? AND revoked_at IS NULL
        LIMIT 1`,
    )
    .get(externalId) as { user_id: string } | undefined
  if (channel?.user_id) return channel.user_id
  const identity = db
    .prepare(
      `SELECT user_id FROM user_identities
        WHERE provider = 'dingtalk' AND external_user_id = ? AND status <> 'revoked'
        LIMIT 1`,
    )
    .get(externalId) as { user_id: string } | undefined
  return identity?.user_id ?? null
}

function approvalOf(db: Db, companyId: string, id: string): ApprovalRow | null {
  return (db
    .prepare(
      `SELECT id, company_id, requester_user_id, action, resource_id, payload_json, status, expires_at, used_at
         FROM approvals
        WHERE id = ? AND company_id = ?
        LIMIT 1`,
    )
    .get(id, companyId) as ApprovalRow | undefined) ?? null
}

async function updateCard(
  deps: ServerDeps,
  companyId: string,
  externalId: string,
  outTrackId: string,
  request: ToolApprovalRequest,
  requester: string,
  mode: 'approved' | 'rejected' | 'expired' | 'conflict' | 'no-permission',
): Promise<void> {
  if (settleInlineApproval(request.approvalId, mode)) return
  const stream = streamFor(deps, companyId, '', externalId)
  if (!stream) return
  try {
    await stream.completeClarify(outTrackId, cardState(request, requester, mode))
  } catch (error) {
    console.warn('[eab] 钉钉工具审批卡收口失败：', (error as Error).message)
  }
}

/**
 * 决定发生后把同一张审批单收口：先按投递记录批量更新（含其他审批人收到的卡），
 * 没有投递记录时才退回只更新当前点击的这张。
 */
async function closeApprovalCards(
  deps: ServerDeps,
  companyId: string,
  approvalId: string,
  externalId: string,
  outTrackId: string,
  request: ToolApprovalRequest,
  requester: string,
  mode: 'approved' | 'rejected' | 'expired',
): Promise<void> {
  const synced = await syncToolApprovalToDingTalk(deps, companyId, approvalId, mode)
  if (synced) return
  await updateCard(deps, companyId, externalId, outTrackId, request, requester, mode)
}

function publishDecision(
  companyId: string,
  row: ApprovalRow,
  status: 'approved' | 'rejected' | 'expired',
  reason: string | null,
): void {
  const payload = payloadOf(row.payload_json)
  if (!payload.sessionId || !payload.messageId) return
  try {
    publishChatEvent({
      type: 'approval',
      companyId,
      userId: row.requester_user_id,
      sessionId: payload.sessionId,
      messageId: payload.messageId,
      approval: {
        id: row.id,
        toolId: payload.toolId ?? '',
        toolName: payload.toolName ?? '',
        risk: riskOf(payload.risk),
        argsSummary: payload.argsSummary ?? '',
        expiresAt: Number(payload.expiresAt) || Date.now(),
        status,
        reason,
      },
    })
  } catch {
    // 审批结果已落库，网页推送失败不影响工具继续。
  }
}

/**
 * 处理 `toolapproval:<approvalId>` 卡片回调。
 * 只信任 DB 里的审批单和审批人权限；返回 true 表示已消费本次回调。
 */
export async function handleToolApprovalCardCallback(
  deps: ServerDeps,
  input: {
    outTrackId: string
    externalUserId: string
    sessionId: string
    optionId: string
    actionIds?: string[]
  },
): Promise<boolean> {
  if (!isToolApprovalCardSession(input.sessionId)) return false
  const approvalId = String(input.sessionId ?? '').trim().slice(TOOL_APPROVAL_PREFIX.length)
  if (!approvalId) return true
  const option = String(input.optionId ?? '').trim().toLowerCase()
  const fromAction = (input.actionIds ?? []).find((id) => id === 'approve' || id === 'reject') ?? ''
  const decision = option === 'approve' || option === 'reject'
    ? option
    : fromAction === 'approve' || fromAction === 'reject'
      ? fromAction
      : ''
  if (!decision) return true

  const localUserId = localUserOf(deps.db, input.externalUserId)
  if (!localUserId) {
    console.warn('[eab] 工具审批回调：钉钉账号还没有绑定 EAB 成员')
    return true
  }
  const person = findActivePerson(deps.db, localUserId)
  if (!person) {
    console.warn('[eab] 工具审批回调：EAB 成员不存在或已停用')
    return true
  }
  const companyId = person.companyId
  const actor = actorFor(deps.db, person)
  const row = approvalOf(deps.db, companyId, approvalId)
  if (!row || !row.action.startsWith('tool:')) return true
  const payload = payloadOf(row.payload_json)
  const request: ToolApprovalRequest = {
    approvalId: row.id,
    toolId: payload.toolId ?? '',
    toolName: payload.toolName ?? '高危工具',
    risk: riskOf(payload.risk),
    argsSummary: payload.argsSummary ?? '',
    expiresAt: row.expires_at ?? Date.now(),
  }
  const requester = requesterNameOf(deps.db, row.requester_user_id)

  if (!scopeAllows(actor.subject.scopes, SC.APPROVAL_DECIDE)) {
    void updateCard(deps, companyId, input.externalUserId, input.outTrackId, request, requester, 'no-permission')
    return true
  }
  if (row.status !== 'pending') {
    void updateCard(deps, companyId, input.externalUserId, input.outTrackId, request, requester, 'conflict')
    return true
  }
  const now = Date.now()
  if (row.expires_at !== null && row.expires_at <= now) {
    deps.db.prepare(
      `UPDATE approvals SET status = 'expired', decided_by = 'system:expired', decided_at = ?
        WHERE id = ? AND company_id = ? AND status = 'pending'`,
    ).run(now, row.id, companyId)
    void closeApprovalCards(
      deps,
      companyId,
      row.id,
      input.externalUserId,
      input.outTrackId,
      request,
      requester,
      'expired',
    )
    publishDecision(companyId, row, 'expired', null)
    return true
  }

  const status = decision === 'approve' ? 'approved' : 'rejected'
  const updated = deps.db.prepare(
    `UPDATE approvals
        SET status = ?, decided_by = ?, decided_at = ?, reason = COALESCE(?, reason)
      WHERE id = ? AND company_id = ? AND status = 'pending'`,
  ).run(status, actor.person.id, now, '钉钉审批卡', row.id, companyId)
  if (Number(updated.changes) !== 1) {
    void updateCard(deps, companyId, input.externalUserId, input.outTrackId, request, requester, 'conflict')
    return true
  }
  try {
    appendAudit(deps.db, {
      companyId,
      actorUserId: actor.person.id,
      action: `tool.approval.${status}`,
      resourceType: 'tool',
      resourceId: request.toolId,
      result: status === 'approved' ? 'allow' : 'deny',
      detail: { approvalId: row.id, toolName: request.toolName, risk: request.risk, channel: 'dingtalk' },
      channel: 'dingtalk',
    })
  } catch (error) {
    console.warn('[eab] 工具审批审计写入失败：', (error as Error).message)
  }
  publishDecision(companyId, row, status, '钉钉审批卡')
  void closeApprovalCards(
    deps,
    companyId,
    row.id,
    input.externalUserId,
    input.outTrackId,
    request,
    requester,
    status,
  )
  return true
}

/** 供测试与回调路由识别：只接受 toolapproval: 前缀。 */
export function isToolApprovalCardSession(sessionId: string): boolean {
  return String(sessionId ?? '').startsWith(TOOL_APPROVAL_PREFIX)
}
