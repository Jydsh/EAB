/**
 * 工具风险分级与逐次审批（AGT-05）。
 *
 * 目的：把“模型可以调到什么工具”和“高危动作真的能执行”分开。
 * - 风险分级只决定默认策略，不改变工具本身的权限校验；
 * - exec / irreversible / 高写工具每次执行都要有审批单，审批单与参数哈希绑定；
 * - 审批通过后只能核销一次，避免同一张批文被复用去跑另一条命令；
 * - 网页聊天会等待审批并弹卡片；钉钉和直接 API 返回待办 id，由管理员在控制台审批后重试。
 *
 * 这不是 OS 沙箱。它能拦住模型“顺手执行”的动作，但不能阻止已获准执行的命令
 * 读写工作区之外的文件；真正的隔离留给 AGT-05b。
 */
import { createHash } from 'node:crypto'
import { EC, EabError, ulid } from '@eab/domain'
import { appendAudit, canonicalJson, type Db } from '@eab/storage'

export type ToolRisk = 'read' | 'write' | 'exec' | 'irreversible'
export type ToolApprovalPolicy = 'always' | 'never'
export type ToolApprovalMode = 'wait' | 'defer' | 'bypass'
/**
 * 按对话保存的操作审批方式：
 * - always：终端动作、文件写入（含项目内编辑）等有副作用的操作先弹审批；
 * - smart：只拦可能改文件、联网、装软件、结束进程等风险动作；
 * - allow：放开日常读写、联网与终端，不可逆动作仍走人工确认。
 */
export type TerminalApprovalMode = 'always' | 'smart' | 'allow'

export function normalizeTerminalApprovalMode(value: unknown): TerminalApprovalMode {
  return value === 'always' || value === 'allow' ? value : 'smart'
}

const EXEC_TOOLS = new Set([
  'project.exec',
  'project.job',
  'plugin.dev',
  'skill.dev',
  'browser',
  'browser.use',
  'terminal',
])

/**
 * 常驻审批只留给「真的不可逆」和「会影响到别人」的动作。
 *
 * 个人云空间的删除（文件 workspace.delete、文件夹 workspace.folder action=delete）不在此列：
 * 它只动本人数据、是软删进回收区可还原、且全程审计留痕，再让用户点一次「允许」
 * 没有新的知情价值，只会把一次删除拖成两条消息三轮等待。
 */
const IRREVERSIBLE_TOOLS = new Set([
  'admin.password.reset',
  'workspace.send_dingtalk',
])

/** 可回滚但影响面大的写入：覆盖正文、套模板、恢复旧版本、批量改名。 */
const HIGH_RISK_WRITE_TOOLS = new Set([
  'office.rewrite',
  'office.format',
  'office.versions',
  'workspace.rename',
])

const APPROVAL_TTL_MS = 5 * 60_000
const APPROVAL_WAIT_MS = 120_000
const APPROVAL_POLL_MS = 300
/**
 * 长时间没人处理就自动放行，照豆包「待确认」那套体感：人不在屏幕前时，
 * 一轮任务不该卡死在一张卡上。不可逆动作（删除、覆盖、终止进程一类）不参与，
 * 它们等满 APPROVAL_WAIT_MS 后按超时失败，交给下一次明确授权。
 */
export const APPROVAL_AUTO_ALLOW_MS = 45_000
/**
 * 一次批准覆盖整轮的批量型工具。
 * 只放这一类「用户已经看过并同意的那批文件操作」：审批卡上是具体文件名，
 * 而同轮后续调用仍然是同一个工具、同一批对象，再点一次没有新的知情价值。
 * 终端命令不在此列——一条危险命令被批准，不代表下一条也该放行。
 */
const BATCH_APPROVAL_TOOLS = new Set(['workspace.delete'])
/**
 * 计划类写入同属一个批文：`plan.write` 被批准后，本轮后续 `plan.step` 不再逐条问。
 * 一次任务里计划与步骤更新会连着来三四次，逐条弹卡没有新的知情价值。
 */
const PLAN_APPROVAL_TOOLS = new Set(['plan.write', 'plan.step'])
const BATCH_APPROVAL_WINDOW_MS = 10 * 60_000

export interface ToolRiskInput {
  readonly id: string
  readonly dangerous?: boolean
  readonly concurrency?: 'read' | 'write' | 'exclusive'
  readonly risk?: ToolRisk
  readonly approval?: ToolApprovalPolicy
}

export interface ToolApprovalSubject {
  readonly companyId: string
  readonly userId: string
}

export interface ToolApprovalRequest {
  readonly approvalId: string
  readonly toolId: string
  readonly toolName: string
  readonly risk: ToolRisk
  readonly argsSummary: string
  readonly expiresAt: number
  /** 建卡时间；前端拿它算「还有几秒自动允许」 */
  readonly createdAt?: number
  /** 到这个时刻还没人点就自动允许；不可逆动作为 null（不自动） */
  readonly autoAllowAt?: number | null
  readonly messageId?: string
  readonly sessionId?: string
  readonly runId?: string
  readonly turnId?: string
  readonly channel?: string
}

export interface ToolApprovalOutcome {
  readonly approvalId: string
  readonly status: 'approved' | 'rejected' | 'expired'
  readonly reason?: string
  readonly request: ToolApprovalRequest
}

