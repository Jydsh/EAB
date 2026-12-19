/**
 * 企业微信（应用消息）入站 → EAB 对话。
 *
 * 与飞书/钉钉通道同构：解析身份 → 复用同一份 chat_sessions → 跑一轮 Agent → 发回企业微信。
 * 差异点在投递方式：企微应用回调只给 5 秒，必须“先 ack 再算”，
 * 算完再用 `message/send`（应用消息）主动把回复发出去，而不是被动回包。
 *
 * 关键约束：
 * 1. 必须走加密模式：EncodingAESKey 解密 + msg_signature 校验，否则任何人构造 XML 都能冒充员工；
 * 2. 身份只认 channel_identities（组织同步会把企微成员一并写入这张表），
 *    没绑上的账号给出明确指引，不能静默丢弃、也不能越权自动建成员；
 * 3. 回复与网页工作台共用 chat_sessions / chat_messages，历史同源。
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendAudit, type Db } from '@eab/storage'
import { actorFor, findActivePerson, type RequestActor } from '../auth/session.js'
import { channelDesktopTurn } from '../channel/channel-desktop-turn.js'
import {
  CHANNEL_STOP_IDLE_TEXT,
  channelStopDoneText,
  isChannelStopCommand,
  registerChannelTurn,
  requestStopChannelTurn,
} from '../channel/channel-turn-stop.js'
import { isChannelUndoCommand, undoLatestChannelChange } from '../channel/channel-undo.js'
import { getActiveChatThread } from '../channel/channel-thread.js'
import { cancelChatRunsForUser } from '../chat/chat-runs.js'
import { consumeChannelExecTicket } from '../channel/channel-exec-ticket.js'
import {
  channelConfirmMissText,
  decideChannelConfirmIntent,
  parseChannelConfirmCommand,
  recordIntentForApprovalError,
  takeChannelConfirmIntent,
} from '../channel/channel-confirm.js'
import type { ServerDeps } from '../deps.js'
import { resolveSecret } from '../auth/secrets.js'
import type { ChatMessage as LlmMessage } from '../llm.js'
import { shouldAutoRetrieveKb } from '../runtime/intent.js'
import {
  acquireTurn,
  buildSystemPrompt,
  bumpUsage,
  resolveChannelThread,
  historyOf,
  loadModelCatalogCached,
  modelFailoverNotice,
  releaseTurn,
  retrieveKb,
  runAgentTurn,
  visibleModelsFor,
  type AgentTurnResult,
} from '../routes/chat.js'
import { assertChatQuota } from '../billing/quota.js'
import { chatWriteStoreOf } from '../chat/chat-write.js'
import { memoryQueryForTurn, recentMessageIds, searchChatMemoryForDeps, shouldRecallPastConversations } from '../chat/chat-memory.js'
import { refreshSessionSummary, sessionSummaryForPrompt } from '../chat/chat-summary.js'
import { publishChatEvent } from '../chat/chat-events.js'
import { toolSpecsForAgent } from '../routes/tools.js'
import { wecomSignatureMatches } from './wecom-crypt.js'

const WECOM_API = 'https://qyapi.weixin.qq.com/cgi-bin'

/** 被「停止」打断的回合：runAgentTurn 抛 AbortError，这里按同一族判断。 */
function isAbortErrorLike(error: unknown): boolean {
  const name = (error as Error | undefined)?.name
  const message = String((error as Error | undefined)?.message ?? '')
  return name === 'AbortError' || message.includes('停止了')
}
/** 企微文本消息上限 2048 字节，留出余量按 1800 切。 */
const WECOM_TEXT_LIMIT = 1800

export interface WeComChannelConfig {
  corpId: string
  agentId: string
  appSecret: string
  encodingAesKey: string
  callbackToken: string
  enabled: boolean
  status: string
}