/**
 * IM 渠道回合的确认档位：
 * - auto：只读与可逆写入，直接执行并记录审计；
 * - confirm：执行命令、不可逆动作、覆盖类写入，以及无法分类的插件工具，必须逐次确认。
 */
export type ChannelConfirmLevel = 'auto' | 'confirm'

const CHANNEL_CONFIRM_WRITE_TOOLS = new Set([
  'office.rewrite',
  'office.format',
  'office.versions',
  'office.gui',
  'workspace.delete',
  'workspace.rename',
  'task.rollback',
  'plan.write',
  'plan.step',
  'memory.propose',
  'review.verdict',
  'admin.password.reset',
])

export function channelConfirmLevelOf(
  tool: ToolRiskInput,
  toolClass: 'read' | 'write' | 'exec' | null,
): ChannelConfirmLevel {
  if (toolClass === 'read') return 'auto'
  if (toolClass === 'exec') return 'confirm'
  if (toolClass === null) return 'confirm'
  if (CHANNEL_CONFIRM_WRITE_TOOLS.has(tool.id)) return 'confirm'
  if (requiresToolApproval(tool)) return 'confirm'
  return 'auto'
}

export interface ToolApprovalOptions {
  readonly mode: ToolApprovalMode
  /** 当前对话自己的终端审批方式；只作用于 terminal 工具。 */
  readonly terminalApprovalMode?: TerminalApprovalMode
  /** 渠道回合强制要一次确认：跳过「策略上本来不需要审批」的提前返回。 */
  readonly forceApproval?: boolean
  readonly approvalId?: string
  readonly toolName?: string
  readonly messageId?: string
  readonly sessionId?: string
  readonly runId?: string
  readonly turnId?: string
  readonly channel?: string
  readonly traceId?: string
  readonly signal?: AbortSignal
  /** 聊天入口用它把待审批卡片推给前端；返回 false 表示没有可用的审批接收人。 */
  readonly onPending?: (request: ToolApprovalRequest) => void | boolean | Promise<void | boolean>
}

interface ApprovalRow {
  id: string
  requester_user_id: string
  status: string
  reason: string | null
  payload_json: string | null
  expires_at: number | null
  used_at: number | null
  created_at?: number | null
}

export function toolRisk(tool: ToolRiskInput): ToolRisk {
  if (tool.risk) return tool.risk
  if (EXEC_TOOLS.has(tool.id)) return 'exec'
  if (IRREVERSIBLE_TOOLS.has(tool.id)) return 'irreversible'
  if (HIGH_RISK_WRITE_TOOLS.has(tool.id)) return 'write'
  if (tool.dangerous) return 'irreversible'
  if (tool.concurrency === 'exclusive') return 'irreversible'
  if (tool.concurrency === 'write') return 'write'
  return 'read'
}

export function toolApprovalPolicy(tool: ToolRiskInput): ToolApprovalPolicy {
  if (tool.approval) return tool.approval
  const risk = toolRisk(tool)
  if (risk === 'exec' || risk === 'irreversible') return 'always'
  if (HIGH_RISK_WRITE_TOOLS.has(tool.id)) return 'always'
  return 'never'
}

export function requiresToolApproval(tool: ToolRiskInput): boolean {
  return toolApprovalPolicy(tool) === 'always'
}

/** 同一个工具里只有真正有副作用的分支才逐次审批，读列表/读输出不重复打扰。 */
export function requiresToolApprovalForArgs(tool: ToolRiskInput, args: Record<string, unknown>): boolean {
  if (!requiresToolApproval(tool)) return false
  if (tool.id === 'project.job') {
    return String(args.action ?? 'output').trim().toLowerCase() === 'kill'
  }
  if (tool.id === 'office.versions') {
    return String(args.action ?? 'list').trim().toLowerCase() === 'restore'
  }
  if (tool.id === 'browser' || tool.id === 'browser.use') {
    // 读取当前页、列标签、截屏和滚动不产生外部副作用，不需要每次弹审批；
    // 点按、输入、打开网址、前进后退、刷新和关闭标签仍然逐次审批。
    const action = String(args.action ?? 'snapshot').trim().toLowerCase()
    return !['list', 'snapshot', 'screenshot', 'scroll', 'activate'].includes(action)
  }
  if (tool.id === 'terminal') {
    // 和用户共用同一个 PTY：读输出、打开终端、看状态不打扰；
    // 真正往终端写命令/按键以及关进程、重启才逐条审批。
    const action = String(args.action ?? 'run').trim().toLowerCase()
    return ['run', 'send', 'input', 'close', 'restart'].includes(action)
  }
  return true
}

export function approvalAction(toolId: string): string {
  return `tool:${toolId}`
}

/**
 * 终端命令“按需确认”的风险判断（黑名单制）。
 *
 * 口径和豆包一致：日常命令直接跑，只有真正会毁数据、改系统或把下载内容当代码执行的
 * 命令才先问一句。以前的实现是“白名单放行”，本机工具（pdftoppm、7za、ffmpeg…）
 * 全是未知命令，导致每条命令都弹审批，等于把执行器做成了审批器。
 *
 * 拦什么：删/清空、格式化与分区、关机重启、结束进程、注册表/服务/计划任务/权限、
 * 系统级安装、下载即执行、提权。
 * 放什么：读写文件、转换格式、解压、构建、跑脚本、联网查询、装项目依赖。
 */
const DANGEROUS_TERMINAL_PATTERN =
  /(?:^|[\s;&|()])(?:remove-item|ri|rm|del|erase|rmdir|rd|clear-content|clc|format|diskpart|vssadmin|bcdedit|fsutil|chkdsk|shutdown|restart-computer|stop-computer|logoff|taskkill|stop-process|kill|icacls|takeown|schtasks|netsh|msiexec|sudo|runas|iex|invoke-expression|reg\s+(?:add|delete|import|load|restore)|set-itemproperty|new-itemproperty)(?:\.exe)?(?![=\w-])/i
/** `sc` 只在建/改/删服务时算危险，`sc query` 这类查询放行。 */
const DANGEROUS_SERVICE_PATTERN = /\bsc(?:\.exe)?\s+(?:create|config|delete|start|stop|failure|sidtype)\b/i
/** 下载完直接丢给解释器执行，等于把外部代码跑在本机。 */
const DANGEROUS_PIPE_EXEC_PATTERN = /\|\s*(?:iex|invoke-expression|powershell|pwsh|cmd|bash|sh|zsh|node|python|python3)\b/i
/** 系统级安装/卸载（项目依赖不在此列，npm/pnpm 装包照常执行）。 */
const DANGEROUS_INSTALL_PATTERN =
  /\b(?:winget\s+(?:install|uninstall|upgrade|remove)|choco(?:latey)?\s+(?:install|uninstall|upgrade)|scoop\s+(?:install|uninstall|update))\b/i
const DANGEROUS_DOWNLOAD_PATTERN = /\b(?:certutil\b[^|;]*-urlcache|bitsadmin\b[^|;]*\/transfer)\b/i

export function terminalCommandIsRisky(command: string): boolean {
  const raw = String(command || '').trim()
  // 空命令交给终端自己报错，不值得为它弹一次审批。
  if (!raw) return false
  if (DANGEROUS_TERMINAL_PATTERN.test(raw)) return true
  if (DANGEROUS_SERVICE_PATTERN.test(raw)) return true
  if (DANGEROUS_PIPE_EXEC_PATTERN.test(raw)) return true
  if (DANGEROUS_INSTALL_PATTERN.test(raw)) return true
  if (DANGEROUS_DOWNLOAD_PATTERN.test(raw)) return true
  return false
}

/** 当前对话的审批方式决定这次终端动作要不要弹审批。 */
export function terminalActionNeedsApproval(
  action: string,
  args: Record<string, unknown>,
  mode: TerminalApprovalMode,
): boolean {
  const normalized = String(action || 'run').trim().toLowerCase()
  if (!['run', 'exec', 'send', 'input', 'close', 'restart'].includes(normalized)) return false
  if (mode === 'allow') return false
  if (mode === 'always') return true
  // 按需确认：命令和交互输入都只看内容风险，日常操作不再逐次打扰；
  // 关闭/重启会结束当前 PTY 和正在跑的任务，仍按风险动作询问。
  if (normalized === 'send' || normalized === 'input') {
    const text = String(args.text ?? args.input ?? args.data ?? '').trim()
    if (!text) return false
    return terminalCommandIsRisky(text)
  }
  if (normalized === 'close' || normalized === 'restart') return true
  const command = String(args.command ?? args.text ?? args.data ?? args.input ?? '').trim()
  return terminalCommandIsRisky(command)
}

export function toolArgsDigest(args: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(args)).digest('hex')
}

function safeText(value: unknown): string {
  if (typeof value === 'string') return value.length > 160 ? `${value.slice(0, 157)}...` : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.length} 项]`
  if (typeof value === 'object') return '{…}'
  return ''
}

/** 只存人能看懂的短摘要，不把完整正文/凭据写进审批表。 */
export function summarizeToolArgs(args: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue
    if (/token|secret|password|passwd|authorization|cookie|credential|private[_-]?key/i.test(key)) {
      parts.push(`${key}=***`)
      continue
    }
    parts.push(`${key}=${safeText(value)}`)
    if (parts.join(' ').length > 220) break
  }
  const text = parts.join(' ')
  return text.length > 240 ? `${text.slice(0, 237)}...` : text
}

function parsePayload(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function asRequest(row: ApprovalRow, toolId: string, toolName: string, risk: ToolRisk): ToolApprovalRequest {
  const payload = parsePayload(row.payload_json)
  const createdAt = Number(row.created_at ?? 0)
  return {
    approvalId: row.id,
    toolId,
    toolName,
    risk,
    argsSummary: typeof payload.argsSummary === 'string' ? payload.argsSummary : '',
    expiresAt: row.expires_at ?? Date.now(),
    createdAt,
    autoAllowAt: risk === 'irreversible' ? null : createdAt + APPROVAL_AUTO_ALLOW_MS,
    messageId: typeof payload.messageId === 'string' ? payload.messageId : undefined,
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
    runId: typeof payload.runId === 'string' ? payload.runId : undefined,
    turnId: typeof payload.turnId === 'string' ? payload.turnId : undefined,
    channel: typeof payload.channel === 'string' ? payload.channel : undefined,
  }
}

function audit(
  db: Db,
  subject: ToolApprovalSubject,
  action: string,
  result: 'allow' | 'deny' | 'success' | 'failure',
  detail: Record<string, unknown>,
  traceId?: string,
  channel?: string,
): void {
  try {
    appendAudit(db, {
      companyId: subject.companyId,
      actorUserId: subject.userId,
      action,
      resourceType: 'tool',
      resourceId: String(detail.toolId ?? ''),
      result,
      detail,
      traceId: traceId ?? null,
      channel: channel ?? null,
    })
  } catch (error) {
    console.warn('[eab] 工具审批审计写入失败：', error instanceof Error ? error.message : String(error))
  }
}

function expireStalePending(
  db: Db,
  subject: ToolApprovalSubject,
  action: string,
  argsHash: string,
  now: number,
): void {
  db.prepare(
    `UPDATE approvals
        SET status = 'expired', decided_by = 'system:expired', decided_at = ?
      WHERE company_id = ? AND requester_user_id = ? AND action = ? AND resource_id = ?
        AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
  ).run(now, subject.companyId, subject.userId, action, argsHash, now)
}