/** 读企微渠道配置；缺任何一项都视为“还不能接回调”，由调用方给出明确提示。 */
export function loadWeComConfig(
  db: Db,
  config: { dbPath: string },
  companyId: string,
  options: { requireEnabled?: boolean } = {},
): { config: WeComChannelConfig | null; missing: string[] } {
  const row = db
    .prepare(
      `SELECT corp_id, agent_id, secret_ref, encoding_aes_key_ref, callback_token, enabled, status
         FROM channel_configs
        WHERE company_id = ? AND provider = 'wecom'
        LIMIT 1`,
    )
    .get(companyId) as
    | {
        corp_id: string | null
        agent_id: string | null
        secret_ref: string | null
        encoding_aes_key_ref: string | null
        callback_token: string | null
        enabled: number | null
        status: string | null
      }
    | undefined

  const missing: string[] = []
  if (!row) return { config: null, missing: ['渠道未配置'] }
  // 未启用的渠道不接消息；但 URL 验证阶段管理员还没点启用，所以要能单独放开。
  if (options.requireEnabled !== false && Number(row.enabled ?? 0) !== 1) {
    return { config: null, missing: ['渠道未启用'] }
  }
  const corpId = String(row.corp_id ?? '').trim()
  const agentId = String(row.agent_id ?? '').trim()
  const appSecret = row.secret_ref ? String(resolveSecret(config.dbPath, row.secret_ref) ?? '').trim() : ''
  const encodingAesKey = row.encoding_aes_key_ref
    ? String(resolveSecret(config.dbPath, row.encoding_aes_key_ref) ?? '').trim()
    : ''
  const callbackToken = String(row.callback_token ?? '').trim()
  if (!corpId) missing.push('CorpId')
  if (!agentId) missing.push('AgentId')
  if (!appSecret) missing.push('应用 Secret')
  if (!encodingAesKey) missing.push('EncodingAESKey')
  if (!callbackToken) missing.push('Token')
  if (missing.length > 0) {
    return {
      config: null,
      missing,
    }
  }
  return {
    config: {
      corpId,
      agentId,
      appSecret,
      encodingAesKey,
      callbackToken,
      enabled: Boolean(row.enabled),
      status: String(row.status ?? 'unconfigured'),
    },
    missing,
  }
}

/* ---------------- 出站：应用消息 ---------------- */

interface TokenCacheEntry {
  token: string
  expiresAt: number
}

const tokenCache = new Map<string, TokenCacheEntry>()

function tokenCacheKey(corpId: string, appSecret: string): string {
  return `${corpId}:${createHash('sha256').update(appSecret).digest('hex').slice(0, 16)}`
}

/** access_token 有效期 7200 秒，提前 300 秒换新，避免边界上刚好失效。 */
export async function getWeComAccessToken(
  corpId: string,
  appSecret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const key = tokenCacheKey(corpId, appSecret)
  const cached = tokenCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.token
  const url = `${WECOM_API}/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(appSecret)}`
  const response = await fetchImpl(url)
  const body = (await response.json()) as { errcode?: number; errmsg?: string; access_token?: string; expires_in?: number }
  if (!response.ok || (body.errcode ?? 0) !== 0 || !body.access_token) {
    throw new Error(`企业微信 gettoken 失败：${body.errcode ?? response.status} ${body.errmsg ?? ''}`.trim())
  }
  const expiresIn = Number(body.expires_in ?? 7200)
  tokenCache.set(key, { token: body.access_token, expiresAt: Date.now() + Math.max(60, expiresIn - 300) * 1000 })
  return body.access_token
}

/** 仅供测试与排障使用。 */
export function clearWeComTokenCache(): void {
  tokenCache.clear()
}