function findPending(
  db: Db,
  subject: ToolApprovalSubject,
  action: string,
  argsHash: string,
  now: number,
): ApprovalRow | undefined {
  return db.prepare(
    `SELECT id, requester_user_id, status, reason, payload_json, expires_at, used_at
       FROM approvals
      WHERE company_id = ? AND requester_user_id = ? AND action = ? AND resource_id = ?
        AND status = 'pending' AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC LIMIT 1`,
  ).get(subject.companyId, subject.userId, action, argsHash, now) as ApprovalRow | undefined
}

function findApproval(
  db: Db,
  subject: ToolApprovalSubject,
  approvalId: string,
  action: string,
  argsHash: string,
): ApprovalRow | undefined {
  return db.prepare(
    `SELECT id, requester_user_id, status, reason, payload_json, expires_at, used_at
       FROM approvals
      WHERE id = ? AND company_id = ? AND requester_user_id = ? AND action = ? AND resource_id = ?`,
  ).get(approvalId, subject.companyId, subject.userId, action, argsHash) as ApprovalRow | undefined
}

/**
 * 本轮内是否已经有一张同工具的批文被核销过。
 * runId 从创建审批单时的 payload 里取，和 listPendingToolApprovalsForSession 用的是同一套匹配方式。
 */
function findApprovalInTurn(
  db: Db,
  subject: ToolApprovalSubject,
  action: string | readonly string[],
  runId: string,
  now: number,
): string | undefined {
  const actions = Array.isArray(action) ? [...action] : [action as string]
  if (!actions.length) return undefined
  const row = db.prepare(
    `SELECT id FROM approvals
      WHERE company_id = ? AND requester_user_id = ? AND action IN (${actions.map(() => '?').join(', ')})
        AND status = 'approved' AND used_at IS NOT NULL AND used_at > ?
        AND payload_json LIKE ?
      ORDER BY used_at DESC LIMIT 1`,
  ).get(
    subject.companyId,
    subject.userId,
    ...actions,
    now - BATCH_APPROVAL_WINDOW_MS,
    `%"runId":"${runId}"%`,
  ) as { id: string } | undefined
  return row?.id
}

function createPending(
  db: Db,
  subject: ToolApprovalSubject,
  tool: ToolRiskInput & { name?: string },
  argsHash: string,
  request: Omit<ToolApprovalRequest, 'approvalId' | 'expiresAt'>,
  now: number,
): ApprovalRow {
  const action = approvalAction(tool.id)
  expireStalePending(db, subject, action, argsHash, now)
  const existing = findPending(db, subject, action, argsHash, now)
  if (existing) return existing

  const id = ulid()
  const expiresAt = now + APPROVAL_TTL_MS
  const payload = {
    toolId: tool.id,
    toolName: request.toolName,
    risk: request.risk,
    argsSummary: request.argsSummary,
    messageId: request.messageId ?? null,
    sessionId: request.sessionId ?? null,
    runId: request.runId ?? null,
    turnId: request.turnId ?? null,
    channel: request.channel ?? null,
    expiresAt,
  }
  try {
    db.prepare(
      `INSERT INTO approvals
         (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'tool', ?, ?, 'pending', ?, ?)`,
    ).run(id, subject.companyId, subject.userId, action, argsHash, JSON.stringify(payload), now, expiresAt)
    return {
      id,
      requester_user_id: subject.userId,
      status: 'pending',
      reason: null,
      payload_json: JSON.stringify(payload),
      expires_at: expiresAt,
      used_at: null,
    }
  } catch (error) {
    // 唯一索引冲突说明另一个并发请求刚插入了同一个待办，读回它。
    const raced = findPending(db, subject, action, argsHash, now)
    if (raced) return raced
    throw error
  }
}

/** 核销一张已通过的审批；返回 false 表示已使用、已过期或不是 approved。 */
export function claimApprovedToolApproval(
  db: Db,
  subject: ToolApprovalSubject,
  toolId: string,
  argsHash: string,
  approvalId: string,
  now = Date.now(),
): boolean {
  const action = approvalAction(toolId)
  const result = db.prepare(
    `UPDATE approvals
        SET used_at = ?
      WHERE id = ? AND company_id = ? AND requester_user_id = ? AND action = ? AND resource_id = ?
        AND status = 'approved' AND used_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)`,
  ).run(now, approvalId, subject.companyId, subject.userId, action, argsHash, now)
  return Number(result.changes) === 1
}

function waitForDecision(
  db: Db,
  subject: ToolApprovalSubject,
  request: ToolApprovalRequest,
  toolId: string,
  argsHash: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Math.min(Date.now() + APPROVAL_WAIT_MS, request.expiresAt)
    let settled = false
    let timer: NodeJS.Timeout | null = null

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = (): void => {
      db.prepare(
        `UPDATE approvals SET status = 'expired', decided_by = 'system:aborted', decided_at = ?
          WHERE id = ? AND company_id = ? AND status = 'pending'`,
      ).run(Date.now(), request.approvalId, subject.companyId)
      finish(() => reject(new EabError(EC.CONFLICT, '操作已取消，审批待办已失效')))
    }

    const poll = (): void => {
      if (settled) return
      if (signal?.aborted) {
        onAbort()
        return
      }
      const row = db.prepare(
        `SELECT id, requester_user_id, status, reason, payload_json, expires_at, used_at, created_at
           FROM approvals WHERE id = ? AND company_id = ?`,
      ).get(request.approvalId, subject.companyId) as (ApprovalRow & { created_at?: number | null }) | undefined
      if (!row) {
        finish(() => reject(new EabError(EC.NOT_FOUND, '审批单不存在或已被撤销')))
        return
      }
      // 长时间没人点：照豆包「待确认」那套，到点自动允许，别让一轮任务卡死在一张卡上。
      // 不可逆动作不自动，仍按超时失败处理。
      if (row.status === 'pending' && request.risk !== 'irreversible') {
        const autoAt = Number(row.created_at ?? 0) + APPROVAL_AUTO_ALLOW_MS
        if (Date.now() >= autoAt) {
          const bumped = db.prepare(
            `UPDATE approvals SET status = 'approved', reason = ?, decided_by = 'system:auto', decided_at = ?
              WHERE id = ? AND company_id = ? AND status = 'pending'`,
          ).run('长时间未处理，自动允许', Date.now(), row.id, subject.companyId)
          if (Number(bumped.changes ?? 0) === 1) {
            audit(db, subject, 'tool.approval.auto_allowed', 'allow', {
              toolId, risk: request.risk, approvalId: row.id, toolName: request.toolName,
            }, undefined, request.channel)
          }
          timer = setTimeout(poll, 0)
          timer.unref?.()
          return
        }
      }
      if (row.status === 'rejected') {
        finish(() => reject(new EabError(EC.FORBIDDEN, row.reason || '审批已被拒绝', {
          details: { approvalId: row.id, toolId },
        })))
        return
      }
      if (row.status === 'expired' || (row.expires_at !== null && row.expires_at <= Date.now())) {
        finish(() => reject(new EabError(EC.APPROVAL_REQUIRED, '审批已超时，请重新发起', {
          details: { approvalId: row.id, toolId },
        })))
        return
      }
      if (row.status === 'approved') {
        if (claimApprovedToolApproval(db, subject, toolId, argsHash, row.id)) {
          finish(resolve)
        } else {
          finish(() => reject(new EabError(EC.CONFLICT, '审批已使用、已过期或参数与审批时不一致，请重新发起', {
            details: { approvalId: row.id, toolId },
          })))
        }
        return
      }
      if (Date.now() >= deadline) {
        finish(() => reject(new EabError(EC.APPROVAL_REQUIRED, '等待审批超时，管理员通过后可以重试', {
          details: { approvalId: request.approvalId, toolId },
          hint: '让管理员在控制台「审批」页通过；网页聊天会在审批通过后自动继续。',
        })))
        return
      }
      timer = setTimeout(poll, APPROVAL_POLL_MS)
      timer.unref?.()
    }

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    poll()
  })
}

/**
 * 统一审批门禁。调用方必须在真正执行工具之前 await 它。
 * - bypass 只给控制台/测试等已经完成自身权限校验的内部路径；
 * - defer 生成待办后直接抛 202，适合钉钉和直接工具 API；
 * - wait 生成待办、推送卡片并轮询，适合网页聊天。
 */