/** 按字节上限切分，尽量在换行处断开，避免把一句话拦腰砍断。 */
export function splitWeComText(text: string, limit = WECOM_TEXT_LIMIT): string[] {
  const raw = String(text ?? '').trim()
  if (!raw) return []
  const chunks: string[] = []
  let rest = raw
  while (Buffer.byteLength(rest, 'utf8') > limit) {
    let cut = 0
    let bytes = 0
    // 先按字符累加找“不超限”的字符边界。
    for (const char of rest) {
      const size = Buffer.byteLength(char, 'utf8')
      if (bytes + size > limit) break
      bytes += size
      cut += char.length
    }
    if (cut <= 0) break
    const head = rest.slice(0, cut)
    const at = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('。'), head.lastIndexOf(' '))
    const take = at > limit * 0.5 ? at + 1 : head.length
    chunks.push(rest.slice(0, take).trim())
    rest = rest.slice(take).trim()
  }
  if (rest) chunks.push(rest)
  return chunks.filter(Boolean)
}

export interface WeComSendResult {
  ok: boolean
  errcode?: number
  errmsg?: string
}

/** 应用消息发送；长文本自动分条。返回首条结果，失败原因交给调用方写审计。 */
export async function sendWeComText(input: {
  corpId: string
  appSecret: string
  agentId: string
  toUser: string
  text: string
  fetchImpl?: typeof fetch
}): Promise<WeComSendResult> {
  const fetchImpl = input.fetchImpl ?? fetch
  const chunks = splitWeComText(input.text)
  if (chunks.length === 0) return { ok: true }
  const token = await getWeComAccessToken(input.corpId, input.appSecret, fetchImpl)
  let result: WeComSendResult = { ok: true }
  for (const chunk of chunks) {
    const response = await fetchImpl(`${WECOM_API}/message/send?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        touser: input.toUser,
        msgtype: 'text',
        agentid: Number(input.agentId) || undefined,
        text: { content: chunk },
        safe: 0,
      }),
    })
    const body = (await response.json()) as { errcode?: number; errmsg?: string }
    if (!response.ok || (body.errcode ?? 0) !== 0) {
      result = { ok: false, errcode: body.errcode ?? response.status, errmsg: body.errmsg ?? '' }
      break
    }
  }
  return result
}

/* ---------------- 回调定位与验签 ---------------- */

export interface WeComChannelHandle {
  companyId: string
  config: WeComChannelConfig
}

/** 企微回调 URL 里不带 EAB 自己的 token，只能靠签名/CorpId 反查是哪家公司的渠道。 */
export function listWeComCompanies(db: Db): string[] {
  const rows = db
    .prepare('SELECT DISTINCT company_id FROM channel_configs WHERE provider = \'wecom\'')
    .all() as Array<{ company_id: string }>
  return rows.map((row) => row.company_id)
}

/** 按 CorpId 定位；企微的 ToUserName 就是 CorpId，这是最稳的一条路。 */
export function findWeComChannelByCorpId(
  db: Db,
  config: { dbPath: string },
  corpId: string,
  options: { requireEnabled?: boolean } = {},
): WeComChannelHandle | null {
  const wanted = String(corpId ?? '').trim()
  if (!wanted) return null
  for (const companyId of listWeComCompanies(db)) {
    const loaded = loadWeComConfig(db, config, companyId, options)
    if (loaded.config && loaded.config.corpId === wanted) return { companyId, config: loaded.config }
  }
  return null
}

/** 没有 CorpId 时（例如 URL 验证只有 echostr），按 msg_signature 逐个试。 */
export function findWeComChannelBySignature(
  db: Db,
  config: { dbPath: string },
  input: { signature: string; timestamp: string; nonce: string; encrypt: string },
  options: { requireEnabled?: boolean } = {},
): WeComChannelHandle | null {
  if (!input.signature || !input.timestamp || !input.nonce) return null
  for (const companyId of listWeComCompanies(db)) {
    const loaded = loadWeComConfig(db, config, companyId, options)
    if (!loaded.config) continue
    if (
      wecomSignatureMatches({
        token: loaded.config.callbackToken,
        timestamp: input.timestamp,
        nonce: input.nonce,
        encrypt: input.encrypt,
        signature: input.signature,
      })
    ) {
      return { companyId, config: loaded.config }
    }
  }
  return null
}

/** 身份 ---------------- */

/** 只认已绑定身份；企微这边不自动建人（组织同步会带人，缺人就给绑定指引）。 */
export function resolveWeComActor(db: Db, companyId: string, externalId: string): RequestActor | null {
  const bound = db
    .prepare(
      `SELECT ci.user_id
         FROM channel_identities ci
         JOIN users u ON u.id = ci.user_id
        WHERE ci.provider = 'wecom' AND ci.external_id = ? AND ci.revoked_at IS NULL
          AND u.company_id = ? AND u.deleted_at IS NULL
          AND u.status = 'active' AND u.disabled_at IS NULL
        LIMIT 1`,
    )
    .get(externalId, companyId) as { user_id: string } | undefined
  if (!bound?.user_id) return null
  const person = findActivePerson(db, bound.user_id)
  return person ? actorFor(db, person) : null
}

/* ---------------- 入站：跑一轮并回复 ---------------- */

export interface WeComInboundParams {
  companyId: string
  fromUser: string
  /** 已解密的正文 */
  text: string
  /** 用于日志与审计的消息标识 */
  msgId: string
}

export interface WeComInboundResult {
  handled: boolean
  text: string | null
  sessionId: string | null
  reason: string
}

export async function handleWeComTextMessage(
  deps: ServerDeps,
  params: WeComInboundParams,
): Promise<WeComInboundResult> {
  const { config } = loadWeComConfig(deps.db, deps.config, params.companyId)
  if (!config) {
    return { handled: false, text: null, sessionId: null, reason: 'channel-unconfigured' }
  }
  const fromUser = String(params.fromUser ?? '').trim()
  let rawText = String(params.text ?? '').trim()
  if (!fromUser || !rawText) return { handled: false, text: null, sessionId: null, reason: 'empty-message' }

  const reply = async (text: string): Promise<WeComSendResult> =>
    sendWeComText({
      corpId: config.corpId,
      appSecret: config.appSecret,
      agentId: config.agentId,
      toUser: fromUser,
      text,
    })

  const actor = resolveWeComActor(deps.db, params.companyId, fromUser)
  if (!actor) {
    const text =
      '你的企业微信账号还没绑定 EAB 成员。请管理员在 EAB 控制台「渠道 → 企业微信」先同步通讯录，或在「外部账号绑定」里把你的企业微信 UserID 绑到成员后再试。'
    await reply(text)
    return { handled: true, text, sessionId: null, reason: 'identity-unbound' }
  }

  // 「停止」先于确认码与会话锁处理：在跑的那一轮占着同一会话，排到后面就永远轮不到。
  if (isChannelStopCommand(rawText)) {
    const stopped = requestStopChannelTurn({
      db: deps.db,
      companyId: actor.subject.companyId,
      userId: actor.person.id,
      provider: 'wecom',
    })
    const webStopped = cancelChatRunsForUser(actor.subject.companyId, actor.person.id)
    const text = stopped.stopped
      ? channelStopDoneText(stopped.elapsedMs)
      : webStopped.cancelled > 0
        ? '已停止：网页/桌面上的这一轮也一起停了。'
        : CHANNEL_STOP_IDLE_TEXT
    await reply(text)
    return {
      handled: false,
      text,
      sessionId: null,
      reason: stopped.stopped || webStopped.cancelled > 0 ? 'turn-stopped' : 'turn-stop-idle',
    }
  }

  // 撤回：退掉这条对话最近一次还能撤的改动（旧内容只在那台电脑的本地备份里）。
  if (isChannelUndoCommand(rawText)) {
    const activeSession = getActiveChatThread(deps.db, {
      companyId: actor.subject.companyId,
      userId: actor.person.id,
    })?.sessionId ?? null
    const undone = await undoLatestChannelChange(deps, {
      companyId: actor.subject.companyId,
      userId: actor.person.id,
      sessionId: activeSession,
      provider: 'wecom',
    })
    await reply(undone.text)
    return {
      handled: false,
      text: undone.text,
      sessionId: undone.change?.sessionId ?? activeSession,
      reason: undone.ok ? 'change-undone' : 'change-undo-miss',
    }
  }

  // 确认码：用户回复「确认 <码>」时，凭原审批单重放这一轮。
  // 必须在会话/消息落库前拦下——确认不是新问题，不该多出一条用户消息。
  let replayApprovalId: string | undefined
  const confirmCommand = parseChannelConfirmCommand(rawText)
  if (confirmCommand) {
    const taken = takeChannelConfirmIntent(deps.db, {
      companyId: actor.subject.companyId,
      userId: actor.person.id,
      provider: 'wecom',
      code: confirmCommand.code,
    })
    const missText = confirmCommand.decision === 'approve' && !taken.intent
      ? channelConfirmMissText(taken.reason === 'missing' ? 'missing' : 'not-found')
      : null
    if (!taken.intent || taken.reason !== 'ok') {
      const text = missText ?? (confirmCommand.decision === 'reject'
        ? '没有待取消的动作，这边什么都没改。'
        : channelConfirmMissText(taken.reason === 'expired' ? 'expired' : taken.reason === 'missing' ? 'missing' : 'not-found'))
      await reply(text)
      return { handled: true, text, sessionId: null, reason: 'confirm-miss' }
    }
    const decided = decideChannelConfirmIntent(deps.db, {
      intent: taken.intent,
      actorUserId: actor.person.id,
      decision: confirmCommand.decision,
    })
    if (!decided.ok) {
      const text = channelConfirmMissText(decided.reason ?? 'already-decided')
      await reply(text)
      return { handled: true, text, sessionId: null, reason: 'confirm-rejected' }
    }
    if (confirmCommand.decision === 'reject') {
      const text = `已取消，「${taken.intent.toolName}」这次没有执行。`
      await reply(text)
      return { handled: true, text, sessionId: null, reason: 'confirm-cancelled' }
    }
    replayApprovalId = taken.intent.approvalId
    rawText = taken.intent.question
  }

  const writeStore = chatWriteStoreOf(deps)
  try {
    assertChatQuota(deps.db, {
      companyId: actor.subject.companyId,
      userId: actor.person.id,
      deptId: actor.subject.deptId,
      deptPath: actor.subject.deptPath,
    })
  } catch (error) {
    const text = `${error instanceof Error ? error.message : '本月对话额度已用完'}。管理员可在 EAB 控制台「运营与审计 → 额度」里调整上限。`
    await reply(text)
    return { handled: true, text, sessionId: null, reason: 'quota-exceeded' }
  }

  const catalog = await loadModelCatalogCached(deps.db, actor.subject.companyId, deps.config.devAuth, actor.subject.userId)
  const available = visibleModelsFor(catalog, [...actor.subject.roles])
  const availableChatModels = available.filter((item) => (item.endpointKind ?? 'chat') === 'chat')
  const model = availableChatModels[0] ?? available[0]
  if (!model) {
    const text = 'EAB 当前还没有可用模型。请管理员到「模型接入」启用一个模型后再试。'
    await reply(text)
    return { handled: true, text, sessionId: null, reason: 'no-model' }
  }

  const sessionId = (await resolveChannelThread(deps, actor, 'wecom', fromUser, rawText)).sessionId
  const started = Date.now()
  const firstMessage =
    Number(
      (
        deps.db.prepare('SELECT COUNT(*) AS count FROM chat_messages WHERE session_id = ?').get(sessionId) as {
          count: number
        }
      ).count,
    ) === 0

  const kbAuto = shouldAutoRetrieveKb(rawText)
  const hits = kbAuto ? await retrieveKb(deps.db, deps.config.dbPath, actor, rawText) : []
  const kbMode = hits.length > 0 ? 'retrieved' : kbAuto ? 'miss' : 'skipped'
  const memories = deps.db
    .prepare(
      `SELECT content FROM memories
        WHERE company_id = ? AND deleted_at IS NULL AND confirmed = 1
          AND ((scope_type = 'user' AND scope_id = ?)
            OR (scope_type = 'dept' AND scope_id = ?)
            OR (scope_type = 'company' AND scope_id = ?))
        ORDER BY created_at DESC LIMIT 8`,
    )
    .all(actor.subject.companyId, actor.person.id, actor.subject.deptId, actor.subject.companyId) as unknown as Array<{
    content: string
  }>
  const chatTools = toolSpecsForAgent(deps.db, actor, { kind: 'none' }, rawText)
  // 多端同步：同一线程里的网页/桌面消息一起回放。
  const channelHistory = historyOf(deps.db, sessionId, 8)
  const memoryCrossSession = shouldRecallPastConversations(rawText)
  const memoryHits = await searchChatMemoryForDeps(deps, {
    db: deps.db,
    companyId: actor.subject.companyId,
    userId: actor.person.id,
    sessionId,
    crossSession: memoryCrossSession,
    query: memoryQueryForTurn(rawText, channelHistory),
    excludeMessageIds: recentMessageIds(deps.db, sessionId),
    limit: 5,
    maxChars: 1800,
  })
  const system = buildSystemPrompt({
    actor,
    chatTools,
    memories,
    memoryHits,
    memoryCrossSession,
    sessionSummary: sessionSummaryForPrompt(deps.db, sessionId),
    userQuestion: rawText,
    kbMode,
    hits,
    hasAttachments: false,
    pluginPrompts: [],
    availableModels: availableChatModels.map((item) => ({ id: item.id, name: item.name })),
    currentModelId: model.id,
  })
  const messages: LlmMessage[] = [{ role: 'system', content: system }, ...channelHistory, { role: 'user', content: rawText }]

  const now = Date.now()
  const userMessageId = `msg_${randomUUID()}`
  await writeStore.createMessage({
    id: userMessageId,
    companyId: actor.subject.companyId,
    sessionId,
    userId: actor.person.id,
    role: 'user',
    text: rawText,
    modelId: model.id,
    modelName: model.name,
    metaJson: JSON.stringify({ channel: 'wecom', externalUserId: fromUser }),
    createdAt: now,
  })

  const turnToken = await acquireTurn(sessionId)
  let agentText = ''
  let agentResult: AgentTurnResult | null = null
  let effectiveModel = model
  let failoverNote = ''
  const desktopTurn = await channelDesktopTurn(deps, {
    companyId: actor.subject.companyId,
    provider: 'wecom',
    userId: actor.person.id,
  })
  const desktopNotice = desktopTurn.notice ? desktopTurn.notice + "\n\n" : ''
  const channelTurn = registerChannelTurn({
    companyId: actor.subject.companyId,
    userId: actor.person.id,
    provider: 'wecom',
  })
  try {
    agentResult = await runAgentTurn({
      deps,
      actor,
      modelId: model.id,
      fallbackModelIds: available.filter((item) => item.id !== model.id).map((item) => item.id),
      bufferModelEvents: true,
      onModelFailover: (change) => {
        const next = available.find((item) => item.id === change.toModelId)
        if (next) effectiveModel = next
        failoverNote = modelFailoverNotice(change)
      },
      messages,
      sessionId,
      space: { kind: 'none' },
      desktopDeviceId: desktopTurn.desktopDeviceId,
      desktopAutoPick: false,
      desktopTicketId: desktopTurn.desktopTicketId,
      approvalId: replayApprovalId,
      signal: channelTurn.signal,
      emit: () => undefined,
    })
    if (agentResult) {
      const result: AgentTurnResult = agentResult
      const used = result.usedModelId ? available.find((item) => item.id === result.usedModelId) : undefined
      if (used) effectiveModel = used
      agentText = result.text.trim()
    }
  } catch (error) {
    if (isAbortErrorLike(error)) {
      agentText = '已停止这一轮，后面的步骤没有再执行。'
    } else {
      agentText = recordIntentForApprovalError(deps.db, {
        companyId: actor.subject.companyId,
        userId: actor.person.id,
        provider: 'wecom',
        sessionId,
        question: rawText,
        error,
      }) ?? `这次回答没有成功：${error instanceof Error ? error.message : '模型调用失败'}。可以换个问法再试。`
    }
  } finally {
    channelTurn.finish()
    consumeChannelExecTicket(deps.db, desktopTurn.desktopTicketId ?? '')
    releaseTurn(sessionId, turnToken)
  }
  if (!agentText) agentText = '模型没有返回内容，请换个说法再试。'

  const greeting =
    firstMessage && !/EAB|企业智能助手/.test(agentText)
      ? `你好，${actor.person.name}。我是「${actor.person.companyName}」的 EAB 企业智能助手。企业微信里的对话和 EAB 网页工作台是同一份历史。\n\n`
      : ''
  const answerText = `${desktopNotice}${failoverNote}${greeting}${agentText}`
  const assistantCreatedAt = Date.now()
  const assistantMessageId = `msg_${randomUUID()}`
  const assistantMeta = {
    channel: 'wecom',
    citations: hits.map((hit, index) => ({
      index: index + 1,
      collection: hit.collectionName,
      title: hit.docTitle,
      excerpt: hit.text.slice(0, 120),
      docId: hit.docId ?? null,
      chunkId: hit.chunkId ?? null,
    })),
    reasoning: agentResult?.reasoning ?? '',
    toolCalls: agentResult?.toolCalls ?? [],
    rounds: agentResult?.rounds ?? 0,
  }
  await writeStore.createMessage({
    id: assistantMessageId,
    companyId: actor.subject.companyId,
    sessionId,
    userId: actor.person.id,
    role: 'assistant',
    text: answerText,
    modelId: effectiveModel.id,
    modelName: effectiveModel.name,
    metaJson: JSON.stringify(assistantMeta),
    createdAt: assistantCreatedAt,
  })
  const answeredAt = Date.now()
  await writeStore.updateSession(sessionId, { updatedAt: answeredAt, lastMessageAt: answeredAt })
  bumpUsage(
    deps.db,
    actor.subject.companyId,
    actor.person.id,
    agentResult?.promptTokens ?? 0,
    agentResult?.completionTokens ?? 0,
  )
  publishChatEvent({
    type: 'message',
    companyId: actor.subject.companyId,
    userId: actor.person.id,
    sessionId,
    message: {
      id: assistantMessageId,
      role: 'assistant',
      text: answerText,
      modelId: effectiveModel.id,
      modelName: effectiveModel.name,
      meta: assistantMeta,
      createdAt: new Date(assistantCreatedAt).toISOString(),
    },
  })
  void refreshSessionSummary({
    db: deps.db,
    dbPath: deps.config.dbPath,
    companyId: actor.subject.companyId,
    userId: actor.person.id,
    sessionId,
    modelId: effectiveModel.id,
  }).catch(() => undefined)

  const send: WeComSendResult = await reply(answerText).catch((error: unknown) => ({
    ok: false,
    errmsg: error instanceof Error ? error.message : String(error),
  }))
  appendAudit(deps.db, {
    companyId: actor.subject.companyId,
    actorUserId: actor.person.id,
    action: 'channel.wecom.reply',
    resourceType: 'chat_session',
    resourceId: sessionId,
    result: send.ok ? 'success' : 'failure',
    detail: {
      msgId: params.msgId,
      toUser: fromUser,
      ok: send.ok,
      errcode: send.errcode ?? null,
      errmsg: send.errmsg ?? null,
      elapsedMs: Date.now() - started,
      rounds: agentResult?.rounds ?? 0,
    },
  })

  return {
    handled: true,
    text: answerText,
    sessionId,
    reason: send.ok ? 'answered' : 'reply-failed',
  }
}