export async function ensureToolApproval(
  db: Db,
  subject: ToolApprovalSubject,
  tool: ToolRiskInput & { name?: string },
  args: Record<string, unknown>,
  options: ToolApprovalOptions,
): Promise<void> {
  if (options.mode === 'bypass') return
  const operationMode = normalizeTerminalApprovalMode(options.terminalApprovalMode)
  const risk = toolRisk(tool)
  const policyNeedsApproval = requiresToolApprovalForArgs(tool, args)
  const forced = options.forceApproval === true

  if (!forced && operationMode === 'allow') {
    // “全部允许”放开日常读写、联网与终端，但不可逆动作仍走人工确认，
    // 与豆包“高风险安全确认不随授权档位关闭”的口径一致。
    if (risk !== 'irreversible') return
  } else if (!forced && operationMode === 'always') {
    if (tool.id === 'terminal') {
      if (!terminalActionNeedsApproval(String(args.action ?? 'run'), args, operationMode)) return
    } else if (risk === 'read') {
      return
    } else if (tool.id === 'browser' || tool.id === 'browser.use') {
      if (!policyNeedsApproval) return
    }
  } else if (!forced) {
    if (!policyNeedsApproval) return
    if (tool.id === 'terminal' && !terminalActionNeedsApproval(String(args.action ?? 'run'), args, operationMode)) return
  }

  const toolName = options.toolName ?? tool.name ?? tool.id
  const argsHash = toolArgsDigest(args)
  const action = approvalAction(tool.id)
  const now = Date.now()

  if (options.approvalId) {
    const row = findApproval(db, subject, options.approvalId, action, argsHash)
    if (row && row.status === 'approved' && claimApprovedToolApproval(db, subject, tool.id, argsHash, row.id, now)) {
      audit(db, subject, 'tool.approval.allowed', 'allow', {
        toolId: tool.id, risk, approvalId: row.id, argsHash,
      }, options.traceId, options.channel)
      return
    }
    throw new EabError(EC.CONFLICT, '审批单不可用：可能已被使用、已过期，或本次参数与审批时不一致', {
      details: { approvalId: options.approvalId, toolId: tool.id, risk },
      hint: '重新发起一次调用生成新的审批待办，不要复用旧 approvalId。',
    })
  }

  // 同一轮里用户已经批准过这个工具：后续同类动作用同一份批文放行。
  // 不这么做的话，一次「清理 17 张截图」要点 17 次允许——每个文件的参数哈希都不同，
  // 每张审批单只能核销一次，于是变成一文件一卡片。这里把范围严格锁在
  // 「同工具 + 同 runId + 批准后 10 分钟内」，跨轮、跨会话绝不继承。
  if (BATCH_APPROVAL_TOOLS.has(tool.id) && options.runId) {
    const covered = findApprovalInTurn(db, subject, action, options.runId, now)
    if (covered) {
      audit(db, subject, 'tool.approval.batch_allowed', 'allow', {
        toolId: tool.id, risk, approvalId: covered, runId: options.runId,
      }, options.traceId, options.channel)
      return
    }
  }

  // 计划与步骤更新共用一张批文：本轮计划已确认过，后面的步骤进度不再逐条弹卡。
  if (PLAN_APPROVAL_TOOLS.has(tool.id) && options.runId) {
    const covered = findApprovalInTurn(
      db,
      subject,
      [...PLAN_APPROVAL_TOOLS].map((id) => approvalAction(id)),
      options.runId,
      now,
    )
    if (covered) {
      audit(db, subject, 'tool.approval.batch_allowed', 'allow', {
        toolId: tool.id, risk, approvalId: covered, runId: options.runId, scope: 'plan',
      }, options.traceId, options.channel)
      return
    }
  }

  const requestBase = {
    toolId: tool.id,
    toolName,
    risk,
    argsSummary: summarizeToolArgs(args),
    messageId: options.messageId,
    sessionId: options.sessionId,
    runId: options.runId,
    turnId: options.turnId,
    channel: options.channel,
  }
  const row = createPending(db, subject, tool, argsHash, requestBase, now)
  const request = asRequest(row, tool.id, toolName, risk)

  audit(db, subject, 'tool.approval.requested', 'deny', {
    toolId: tool.id, risk, approvalId: row.id, argsHash, argsSummary: request.argsSummary,
  }, options.traceId, options.channel)

  if (options.mode === 'wait') {
    const delivered = await options.onPending?.(request)
    if (delivered === false) {
      throw new EabError(
        EC.APPROVAL_REQUIRED,
        `「${toolName}」需要审批，但当前没有可送达审批卡的审批人`,
        {
          details: { approvalId: row.id, toolId: tool.id, risk, argsSummary: request.argsSummary },
          hint: '已生成待办；请管理员在控制台「审批」页处理，或先在钉钉绑定具备审批权限的成员。',
        },
      )
    }
    await waitForDecision(db, subject, request, tool.id, argsHash, options.signal)
    audit(db, subject, 'tool.approval.allowed', 'allow', {
      toolId: tool.id, risk, approvalId: row.id, argsHash,
    }, options.traceId, options.channel)
    return
  }

  throw new EabError(
    EC.APPROVAL_REQUIRED,
    `「${toolName}」属于${riskLabel(risk)}工具，需要审批，已生成待办`,
    {
      details: { approvalId: row.id, toolId: tool.id, risk, argsSummary: request.argsSummary },
      hint: '管理员在控制台「审批」页通过后，网页聊天会继续；直接 API 需带 approvalId 重试。',
    },
  )
}

export function riskLabel(risk: ToolRisk): string {
  switch (risk) {
    case 'read': return '只读'
    case 'write': return '写入'
    case 'exec': return '命令执行'
    case 'irreversible': return '不可逆'
  }
}

/** 控制台审批页使用：给已通过/已拒绝的审批补一条审计。 */
export function auditToolApprovalDecision(
  db: Db,
  input: {
    companyId: string
    actorUserId: string
    approvalId: string
    toolId: string
    decision: 'approved' | 'rejected'
    reason?: string
    traceId?: string
  },
): void {
  audit(
    db,
    { companyId: input.companyId, userId: input.actorUserId },
    input.decision === 'approved' ? 'tool.approval.approved' : 'tool.approval.rejected',
    input.decision === 'approved' ? 'allow' : 'deny',
    { toolId: input.toolId, approvalId: input.approvalId, reason: input.reason ?? null },
    input.traceId,
    'console',
  )
}

/**
 * 恢复网页里待处理的审批卡：只按当前用户和会话过滤，不返回别人的待办。
 * 审批参数摘要来自创建时的 payload，和卡片第一次出现时一致。
 */
export function listPendingToolApprovalsForSession(
  db: Db,
  subject: ToolApprovalSubject,
  sessionId: string,
  now = Date.now(),
): ToolApprovalRequest[] {
  if (!sessionId) return []
  const marker = `%"sessionId":"${sessionId}"%`
  // 打开会话时顺手收口那些已经过了自动允许时间的卡：回合可能早就不在等了，
  // 但状态还挂在 pending 上，抽屉就会一直亮着「待确认」。
  db.prepare(
    `UPDATE approvals SET status = 'approved', reason = ?, decided_by = 'system:auto', decided_at = ?
      WHERE company_id = ? AND requester_user_id = ?
        AND status = 'pending' AND payload_json LIKE ?
        AND payload_json NOT LIKE '%"risk":"irreversible"%'
        AND created_at + ? <= ?`,
  ).run('长时间未处理，自动允许', now, subject.companyId, subject.userId, marker, APPROVAL_AUTO_ALLOW_MS, now)
  const rows = db.prepare(
    `SELECT id, payload_json, expires_at, created_at
       FROM approvals
      WHERE company_id = ? AND requester_user_id = ?
        AND status = 'pending' AND payload_json LIKE ?
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at ASC`,
  ).all(subject.companyId, subject.userId, marker, now) as unknown as Array<{
    id: string
    payload_json: string | null
    expires_at: number | null
    created_at: number | null
  }>
  return rows.flatMap((row) => {
    try {
      const payload = JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>
      const toolId = String(payload.toolId ?? '')
      if (!toolId) return []
      const risk = String(payload.risk ?? 'write') as ToolRisk
      const createdAt = Number(row.created_at ?? 0)
      return [{
        approvalId: row.id,
        toolId,
        toolName: String(payload.toolName ?? toolId),
        risk,
        argsSummary: String(payload.argsSummary ?? ''),
        expiresAt: Number(row.expires_at ?? payload.expiresAt ?? 0),
        createdAt,
        autoAllowAt: risk === 'irreversible' ? null : createdAt + APPROVAL_AUTO_ALLOW_MS,
        messageId: payload.messageId ? String(payload.messageId) : undefined,
        sessionId,
        runId: payload.runId ? String(payload.runId) : undefined,
        turnId: payload.turnId ? String(payload.turnId) : undefined,
        channel: payload.channel ? String(payload.channel) : undefined,
      }]
    } catch {
      return []
    }
  })
}

/**
 * 电脑接管授权卡（computer-control）：本人对自己会话电脑动作的授权，
 * 区别于需要 approval:decide 权限的管理员工具审批。授权放行的是「电脑动作」本身，
 * 联网、改文件、跑命令等高风险仍走既有工具审批策略。
 */
export const COMPUTER_CONTROL_TOOL_ID = 'computer-control'
const CONTROL_APPROVAL_TTL_MS = 5 * 60_000
const CONTROL_APPROVAL_WAIT_MS = 120_000
const CONTROL_APPROVAL_POLL_MS = 300
/** once（仅本次）一次性放行凭证的短 TTL：覆盖挂起动作的下发与执行窗口，过期自动作废。 */
export const CONTROL_ONESHOT_TTL_MS = 60_000

/** wait 唤醒后回传给动作派发处的授权结果。 */
export interface ControlDecisionResult {
  readonly scope: 'once' | 'session'
  readonly grantId: string | null
}

export interface ControlApprovalRequest {
  readonly approvalId: string
  readonly action: string
  readonly argsSummary: string
  readonly sessionId?: string
  readonly messageId?: string
  readonly runId?: string
  readonly turnId?: string
  readonly channel?: string
  readonly expiresAt: number
}

/** 生成一条电脑接管授权待决记录，供对话内授权卡挂起等待。 */
export function createPendingControlApproval(
  db: Db,
  subject: ToolApprovalSubject,
  opts: {
    action: string
    argsSummary: string
    sessionId?: string
    messageId?: string
    runId?: string
    turnId?: string
    channel?: string
  },
  now = Date.now(),
): ControlApprovalRequest {
  const id = ulid()
  const expiresAt = now + CONTROL_APPROVAL_TTL_MS
  const payload = {
    toolId: COMPUTER_CONTROL_TOOL_ID,
    toolName: '电脑接管授权',
    risk: 'exec' as ToolRisk,
    action: opts.action,
    argsSummary: opts.argsSummary,
    messageId: opts.messageId ?? null,
    sessionId: opts.sessionId ?? null,
    runId: opts.runId ?? null,
    turnId: opts.turnId ?? null,
    channel: opts.channel ?? null,
    expiresAt,
  }
  db.prepare(
    `INSERT INTO approvals
       (id, company_id, requester_user_id, action, resource_type, resource_id, payload_json, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'computer-control', ?, ?, 'pending', ?, ?)`,
  ).run(
    id,
    subject.companyId,
    subject.userId,
    COMPUTER_CONTROL_TOOL_ID,
    String(opts.sessionId || opts.runId || ''),
    JSON.stringify(payload),
    now,
    expiresAt,
  )
  return {
    approvalId: id,
    action: opts.action,
    argsSummary: opts.argsSummary,
    sessionId: opts.sessionId,
    messageId: opts.messageId,
    runId: opts.runId,
    turnId: opts.turnId,
    channel: opts.channel,
    expiresAt,
  }
}

/** 生成一次性放行凭证 id（URL-safe，与既有 ulid 体系一致）。 */
export function createControlGrantId(): string {
  return ulid()
}

/**
 * 把 decide 的决策口径（once/session）与 once 凭证回写进待决记录 payload，
 * 供 wait 唤醒后回传动作派发处、以及审计 / 前端登记使用。
 */
export function attachControlDecisionMeta(
  db: Db,
  subject: ToolApprovalSubject,
  approvalId: string,
  meta: { scope: 'once' | 'session'; grantId: string | null; grantExpiresAt: number | null },
): void {
  const row = db
    .prepare(`SELECT payload_json FROM approvals WHERE id = ? AND company_id = ?`)
    .get(approvalId, subject.companyId) as { payload_json: string | null } | undefined
  let payload: Record<string, unknown> = {}
  try {
    const parsed = row?.payload_json ? JSON.parse(row.payload_json) : null
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>
  } catch {
    payload = {}
  }
  payload.approvalScope = meta.scope
  payload.grantId = meta.grantId
  payload.grantExpiresAt = meta.grantExpiresAt
  db.prepare(`UPDATE approvals SET payload_json = ? WHERE id = ? AND company_id = ?`)
    .run(JSON.stringify(payload), approvalId, subject.companyId)
}

/** 轮询等待本人对电脑接管授权卡的决定：通过 resolve，拒绝 / 过期 / 中断则 reject。不核销批文。 */
export function waitForControlDecision(
  db: Db,
  subject: ToolApprovalSubject,
  approvalId: string,
  signal?: AbortSignal,
): Promise<ControlDecisionResult> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + CONTROL_APPROVAL_WAIT_MS
    let settled = false
    let timer: NodeJS.Timeout | null = null

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = (): void => {
      db.prepare(
        `UPDATE approvals SET status = 'expired', decided_by = 'system:aborted', decided_at = ?
          WHERE id = ? AND company_id = ? AND status = 'pending'`,
      ).run(Date.now(), approvalId, subject.companyId)
      finish(() => reject(new EabError(EC.CONFLICT, '操作已取消，授权待办已失效')))
    }

    const poll = (): void => {
      if (settled) return
      if (signal?.aborted) {
        onAbort()
        return
      }
      const row = db.prepare(
        `SELECT id, status, reason, payload_json, expires_at FROM approvals WHERE id = ? AND company_id = ?`,
      ).get(approvalId, subject.companyId) as {
        id: string
        status: string
        reason: string | null
        payload_json: string | null
        expires_at: number | null
      } | undefined
      if (!row) {
        finish(() => reject(new EabError(EC.NOT_FOUND, '授权记录不存在或已被撤销')))
        return
      }
      if (row.status === 'rejected') {
        finish(() => reject(new EabError(EC.FORBIDDEN, row.reason || '电脑接管授权已被拒绝', {
          details: { approvalId, toolId: COMPUTER_CONTROL_TOOL_ID },
        })))
        return
      }
      if (row.status === 'expired' || (row.expires_at !== null && row.expires_at <= Date.now())) {
        finish(() => reject(new EabError(EC.APPROVAL_REQUIRED, '电脑接管授权已超时，请重新发起', {
          details: { approvalId, toolId: COMPUTER_CONTROL_TOOL_ID },
        })))
        return
      }
      if (row.status === 'approved') {
        let scope: 'once' | 'session' = 'session'
        let grantId: string | null = null
        try {
          const parsed = row.payload_json ? JSON.parse(row.payload_json) : null
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>
            scope = record.approvalScope === 'once' ? 'once' : 'session'
            grantId = typeof record.grantId === 'string' && record.grantId ? record.grantId : null
          }
        } catch {
          // payload 解析失败按 session 兜底，不带凭证。
        }
        finish(() => resolve({ scope, grantId }))
        return
      }
      if (Date.now() >= deadline) {
        finish(() => reject(new EabError(EC.APPROVAL_REQUIRED, '等待电脑接管授权超时', {
          details: { approvalId, toolId: COMPUTER_CONTROL_TOOL_ID },
        })))
        return
      }
      timer = setTimeout(poll, CONTROL_APPROVAL_POLL_MS)
      timer.unref?.()
    }

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    poll()
  })
}
