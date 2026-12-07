/**
 * 管理控制台接口（服务器侧）。
 *
 * 身份：超级管理员账号 + 密码 → 控制台会话 → 操作员（不是组织成员，不继承角色）。
 * 所有数据接口都要求 `x-eab-console: 1`，避免同浏览器登录控制台后员工页被误认成操作员。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import '@fastify/multipart'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ALL_SCOPES, EC, EabError, SCOPE_REGISTRY, isKnownScope } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { ok } from '../http.js'
import { resolveActor, CONSOLE_OPERATOR_ID, consoleActor, findActivePerson, actorFor, type RequestActor } from '../session.js'
import { getDocAsset, listDocAssetSummaries } from '../kb-assets.js'
import { effectiveNetwork } from '../network-settings.js'
import { readSecurePayload } from '../secure-login.js'
import { requestIsSecure } from '../security-headers.js'
import { resolveSecret, secretConfigured, storeSecret } from '../secrets.js'
import {
  DEFAULT_COMPANY_QUOTA,
  defaultWorkspaceQuota,
  readWorkspaceQuotaPolicy,
  resolveUserWorkspaceQuota,
} from '../workspace-quota.js'
import {
  reconcileWorkspaceStorage,
  repairWorkspaceQuotaLedger,
} from '../backends/workspace-storage-reconcile.js'
import { workspaceRootOf, workspaceStoragePoolFor } from './workspace.js'
import { resolveLogDir } from '../log-sink.js'
import { queryLocalLogs, queryLokiLogs } from '../log-query.js'
import { applyOrgSync, fetchChannelOrg, fetchDingTalkTenant, mapRemoteOrg, pollFeishuScanNative, pollWecomScan, startFeishuScanNative, startWecomScan, verifyFeishuApp } from '@eab/channel'
import { resolveOrgSyncIntervalMs, syncChannelOrg, type ChannelProvider } from '../org-sync-scheduler.js'
import { dispatchPluginRpc } from '../plugin-host.js'
import { hitRate, runAsLeader } from '../backends/coordination.js'
import { bumpHotVersion } from '../hot-cache.js'
import {
  decidePermissionRequest,
  defaultPolicyView,
  getPermissionRequest,
  isPermissionAdminRole,
  listCompanyPermissionRequests,
  previewWorkflowNodeApprovers,
} from '../permission-approvals.js'
import { refreshPermissionApprovalCards } from '../permission-approval-dingtalk.js'
import {
  type ApprovalFlowNode,
  deleteApprovalWorkflow,
  getApprovalWorkflow,
  listApprovalWorkflows,
  publishApprovalWorkflow,
  saveApprovalWorkflow,
  validateWorkflowFlow,
} from '../approval-workflows.js'
import {
  cancelTaskGraphRun,
  createTaskGraphRun,
  decideTaskGraphManual,
  deleteTaskGraph,
  getTaskGraph,
  getTaskGraphRun,
  getTaskGraphRunByTrace,
  listTaskGraphRuns,
  listTaskGraphs,
  publishTaskGraph,
  recoverStaleTaskGraphRuns,
  resumeDueTaskGraphRuns,
  runTaskGraphRun,
  saveTaskGraph,
  validateTaskGraph,
  type TaskGraphExecutor,
} from '../task-graph.js'
import { executeTool } from './tools.js'
import { runAgentTurn } from './chat.js'
import { publishChatEvent } from '../chat-events.js'
import { listPluginChannels, listAllPluginModels, listPluginModels } from '../plugin-models.js'
import { invalidatePluginToolSpecsEverywhere, pluginToolCatalogFor } from '../plugin-tools.js'
import {
  listCompanyRoleOptions,
  pluginToolAccessId,
  readToolRoleAccess,
  readToolRoleAccessMap,
  setRoleToolAccess,
  setToolRoleAccess,
} from '../tool-role-access.js'
import { TOOLS } from './tools.js'
import { filterHealthyModels, hydrateModelHealth } from '../model-health.js'
import { JOB_KINDS, JOB_WORKER_LEADER_KEY, cancelJob, getJob, jobQueueStats, listJobs, submitJob } from '../job-queue.js'
import { relationalStoreFor } from '../backends/relational-store.js'
import { readLeaderOwner } from '../backends/coordination.js'
import {
  DEFAULT_PLUGIN_MODEL_ROLES,
  applyPluginModelSettings,
  loadPluginModelSettingsMap,
  savePluginModelSettings,
} from '../plugin-model-settings.js'
import { loadPlugins } from '../plugins.js'
import { KB_SOURCE_LABEL, listExternalDocs, probeExternalCollection, syncObsidianCollection } from '../kb-external.js'
import {
  MODEL_CAPABILITIES,
  MODEL_ENDPOINT_KINDS,
  MODEL_ROUTE_PURPOSES,
  DEFAULT_MODEL_MAX_CONTEXT,
  DEFAULT_MODEL_MAX_OUTPUT,
  capabilitiesOf,
  explainModelRoute,
  findModelById,
  inferModelProfile,
  modelSupportsPurpose,
  normalizeCapability,
  type ModelProfileSuggestion,
} from '../model-registry.js'
import { collectionVectorStats, latestKbIndexJob, startKbIndexJob } from '../kb-vector.js'
import {
  createKbUploadDocument,
  enqueueDocumentPipeline,
  kickKbPipelineWorker,
  readKbPipelineStatus,
  saveManualPipelineText,
  startKbPipelineWorker,
  updateManualKbChunk,
} from '../kb-pipeline.js'
import { splitKbBlocks } from '../kb-splitter.js'
import { retrieveKbCore, type KbRetrievalMode } from '../kb-retrieval.js'
import { pruneKbTestRuns, startKbTestRetentionWorker } from '../kb-testing.js'
import { callModel } from '../llm.js'
import { readThinkingConfig, storedThinkingConfig, thinkingConfigOf } from '../thinking.js'
import { createModelStressState, modelStressSnapshot, runModelStress, type ModelStressState } from '../model-stress.js'
import {
  clearMemberSessionCookie,
  clearSessionCookie,
  createSession,
  destroySession,
  hasConsoleSession,
  isConsoleRequest,
  isDirectLoopback,
  memberSessionFromRequest,
  revokeOtherSessions,
  sessionCookie,
  sessionFromRequest,
  setAdminPassword,
  verifyAdminCredentials,
} from '../console-auth.js'
import { readConsoleMemberSession, revokeConsoleMemberSession } from '../console-member-session.js'
import { checkLoginGuard, clearLoginFailures, loginGuardKey, recordLoginFailure } from '../console-login-guard.js'
import { readConsolePagePermissions } from '../console-permissions.js'
import {
  consoleActionsByPage,
  consolePermissionCatalog,
  consoleVisibleParentPages,
  readConsoleRolePagePermissions,
  saveConsoleRolePagePermissions,
} from '../console-permissions.js'
import { findPerson } from '../session.js'

/** 模型目录变更：清掉原始目录缓存，并把“目录已变化”推给同公司的网页工作台。 */
async function modelCatalogChanged(companyId: string): Promise<void> {
  await bumpHotVersion('models')
  publishChatEvent({ type: 'models', companyId, revision: Date.now() })
}

const PROVIDER_KINDS = [
  { kind: 'openai', label: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', protocol: 'openai' },
  { kind: 'deepseek', label: 'DeepSeek', defaultBaseUrl: 'https://api.deepseek.com/v1', protocol: 'openai' },
  { kind: 'qwen', label: '通义千问 / 阿里云百炼', defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol: 'openai' },
  { kind: 'zhipu', label: '智谱 GLM', defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', protocol: 'openai' },
  { kind: 'moonshot', label: '月之暗面 Kimi', defaultBaseUrl: 'https://api.moonshot.cn/v1', protocol: 'openai' },
  { kind: 'azure_openai', label: 'Azure OpenAI', defaultBaseUrl: '', protocol: 'azure' },
  { kind: 'anthropic', label: 'Anthropic Claude', defaultBaseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic' },
  { kind: 'gemini', label: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' },
  { kind: 'openai_compatible', label: 'OpenAI 兼容（自建/中转）', defaultBaseUrl: '', protocol: 'openai' },
  { kind: 'volcengine', label: '火山方舟 / 豆包', defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3', protocol: 'openai' },
  { kind: 'qianfan', label: '百度千帆', defaultBaseUrl: 'https://qianfan.baidubce.com/v2', protocol: 'openai' },
  { kind: 'hunyuan', label: '腾讯混元', defaultBaseUrl: 'https://api.hunyuan.cloud.tencent.com/v1', protocol: 'openai' },
  { kind: 'siliconflow', label: '硅基流动 SiliconFlow', defaultBaseUrl: 'https://api.siliconflow.cn/v1', protocol: 'openai' },
  { kind: 'minimax', label: 'MiniMax', defaultBaseUrl: 'https://api.minimax.chat/v1', protocol: 'openai' },
  { kind: 'stepfun', label: '阶跃星辰 StepFun', defaultBaseUrl: 'https://api.stepfun.com/v1', protocol: 'openai' },
  { kind: 'xai', label: 'xAI Grok', defaultBaseUrl: 'https://api.x.ai/v1', protocol: 'openai' },
  { kind: 'groq', label: 'Groq', defaultBaseUrl: 'https://api.groq.com/openai/v1', protocol: 'openai' },
  { kind: 'mistral', label: 'Mistral', defaultBaseUrl: 'https://api.mistral.ai/v1', protocol: 'openai' },
  { kind: 'together', label: 'Together AI', defaultBaseUrl: 'https://api.together.xyz/v1', protocol: 'openai' },
  { kind: 'openrouter', label: 'OpenRouter', defaultBaseUrl: 'https://openrouter.ai/api/v1', protocol: 'openai' },
  { kind: 'ollama', label: '本地 · Ollama', defaultBaseUrl: 'http://127.0.0.1:11434/v1', protocol: 'openai' },
  { kind: 'vllm', label: '本地 · vLLM', defaultBaseUrl: 'http://127.0.0.1:8000/v1', protocol: 'openai' },
  { kind: 'lmstudio', label: '本地 · LM Studio', defaultBaseUrl: 'http://127.0.0.1:1234/v1', protocol: 'openai' },
  { kind: 'custom', label: '自定义（OpenAI 兼容）', defaultBaseUrl: '', protocol: 'openai' },
  { kind: 'demo', label: '演示回声', defaultBaseUrl: '', protocol: 'demo' },
] as const

const PROVIDER_KIND_SET = new Set(PROVIDER_KINDS.map((item) => item.kind))
const DATA_SCOPES = new Set(['self', 'dept', 'company', 'global'])

type ProviderKind = (typeof PROVIDER_KINDS)[number]['kind']


interface ModelRow {
  id: string
  company_id: string
  provider_id: string
  name: string
  model_key: string
  tags: string | null
  roles: string | null
  priority: number
  enabled: number
  provider_kind: string
  provider_name: string
  provider_status: string
  capabilities?: string | null
  endpoint_kind?: string | null
  input_modalities?: string | null
  output_modalities?: string | null
  max_context?: number | null
  max_output_tokens?: number | null
  context_compression?: number | null
  embedding_dim?: number | null
  input_price_micros_per_million?: number | null
  output_price_micros_per_million?: number | null
  config_json?: string | null
}

function parseList(raw: string | null): string[] {
  if (!raw) return []
  try {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function parseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** 保存前把思考配置收敛成稳定结构；未开启时直接删掉这个字段。 */
function normalizeModelConfig(config: Record<string, unknown>): Record<string, unknown> {
  const next = { ...config }
  const thinking = readThinkingConfig(next.thinking)
  const stored = storedThinkingConfig(thinking)
  if (stored) next.thinking = stored
  else delete next.thinking
  return next
}

function stringArrayField(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new EabError(EC.VALIDATION, `${field} 必须是数组`)
  return value.map(String)
}

function optionalIntField(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw new EabError(EC.VALIDATION, `${field} 必须是正整数`)
  return Math.trunc(number)
}

/** 单价允许 0（表示未配置）；负数和非整数一律拒绝，避免页面填出负数成本。 */
function nonNegativeIntField(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return 0
  const number = Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0) {
    throw new EabError(EC.VALIDATION, `${field} 必须是 0 或正整数`)
  }
  return number
}

/**
 * 对话模型留空时按 32K / 4K 默认值参与预算，因此校验也要按生效值比较；
 * 非对话端点只在两个值都填写时沿用原来的比较。
 */
function assertModelTokenLimits(
  maxContext: number | null,
  maxOutputTokens: number | null,
  endpointKind: string,
): void {
  const effectiveMaxContext = maxContext ?? DEFAULT_MODEL_MAX_CONTEXT
  const effectiveMaxOutput = maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT
  const bothConfigured = maxContext !== null && maxOutputTokens !== null
  const chatLike = endpointKind === 'chat' || endpointKind === 'systemone'
  if (
    (bothConfigured && maxOutputTokens >= maxContext) ||
    (chatLike && effectiveMaxOutput >= effectiveMaxContext)
  ) {
    throw new EabError(EC.VALIDATION, '输出上限必须小于上下文上限', {
      hint: '上下文上限包含输入与输出；留空时上下文按 32768、输出按 4096 计算。',
    })
  }
}

function validateEndpointKind(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const kind = String(value)
  if (!(MODEL_ENDPOINT_KINDS as readonly string[]).includes(kind)) {
    throw new EabError(EC.VALIDATION, `endpointKind 只能是 ${MODEL_ENDPOINT_KINDS.join(' / ')}`)
  }
  return kind
}

function validateCapabilityList(value: unknown): string[] | undefined {
  const list = stringArrayField(value, 'capabilities')
  if (list === undefined) return undefined
  const unknown = list.filter((item) => !(MODEL_CAPABILITIES as readonly string[]).includes(item))
  if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知能力：${unknown.join('、')}`)
  return list
}

function companyOf(req: FastifyRequest, deps: ServerDeps): string {
  const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
  return subject.companyId
}

function requireConsole(req: FastifyRequest, deps: ServerDeps): void {
  if (!isConsoleRequest(req, deps.config)) {
    throw new EabError(EC.AUTH_REQUIRED, '需要控制台会话（请先在 /admin 登录）', {
      hint: '控制台数据接口必须带 x-eab-console: 1；浏览器登录后由页面自动携带',
    })
  }
}

export function registerConsoleRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /** 控制台手压测任务：只在进程内保留最近结果，不落库；重启后需要重跑。 */
  const stressJobs = new Map<
    string,
    { companyId: string; modelId: string; modelName: string; state: ModelStressState }
  >()
  // 入库 worker 与进程同生命周期；重启后 pending/stale 任务会被重新捡起。
  startKbPipelineWorker(deps.db, { dbPath: deps.config.dbPath, dataDir: deps.config.dataDir })
  // 召回测试记录按过期时间清理，和入库 worker 一样与进程同生命周期。
  startKbTestRetentionWorker(deps.db)

  const taskGraphActorForRun = (companyId: string, userId: string): RequestActor => {
    if (userId === CONSOLE_OPERATOR_ID) return consoleActor(deps.db, companyId)
    const person = findActivePerson(deps.db, userId)
    if (!person) {
      throw new EabError(EC.AUTH_REQUIRED, '任务图发起人已停用或不存在，自动恢复已停止')
    }
    return actorFor(deps.db, person)
  }
  const taskGraphExecutorFor = (companyId: string, actor = consoleActor(deps.db, companyId)): TaskGraphExecutor => {
    return {
      async runTool({ nodeId, tool, args, traceId, signal }) {
        return executeTool(deps, actor, tool, args, { kind: 'cloud' }, {
          traceId,
          turnId: traceId,
          idempotencyKey: `task-graph:${traceId}:${nodeId}`,
          // 任务图由控制台管理员配置并发布，节点工具在发布时已经过一次人工确认；
          // 运行时不再逐节点弹审批，否则自动流程会被卡死。
          approval: 'bypass',
          ...(signal ? { signal } : {}),
        })
      },
      async runAgent({ nodeId, modelId, prompt, maxRounds, traceId, signal }) {
        const result = await runAgentTurn({
          deps,
          actor,
          modelId,
          messages: [{ role: 'user', content: prompt }],
          emit: () => {},
          space: { kind: 'cloud' },
          maxRounds,
          turnId: traceId,
          ...(signal ? { signal } : {}),
        })
        if (!result) throw new EabError(EC.INTERNAL, `子 Agent 节点 ${nodeId} 没有返回结果`)
        return { text: result.text, runId: result.runId }
      },
    }
  }

  // 等待节点恢复 worker：与进程同生命周期，和 cron / 定时任务一致，不阻塞 HTTP 请求。
  // api 角色不跑；多 worker 副本再用 leader 租约保证同一时刻只有一个扫描者。
  const taskGraphTimer =
    deps.config.serverRole === 'api'
      ? null
      : setInterval(() => {
          void runAsLeader('task-graph-resume', 30_000, () => {
            const recovered = recoverStaleTaskGraphRuns(deps.db, deps.companyId)
            if (recovered > 0) {
              app.log.warn({ recovered, companyId: deps.companyId }, 'stale task graph runs recovered')
            }
            return resumeDueTaskGraphRuns(
              deps.db,
              deps.companyId,
              (run) => taskGraphExecutorFor(deps.companyId, taskGraphActorForRun(deps.companyId, run.userId)),
            )
          }).catch((error) => {
            app.log.warn({ err: error }, 'task graph resume worker failed')
          })
        }, 5000)
  taskGraphTimer?.unref?.()

  app.post<{ Body: { username?: string; password?: string; token?: string } }>(
    '/api/console/login',
    async (req, reply) => {
      // 控制台只给服务器本机/跳板机用；要远程必须显式打开。这个开关可以在系统页热切换。
      // 判定用「本机直连」而不是 req.ip：反代后面所有请求的 IP 都是 127.0.0.1。
      if (!effectiveNetwork(deps.config).allowRemoteConsole && !isDirectLoopback(req)) {
        throw new EabError(EC.FORBIDDEN, '控制台只允许在服务器本机登录', {
          hint: '如需从其他机器访问，请在部署侧设置 EAB_CONSOLE_ALLOW_REMOTE=1 并配合内网/隧道',
        })
      }

      const payload = await readSecurePayload<{ username?: unknown; password?: unknown; token?: unknown }>(req)
      const username = String(payload.username ?? '').trim()
      const password = String(payload.password ?? '')
      const token = String(payload.token ?? '').trim()

      // 失败计数与锁定：远程控制台只靠口令，必须有闸门，否则就是可枚举的入口。
      const guardKey = loginGuardKey(req.ip, username)
      const guardState = checkLoginGuard(guardKey)
      if (guardState.locked) {
        const retryAfterSec = Math.max(1, Math.ceil(guardState.retryAfterMs / 1000))
        appendAudit(deps.db, {
          companyId: deps.companyId,
          actorUserId: 'console-operator',
          action: 'ops.console.login.locked',
          resourceType: 'console_account',
          resourceId: username || 'anonymous',
          result: 'deny',
          ip: req.ip,
          channel: 'console',
          detail: { scope: guardState.scope, retryAfterSec } as never,
        })
        reply.header('retry-after', String(retryAfterSec))
        throw new EabError(
          EC.RATE_LIMITED,
          `登录失败次数过多，已临时锁定，请 ${retryAfterSec} 秒后再试`,
          { hint: '锁定只针对当前来源地址与账号；管理员可在服务器本机重启服务立即解除' },
        )
      }

      const byPassword = username !== '' && verifyAdminCredentials(deps.config, username, password)
      const byToken = Boolean(deps.config.consoleToken) && token !== '' && token === deps.config.consoleToken
      if (!byPassword && !byToken) {
        const after = recordLoginFailure(guardKey)
        appendAudit(deps.db, {
          companyId: deps.companyId,
          actorUserId: 'console-operator',
          action: 'ops.console.login.fail',
          resourceType: 'console_account',
          resourceId: username || 'anonymous',
          result: 'failure',
          ip: req.ip,
          channel: 'console',
          detail: { failures: after.failures, locked: after.locked, scope: after.scope } as never,
        })
        if (after.locked) {
          const retryAfterSec = Math.max(1, Math.ceil(after.retryAfterMs / 1000))
          reply.header('retry-after', String(retryAfterSec))
          throw new EabError(
            EC.RATE_LIMITED,
            `登录失败次数过多，已临时锁定 ${retryAfterSec} 秒`,
            { hint: '确认账号和密码；锁定期间同一来源的登录请求都会被拒绝' },
          )
        }
        throw new EabError(EC.AUTH_REQUIRED, '账号或密码不正确', {
          hint: '默认超级管理员账号见启动日志 / .eab-dev/admin-credentials.txt',
        })
      }

      clearLoginFailures(guardKey)
      const session = createSession(byPassword ? username : 'service-token', req.ip ?? '')
      reply.header('set-cookie', [
        clearMemberSessionCookie(),
        sessionCookie(session, requestIsSecure(req.headers as Record<string, unknown>, req.protocol)),
      ])
      return ok({ user: session.user, expiresAt: new Date(session.expiresAt).toISOString() })
    },
  )

  app.post('/api/console/logout', async (req, reply) => {
    const member = memberSessionFromRequest(req)
    if (member) {
      const session = readConsoleMemberSession(deps.db, req)
      if (session) revokeConsoleMemberSession(deps.db, session.id)
    }
    destroySession(req)
    reply.header('set-cookie', [clearSessionCookie(), clearMemberSessionCookie()])
    return ok({ loggedOut: true })
  })

  app.get('/api/console/session', async (req) => {
    requireConsole(req, deps)
    const member = memberSessionFromRequest(req)
    if (member) {
      const session = readConsoleMemberSession(deps.db, req)
      if (!session) throw new EabError(EC.AUTH_REQUIRED, '成员后台会话已失效，请重新登录')
      return ok({ authenticated: true, kind: 'member', userId: session.userId, companyId: session.companyId })
    }
    return ok({ authenticated: true, kind: 'platform' })
  })

  /** 账号中心：顶栏头像点开后展示的身份信息 */
  app.get('/api/console/account', async (req) => {
    requireConsole(req, deps)
    if (memberSessionFromRequest(req)) {
      const session = readConsoleMemberSession(deps.db, req)
      if (!session) throw new EabError(EC.AUTH_REQUIRED, '成员后台会话已失效，请重新登录')
      const person = findPerson(deps.db, session.userId)
      const pages = readConsolePagePermissions(deps.db, session.companyId, session.userId)
      const account = deps.db
        .prepare('SELECT employee_no, email, mobile FROM users WHERE id = ?')
        .get(session.userId) as { employee_no: string | null; email: string | null; mobile: string | null } | undefined
      return ok({
        user: session.userId,
        displayName: person?.name ?? '公司成员',
        role: '公司成员',
        kind: 'member',
        account: account?.employee_no || account?.email || account?.mobile || null,
        pageCount: pages.size,
        managePageCount: [...pages.values()].filter((item) => item.canManage).length,
        createPageCount: [...pages.values()].filter((item) => item.canCreate).length,
        editPageCount: [...pages.values()].filter((item) => item.canEdit).length,
        deletePageCount: [...pages.values()].filter((item) => item.canDelete).length,
        passwordSource: 'member',
        allowRemote: deps.config.allowRemoteConsole,
        ip: session.ip ?? req.ip ?? '',
        expiresAt: new Date(session.expiresAt).toISOString(),
      })
    }
    const session = sessionFromRequest(req)
    return ok({
      user: session?.user ?? deps.config.adminUser,
      displayName: '超级管理员',
      role: '服务器侧',
      kind: 'platform',
      passwordSource: deps.config.adminPasswordSource ?? 'auto',
      allowRemote: deps.config.allowRemoteConsole,
      ip: session?.ip ?? req.ip ?? '',
      expiresAt: session ? new Date(session.expiresAt).toISOString() : null,
    })
  })

  /** 改控制台密码：校验当前口令 → 落盘 → 运行时立即生效 → 其它设备会话失效 */
  app.post<{ Body: { currentPassword?: string; newPassword?: string } }>(
    '/api/console/password',
    async (req, reply) => {
      requireConsole(req, deps)
      const session = sessionFromRequest(req)
      const username = session?.user ?? ''
      if (!username || username === 'service-token') {
        throw new EabError(EC.FORBIDDEN, '服务令牌登录不能修改控制台密码', {
          hint: '请用超级管理员账号在 /admin 登录后再改',
        })
      }
      const current = String(req.body?.currentPassword ?? '')
      const next = String(req.body?.newPassword ?? '')
      if (!verifyAdminCredentials(deps.config, username, current)) {
        throw new EabError(EC.AUTH_REQUIRED, '当前密码不正确', { hint: '忘记密码可看 .eab-dev/admin-credentials.txt' })
      }
      if (deps.config.adminPasswordSource === 'env') {
        throw new EabError(EC.FORBIDDEN, '密码由环境变量 EAB_ADMIN_PASSWORD 管理', {
          hint: '请改部署环境变量后重启服务；控制台内改密码只对自动生成的密码生效',
        })
      }
      if (next.length < 8 || next.length > 72) {
        throw new EabError(EC.VALIDATION, '新密码长度需要 8–72 位')
      }
      if (next === current) {
        throw new EabError(EC.VALIDATION, '新密码不能和当前密码相同')
      }

      const credentialsPath = join(dirname(deps.config.dbPath), 'admin-credentials.txt')
      writeFileSync(
        credentialsPath,
        `# EAB 控制台超级管理员（仅本机/服务器使用）\n` +
          `username=${deps.config.adminUser}\n` +
          `password=${next}\n` +
          `# 改密码：在控制台「账号中心 → 修改密码」；不要让这个文件进版本库\n`,
        'utf8',
      )
      setAdminPassword(next)
      const revoked = revokeOtherSessions(req)
      // 签名密钥已随新密码更换，旧 Cookie 全部失效；当前设备换发一张新证书继续在线。
      reply.header('set-cookie', sessionCookie(
        createSession(username, req.ip ?? ''),
        requestIsSecure(req.headers as Record<string, unknown>, req.protocol),
      ))
      appendAudit(deps.db, {
        companyId: deps.companyId,
        actorUserId: 'console-operator',
        action: 'ops.console.password.change',
        resourceType: 'console_account',
        resourceId: username,
        result: 'success',
        ip: req.ip,
        channel: 'console',
        detail: { revokedSessions: revoked } as never,
      })
      return ok({ changed: true, revokedSessions: revoked })
    },
  )

  app.get('/api/console/companies', async (req) => {
    requireConsole(req, deps)
    /**
     * 单公司本地部署：控制台只认配置里的唯一公司。
     * 库里即使残留旧演示公司，也不再回给前端，避免顶栏出现“切换管理范围”。
     */
    const rows = deps.db
      .prepare(
        `SELECT c.id, c.name, c.status,
                (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.deleted_at IS NULL) AS users,
                (SELECT COUNT(*) FROM departments d WHERE d.company_id = c.id) AS depts,
                (SELECT COUNT(*) FROM kb_collections k WHERE k.company_id = c.id) AS collections
           FROM companies c
          WHERE c.id = ?
          ORDER BY c.created_at ASC`,
      )
      .all(deps.companyId) as unknown as Array<{
      id: string
      name: string
      status: string
      users: number
      depts: number
      collections: number
    }>
    const channelRows = deps.db
      .prepare(
        `SELECT provider, enabled, status, tenant_id, tenant_name
           FROM channel_configs
          WHERE company_id = ?
          ORDER BY CASE provider WHEN 'dingtalk' THEN 0 WHEN 'feishu' THEN 1 WHEN 'wecom' THEN 2 ELSE 3 END`,
      )
      .all(deps.companyId) as unknown as Array<{
      provider: string
      enabled: number
      status: string
      tenant_id: string | null
      tenant_name: string | null
    }>
    const channelLabel: Record<string, string> = { dingtalk: '钉钉', feishu: '飞书', wecom: '企业微信' }
    const channels = channelRows.map((row) => ({
      provider: row.provider,
      label: channelLabel[row.provider] ?? row.provider,
      enabled: Number(row.enabled) === 1,
      status: row.status,
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
    }))
    return ok({
      singleCompany: true,
      companies: rows.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        counts: { users: Number(row.users), depts: Number(row.depts), collections: Number(row.collections) },
        channels,
      })),
      defaultCompanyId: rows[0]?.id ?? null,
    })
  })

  /* ---------------- 角色与权限 ---------------- */

  app.get('/api/console/roles', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const rows = deps.db
      .prepare(
        `SELECT r.id, r.code, r.name, r.data_scope, r.builtin, r.requestable,
                (SELECT COUNT(*) FROM user_roles ur WHERE ur.role_id = r.id) AS members
           FROM roles r
          WHERE r.company_id = ? AND r.deleted_at IS NULL
          ORDER BY r.builtin DESC, r.code ASC`,
      )
      .all(companyId) as unknown as Array<{
      id: string
      code: string
      name: string
      data_scope: string
      builtin: number
      members: number
    }>

    const scopeRows = deps.db
      .prepare(
        `SELECT rs.role_id, rs.scope
           FROM role_scopes rs
           JOIN roles r ON r.id = rs.role_id
          WHERE r.company_id = ? AND r.deleted_at IS NULL`,
      )
      .all(companyId) as unknown as Array<{ role_id: string; scope: string }>
    const scopesByRole = new Map<string, string[]>()
    for (const row of scopeRows) {
      const list = scopesByRole.get(row.role_id) ?? []
      list.push(row.scope)
      scopesByRole.set(row.role_id, list)
    }
    const roleRequestableOf = new Set(
      rows.filter((row) => Number((row as { requestable?: number }).requestable) === 1).map((row) => row.id),
    )

    const roleQuotaRows = deps.db
      .prepare(
        `SELECT scope_id, limit_bytes, file_limit_bytes
           FROM workspace_quota_policies
          WHERE company_id = ? AND scope_type = 'role'`,
      )
      .all(companyId) as unknown as Array<{
      scope_id: string
      limit_bytes: number
      file_limit_bytes: number
    }>
    const quotasByRole = new Map(
      roleQuotaRows.map((row) => [
        row.scope_id,
        { limitBytes: Number(row.limit_bytes), fileLimitBytes: Number(row.file_limit_bytes) },
      ]),
    )

    return ok({
      companyId,
      dataScopes: ['self', 'dept', 'company', 'global'],
      quotaDefaults: defaultWorkspaceQuota(deps.db, companyId),
      catalog: consolePermissionCatalog(),
      roles: rows.map((row) => {
        const consolePages = readConsoleRolePagePermissions(deps.db, companyId, row.id)
        return {
          code: row.code,
          name: row.name,
          dataScope: row.data_scope,
          builtin: row.builtin === 1,
          requestable: roleRequestableOf.has(row.id),
          members: Number(row.members),
          scopes: (scopesByRole.get(row.id) ?? []).sort(),
          quota: quotasByRole.get(row.code) ?? null,
          consolePages: [...consolePages.values()],
          consoleAllowedPages: consoleVisibleParentPages(consolePages),
          consoleActionsByPage: consoleActionsByPage(consolePages),
        }
      }),
    })
  })

  /* ---------------- 权限审批策略 ---------------- */

  app.get('/api/console/permission-policies', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const policyRows = deps.db
      .prepare(
        `SELECT id, target_type, target_key, max_levels, include_company_admin,
                timeout_hours, approver_strategy, fixed_approvers_json, updated_at
           FROM permission_approval_policies
          WHERE company_id = ?
          ORDER BY target_type, target_key`,
      )
      .all(companyId) as unknown as Array<{
      id: string
      target_type: string
      target_key: string
      max_levels: number
      include_company_admin: number
      timeout_hours: number
      approver_strategy: string
      fixed_approvers_json: string | null
      updated_at: number
    }>
    const roleRows = deps.db
      .prepare(
        `SELECT r.code, r.name, r.requestable, r.builtin,
                EXISTS (
                  SELECT 1 FROM role_scopes rs
                   WHERE rs.role_id = r.id AND rs.scope = 'approval:decide'
                ) AS can_decide,
                (
                  SELECT COUNT(DISTINCT u.id)
                    FROM user_roles ur
                    JOIN users u ON u.id = ur.user_id
                   WHERE ur.role_id = r.id
                     AND u.company_id = ? AND u.status = 'active'
                     AND u.disabled_at IS NULL AND u.deleted_at IS NULL
                     AND (ur.expires_at IS NULL OR ur.expires_at > ?)
                ) AS member_count
           FROM roles r
          WHERE r.company_id = ? AND r.deleted_at IS NULL
          ORDER BY r.builtin DESC, r.code ASC`,
      )
      .all(companyId, Date.now(), companyId) as unknown as Array<{
      code: string
      name: string
      requestable: number
      builtin: number
      can_decide: number
      member_count: number
    }>
    const registry = SCOPE_REGISTRY as unknown as Record<string, { group?: string; label?: string }>
    return ok({
      policies: policyRows.map((row) => ({
        id: row.id,
        targetType: row.target_type,
        targetKey: row.target_key,
        maxLevels: Number(row.max_levels),
        includeCompanyAdmin: Number(row.include_company_admin) === 1,
        timeoutHours: Number(row.timeout_hours),
        approverStrategy: row.approver_strategy,
        fixedApprovers: row.fixed_approvers_json ? JSON.parse(row.fixed_approvers_json) : [],
        updatedAt: Number(row.updated_at),
      })),
      roles: roleRows.map((row) => ({
        code: row.code,
        name: row.name,
        requestable: Number(row.requestable) === 1,
        builtin: Number(row.builtin) === 1,
        management: isPermissionAdminRole(row.code),
        canDecide: Number(row.can_decide) === 1,
        memberCount: Number(row.member_count),
      })),
      scopes: ALL_SCOPES.map((scope) => ({
        scope,
        group: registry[scope]?.group ?? '',
        label: registry[scope]?.label ?? scope,
      })),
      defaultPolicy: defaultPolicyView(deps.db, companyId),
    })
  })

  app.get<{ Querystring: { mode?: string } }>('/api/console/permission-requests', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const rawMode = String(req.query?.mode ?? 'all').toLowerCase()
    const mode: 'todo' | 'done' | 'all' = rawMode === 'todo' ? 'todo' : rawMode === 'done' ? 'done' : 'all'
    const registry = SCOPE_REGISTRY as unknown as Record<string, { label?: string }>
    const requests = listCompanyPermissionRequests(deps.db, companyId, mode).map((view) => {
      const person = deps.db
        .prepare(
          `SELECT u.title, d.name AS dept_name
             FROM users u
             LEFT JOIN departments d ON d.id = u.dept_id
            WHERE u.id = ?
            LIMIT 1`,
        )
        .get(view.requesterUserId) as { title: string | null; dept_name: string | null } | undefined
      const currentSteps = view.steps.filter((step) => step.stepNo === view.currentStep)
      const approvedCount = currentSteps.filter((step) => step.status === 'approved').length
      const names = currentSteps.map((step) => step.approverName).join('、')
      let currentNode = '已完成'
      if (currentSteps.length > 0) {
        currentNode = `第 ${view.currentStep} 步 · ${names}`
        if (currentSteps.length > 1) currentNode += `（${approvedCount}/${currentSteps.length} 已批）`
      }
      return {
        ...view,
        requesterTitle: person?.title ?? '',
        requesterDept: person?.dept_name ?? '',
        currentNode,
        scopeLabels: view.scopes.map((scope) => registry[scope]?.label ?? scope),
      }
    })
    return ok({ mode, requests })
  })

  app.post<{
    Params: { id: string }
    Body: { stepNo?: number; decision?: string; comment?: string }
  }>('/api/console/permission-requests/:id/decide', async (req) => {
    requireConsole(req, deps)
    const actor = resolveActor(deps.db, deps.config, req)
    const companyId = actor.person.companyId
    const view = getPermissionRequest(deps.db, companyId, req.params.id)
    if (!view) throw new EabError(EC.NOT_FOUND, '审批申请不存在')
    const decision = String(req.body?.decision ?? '').toLowerCase()
    if (decision !== 'approve' && decision !== 'reject') {
      throw new EabError(EC.VALIDATION, 'decision 只能是 approve / reject')
    }
    const platformOverride = actor.person.id === CONSOLE_OPERATOR_ID
    const stepNo = req.body?.stepNo === undefined ? view.currentStep : Number(req.body.stepNo)
    const result = decidePermissionRequest(deps.db, actor, {
      requestId: view.id,
      stepNo,
      decision,
      comment: String(req.body?.comment ?? ''),
      platformOverride,
      eventKey: platformOverride
        ? `console:${view.id}:${stepNo}:${decision}:${String(req.body?.comment ?? '').slice(0, 40)}`
        : undefined,
    })
    appendAudit(deps.db, {
      companyId,
      actorUserId: actor.person.id,
      action: 'permission.request.decide',
      resourceType: 'permission_request',
      resourceId: view.id,
      result: 'success',
      detail: { decision, stepNo, platformOverride },
      ip: req.ip ?? null,
      channel: 'console',
    })
    void refreshPermissionApprovalCards(deps, result.id).catch((error) => {
      console.warn('[eab] 控制台审批后刷新卡片失败：', (error as Error).message)
    })
    return ok({ request: result })
  })

  app.post<{
    Body: {
      targetType?: string
      targetKey?: string
      maxLevels?: number
      includeCompanyAdmin?: boolean
      timeoutHours?: number
      approverStrategy?: string
      fixedApprovers?: string[]
    }
  }>('/api/console/permission-policies', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const targetType = String(req.body?.targetType ?? '').trim()
    const targetKey = String(req.body?.targetKey ?? '').trim()
    if (targetType !== 'scope' && targetType !== 'role' && targetType !== 'default') {
      throw new EabError(EC.VALIDATION, 'targetType 只能是 scope / role / default')
    }
    if (targetType === 'default' && targetKey && targetKey !== 'default') {
      throw new EabError(EC.VALIDATION, 'default 策略的 targetKey 只能是 default')
    }
    if (targetType !== 'default' && !targetKey) throw new EabError(EC.VALIDATION, 'targetKey 不能为空')
    if (targetType === 'scope' && !isKnownScope(targetKey)) {
      throw new EabError(EC.VALIDATION, `未登记的权限点：${targetKey}`)
    }
    if (targetType === 'default' && req.body?.approverStrategy === 'fixed_users') {
      throw new EabError(EC.VALIDATION, '默认审批链只支持部门负责人链')
    }
    if (targetType === 'role') {
      const role = deps.db
        .prepare(`SELECT id FROM roles WHERE company_id = ? AND code = ? AND deleted_at IS NULL LIMIT 1`)
        .get(companyId, targetKey)
      if (!role) throw new EabError(EC.NOT_FOUND, '角色不存在')
    }
    const maxLevels = Math.min(10, Math.max(1, Math.trunc(Number(req.body?.maxLevels ?? 3) || 3)))
    const timeoutHours = Math.min(720, Math.max(1, Math.trunc(Number(req.body?.timeoutHours ?? 72) || 72)))
    const approverStrategy = req.body?.approverStrategy === 'fixed_users' ? 'fixed_users' : 'dept_chain'
    const fixedApprovers = (req.body?.fixedApprovers ?? []).map((id) => String(id).trim()).filter(Boolean).slice(0, 50)
    if (approverStrategy === 'fixed_users' && fixedApprovers.length === 0) {
      throw new EabError(EC.VALIDATION, 'fixed_users 策略必须提供固定审批人')
    }
    const includeCompanyAdmin = req.body?.includeCompanyAdmin === true
    const now = Date.now()
    const effectiveTargetKey = targetType === 'default' ? 'default' : targetKey
    deps.db
      .prepare(
        `INSERT INTO permission_approval_policies
           (id, company_id, target_type, target_key, max_levels, include_company_admin,
            timeout_hours, approver_strategy, fixed_approvers_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(company_id, target_type, target_key) DO UPDATE SET
           max_levels = excluded.max_levels,
           include_company_admin = excluded.include_company_admin,
           timeout_hours = excluded.timeout_hours,
           approver_strategy = excluded.approver_strategy,
           fixed_approvers_json = excluded.fixed_approvers_json,
           created_by = excluded.created_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        `pap_${randomUUID().replace(/-/g, '')}`,
        companyId,
        targetType,
        effectiveTargetKey,
        maxLevels,
        includeCompanyAdmin ? 1 : 0,
        timeoutHours,
        approverStrategy,
        approverStrategy === 'fixed_users' ? JSON.stringify(fixedApprovers) : null,
        'console',
        now,
        now,
      )
    return ok({ saved: true, targetType, targetKey: effectiveTargetKey })
  })

  app.get('/api/console/approval-workflows', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    return ok({ workflows: listApprovalWorkflows(deps.db, companyId) })
  })

  app.get<{ Params: { id: string } }>('/api/console/approval-workflows/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    return ok({ workflow: getApprovalWorkflow(deps.db, companyId, req.params.id) })
  })

  app.post<{
    Params: { id: string }
    Body: { node?: unknown; nodeId?: string; applicantUserId?: string }
  }>('/api/console/approval-workflows/:id/preview-approvers', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const workflow = getApprovalWorkflow(deps.db, companyId, req.params.id)
    const body = req.body ?? {}
    const submittedNode =
      body.node && typeof body.node === 'object' && !Array.isArray(body.node)
        ? (body.node as ApprovalFlowNode)
        : null
    const nodeId = String(body.nodeId || submittedNode?.id || '').trim()
    const node = submittedNode || (nodeId ? (workflow.flow.find((item) => item.id === nodeId) ?? null) : null)
    if (!node) throw new EabError(EC.NOT_FOUND, '审批节点不存在')
    const applicantUserId = String(body.applicantUserId || '').trim()
    if (!applicantUserId) throw new EabError(EC.VALIDATION, '请选择预览申请人')
    return ok({
      preview: previewWorkflowNodeApprovers(deps.db, companyId, node, applicantUserId),
    })
  })

  app.delete<{ Params: { id: string } }>('/api/console/approval-workflows/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const workflow = deleteApprovalWorkflow(deps.db, companyId, req.params.id)
    appendAudit(deps.db, {
      companyId,
      actorUserId: CONSOLE_OPERATOR_ID,
      action: 'approval_workflow.delete',
      resourceType: 'approval_workflow',
      resourceId: workflow.id,
      result: 'success',
      detail: { name: workflow.name },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ deleted: true, id: workflow.id })
  })

  app.post<{
    Body: {
      id?: string
      name?: string
      description?: string
      scopeMode?: string
      roleMode?: string
      flow?: unknown
    }
  }>('/api/console/approval-workflows', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const workflow = saveApprovalWorkflow(deps.db, companyId, 'console-operator', req.body ?? {})
    appendAudit(deps.db, {
      companyId,
      actorUserId: CONSOLE_OPERATOR_ID,
      action: req.body?.id ? 'approval_workflow.save' : 'approval_workflow.create',
      resourceType: 'approval_workflow',
      resourceId: workflow.id,
      result: 'success',
      detail: { name: workflow.name, version: workflow.version, draftVersion: workflow.draftVersion },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ workflow })
  })

  app.post<{
    Params: { id: string }
    Body: { flow?: unknown }
  }>('/api/console/approval-workflows/:id/validate', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const workflow = getApprovalWorkflow(deps.db, companyId, req.params.id)
    const flow = req.body?.flow === undefined ? workflow.flow : req.body.flow
    return ok({ validation: validateWorkflowFlow(flow) })
  })

  app.post<{
    Params: { id: string }
    Body: { flow?: unknown }
  }>('/api/console/approval-workflows/:id/publish', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const workflow = publishApprovalWorkflow(deps.db, companyId, 'console-operator', req.params.id, req.body?.flow)
    appendAudit(deps.db, {
      companyId,
      actorUserId: CONSOLE_OPERATOR_ID,
      action: 'approval_workflow.publish',
      resourceType: 'approval_workflow',
      resourceId: workflow.id,
      result: 'success',
      detail: { name: workflow.name, version: workflow.version },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ workflow })
  })

  // ---------------------------------------------------------------- 任务图 v1（AGT-16）
  app.get('/api/console/task-graphs', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    return ok({ graphs: listTaskGraphs(deps.db, companyId) })
  })

  app.post<{ Body: { definition?: unknown } }>(
    '/api/console/task-graphs/validate',
    async (req) => {
      requireConsole(req, deps)
      return ok({ validation: validateTaskGraph(req.body?.definition) })
    },
  )

  app.get<{ Params: { id: string } }>('/api/console/task-graphs/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    return ok({ graph: getTaskGraph(deps.db, companyId, req.params.id) })
  })

  app.post<{
    Body: { id?: string; name?: string; description?: string; definition?: unknown }
  }>('/api/console/task-graphs', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const graph = saveTaskGraph(deps.db, companyId, CONSOLE_OPERATOR_ID, req.body ?? {})
    appendAudit(deps.db, {
      companyId,
      actorUserId: CONSOLE_OPERATOR_ID,
      action: req.body?.id ? 'task_graph.save' : 'task_graph.create',
      resourceType: 'task_graph',
      resourceId: graph.id,
      result: 'success',
      detail: { name: graph.name, draftVersion: graph.draftVersion, errors: graph.validation },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ graph })
  })

  app.post<{
    Params: { id: string }
    Body: { definition?: unknown }
  }>('/api/console/task-graphs/:id/validate', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const graph = getTaskGraph(deps.db, companyId, req.params.id)
    return ok({
      validation: validateTaskGraph(req.body?.definition === undefined ? graph.definition : req.body.definition),
    })
  })

  app.post<{
    Params: { id: string }
    Body: { definition?: unknown }
  }>('/api/console/task-graphs/:id/publish', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const graph = publishTaskGraph(deps.db, companyId, CONSOLE_OPERATOR_ID, req.params.id, req.body?.definition)
    appendAudit(deps.db, {
      companyId,
      actorUserId: CONSOLE_OPERATOR_ID,
      action: 'task_graph.publish',
      resourceType: 'task_graph',
      resourceId: graph.id,
      result: 'success',
      detail: { name: graph.name, version: graph.version },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ graph })
  })

  app.delete<{ Params: { id: string } }>('/api/console/task-graphs/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const graph = deleteTaskGraph(deps.db, companyId, req.params.id)
    appendAudit(deps.db, {
      companyId,
      actorUserId: CONSOLE_OPERATOR_ID,
      action: 'task_graph.delete',
      resourceType: 'task_graph',
      resourceId: graph.id,
      result: 'success',
      detail: { name: graph.name },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ deleted: true, id: graph.id })
  })

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/console/task-graphs/:id/runs',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const graph = getTaskGraph(deps.db, companyId, req.params.id)
      return ok({ runs: listTaskGraphRuns(deps.db, companyId, graph.id, Number(req.query.limit || 30)) })
    },
  )

  app.post<{ Params: { id: string }; Body: { input?: unknown } }>(
    '/api/console/task-graphs/:id/runs',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
      const input =
        req.body?.input && typeof req.body.input === 'object' && !Array.isArray(req.body.input)
          ? (req.body.input as Record<string, unknown>)
          : {}
      const run = createTaskGraphRun(
        deps.db,
        companyId,
        actor.subject.userId,
        req.params.id,
        input,
      )
      const executor = taskGraphExecutorFor(companyId, actor)
      void runTaskGraphRun(deps.db, companyId, run.id, executor).catch((error) => {
        app.log.warn({ err: error, runId: run.id }, 'task graph background run failed')
      })
      appendAudit(deps.db, {
        companyId,
        actorUserId: actor.subject.userId,
        action: 'task_graph.run',
        resourceType: 'task_graph_run',
        resourceId: run.id,
        result: 'success',
        detail: { graphId: run.graphId, traceId: run.traceId, status: run.status },
        ip: req.ip ?? null,
        channel: 'console',
      })
      return ok({ run })
    },
  )

  app.get<{ Params: { runId: string } }>(
    '/api/console/task-graph-runs/:runId',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      return ok({ run: getTaskGraphRun(deps.db, companyId, req.params.runId) })
    },
  )

  app.get<{ Params: { traceId: string } }>(
    '/api/console/task-graph-runs/trace/:traceId',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      return ok({ run: getTaskGraphRunByTrace(deps.db, companyId, req.params.traceId) })
    },
  )

  app.post<{
    Params: { runId: string }
    Body: { decision?: 'approved' | 'rejected'; note?: string }
  }>('/api/console/task-graph-runs/:runId/approve', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    const decision = req.body?.decision === 'rejected' ? 'rejected' : 'approved'
    const run = await decideTaskGraphManual(
      deps.db,
      companyId,
      req.params.runId,
      decision,
      String(req.body?.note ?? ''),
      taskGraphExecutorFor(companyId, actor),
      actor.subject.roles,
      true,
    )
    if (run.status === 'running') {
      const executor = taskGraphExecutorFor(companyId, actor)
      void runTaskGraphRun(deps.db, companyId, run.id, executor).catch((error) => {
        app.log.error({ err: error, runId: run.id }, 'task graph approve execution failed')
      })
    }
    appendAudit(deps.db, {
      companyId,
      actorUserId: actor.subject.userId,
      action: decision === 'approved' ? 'task_graph.approve' : 'task_graph.reject',
      resourceType: 'task_graph_run',
      resourceId: run.id,
      result: 'success',
      detail: { graphId: run.graphId, traceId: run.traceId, status: run.status, note: req.body?.note ?? '' },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ run })
  })

  app.post<{ Params: { runId: string } }>(
    '/api/console/task-graph-runs/:runId/cancel',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const run = cancelTaskGraphRun(deps.db, companyId, req.params.runId)
      appendAudit(deps.db, {
        companyId,
        actorUserId: CONSOLE_OPERATOR_ID,
        action: 'task_graph.cancel',
        resourceType: 'task_graph_run',
        resourceId: run.id,
        result: 'success',
        detail: { graphId: run.graphId, traceId: run.traceId },
        ip: req.ip ?? null,
        channel: 'console',
      })
      return ok({ run })
    },
  )

  app.post<{
    Params: { code: string }
    Body: { requestable?: boolean }
  }>('/api/console/permission-policies/roles/:code/requestable', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const role = deps.db
      .prepare(`SELECT id, code FROM roles WHERE company_id = ? AND code = ? AND deleted_at IS NULL LIMIT 1`)
      .get(companyId, req.params.code) as { id: string; code: string } | undefined
    if (!role) throw new EabError(EC.NOT_FOUND, '角色不存在')
    const requestable = req.body?.requestable === true
    deps.db.prepare(`UPDATE roles SET requestable = ? WHERE id = ?`).run(requestable ? 1 : 0, role.id)
    return ok({ code: role.code, requestable })
  })

  /* ---------------- 工具角色可用性 ---------------- */

  /**
   * 工具角色配置列表。
   *
   * 平台工具注册表只展示内置工具与公司插件工具；个人插件工具只归安装人本人，
   * 不进入平台列表、也不在后台展示（个人工具不需要角色授权）。
   * 插件工具按 plugin:<pluginId>:<toolName> 归并。
   */
  app.get('/api/console/tools/access', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    const roles = listCompanyRoleOptions(deps.db, companyId)
    const roleAccess = readToolRoleAccessMap(deps.db, companyId)
    const seenPluginAccess = new Set<string>()
    const pluginTools = pluginToolCatalogFor(deps.db, actor, { allCompanyInstances: true, scope: 'company' }).filter(
      (tool) => {
        const accessId = pluginToolAccessId(tool.pluginId, tool.name)
        if (seenPluginAccess.has(accessId)) return false
        seenPluginAccess.add(accessId)
        return true
      },
    )
    const entries = [
      ...TOOLS.map((tool) => {
        const access = readToolRoleAccess(deps.db, companyId, tool.id)
        return {
          id: tool.id,
          accessId: tool.id,
          name: tool.name,
          description: tool.description,
          source: 'builtin' as const,
          dangerous: tool.dangerous,
          available: actor.subject.scopes.has(tool.scope),
          mode: access.mode,
          roleCodes: access.roles,
        }
      }),
      ...pluginTools.map((tool) => {
        const accessId = pluginToolAccessId(tool.pluginId, tool.name)
        const access = roleAccess.get(accessId)
        return {
          id: tool.id,
          accessId,
          name: tool.name,
          description: tool.description,
          source: 'plugin' as const,
          dangerous: false,
          available: tool.available,
          pluginId: tool.pluginId,
          personal: tool.personal,
          // 个人插件工具只归安装人本人使用，不参与角色授权；公司插件工具沿用历史默认所有角色。
          mode: tool.personal ? ('owner' as const) : access ? access.mode : ('all' as const),
          roleCodes: tool.personal ? [] : (access?.roles ?? []),
        }
      }),
    ]
    return ok({
      companyId,
      defaultMode: 'all' as const,
      pluginDefaultMode: 'none' as const,
      companyPluginDefaultMode: 'all' as const,
      roles,
      tools: entries,
    })
  })

  app.put<{
    Params: { id: string }
    Body: { mode?: string; roles?: string[] }
  }>('/api/console/tools/:id/roles', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    const requestedId = String(req.params.id ?? '')
    const builtin = TOOLS.find((tool) => tool.id === requestedId)
    let accessId: string
    let toolName: string

    if (builtin) {
      accessId = builtin.id
      toolName = builtin.name
    } else {
      const pluginTool = pluginToolCatalogFor(deps.db, actor, { allCompanyInstances: true }).find(
        (tool) =>
          tool.id === requestedId ||
          pluginToolAccessId(tool.pluginId, tool.name) === requestedId,
      )
      if (!pluginTool) throw new EabError(EC.NOT_FOUND, `工具不存在或当前不可用: ${requestedId}`)
      accessId = pluginToolAccessId(pluginTool.pluginId, pluginTool.name)
      toolName = pluginTool.name
    }

    const access = setToolRoleAccess(deps.db, companyId, String(accessId), {
      mode: req.body?.mode,
      roles: req.body?.roles,
    })
    appendAudit(deps.db, {
      companyId,
      actorUserId: 'console-operator',
      action: 'tool.access.update',
      resourceType: 'tool',
      resourceId: String(accessId),
      result: 'success',
      detail: { toolId: accessId, name: toolName, mode: access.mode, roles: access.roles },
      ip: req.ip ?? null,
      channel: 'console',
    })
    await invalidatePluginToolSpecsEverywhere()
    return ok({ toolId: accessId, name: toolName, mode: access.mode, roleCodes: access.roles })
  })

  /**
   * 角色页的「可用工具」保存入口。
   *
   * 与 `/api/console/tools/:id/roles` 写同一份工具角色配置，只是方向相反：
   * 角色页提交该角色应保留的工具集合，服务端换算成每个工具的 all / roles 白名单。
   * 内置工具和公司插件工具都参与；个人插件工具不进入这个集合。
   */
  app.put<{
    Params: { code: string }
    Body: { tools?: string[] }
  }>('/api/console/roles/:code/tools', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    const roleCode = String(req.params.code ?? '')
    if (!Array.isArray(req.body?.tools)) {
      throw new EabError(EC.VALIDATION, 'tools 必须是数组')
    }

    const seenPluginAccess = new Set<string>()
    const pluginTools = pluginToolCatalogFor(deps.db, actor, { allCompanyInstances: true, scope: 'company' }).filter(
      (tool) => {
        if (tool.personal) return false
        const accessId = pluginToolAccessId(tool.pluginId, tool.name)
        if (seenPluginAccess.has(accessId)) return false
        seenPluginAccess.add(accessId)
        return true
      },
    )
    const catalog = [
      ...TOOLS.map((tool) => ({ accessId: tool.id, name: tool.name })),
      ...pluginTools.map((tool) => ({ accessId: pluginToolAccessId(tool.pluginId, tool.name), name: tool.name })),
    ]
    const nameById = new Map(catalog.map((tool) => [tool.accessId, tool.name]))
    const allToolIds = [...new Set(catalog.map((tool) => tool.accessId))]
    const allowedToolIds = [...new Set(req.body.tools.map((id) => String(id).trim()).filter(Boolean))]

    const result = setRoleToolAccess(deps.db, companyId, roleCode, allToolIds, allowedToolIds)
    appendAudit(deps.db, {
      companyId,
      actorUserId: actor.subject.userId,
      action: 'tool.access.role.sync',
      resourceType: 'role',
      resourceId: roleCode,
      result: 'success',
      detail: {
        role: roleCode,
        tools: allowedToolIds.length,
        changed: result.changed.length,
        changedTools: result.changed.map((id) => nameById.get(id) ?? id),
      },
      ip: req.ip ?? null,
      channel: 'console',
    })
    await invalidatePluginToolSpecsEverywhere()
    return ok({ roleCode, tools: allowedToolIds, changed: result.changed.length })
  })

  app.put<{
    Params: { code: string }
    Body: {
      name?: string
      dataScope?: string
      scopes?: string[]
      consolePages?: Array<{
        page?: string
        section?: string
        canView?: boolean
        canCreate?: boolean
        canEdit?: boolean
        canDelete?: boolean
        canManage?: boolean
      }>
    }
  }>('/api/console/roles/:code', async (req) => {
    requireConsole(req, deps)
    const actor = resolveActor(deps.db, deps.config, req, deps.companyId)
    const companyId = actor.subject.companyId
    // 角色后台权限的写入人和审计人都必须是当前操作者，不能再写死控制台操作员。
    const actorUserId = actor.subject.userId
    const code = String(req.params.code)
    const role = deps.db
      .prepare('SELECT id, code, name, data_scope FROM roles WHERE company_id = ? AND code = ? AND deleted_at IS NULL')
      .get(companyId, code) as { id: string; code: string; name: string; data_scope: string } | undefined
    if (!role) throw new EabError(EC.NOT_FOUND, `角色不存在：${code}`)

    // 后台权限能决定成员能进哪些后台页面，不能让自己给自己追加入口。
    if (req.body?.consolePages !== undefined && actorUserId !== CONSOLE_OPERATOR_ID) {
      const selfBound = deps.db
        .prepare('SELECT 1 AS bound FROM user_roles WHERE user_id = ? AND role_id = ?')
        .get(actorUserId, role.id)
      if (selfBound) {
        throw new EabError(EC.FORBIDDEN, '不能修改自己所属角色的后台权限', {
          hint: '请由平台管理员或其他角色管理员调整该角色',
        })
      }
    }

    const name = req.body?.name === undefined ? role.name : String(req.body.name).trim()
    if (!name) throw new EabError(EC.VALIDATION, '角色名不能为空')

    const dataScope = req.body?.dataScope === undefined ? role.data_scope : String(req.body.dataScope)
    if (!DATA_SCOPES.has(dataScope)) {
      throw new EabError(EC.VALIDATION, `数据范围只能是 self / dept / company / global，当前是 ${dataScope}`)
    }

    let scopes: string[] | null = null
    if (req.body?.scopes !== undefined) {
      if (!Array.isArray(req.body.scopes)) throw new EabError(EC.VALIDATION, 'scopes 必须是数组')
      scopes = [...new Set(req.body.scopes.map((item) => String(item).trim()))]
      const unknown = scopes.filter((scope) => !isKnownScope(scope))
      if (unknown.length > 0) {
        throw new EabError(EC.VALIDATION, `存在未知权限点：${unknown.join('、')}`, {
          hint: `可用权限点见 /api/console/scopes`,
        })
      }
    }

    let consolePages: ReturnType<typeof saveConsoleRolePagePermissions> | null = null
    if (req.body?.consolePages !== undefined) {
      if (!Array.isArray(req.body.consolePages)) throw new EabError(EC.VALIDATION, 'consolePages 必须是数组')
      consolePages = saveConsoleRolePagePermissions(
        deps.db,
        companyId,
        role.id,
        req.body.consolePages.map((item) => ({
          page: String(item.page ?? ''),
          section: item.section ? String(item.section) : undefined,
          canView: item.canView === true,
          canCreate: item.canCreate === true,
          canEdit: item.canEdit === true,
          canDelete: item.canDelete === true,
          canManage: item.canManage === true,
        })),
        actorUserId,
      )
    }

    const now = Date.now()
    deps.db
      .prepare('UPDATE roles SET name = ?, data_scope = ? WHERE id = ?')
      .run(name, dataScope, role.id)
    if (scopes) {
      deps.db.prepare('DELETE FROM role_scopes WHERE role_id = ?').run(role.id)
      const insert = deps.db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)')
      for (const scope of scopes) insert.run(role.id, scope)
    }

    if (consolePages) {
      appendAudit(deps.db, {
        companyId,
        actorUserId,
        action: 'console.role.permissions.update',
        resourceType: 'role',
        resourceId: role.code,
        result: 'success',
        channel: 'web',
        detail: { pages: [...consolePages.values()] },
      })
    }

    return ok({
      code,
      name,
      dataScope,
      scopes: scopes ?? null,
      consolePages: consolePages ? [...consolePages.values()] : null,
      updatedAt: new Date(now).toISOString(),
    })
  })

  app.post<{
    Body: { code?: string; name?: string; dataScope?: string; scopes?: string[] }
  }>('/api/console/roles', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const code = String(req.body?.code ?? '').trim().toLowerCase()
    const name = String(req.body?.name ?? '').trim()
    if (!/^[a-z][a-z0-9_]{2,40}$/.test(code)) {
      throw new EabError(EC.VALIDATION, '角色标识只能是小写字母、数字、下划线，3–41 位，且以字母开头')
    }
    if (!name) throw new EabError(EC.VALIDATION, '角色名不能为空')
    if (name.length > 30) throw new EabError(EC.VALIDATION, '角色名不能超过 30 个字')
    const exists = deps.db
      .prepare('SELECT id FROM roles WHERE company_id = ? AND code = ? AND deleted_at IS NULL')
      .get(companyId, code)
    if (exists) throw new EabError(EC.VALIDATION, `角色标识已存在：${code}`)

    const dataScope = String(req.body?.dataScope ?? 'dept')
    if (!DATA_SCOPES.has(dataScope)) throw new EabError(EC.VALIDATION, '数据范围只能是 self / dept / company / global')
    const scopes = [...new Set((req.body?.scopes ?? []).map((item) => String(item).trim()).filter(Boolean))]
    const unknown = scopes.filter((scope) => !isKnownScope(scope))
    if (unknown.length > 0) throw new EabError(EC.VALIDATION, `存在未知权限点：${unknown.join('、')}`)

    const id = randomUUID()
    const now = Date.now()
    deps.db
      .prepare(
        'INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
      )
      .run(id, companyId, code, name, dataScope, now)
    const insert = deps.db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)')
    for (const scope of scopes) insert.run(id, scope)
    return ok({ id, code, name, dataScope, scopes, builtin: false })
  })

  app.post<{ Params: { code: string }; Body: { userIds?: string[] } }>(
    '/api/console/roles/:code/members',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const code = String(req.params.code)
      const role = deps.db
        .prepare(
          `SELECT r.id, r.code, r.name, r.builtin,
                  (SELECT COUNT(*) FROM user_roles ur WHERE ur.role_id = r.id) AS members
             FROM roles r
            WHERE r.company_id = ? AND r.code = ? AND r.deleted_at IS NULL`,
        )
        .get(companyId, code) as
        | { id: string; code: string; name: string; builtin: number; members: number }
        | undefined
      if (!role) throw new EabError(EC.NOT_FOUND, `角色不存在：${code}`)

      const rawUserIds = req.body?.userIds
      if (!Array.isArray(rawUserIds)) throw new EabError(EC.VALIDATION, 'userIds 必须是数组')
      const userIds = [...new Set(rawUserIds.map((item) => String(item).trim()).filter(Boolean))]

      const users = deps.db
        .prepare('SELECT id, name FROM users WHERE company_id = ? AND deleted_at IS NULL')
        .all(companyId) as unknown as Array<{ id: string; name: string }>
      const userName = new Map(users.map((row) => [row.id, row.name]))
      const unknown = userIds.filter((id) => !userName.has(id))
      if (unknown.length > 0) {
        throw new EabError(EC.VALIDATION, `成员不存在或不属于当前公司：${unknown.join('、')}`)
      }

      const currentRows = deps.db
        .prepare('SELECT user_id FROM user_roles WHERE role_id = ?')
        .all(role.id) as unknown as Array<{ user_id: string }>
      const current = currentRows.map((row) => String(row.user_id))
      const wanted = new Set(userIds)
      const currentSet = new Set(current)
      const toAdd = userIds.filter((id) => !currentSet.has(id))
      const toRemove = current.filter((id) => !wanted.has(id))

      // 不允许通过角色页把某个成员的角色清空：成员必须至少保留一个角色
      if (toRemove.length > 0) {
        const roleCount = deps.db.prepare(
          'SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ?',
        )
        for (const userId of toRemove) {
          // 已删除/不在当前公司的历史授权可以直接清掉，不参与「至少保留一个角色」判断
          if (!userName.has(userId)) continue
          const row = roleCount.get(userId) as { n: number } | undefined
          if (Number(row?.n ?? 0) <= 1) {
            throw new EabError(
              EC.VALIDATION,
              `成员「${userName.get(userId) ?? userId}」至少要保留一个角色；请先在成员管理中调整`,
            )
          }
        }
      }

      if (toRemove.length > 0) {
        const remove = deps.db.prepare('DELETE FROM user_roles WHERE role_id = ? AND user_id = ?')
        for (const userId of toRemove) remove.run(role.id, userId)
      }
      if (toAdd.length > 0) {
        const insert = deps.db.prepare(
          'INSERT OR IGNORE INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)',
        )
        const now = Date.now()
        for (const userId of toAdd) insert.run(userId, role.id, 'console-operator', now)
      }

      appendAudit(deps.db, {
        companyId,
        actorUserId: 'console-operator',
        action: 'perm.role.members.sync',
        resourceType: 'role',
        resourceId: role.code,
        result: 'success',
        detail: { added: toAdd.length, removed: toRemove.length, members: userIds.length },
        ip: req.ip ?? null,
        channel: 'console',
      })

      return ok({
        code: role.code,
        members: userIds.length,
        added: toAdd.length,
        removed: toRemove.length,
      })
    },
  )

  app.delete<{ Params: { code: string } }>('/api/console/roles/:code', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const code = String(req.params.code)
    const role = deps.db
      .prepare(
        `SELECT r.id, r.code, r.name, r.builtin,
                (SELECT COUNT(*) FROM user_roles ur WHERE ur.role_id = r.id) AS members
           FROM roles r
          WHERE r.company_id = ? AND r.code = ? AND r.deleted_at IS NULL`,
      )
      .get(companyId, code) as
      | { id: string; code: string; name: string; builtin: number; members: number }
      | undefined
    if (!role) throw new EabError(EC.NOT_FOUND, `角色不存在：${code}`)
    if (Number(role.builtin) === 1) throw new EabError(EC.VALIDATION, '内置角色不能删除')

    // 删除自定义角色时，连带解除所有成员绑定，避免留下指向已删除角色的授权行
    deps.db.prepare('DELETE FROM user_roles WHERE role_id = ?').run(role.id)
    deps.db.prepare('DELETE FROM role_scopes WHERE role_id = ?').run(role.id)
    deps.db
      .prepare('DELETE FROM console_role_page_permissions WHERE company_id = ? AND role_id = ?')
      .run(companyId, role.id)
    deps.db
      .prepare('DELETE FROM tool_role_bindings WHERE company_id = ? AND role_code = ?')
      .run(companyId, role.code)
    deps.db
      .prepare('DELETE FROM workspace_quota_policies WHERE company_id = ? AND scope_type = ? AND scope_id = ?')
      .run(companyId, 'role', role.code)
    deps.db.prepare('UPDATE roles SET deleted_at = ? WHERE id = ?').run(Date.now(), role.id)
    appendAudit(deps.db, {
      companyId,
      actorUserId: 'console-operator',
      action: 'perm.role.delete',
      resourceType: 'role',
      resourceId: role.code,
      result: 'success',
      detail: { name: role.name, unboundMembers: Number(role.members) },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ code, deleted: true, unboundMembers: Number(role.members) })
  })

  /* ---------------- 个人工作区存储配额 ---------------- */

  function workspaceQuotaTarget(
    companyId: string,
    scopeType: string,
    scopeId: string,
  ): { scopeType: 'default' | 'role' | 'user'; scopeId: string } {
    if (scopeType === 'default') return { scopeType: 'default', scopeId: 'default' }
    if (scopeType === 'role') {
      const role = deps.db
        .prepare('SELECT id FROM roles WHERE company_id = ? AND code = ? AND deleted_at IS NULL')
        .get(companyId, scopeId)
      if (!role) throw new EabError(EC.NOT_FOUND, `角色不存在：${scopeId}`)
      return { scopeType: 'role', scopeId }
    }
    if (scopeType === 'user') {
      const user = deps.db
        .prepare('SELECT id FROM users WHERE company_id = ? AND id = ? AND deleted_at IS NULL')
        .get(companyId, scopeId)
      if (!user) throw new EabError(EC.NOT_FOUND, '成员不存在或不属于当前公司')
      return { scopeType: 'user', scopeId }
    }
    throw new EabError(EC.VALIDATION, 'scopeType 只能是 default / role / user')
  }

  function quotaBytesOf(value: unknown, field: string): number {
    const bytes = Number(value)
    if (!Number.isFinite(bytes) || bytes <= 0) {
      throw new EabError(EC.VALIDATION, `${field}必须是正整数（字节）`)
    }
    if (bytes > 1024 * 1024 * 1024 * 1024) {
      throw new EabError(EC.VALIDATION, `${field}不能超过 1 TB`)
    }
    return Math.floor(bytes)
  }

  app.get<{ Querystring: { userId?: string } }>('/api/console/workspace-quotas', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const defaults = defaultWorkspaceQuota(deps.db, companyId)
    const userId = String(req.query?.userId ?? '').trim()

    if (userId) {
      const user = deps.db
        .prepare('SELECT id, name FROM users WHERE company_id = ? AND id = ? AND deleted_at IS NULL')
        .get(companyId, userId) as { id: string; name: string } | undefined
      if (!user) throw new EabError(EC.NOT_FOUND, '成员不存在或不属于当前公司')
      return ok({
        defaults,
        userId: user.id,
        userName: user.name,
        policy: readWorkspaceQuotaPolicy(deps.db, companyId, 'user', user.id),
        effective: resolveUserWorkspaceQuota(deps.db, companyId, user.id),
      })
    }

    const rows = deps.db
      .prepare(
        `SELECT scope_type, scope_id, limit_bytes, file_limit_bytes
           FROM workspace_quota_policies
          WHERE company_id = ? AND scope_type IN ('role', 'user')
          ORDER BY scope_type, scope_id`,
      )
      .all(companyId) as unknown as Array<{
      scope_type: 'role' | 'user'
      scope_id: string
      limit_bytes: number
      file_limit_bytes: number
    }>
    return ok({
      defaults,
      roles: rows
        .filter((row) => row.scope_type === 'role')
        .map((row) => ({
          roleCode: row.scope_id,
          limitBytes: Number(row.limit_bytes),
          fileLimitBytes: Number(row.file_limit_bytes),
        })),
      users: rows
        .filter((row) => row.scope_type === 'user')
        .map((row) => ({
          userId: row.scope_id,
          limitBytes: Number(row.limit_bytes),
          fileLimitBytes: Number(row.file_limit_bytes),
        })),
    })
  })

  app.get<{ Querystring: { sampleLimit?: string } }>(
    '/api/console/workspace-storage/reconcile',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const report = await reconcileWorkspaceStorage({
        db: deps.db,
        pool: workspaceStoragePoolFor(deps),
        root: workspaceRootOf(deps),
        companyId,
        companyLimitBytes: deps.config.workspaceCompanyQuotaBytes ?? DEFAULT_COMPANY_QUOTA,
        sampleLimit: Number(req.query?.sampleLimit) || 20,
      })
      return ok(report)
    },
  )

  app.post<{ Body: { repair?: boolean; sampleLimit?: number } }>(
    '/api/console/workspace-storage/reconcile',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const report = await reconcileWorkspaceStorage({
        db: deps.db,
        pool: workspaceStoragePoolFor(deps),
        root: workspaceRootOf(deps),
        companyId,
        companyLimitBytes: deps.config.workspaceCompanyQuotaBytes ?? DEFAULT_COMPANY_QUOTA,
        sampleLimit: Number(req.body?.sampleLimit) || 20,
      })
      const repair = req.body?.repair === true ? repairWorkspaceQuotaLedger(deps.db, report) : null
      if (repair) {
        appendAudit(deps.db, {
          companyId,
          actorUserId: 'console-operator',
          action: 'workspace.storage.reconcile.repair',
          resourceType: 'workspace_storage',
          resourceId: companyId,
          result: 'success',
          detail: {
            updated: repair.updated.length,
            skipped: repair.skipped,
            missingObjects: report.missingObjects,
            orphanObjects: report.orphanObjects,
          },
        })
      }
      return ok({ ...report, repair })
    },
  )

  app.get<{
    Querystring: {
      source?: string
      instance?: string
      trace?: string
      level?: string
      since?: string
      limit?: string
    }
  }>('/api/console/logs', async (req) => {
    requireConsole(req, deps)
    const source = String(req.query?.source ?? 'auto')
    if (!['auto', 'local', 'loki'].includes(source)) {
      throw new EabError(EC.VALIDATION, `未知日志来源：${source}`)
    }
    const since = req.query?.since ? Date.parse(req.query.since) : undefined
    if (req.query?.since && !Number.isFinite(since)) {
      throw new EabError(EC.VALIDATION, 'since 必须是 ISO 时间')
    }
    const limit = Number(req.query?.limit ?? 100)
    if (!Number.isFinite(limit) || limit < 1) {
      throw new EabError(EC.VALIDATION, 'limit 必须是正整数')
    }
    const filters = {
      instance: req.query?.instance?.trim() || undefined,
      trace: req.query?.trace?.trim() || undefined,
      level: req.query?.level?.trim() || undefined,
      since,
      limit: Math.min(Math.floor(limit), 500),
    }
    const lokiUrl = deps.config.logLokiUrl?.trim()
    if (source === 'loki' && !lokiUrl) {
      throw new EabError(EC.VALIDATION, '未配置 EAB_LOG_LOKI_URL')
    }
    if (source === 'loki' || (source === 'auto' && lokiUrl)) {
      try {
        return ok(await queryLokiLogs(lokiUrl!, filters))
      } catch (error) {
        if (source === 'loki') throw error
        // auto 模式下 Loki 不可用时回退本地，避免控制台因采集器故障完全看不到日志。
      }
    }
    return ok(queryLocalLogs({ dir: resolveLogDir(deps.config), ...filters }))
  })

  app.put<{
    Body: {
      scopeType?: string
      scopeId?: string
      limitBytes?: number | null
      fileLimitBytes?: number | null
    }
  }>('/api/console/workspace-quotas', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const target = workspaceQuotaTarget(
      companyId,
      String(req.body?.scopeType ?? ''),
      String(req.body?.scopeId ?? ''),
    )
    const limitBytes = req.body?.limitBytes
    const fileLimitBytes = req.body?.fileLimitBytes

    // 两个值都为空 = 清除该 scope 的单独配置，回落到上一级
    if (limitBytes == null && fileLimitBytes == null) {
      deps.db
        .prepare('DELETE FROM workspace_quota_policies WHERE company_id = ? AND scope_type = ? AND scope_id = ?')
        .run(companyId, target.scopeType, target.scopeId)
      appendAudit(deps.db, {
        companyId,
        actorUserId: 'console-operator',
        action: 'workspace.quota.clear',
        resourceType: 'workspace_quota',
        resourceId: `${target.scopeType}:${target.scopeId}`,
        result: 'success',
        ip: req.ip ?? null,
        channel: 'console',
      })
      return ok({ cleared: true, scopeType: target.scopeType, scopeId: target.scopeId })
    }
    if (limitBytes == null || fileLimitBytes == null) {
      throw new EabError(EC.VALIDATION, '容量和单文件上限要一起填，留空表示跟随上一级')
    }
    const nextLimit = quotaBytesOf(limitBytes, '个人容量')
    const nextFile = quotaBytesOf(fileLimitBytes, '单文件上限')
    if (nextFile > nextLimit) throw new EabError(EC.VALIDATION, '单文件上限不能大于个人容量')

    deps.db
      .prepare(
        `INSERT INTO workspace_quota_policies
           (company_id, scope_type, scope_id, limit_bytes, file_limit_bytes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (company_id, scope_type, scope_id) DO UPDATE SET
           limit_bytes = excluded.limit_bytes,
           file_limit_bytes = excluded.file_limit_bytes,
           updated_at = excluded.updated_at`,
      )
      .run(companyId, target.scopeType, target.scopeId, nextLimit, nextFile, Date.now())
    appendAudit(deps.db, {
      companyId,
      actorUserId: 'console-operator',
      action: 'workspace.quota.set',
      resourceType: 'workspace_quota',
      resourceId: `${target.scopeType}:${target.scopeId}`,
      result: 'success',
      detail: { limitBytes: nextLimit, fileLimitBytes: nextFile },
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({
      scopeType: target.scopeType,
      scopeId: target.scopeId,
      policy: { limitBytes: nextLimit, fileLimitBytes: nextFile },
    })
  })

  app.delete<{ Params: { scopeType: string; scopeId: string } }>(
    '/api/console/workspace-quotas/:scopeType/:scopeId',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const target = workspaceQuotaTarget(
        companyId,
        String(req.params.scopeType),
        decodeURIComponent(String(req.params.scopeId)),
      )
      deps.db
        .prepare('DELETE FROM workspace_quota_policies WHERE company_id = ? AND scope_type = ? AND scope_id = ?')
        .run(companyId, target.scopeType, target.scopeId)
      appendAudit(deps.db, {
        companyId,
        actorUserId: 'console-operator',
        action: 'workspace.quota.clear',
        resourceType: 'workspace_quota',
        resourceId: `${target.scopeType}:${target.scopeId}`,
        result: 'success',
        ip: req.ip ?? null,
        channel: 'console',
      })
      return ok({ cleared: true })
    },
  )

  app.get('/api/console/scopes', async (req) => {
    requireConsole(req, deps)
    return ok({
      scopes: ALL_SCOPES,
      labels: Object.fromEntries(ALL_SCOPES.map((scope) => [scope, SCOPE_REGISTRY[scope].label])),
      groups: Object.fromEntries(ALL_SCOPES.map((scope) => [scope, SCOPE_REGISTRY[scope].group])),
      dangerous: ALL_SCOPES.filter((scope) => SCOPE_REGISTRY[scope].dangerous === true),
    })
  })

  app.post<{ Params: { userId: string }; Body: { roles?: string[] } }>(
    '/api/console/members/:userId/roles',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const userId = String(req.params.userId)
      const user = deps.db
        .prepare('SELECT id, name FROM users WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
        .get(userId, companyId) as { id: string; name: string } | undefined
      if (!user) throw new EabError(EC.NOT_FOUND, '成员不存在或不属于当前公司')

      const codes = req.body?.roles
      if (!Array.isArray(codes)) throw new EabError(EC.VALIDATION, 'roles 必须是数组')
      const wanted = [...new Set(codes.map((item) => String(item).trim()).filter(Boolean))]
      const roles = deps.db
        .prepare('SELECT id, code FROM roles WHERE company_id = ? AND deleted_at IS NULL')
        .all(companyId) as unknown as Array<{ id: string; code: string }>
      const byCode = new Map(roles.map((row) => [row.code, row.id]))
      const unknown = wanted.filter((code) => !byCode.has(code))
      if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知角色：${unknown.join('、')}`)
      if (wanted.length === 0) throw new EabError(EC.VALIDATION, '至少保留一个角色')

      deps.db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(userId)
      const insert = deps.db.prepare(
        'INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)',
      )
      for (const code of wanted) insert.run(userId, byCode.get(code) as string, 'console-operator', Date.now())
      return ok({ userId, name: user.name, roles: wanted })
    },
  )

  /* ---------------- 知识库配置 ---------------- */

  const KB_ACL_MODES = new Set(['all', 'roles', 'depts'])

  function validateKbAcl(
    companyId: string,
    aclMode: string,
    roles: string[],
    deptPaths: string[],
  ): { roles: string[]; deptPaths: string[] } {
    if (!KB_ACL_MODES.has(aclMode)) throw new EabError(EC.VALIDATION, '可见范围只能是 all / roles / depts')
    if (aclMode === 'roles') {
      if (roles.length === 0) throw new EabError(EC.VALIDATION, '选择“按角色”时至少要选一个角色')
      const known = deps.db
        .prepare('SELECT code FROM roles WHERE company_id = ? AND deleted_at IS NULL')
        .all(companyId) as unknown as Array<{ code: string }>
      const unknown = roles.filter((code) => !known.some((row) => row.code === code))
      if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知角色：${unknown.join('、')}`)
    }
    if (aclMode === 'depts') {
      if (deptPaths.length === 0) throw new EabError(EC.VALIDATION, '选择“按部门”时至少要选一个部门')
      const known = deps.db
        .prepare('SELECT path FROM departments WHERE company_id = ? AND deleted_at IS NULL')
        .all(companyId) as unknown as Array<{ path: string }>
      const unknown = deptPaths.filter((path) => !known.some((row) => row.path === path))
      if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知部门路径：${unknown.join('、')}`)
    }
    return {
      roles: aclMode === 'roles' ? [...new Set(roles)] : [],
      deptPaths: aclMode === 'depts' ? [...new Set(deptPaths)] : [],
    }
  }

  const KB_SOURCE_KINDS = new Set(['local', 'dify', 'obsidian', 'generic'])

  function normalizeKbSource(kindRaw: unknown, configRaw: unknown): { kind: string; config: Record<string, unknown> } {
    const kind = String(kindRaw ?? 'local')
    if (!KB_SOURCE_KINDS.has(kind)) throw new EabError(EC.VALIDATION, `不支持的知识库来源：${kind}`)
    const input = configRaw && typeof configRaw === 'object' && !Array.isArray(configRaw)
      ? (configRaw as Record<string, unknown>)
      : {}
    if (kind === 'local') return { kind, config: {} }
    if (kind === 'dify') {
      const baseUrl = String(input.baseUrl ?? '').trim()
      const datasetId = String(input.datasetId ?? '').trim()
      if (!/^https?:\/\//i.test(baseUrl)) throw new EabError(EC.VALIDATION, 'Dify 地址必须是 http(s) URL')
      if (!datasetId) throw new EabError(EC.VALIDATION, 'Dify 知识库 ID（datasetId）不能为空')
      return { kind, config: { baseUrl, datasetId } }
    }
    if (kind === 'obsidian') {
      const vaultPath = String(input.vaultPath ?? '').trim()
      if (!vaultPath) throw new EabError(EC.VALIDATION, 'Obsidian Vault 目录不能为空')
      const classification = String(input.classification ?? 'internal')
      if (!['public', 'internal', 'confidential'].includes(classification)) {
        throw new EabError(EC.VALIDATION, 'Obsidian 密级只能是 public / internal / confidential')
      }
      return { kind, config: { vaultPath, classification } }
    }
    const endpoint = String(input.endpoint ?? '').trim()
    if (!/^https?:\/\//i.test(endpoint)) throw new EabError(EC.VALIDATION, '外部知识库地址必须是 http(s) URL')
    const method = String(input.method ?? 'POST').toUpperCase()
    if (!['GET', 'POST'].includes(method)) throw new EabError(EC.VALIDATION, '通用 HTTP 只支持 GET / POST')
    return {
      kind,
      config: {
        endpoint,
        method,
        queryField: String(input.queryField ?? 'query').trim() || 'query',
        topKField: String(input.topKField ?? 'top_k').trim() || 'top_k',
        resultsPath: String(input.resultsPath ?? 'results').trim() || 'results',
        titleField: String(input.titleField ?? 'title').trim() || 'title',
        textField: String(input.textField ?? 'text').trim() || 'text',
      },
    }
  }

  function chunkKbContent(content: string, maxTokens = 500, overlapTokens = 80): string[] {
    const chunks = splitKbBlocks(
      [{ id: 'manual', text: content, type: 'paragraph', headingPath: [] }],
      { maxTokens, overlapTokens },
    )
    return chunks.map((chunk) => chunk.text)
  }

  function parseJsonIds(raw: string | null | undefined): string[] {
    if (!raw) return []
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean)
    } catch {
      // 兼容旧数据里用逗号分隔的 ID。
    }
    return String(raw)
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean)
  }

  function normalizeIdList(value: unknown): string[] {
    if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean)
    if (typeof value === 'string') return parseJsonIds(value)
    return []
  }

  function testCollection(companyId: string, collectionId: string): {
    id: string
    name: string
    source_kind: string | null
    test_retention_days: number
  } {
    const row = deps.db
      .prepare(
        `SELECT id, name, source_kind, test_retention_days
           FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(collectionId, companyId) as
      | { id: string; name: string; source_kind: string | null; test_retention_days: number | null }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '知识库不存在')
    if (row.source_kind === 'dify' || row.source_kind === 'generic') {
      throw new EabError(EC.VALIDATION, '外部知识库请用“测试连接”，召回测试只对本地知识库生效')
    }
    return {
      id: row.id,
      name: row.name,
      source_kind: row.source_kind ?? 'local',
      test_retention_days: Math.max(1, Math.min(365, Number(row.test_retention_days ?? 30))),
    }
  }

  function gradeTestHits(
    hits: ReadonlyArray<{ docId: string; chunkId: string }>,
    expectDocIds: readonly string[],
    expectChunkIds: readonly string[],
  ): { top1Hit: number; recallAtK: number; mrr: number; matched: number; expected: number } {
    const expectedKeys = new Set<string>([
      ...expectDocIds.map((id) => `doc:${id}`),
      ...expectChunkIds.map((id) => `chunk:${id}`),
    ])
    if (expectedKeys.size === 0) return { top1Hit: 0, recallAtK: 0, mrr: 0, matched: 0, expected: 0 }
    const found = new Set<string>()
    let firstRank = 0
    hits.forEach((hit, index) => {
      const keys = [`doc:${hit.docId}`, `chunk:${hit.chunkId}`]
      let hitExpected = false
      for (const key of keys) {
        if (expectedKeys.has(key)) {
          found.add(key)
          hitExpected = true
        }
      }
      if (hitExpected && firstRank === 0) firstRank = index + 1
    })
    return {
      top1Hit: firstRank === 1 ? 1 : 0,
      recallAtK: found.size / expectedKeys.size,
      mrr: firstRank > 0 ? 1 / firstRank : 0,
      matched: found.size,
      expected: expectedKeys.size,
    }
  }

  async function executeKbTest(
    companyId: string,
    collectionId: string,
    input: {
      query?: string
      mode?: string
      topK?: number
      vectorThreshold?: number
      rerank?: boolean
      caseId?: string
      embeddingModelId?: string
      expectDocIds?: unknown
      expectChunkIds?: unknown
    },
    caseRow?: {
      id: string
      query: string
      expect_doc_ids: string | null
      expect_chunk_ids: string | null
    },
  ): Promise<Record<string, unknown>> {
    const collection = testCollection(companyId, collectionId)
    const query = String(input.query ?? caseRow?.query ?? '').trim()
    if (!query) throw new EabError(EC.VALIDATION, '测试问题不能为空')
    const mode: KbRetrievalMode =
      input.mode === 'keyword' || input.mode === 'vector' ? input.mode : 'hybrid'
    const topK = Math.max(1, Math.min(20, Math.round(Number(input.topK ?? 5))))
    const vectorThreshold = Math.max(0, Math.min(1, Number(input.vectorThreshold ?? 0)))
    const rerank = input.rerank !== false
    const expectDocIds = normalizeIdList(input.expectDocIds ?? parseJsonIds(caseRow?.expect_doc_ids))
    const expectChunkIds = normalizeIdList(input.expectChunkIds ?? parseJsonIds(caseRow?.expect_chunk_ids))

    const result = await retrieveKbCore(deps.db, deps.config.dbPath, companyId, [collectionId], query, {
      mode,
      topK,
      vectorThreshold: Number.isFinite(vectorThreshold) ? vectorThreshold : 0,
      rerank,
      canConfidential: true,
      embeddingModelId: input.embeddingModelId,
    })
    const metrics = gradeTestHits(result.hits, expectDocIds, expectChunkIds)
    const now = Date.now()
    const expiresAt = now + collection.test_retention_days * 24 * 60 * 60 * 1000
    const runId = `kbt_${randomUUID()}`
    const config = {
      mode,
      topK,
      vectorThreshold: Number.isFinite(vectorThreshold) ? vectorThreshold : 0,
      rerank,
      retentionDays: collection.test_retention_days,
      embeddingModelId: input.embeddingModelId ?? null,
    }
    const resultPayload = {
      query,
      expectations: { docIds: expectDocIds, chunkIds: expectChunkIds },
      hits: result.hits.map((hit) => ({ ...hit, text: hit.text.slice(0, 800) })),
      diagnostics: result.diagnostics,
      metrics,
    }
    const modelLabel = `${mode}${result.diagnostics.rerankUsed ? ' + rerank' : ''}${
      result.diagnostics.embeddingModelIds.length > 0
        ? ` · ${result.diagnostics.embeddingModelIds.join(' / ')}`
        : ''
    }`
    deps.db
      .prepare(
        `INSERT INTO kb_test_runs
           (id, company_id, collection_id, case_id, query, config_json, result_json, hit_count,
            top1_hit, recall_at_k, mrr, latency_ms, model_label, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        companyId,
        collectionId,
        caseRow?.id ?? input.caseId ?? null,
        query,
        JSON.stringify(config),
        JSON.stringify(resultPayload),
        result.hits.length,
        metrics.top1Hit,
        metrics.recallAtK,
        metrics.mrr,
        result.diagnostics.elapsedMs,
        modelLabel,
        now,
        expiresAt,
      )
    return {
      runId,
      query,
      collectionId,
      collectionName: collection.name,
      config,
      hits: resultPayload.hits,
      diagnostics: result.diagnostics,
      metrics,
      modelLabel,
      createdAt: now,
      expiresAt,
    }
  }

  app.get('/api/console/kb/collections', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const rows = deps.db
      .prepare(
        `SELECT c.id, c.name, c.description, c.acl_mode, c.acl_roles, c.acl_dept_paths, c.created_at,
                c.source_kind, c.source_config, c.source_secret_ref, c.last_synced_at,
                c.test_retention_days,
                (SELECT COUNT(*) FROM kb_docs d
                   WHERE d.collection_id = c.id AND d.company_id = c.company_id AND d.status != 'deleted') AS doc_count
           FROM kb_collections c
          WHERE c.company_id = ? AND c.deleted_at IS NULL
          ORDER BY c.created_at ASC`,
      )
      .all(companyId) as unknown as Array<{
      id: string
      name: string
      description: string | null
      acl_mode: string
      acl_roles: string | null
      acl_dept_paths: string | null
      created_at: number
      source_kind: string | null
      source_config: string | null
      source_secret_ref: string | null
      last_synced_at: number | null
      test_retention_days: number | null
      doc_count: number
    }>
    return ok({
      companyId,
      collections: rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description ?? '',
        aclMode: row.acl_mode,
        roles: parseList(row.acl_roles),
        deptPaths: parseList(row.acl_dept_paths),
        docCount: Number(row.doc_count ?? 0),
        createdAt: Number(row.created_at),
        sourceKind: row.source_kind ?? 'local',
        sourceLabel: KB_SOURCE_LABEL[(row.source_kind ?? 'local') as keyof typeof KB_SOURCE_LABEL] ?? row.source_kind,
        sourceConfig: row.source_config ? (JSON.parse(row.source_config) as unknown) : {},
        sourceSecretConfigured: secretConfigured(deps.config.dbPath, row.source_secret_ref),
        lastSyncedAt: row.last_synced_at,
        testRetentionDays: Number(row.test_retention_days ?? 30),
      })),
    })
  })

  app.post<{
    Body: {
      name?: string
      description?: string
      aclMode?: string
      roles?: string[]
      deptPaths?: string[]
      sourceKind?: string
      sourceConfig?: Record<string, unknown>
      sourceSecret?: string
    }
  }>('/api/console/kb/collections', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const name = String(req.body?.name ?? '').trim()
    if (!name) throw new EabError(EC.VALIDATION, '知识库名称不能为空')
    if (name.length > 60) throw new EabError(EC.VALIDATION, '知识库名称最多 60 个字')
    const description = String(req.body?.description ?? '').trim()
    const aclMode = String(req.body?.aclMode ?? 'all')
    const roles = Array.isArray(req.body?.roles) ? req.body.roles.map(String) : []
    const deptPaths = Array.isArray(req.body?.deptPaths) ? req.body.deptPaths.map(String) : []
    const acl = validateKbAcl(companyId, aclMode, roles, deptPaths)
    const source = normalizeKbSource(req.body?.sourceKind, req.body?.sourceConfig)
    const sourceSecret = String(req.body?.sourceSecret ?? '').trim()
    const sourceSecretRef = sourceSecret
      ? storeSecret(deps.config.dbPath, null, sourceSecret, `EAB_KB_${source.kind.toUpperCase()}`)
      : null

    const dup = deps.db
      .prepare('SELECT id FROM kb_collections WHERE company_id = ? AND name = ? AND deleted_at IS NULL')
      .get(companyId, name)
    if (dup) throw new EabError(EC.VALIDATION, `同名知识库已存在：${name}`)

    const id = `kb_${randomUUID()}`
    const now = Date.now()
    deps.db
      .prepare(
        `INSERT INTO kb_collections
           (id, company_id, name, description, acl_mode, acl_roles, acl_dept_paths, status, created_by,
            source_kind, source_config, source_secret_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'console-operator', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        companyId,
        name,
        description || null,
        aclMode,
        JSON.stringify(acl.roles),
        JSON.stringify(acl.deptPaths),
        source.kind,
        JSON.stringify(source.config),
        sourceSecretRef,
        now,
        now,
      )
    return ok({
      collection: {
        id,
        name,
        description,
        aclMode,
        roles: acl.roles,
        deptPaths: acl.deptPaths,
        sourceKind: source.kind,
        sourceLabel: KB_SOURCE_LABEL[source.kind as keyof typeof KB_SOURCE_LABEL] ?? source.kind,
        sourceConfig: source.config,
      },
    })
  })

  app.patch<{
    Params: { id: string }
    Body: {
      name?: string
      description?: string
      aclMode?: string
      roles?: string[]
      deptPaths?: string[]
      sourceKind?: string
      sourceConfig?: Record<string, unknown>
      sourceSecret?: string
      testRetentionDays?: number
    }
  }>('/api/console/kb/collections/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT id, name, description, acl_mode, acl_roles, acl_dept_paths,
                source_kind, source_config, source_secret_ref, test_retention_days
           FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(String(req.params.id), companyId) as
      | {
          id: string
          name: string
          description: string | null
          acl_mode: string
          acl_roles: string | null
          acl_dept_paths: string | null
          source_kind: string | null
          source_config: string | null
          source_secret_ref: string | null
          test_retention_days: number | null
        }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '知识库不存在')

    const name = req.body?.name === undefined ? row.name : String(req.body.name).trim()
    if (!name) throw new EabError(EC.VALIDATION, '知识库名称不能为空')
    const description = req.body?.description === undefined ? (row.description ?? '') : String(req.body.description).trim()
    const aclMode = req.body?.aclMode === undefined ? row.acl_mode : String(req.body.aclMode)
    const roles = req.body?.roles === undefined ? parseList(row.acl_roles) : req.body.roles.map(String)
    const deptPaths = req.body?.deptPaths === undefined ? parseList(row.acl_dept_paths) : req.body.deptPaths.map(String)
    const acl = validateKbAcl(companyId, aclMode, roles, deptPaths)
    let existingConfig: Record<string, unknown> = {}
    try {
      const parsed: unknown = row.source_config ? JSON.parse(row.source_config) : {}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existingConfig = parsed as Record<string, unknown>
    } catch {
      existingConfig = {}
    }
    const source = normalizeKbSource(
      req.body?.sourceKind ?? row.source_kind ?? 'local',
      req.body?.sourceConfig ?? existingConfig,
    )
    const sourceSecret = String(req.body?.sourceSecret ?? '').trim()
    const sourceSecretRef = sourceSecret
      ? storeSecret(deps.config.dbPath, row.source_secret_ref, sourceSecret, `EAB_KB_${source.kind.toUpperCase()}`)
      : source.kind === 'local'
        ? null
        : row.source_secret_ref
    const retentionDays =
      req.body?.testRetentionDays === undefined
        ? Number(row.test_retention_days ?? 30)
        : Math.min(365, Math.max(1, Math.round(Number(req.body.testRetentionDays))))
    if (!Number.isFinite(retentionDays)) throw new EabError(EC.VALIDATION, '测试记录保留天数必须是 1–365')

    deps.db
      .prepare(
        `UPDATE kb_collections
            SET name = ?, description = ?, acl_mode = ?, acl_roles = ?, acl_dept_paths = ?,
                source_kind = ?, source_config = ?, source_secret_ref = ?, test_retention_days = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        name,
        description || null,
        aclMode,
        JSON.stringify(acl.roles),
        JSON.stringify(acl.deptPaths),
        source.kind,
        JSON.stringify(source.config),
        sourceSecretRef,
        retentionDays,
        Date.now(),
        row.id,
      )
    return ok({
      collection: {
        id: row.id,
        name,
        description,
        aclMode,
        roles: acl.roles,
        deptPaths: acl.deptPaths,
        sourceKind: source.kind,
        sourceLabel: KB_SOURCE_LABEL[source.kind as keyof typeof KB_SOURCE_LABEL] ?? source.kind,
        sourceConfig: source.config,
        sourceSecretConfigured: secretConfigured(deps.config.dbPath, sourceSecretRef),
        testRetentionDays: retentionDays,
      },
    })
  })

  app.delete<{ Params: { id: string } }>('/api/console/kb/collections/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare('SELECT id FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(String(req.params.id), companyId)
    if (!row) throw new EabError(EC.NOT_FOUND, '知识库不存在')
    const now = Date.now()
    const collectionId = String(req.params.id)
    deps.db.exec('BEGIN')
    try {
      deps.db.prepare('DELETE FROM kb_chunks WHERE collection_id = ? AND company_id = ?').run(collectionId, companyId)
      deps.db
        .prepare(`UPDATE kb_docs SET status = 'deleted', deleted_at = ?, chunk_count = 0, updated_at = ?
                   WHERE collection_id = ? AND company_id = ? AND deleted_at IS NULL`)
        .run(now, now, collectionId, companyId)
      deps.db
        .prepare('UPDATE kb_collections SET deleted_at = ?, updated_at = ? WHERE id = ?')
        .run(now, now, collectionId)
      deps.db.exec('COMMIT')
    } catch (error) {
      deps.db.exec('ROLLBACK')
      throw error
    }
    return ok({ deleted: true })
  })

  app.get<{ Params: { id: string } }>(
    '/api/console/kb/collections/:id/embedding-models',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const collection = testCollection(companyId, String(req.params.id))
      const rows = deps.db
        .prepare(
          `SELECT e.model_id, COUNT(DISTINCT e.chunk_id) AS chunks
             FROM kb_chunk_embeddings e
             JOIN kb_chunks c ON c.id = e.chunk_id
             JOIN kb_docs d ON d.id = c.doc_id
            WHERE c.collection_id = ? AND d.deleted_at IS NULL
            GROUP BY e.model_id
            ORDER BY chunks DESC`,
        )
        .all(collection.id) as unknown as Array<{ model_id: string; chunks: number }>
      return ok({
        collectionId: collection.id,
        models: rows.map((row) => ({
          id: row.model_id,
          name: findModelById(deps.db, companyId, row.model_id)?.name ?? row.model_id,
          chunks: Number(row.chunks),
        })),
      })
    },
  )

  app.post<{
    Params: { id: string }
    Body: {
      query?: string
      mode?: string
      topK?: number
      vectorThreshold?: number
      rerank?: boolean
      embeddingModelIds?: unknown
      expectChunkIds?: unknown
    }
  }>('/api/console/kb/collections/:id/test-compare', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collectionId = String(req.params.id)
    const query = String(req.body?.query ?? '').trim()
    if (!query) throw new EabError(EC.VALIDATION, '对比测试的问题不能为空')
    const requested = normalizeIdList(req.body?.embeddingModelIds)
    const available = deps.db
      .prepare(
        `SELECT e.model_id, COUNT(DISTINCT e.chunk_id) AS chunks
           FROM kb_chunk_embeddings e
           JOIN kb_chunks c ON c.id = e.chunk_id
           JOIN kb_docs d ON d.id = c.doc_id
          WHERE c.collection_id = ? AND d.deleted_at IS NULL
          GROUP BY e.model_id`,
      )
      .all(collectionId) as unknown as Array<{ model_id: string; chunks: number }>
    const modelIds = requested.length > 0 ? requested : available.map((row) => row.model_id)
    if (modelIds.length === 0) throw new EabError(EC.VALIDATION, '该知识库还没有向量模型索引，无法做模型对比')
    if (modelIds.length > 6) throw new EabError(EC.VALIDATION, '一次最多对比 6 个向量模型')
    const results: Array<Record<string, unknown>> = []
    for (const modelId of modelIds) {
      const run = await executeKbTest(companyId, collectionId, {
        query,
        mode: req.body?.mode,
        topK: req.body?.topK,
        vectorThreshold: req.body?.vectorThreshold,
        rerank: req.body?.rerank,
        embeddingModelId: modelId,
        expectChunkIds: req.body?.expectChunkIds,
      })
      results.push({
        modelId,
        modelName: findModelById(deps.db, companyId, modelId)?.name ?? modelId,
        runId: run.runId,
        metrics: run.metrics,
        hitCount: (run.hits as unknown[]).length,
        elapsedMs: (run.diagnostics as { elapsedMs?: number }).elapsedMs ?? 0,
        hits: run.hits,
        diagnostics: run.diagnostics,
      })
    }
    return ok({ collectionId, query, results })
  })

  app.post<{
    Params: { id: string }
    Body: {
      query?: string
      mode?: string
      topK?: number
      vectorThreshold?: number
      rerank?: boolean
      expectDocIds?: unknown
      expectChunkIds?: unknown
    }
  }>('/api/console/kb/collections/:id/test-runs', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    return ok(await executeKbTest(companyId, String(req.params.id), req.body ?? {}))
  })

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/console/kb/collections/:id/test-runs',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const collection = testCollection(companyId, String(req.params.id))
      pruneKbTestRuns(deps.db)
      const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 20)))
      const rows = deps.db
        .prepare(
          `SELECT id, case_id, query, config_json, result_json, hit_count, top1_hit,
                  recall_at_k, mrr, latency_ms, model_label, created_at, expires_at
             FROM kb_test_runs
            WHERE company_id = ? AND collection_id = ?
            ORDER BY created_at DESC
            LIMIT ?`,
        )
        .all(companyId, collection.id, limit) as unknown as Array<{
        id: string
        case_id: string | null
        query: string
        config_json: string | null
        result_json: string | null
        hit_count: number
        top1_hit: number
        recall_at_k: number
        mrr: number
        latency_ms: number
        model_label: string | null
        created_at: number
        expires_at: number | null
      }>
      return ok({
        collectionId: collection.id,
        retentionDays: collection.test_retention_days,
        runs: rows.map((row) => ({
          id: row.id,
          caseId: row.case_id,
          query: row.query,
          config: row.config_json ? JSON.parse(row.config_json) : {},
          result: row.result_json ? JSON.parse(row.result_json) : {},
          hitCount: Number(row.hit_count),
          top1Hit: Number(row.top1_hit),
          recallAtK: Number(row.recall_at_k),
          mrr: Number(row.mrr),
          latencyMs: Number(row.latency_ms),
          modelLabel: row.model_label ?? '',
          createdAt: Number(row.created_at),
          expiresAt: row.expires_at ? Number(row.expires_at) : null,
        })),
      })
    },
  )

  app.delete<{ Params: { id: string } }>('/api/console/kb/collections/:id/test-runs', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collection = testCollection(companyId, String(req.params.id))
    const result = deps.db
      .prepare('DELETE FROM kb_test_runs WHERE company_id = ? AND collection_id = ?')
      .run(companyId, collection.id)
    return ok({ deleted: Number(result.changes ?? 0) })
  })

  app.patch<{
    Params: { id: string }
    Body: { testRetentionDays?: number }
  }>('/api/console/kb/collections/:id/test-settings', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collection = testCollection(companyId, String(req.params.id))
    const days = Math.max(1, Math.min(365, Math.round(Number(req.body?.testRetentionDays ?? 30))))
    if (!Number.isFinite(days)) throw new EabError(EC.VALIDATION, '测试记录保留天数必须是 1–365')
    const now = Date.now()
    deps.db
      .prepare('UPDATE kb_collections SET test_retention_days = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .run(days, now, collection.id, companyId)
    deps.db
      .prepare(
        `UPDATE kb_test_runs
            SET expires_at = created_at + ?
          WHERE company_id = ? AND collection_id = ?`,
      )
      .run(days * 24 * 60 * 60 * 1000, companyId, collection.id)
    pruneKbTestRuns(deps.db, now)
    return ok({ collectionId: collection.id, testRetentionDays: days })
  })

  app.get<{ Params: { id: string } }>('/api/console/kb/collections/:id/test-cases', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collection = testCollection(companyId, String(req.params.id))
    const rows = deps.db
      .prepare(
        `SELECT id, name, query, expect_doc_ids, expect_chunk_ids, tags, enabled, created_at, updated_at
           FROM kb_test_cases
          WHERE company_id = ? AND collection_id = ? AND deleted_at IS NULL
          ORDER BY created_at DESC`,
      )
      .all(companyId, collection.id) as unknown as Array<{
      id: string
      name: string
      query: string
      expect_doc_ids: string | null
      expect_chunk_ids: string | null
      tags: string | null
      enabled: number
      created_at: number
      updated_at: number
    }>
    return ok({
      collectionId: collection.id,
      cases: rows.map((row) => ({
        id: row.id,
        name: row.name,
        query: row.query,
        expectDocIds: parseJsonIds(row.expect_doc_ids),
        expectChunkIds: parseJsonIds(row.expect_chunk_ids),
        tags: parseJsonIds(row.tags),
        enabled: Boolean(row.enabled),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      })),
    })
  })

  app.post<{
    Params: { id: string }
    Body: {
      name?: string
      query?: string
      expectDocIds?: unknown
      expectChunkIds?: unknown
      tags?: unknown
      enabled?: boolean
    }
  }>('/api/console/kb/collections/:id/test-cases', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collection = testCollection(companyId, String(req.params.id))
    const query = String(req.body?.query ?? '').trim()
    if (!query) throw new EabError(EC.VALIDATION, '测试问题不能为空')
    const name = String(req.body?.name ?? '').trim() || query.slice(0, 40)
    const now = Date.now()
    const id = `kbc_${randomUUID()}`
    deps.db
      .prepare(
        `INSERT INTO kb_test_cases
           (id, company_id, collection_id, name, query, expect_doc_ids, expect_chunk_ids, tags, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        companyId,
        collection.id,
        name,
        query,
        JSON.stringify(normalizeIdList(req.body?.expectDocIds)),
        JSON.stringify(normalizeIdList(req.body?.expectChunkIds)),
        JSON.stringify(normalizeIdList(req.body?.tags)),
        req.body?.enabled === false ? 0 : 1,
        now,
        now,
      )
    return ok({ id, name, query, collectionId: collection.id })
  })

  app.patch<{
    Params: { caseId: string }
    Body: {
      name?: string
      query?: string
      expectDocIds?: unknown
      expectChunkIds?: unknown
      tags?: unknown
      enabled?: boolean
    }
  }>('/api/console/kb/test-cases/:caseId', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT id, collection_id, name, query, expect_doc_ids, expect_chunk_ids, tags, enabled
           FROM kb_test_cases WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(String(req.params.caseId), companyId) as
      | {
          id: string
          collection_id: string
          name: string
          query: string
          expect_doc_ids: string | null
          expect_chunk_ids: string | null
          tags: string | null
          enabled: number
        }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '测试用例不存在')
    const name = req.body?.name === undefined ? row.name : String(req.body.name).trim()
    if (!name) throw new EabError(EC.VALIDATION, '用例名称不能为空')
    const query = req.body?.query === undefined ? row.query : String(req.body.query).trim()
    if (!query) throw new EabError(EC.VALIDATION, '测试问题不能为空')
    deps.db
      .prepare(
        `UPDATE kb_test_cases
            SET name = ?, query = ?, expect_doc_ids = ?, expect_chunk_ids = ?, tags = ?, enabled = ?, updated_at = ?
          WHERE id = ? AND company_id = ?`,
      )
      .run(
        name,
        query,
        JSON.stringify(req.body?.expectDocIds === undefined ? parseJsonIds(row.expect_doc_ids) : normalizeIdList(req.body.expectDocIds)),
        JSON.stringify(req.body?.expectChunkIds === undefined ? parseJsonIds(row.expect_chunk_ids) : normalizeIdList(req.body.expectChunkIds)),
        JSON.stringify(req.body?.tags === undefined ? parseJsonIds(row.tags) : normalizeIdList(req.body.tags)),
        req.body?.enabled === undefined ? row.enabled : req.body.enabled ? 1 : 0,
        Date.now(),
        row.id,
        companyId,
      )
    return ok({ id: row.id, name, query, collectionId: row.collection_id })
  })

  app.delete<{ Params: { caseId: string } }>('/api/console/kb/test-cases/:caseId', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare('SELECT id FROM kb_test_cases WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(String(req.params.caseId), companyId)
    if (!row) throw new EabError(EC.NOT_FOUND, '测试用例不存在')
    deps.db
      .prepare('UPDATE kb_test_cases SET deleted_at = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .run(Date.now(), Date.now(), String(req.params.caseId), companyId)
    return ok({ id: String(req.params.caseId) })
  })

  app.post<{
    Params: { caseId: string }
    Body: {
      mode?: string
      topK?: number
      vectorThreshold?: number
      rerank?: boolean
    }
  }>('/api/console/kb/test-cases/:caseId/run', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT id, collection_id, query, expect_doc_ids, expect_chunk_ids
           FROM kb_test_cases WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(String(req.params.caseId), companyId) as
      | {
          id: string
          collection_id: string
          query: string
          expect_doc_ids: string | null
          expect_chunk_ids: string | null
        }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '测试用例不存在')
    return ok(
      await executeKbTest(companyId, row.collection_id, req.body ?? {}, {
        id: row.id,
        query: row.query,
        expect_doc_ids: row.expect_doc_ids,
        expect_chunk_ids: row.expect_chunk_ids,
      }),
    )
  })

  app.get<{
    Params: { id: string }
    Querystring: { page?: string; pageSize?: string }
  }>('/api/console/kb/collections/:id/docs', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collectionId = String(req.params.id)
    const page = Math.max(1, Math.floor(Number(req.query.page ?? 1) || 1))
    const pageSize = Math.min(50, Math.max(1, Math.floor(Number(req.query.pageSize ?? 10) || 10)))
    const collection = deps.db
      .prepare(
        `SELECT id, name, acl_mode, source_kind, source_config, source_secret_ref
           FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(collectionId, companyId) as
      | {
          id: string
          name: string
          acl_mode: string
          source_kind: string | null
          source_config: string | null
          source_secret_ref: string | null
        }
      | undefined
    if (!collection) throw new EabError(EC.NOT_FOUND, '知识库不存在')

    const sourceKind = collection.source_kind ?? 'local'
    const external = sourceKind === 'dify' || sourceKind === 'generic'
    if (external) {
      const remoteDocs = await listExternalDocs(deps.config.dbPath, {
        id: collection.id,
        name: collection.name,
        source_kind: sourceKind,
        source_config: collection.source_config,
        source_secret_ref: collection.source_secret_ref,
      })
      const total = remoteDocs.length
      const totalPages = Math.max(1, Math.ceil(total / pageSize))
      const currentPage = Math.min(page, totalPages)
      const offset = (currentPage - 1) * pageSize
      const pageDocs = remoteDocs.slice(offset, offset + pageSize)
      return ok({
        collection: {
          id: collection.id,
          name: collection.name,
          aclMode: collection.acl_mode,
          sourceKind,
          sourceLabel: KB_SOURCE_LABEL[sourceKind as keyof typeof KB_SOURCE_LABEL] ?? sourceKind,
        },
        external: true,
        totalChunks: remoteDocs.reduce((sum, doc) => sum + Number(doc.chunkCount || 0), 0),
        pagination: { page: currentPage, pageSize, total, totalPages },
        docs: pageDocs.map((doc) => ({
          id: doc.id,
          title: doc.title,
          classification: 'internal',
          chunkCount: doc.chunkCount,
          status: doc.status,
          visible: true,
          sourceUri: doc.sourceUri,
        })),
      })
    }

    const docsCount = deps.db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(chunk_count), 0) AS total_chunks
           FROM kb_docs
          WHERE collection_id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(collectionId, companyId) as unknown as { total: number; total_chunks: number }
    const total = Number(docsCount?.total ?? 0)
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    const currentPage = Math.min(page, totalPages)
    const offset = (currentPage - 1) * pageSize

    const docs = deps.db
      .prepare(
        `SELECT id, title, classification, chunk_count, status, index_error, indexed_at, index_model_id,
                source_type, pipeline_stage, pipeline_error, page_count, clean_mode, original_path
           FROM kb_docs
          WHERE collection_id = ? AND company_id = ? AND deleted_at IS NULL
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(collectionId, companyId, pageSize, offset) as unknown as Array<{
      id: string
      title: string
      classification: string
      chunk_count: number
      status: string
      index_error: string | null
      indexed_at: number | null
      index_model_id: string | null
      source_type: string
      pipeline_stage: string
      pipeline_error: string | null
      page_count: number
      clean_mode: string | null
      original_path: string | null
    }>
    const vectorStats = collectionVectorStats(deps.db, companyId, collectionId)
    return ok({
      collection: {
        id: collection.id,
        name: collection.name,
        aclMode: collection.acl_mode,
        sourceKind,
        sourceLabel: KB_SOURCE_LABEL[sourceKind as keyof typeof KB_SOURCE_LABEL] ?? sourceKind,
      },
      external: false,
      totalChunks: Number(docsCount?.total_chunks ?? 0),
      pagination: { page: currentPage, pageSize, total, totalPages },
      vector: vectorStats,
      docs: docs.map((doc) => ({
        id: doc.id,
        title: doc.title,
        classification: doc.classification,
        chunkCount: Number(doc.chunk_count),
        status: doc.status,
        indexError: doc.index_error,
        indexedAt: doc.indexed_at ? new Date(Number(doc.indexed_at)).toISOString() : null,
        indexModelId: doc.index_model_id,
        sourceType: doc.source_type,
        pipelineStage: doc.pipeline_stage,
        pipelineError: doc.pipeline_error,
        pageCount: Number(doc.page_count),
        cleanMode: doc.clean_mode,
        originalPath: doc.original_path,
        visible: doc.classification !== 'confidential',
      })),
    })
  })

  app.post<{
    Params: { id: string }
    Body: { docId?: string }
  }>('/api/console/kb/collections/:id/reindex', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collectionId = String(req.params.id)
    const collection = deps.db
      .prepare('SELECT id, name, source_kind FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(collectionId, companyId) as { id: string; name: string; source_kind: string | null } | undefined
    if (!collection) throw new EabError(EC.NOT_FOUND, '知识库不存在')
    if (collection.source_kind === 'dify' || collection.source_kind === 'generic') {
      throw new EabError(EC.VALIDATION, '外部知识库的向量化由上游负责，EAB 不重建在线文档索引')
    }
    const docId = req.body?.docId ? String(req.body.docId) : undefined
    if (docId) {
      const doc = deps.db
        .prepare('SELECT id FROM kb_docs WHERE id = ? AND collection_id = ? AND company_id = ? AND deleted_at IS NULL')
        .get(docId, collectionId, companyId)
      if (!doc) throw new EabError(EC.NOT_FOUND, '文档不存在')
    }
    const job = startKbIndexJob(deps.db, deps.config.dbPath, companyId, collectionId, docId ? { docId } : {})
    return ok({
      jobId: job.jobId,
      modelId: job.modelId,
      collectionId,
      docId: docId ?? null,
      message: '索引任务已开始，完成后可在索引状态里查看',
    })
  })

  app.get<{ Params: { id: string } }>('/api/console/kb/collections/:id/index-status', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collectionId = String(req.params.id)
    const job = latestKbIndexJob(deps.db, companyId, collectionId)
    const vector = collectionVectorStats(deps.db, companyId, collectionId)
    return ok({
      collectionId,
      job: job
        ? {
            id: job.id,
            status: job.status,
            total: Number(job.total),
            done: Number(job.done),
            failed: Number(job.failed),
            error: job.error,
            modelId: job.model_id,
          }
        : null,
      vector,
    })
  })

  app.post<{
    Params: { id: string }
    Body: { title?: string; content?: string; classification?: string }
  }>('/api/console/kb/collections/:id/docs', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collectionId = String(req.params.id)
    const collection = deps.db
      .prepare(
        `SELECT id, name, source_kind, chunk_size, chunk_overlap
           FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(collectionId, companyId) as
      | { id: string; name: string; source_kind: string | null; chunk_size: number; chunk_overlap: number }
      | undefined
    if (!collection) throw new EabError(EC.NOT_FOUND, '知识库不存在')
    if (collection.source_kind === 'dify' || collection.source_kind === 'generic') {
      throw new EabError(EC.VALIDATION, '外部知识库的文档由上游管理，不能在 EAB 里新增')
    }

    const title = String(req.body?.title ?? '').trim()
    const content = String(req.body?.content ?? '').trim()
    if (!title) throw new EabError(EC.VALIDATION, '文档标题不能为空')
    if (!content) throw new EabError(EC.VALIDATION, '文档正文不能为空')
    const classification = String(req.body?.classification ?? 'internal')
    if (!['public', 'internal', 'confidential'].includes(classification)) {
      throw new EabError(EC.VALIDATION, '密级只能是 public / internal / confidential')
    }

    const docId = `doc_${randomUUID()}`
    const now = Date.now()
    const chunks = chunkKbContent(content, Number(collection.chunk_size) || 500, Number(collection.chunk_overlap) || 80)

    deps.db
      .prepare(
        `INSERT INTO kb_docs
           (id, company_id, collection_id, title, source_type, mime, size_bytes, classification, status,
            chunk_count, content, raw_text, clean_text, pipeline_stage, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'manual', 'text/plain', ?, ?, 'indexed', ?, ?, ?, ?, 'indexed', ?, ?)`,
      )
      .run(
        docId,
        companyId,
        collectionId,
        title,
        Buffer.byteLength(content, 'utf8'),
        classification,
        chunks.length,
        content,
        content,
        content,
        now,
        now,
      )
    const insertChunk = deps.db.prepare(
      `INSERT INTO kb_chunks (id, company_id, doc_id, collection_id, ordinal, text, token_count, classification, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    chunks.forEach((text, ordinal) => {
      insertChunk.run(`chunk_${randomUUID()}`, companyId, docId, collectionId, ordinal, text, Math.ceil(text.length / 2), classification, now)
    })

    // 文本先可用：向量化是增强，不是上传前置条件。配了向量模型就后台补索引，没配就保持关键词可检索。
    try {
      startKbIndexJob(deps.db, deps.config.dbPath, companyId, collectionId, { docId })
    } catch (err) {
      if (err instanceof EabError) {
        deps.db
          .prepare('UPDATE kb_docs SET index_error = ? WHERE id = ?')
          .run(err.message.slice(0, 500), docId)
      }
    }

    return ok({ doc: { id: docId, title, classification, chunks: chunks.length, collectionId } })
  })

  app.post<{ Params: { id: string } }>('/api/console/kb/collections/:id/docs/upload', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const collectionId = String(req.params.id)
    const collection = deps.db
      .prepare('SELECT id, name, source_kind FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(collectionId, companyId) as { id: string; name: string; source_kind: string | null } | undefined
    if (!collection) throw new EabError(EC.NOT_FOUND, '知识库不存在')
    if (collection.source_kind === 'dify' || collection.source_kind === 'generic') {
      throw new EabError(EC.VALIDATION, '外部知识库的文档由上游管理，不能在 EAB 里上传')
    }
    if (!req.isMultipart()) throw new EabError(EC.VALIDATION, '上传请求必须是 multipart/form-data')

    const fields: Record<string, string> = {}
    const files: Array<{ filename: string; mime: string; buffer: Buffer }> = []
    let totalBytes = 0
    try {
      const parts = req.parts({
        limits: {
          fileSize: 50 * 1024 * 1024,
          files: 20,
          fields: 20,
        },
      })
      for await (const part of parts) {
        if (part.type === 'file') {
          const buffer = await part.toBuffer()
          totalBytes += buffer.byteLength
          if (totalBytes > 200 * 1024 * 1024) {
            throw new EabError(EC.VALIDATION, '单次上传总大小不能超过 200MB')
          }
          files.push({ filename: part.filename ?? '未命名文档', mime: part.mimetype ?? 'application/octet-stream', buffer })
        } else {
          fields[part.fieldname] = String(part.value ?? '')
        }
      }
    } catch (error) {
      if (error instanceof EabError) throw error
      throw new EabError(EC.VALIDATION, `读取上传文件失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (files.length === 0) throw new EabError(EC.VALIDATION, '没有收到文件')

    const cleanMode = String(fields.cleanMode ?? '').trim()
    if (cleanMode && !['rules', 'model', 'auto'].includes(cleanMode)) {
      throw new EabError(EC.VALIDATION, '清洗方式只能是 rules / model / auto')
    }
    const classification = String(fields.classification ?? 'internal').trim()
    if (!['public', 'internal', 'confidential'].includes(classification)) {
      throw new EabError(EC.VALIDATION, '密级只能是 public / internal / confidential')
    }

    const results: Array<{ filename: string; ok: boolean; docId?: string; title?: string; duplicate?: boolean; error?: string }> = []
    for (const file of files) {
      try {
        const result = createKbUploadDocument(
          deps.db,
          { dbPath: deps.config.dbPath, dataDir: deps.config.dataDir },
          companyId,
          collectionId,
          file,
          {
            classification,
            cleanMode: (cleanMode || undefined) as 'rules' | 'model' | 'auto' | undefined,
            autoStart: true,
          },
        )
        results.push({ filename: file.filename, ok: true, ...result })
      } catch (error) {
        results.push({
          filename: file.filename,
          ok: false,
          error: error instanceof EabError ? error.message : error instanceof Error ? error.message : String(error),
        })
      }
    }
    kickKbPipelineWorker(deps.db, { dbPath: deps.config.dbPath, dataDir: deps.config.dataDir })
    return ok({
      collectionId,
      accepted: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      files: results,
    })
  })

  app.post('/api/console/kb/docs/pipeline/batch', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const body = (req.body ?? {}) as { docIds?: unknown }
    const docIds = Array.isArray(body.docIds) ? body.docIds.map((item) => String(item)).filter(Boolean) : []
    if (docIds.length === 0) throw new EabError(EC.VALIDATION, '至少传入一个文档 ID')
    if (docIds.length > 50) throw new EabError(EC.VALIDATION, '单次最多查询 50 篇文档状态')
    const unique = [...new Set(docIds)]
    const items = unique.map((docId) => {
      try {
        return { ok: true, status: readKbPipelineStatus(deps.db, companyId, docId) }
      } catch (error) {
        return {
          ok: false,
          docId,
          error: error instanceof EabError ? error.message : error instanceof Error ? error.message : String(error),
        }
      }
    })
    return ok({ items })
  })

  app.put<{ Params: { docId: string } }>(
    '/api/console/kb/docs/:docId/pipeline/content',
    { bodyLimit: 8 * 1024 * 1024 },
    async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const docId = String(req.params.docId)
    const doc = deps.db
      .prepare('SELECT source_type FROM kb_docs WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(docId, companyId) as { source_type: string } | undefined
    if (!doc) throw new EabError(EC.NOT_FOUND, '文档不存在')
    if (doc.source_type !== 'upload') throw new EabError(EC.VALIDATION, '只有上传文档支持流水线内容修正')
    const active = deps.db
      .prepare(
        `SELECT id FROM kb_ingest_jobs
          WHERE company_id = ? AND doc_id = ? AND status IN ('pending', 'running')
          LIMIT 1`,
      )
      .get(companyId, docId) as { id: string } | undefined
    if (active) throw new EabError(EC.CONFLICT, '文档正在处理中，请等待当前任务结束后再修改', { details: { jobId: active.id } })
    const body = (req.body ?? {}) as { stage?: unknown; text?: unknown }
    const stage = String(body.stage ?? '')
    if (stage !== 'parse' && stage !== 'clean') throw new EabError(EC.VALIDATION, '只能修正 parse / clean 阶段文本')
    const result = saveManualPipelineText(
      deps.db,
      { dbPath: deps.config.dbPath, dataDir: deps.config.dataDir },
      companyId,
      docId,
      stage,
      String(body.text ?? ''),
    )
    return ok(result)
    },
  )

  app.put<{ Params: { docId: string; ordinal: string } }>(
    '/api/console/kb/docs/:docId/chunks/:ordinal',
    { bodyLimit: 8 * 1024 * 1024 },
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const docId = String(req.params.docId)
      const doc = deps.db
        .prepare('SELECT source_type FROM kb_docs WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
        .get(docId, companyId) as { source_type: string } | undefined
      if (!doc) throw new EabError(EC.NOT_FOUND, '文档不存在')
      if (doc.source_type !== 'upload') throw new EabError(EC.VALIDATION, '只有上传文档支持修正切片')
      const active = deps.db
        .prepare(
          `SELECT id FROM kb_ingest_jobs
            WHERE company_id = ? AND doc_id = ? AND status IN ('pending', 'running')
            LIMIT 1`,
        )
        .get(companyId, docId) as { id: string } | undefined
      if (active) throw new EabError(EC.CONFLICT, '文档正在处理中，请等待当前任务结束后再修改', { details: { jobId: active.id } })
      const ordinal = Number(req.params.ordinal)
      const body = (req.body ?? {}) as { text?: unknown }
      const result = updateManualKbChunk(deps.db, companyId, docId, ordinal, String(body.text ?? ''))
      return ok(result)
    },
  )

  app.post<{ Params: { docId: string } }>('/api/console/kb/docs/:docId/pipeline/retry', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const docId = String(req.params.docId)
    const doc = deps.db
      .prepare(
        `SELECT d.id, d.collection_id, d.source_type, k.source_kind
           FROM kb_docs d JOIN kb_collections k ON k.id = d.collection_id
          WHERE d.id = ? AND d.company_id = ? AND d.deleted_at IS NULL`,
      )
      .get(docId, companyId) as
      | { id: string; collection_id: string; source_type: string; source_kind: string | null }
      | undefined
    if (!doc) throw new EabError(EC.NOT_FOUND, '文档不存在')
    if (doc.source_kind === 'dify' || doc.source_kind === 'generic') {
      throw new EabError(EC.VALIDATION, '外部知识库文档由上游管理，不能在 EAB 里重跑')
    }
    if (doc.source_type !== 'upload') {
      throw new EabError(EC.VALIDATION, '只有上传的文档支持流水线重跑；手工文本请直接编辑')
    }
    const stage = String((req.body as { stage?: string } | undefined)?.stage ?? 'parse')
    if (!['parse', 'clean', 'chunk', 'index'].includes(stage)) {
      throw new EabError(EC.VALIDATION, '重跑阶段只能是 parse / clean / chunk / index')
    }
    const jobId = enqueueDocumentPipeline(
      deps.db,
      companyId,
      doc.collection_id,
      doc.id,
      stage as 'parse' | 'clean' | 'chunk' | 'index',
    )
    kickKbPipelineWorker(deps.db, { dbPath: deps.config.dbPath, dataDir: deps.config.dataDir })
    return ok({ docId: doc.id, jobId, stage, message: '已重新排入入库队列' })
  })

  app.get<{ Params: { docId: string } }>('/api/console/kb/docs/:docId/pipeline', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    return ok(readKbPipelineStatus(deps.db, companyId, String(req.params.docId)))
  })

  app.get<{ Params: { docId: string } }>('/api/console/kb/docs/:docId/assets', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const docId = String(req.params.docId)
    const assets = listDocAssetSummaries(deps.db, companyId, docId).map((asset) => ({
      ...asset,
      url: `/api/console/kb/docs/${encodeURIComponent(docId)}/assets/${encodeURIComponent(asset.id)}`,
    }))
    return ok({ docId, assets, count: assets.length })
  })

  /**
   * 图片二进制：浏览器 <img> 带不了 x-eab-console 自定义头，所以这里只对 GET 图片
   * 放宽为“控制台会话 cookie 或后台成员 cookie”任一有效；仍然只读、同源、不可跨站带 cookie。
   */
  app.get<{ Params: { docId: string; assetId: string } }>(
    '/api/console/kb/docs/:docId/assets/:assetId',
    async (req, reply) => {
      if (!isConsoleRequest(req, deps.config) && !hasConsoleSession(req) && !memberSessionFromRequest(req)) {
        throw new EabError(EC.AUTH_REQUIRED, '需要控制台会话或后台成员会话')
      }
      const companyId = deps.companyId
      const docId = String(req.params.docId)
      const assetId = String(req.params.assetId)
      const { row, buffer } = getDocAsset(deps.db, deps.config, companyId, docId, assetId)
      reply.header('Cache-Control', 'private, max-age=3600')
      reply.header('Content-Disposition', 'inline')
      return reply.type(row.mime).send(buffer)
    },
  )

  app.get<{
    Params: { docId: string }
    Querystring: { kind?: string; limit?: string; offset?: string }
  }>('/api/console/kb/docs/:docId/preview', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const docId = String(req.params.docId)
    const kind = String(req.query.kind ?? 'clean')
    const limit = Math.max(200, Math.min(200_000, Number(req.query.limit ?? 20_000) || 20_000))
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0)
    const row = deps.db
      .prepare(
        `SELECT id, title, raw_text, clean_text, chunk_count, source_type, classification
           FROM kb_docs WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(docId, companyId) as unknown as
      | { id: string; title: string; raw_text: string | null; clean_text: string | null; chunk_count: number; source_type: string; classification: string }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '文档不存在')
    if (kind === 'chunks') {
      const chunks = deps.db
        .prepare(
          `SELECT ordinal, text, token_count, heading, page_no, char_count, meta_json
             FROM kb_chunks WHERE doc_id = ? AND company_id = ? ORDER BY ordinal LIMIT ? OFFSET ?`,
        )
        .all(docId, companyId, limit, offset) as unknown as Array<{
        ordinal: number
        text: string
        token_count: number
        heading: string | null
        page_no: number | null
        char_count: number | null
        meta_json: string | null
      }>
      return ok({
        docId: row.id,
        title: row.title,
        kind: 'chunks',
        chunkCount: Number(row.chunk_count),
        chunks: chunks.map((chunk) => {
          let meta: Record<string, unknown> = {}
          try {
            meta = chunk.meta_json ? (JSON.parse(chunk.meta_json) as Record<string, unknown>) : {}
          } catch {
            meta = {}
          }
          const assetId = typeof meta.imageAssetId === 'string' ? meta.imageAssetId : ''
          return {
            ordinal: Number(chunk.ordinal),
            text: chunk.text,
            tokenCount: Number(chunk.token_count),
            heading: chunk.heading,
            pageNo: chunk.page_no === null ? null : Number(chunk.page_no),
            charCount: chunk.char_count === null ? null : Number(chunk.char_count),
            meta,
            imageUrl: assetId
              ? `/api/console/kb/docs/${encodeURIComponent(docId)}/assets/${encodeURIComponent(assetId)}`
              : null,
          }
        }),
      })
    }
    const source = kind === 'raw' ? row.raw_text : kind === 'clean' ? row.clean_text : row.clean_text ?? row.raw_text
    const text = String(source ?? '')
    return ok({
      docId: row.id,
      title: row.title,
      kind: kind === 'raw' ? 'raw' : 'clean',
      text: text.slice(offset, offset + limit),
      totalLength: text.length,
      offset,
      limit,
    })
  })

  app.get<{ Params: { docId: string } }>('/api/console/kb/docs/:docId', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT d.id, d.collection_id, d.title, d.classification, d.chunk_count, d.status, d.content,
                k.name AS collection_name, k.source_kind
           FROM kb_docs d
           JOIN kb_collections k ON k.id = d.collection_id
          WHERE d.id = ? AND d.company_id = ? AND d.deleted_at IS NULL`,
      )
      .get(String(req.params.docId), companyId) as
      | {
          id: string
          collection_id: string
          title: string
          classification: string
          chunk_count: number
          status: string
          content: string | null
          collection_name: string
          source_kind: string | null
        }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '文档不存在')
    let content = row.content
    if (content === null || content === '') {
      const chunks = deps.db
        .prepare('SELECT text FROM kb_chunks WHERE doc_id = ? AND company_id = ? ORDER BY ordinal')
        .all(row.id, companyId) as unknown as Array<{ text: string }>
      content = chunks.map((chunk) => chunk.text).join('\n\n')
    }
    return ok({
      doc: {
        id: row.id,
        collectionId: row.collection_id,
        collectionName: row.collection_name,
        title: row.title,
        classification: row.classification,
        chunkCount: Number(row.chunk_count),
        status: row.status,
        content,
        sourceKind: row.source_kind ?? 'local',
      },
    })
  })

  app.patch<{
    Params: { docId: string }
    Body: { title?: string; content?: string; classification?: string }
  }>('/api/console/kb/docs/:docId', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT d.id, d.collection_id, d.title, d.classification, d.content, d.source_type,
                k.source_kind, k.chunk_size, k.chunk_overlap
           FROM kb_docs d
           JOIN kb_collections k ON k.id = d.collection_id
          WHERE d.id = ? AND d.company_id = ? AND d.deleted_at IS NULL`,
      )
      .get(String(req.params.docId), companyId) as
      | {
          id: string
          collection_id: string
          title: string
          classification: string
          content: string | null
          source_type: string
          source_kind: string | null
          chunk_size: number
          chunk_overlap: number
        }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '文档不存在')
    if (row.source_kind === 'dify' || row.source_kind === 'generic') {
      throw new EabError(EC.VALIDATION, '外部知识库文档由上游管理，不能在 EAB 里编辑')
    }
    if (row.source_type === 'upload' && req.body?.content !== undefined) {
      throw new EabError(EC.VALIDATION, '上传文档的正文由流水线生成，不能直接覆盖；请重跑解析/清洗/切片')
    }

    const title = req.body?.title === undefined ? row.title : String(req.body.title).trim()
    if (!title) throw new EabError(EC.VALIDATION, '文档标题不能为空')
    let content = req.body?.content === undefined ? row.content : String(req.body.content)
    if (content === null || content === '') {
      const chunks = deps.db
        .prepare('SELECT text FROM kb_chunks WHERE doc_id = ? AND company_id = ? ORDER BY ordinal')
        .all(row.id, companyId) as unknown as Array<{ text: string }>
      content = chunks.map((chunk) => chunk.text).join('\n\n')
    }
    content = String(content ?? '').trim()
    if (!content) throw new EabError(EC.VALIDATION, '文档正文不能为空')
    const classification = String(req.body?.classification ?? row.classification)
    if (!['public', 'internal', 'confidential'].includes(classification)) {
      throw new EabError(EC.VALIDATION, '密级只能是 public / internal / confidential')
    }
    const chunks = chunkKbContent(content, Number(row.chunk_size) || 500, Number(row.chunk_overlap) || 80)
    const now = Date.now()
    const checksum = createHash('sha256').update(content).digest('hex')
    deps.db.exec('BEGIN')
    try {
      deps.db.prepare('DELETE FROM kb_chunks WHERE doc_id = ? AND company_id = ?').run(row.id, companyId)
      const insertChunk = deps.db.prepare(
        `INSERT INTO kb_chunks (id, company_id, doc_id, collection_id, ordinal, text, token_count, classification, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      chunks.forEach((text, ordinal) => {
        insertChunk.run(
          `chunk_${randomUUID()}`,
          companyId,
          row.id,
          row.collection_id,
          ordinal,
          text,
          Math.ceil(text.length / 2),
          classification,
          now,
        )
      })
      deps.db
        .prepare(
          `UPDATE kb_docs
              SET title = ?, classification = ?, size_bytes = ?, checksum = ?, status = 'indexed',
                  chunk_count = ?, content = ?, raw_text = ?, clean_text = ?, pipeline_stage = 'indexed',
                  pipeline_error = NULL, updated_at = ?
            WHERE id = ?`,
        )
        .run(
          title,
          classification,
          Buffer.byteLength(content, 'utf8'),
          checksum,
          chunks.length,
          content,
          content,
          content,
          now,
          row.id,
        )
      deps.db.exec('COMMIT')
    } catch (error) {
      deps.db.exec('ROLLBACK')
      throw error
    }
    try {
      startKbIndexJob(deps.db, deps.config.dbPath, companyId, row.collection_id, { docId: row.id })
    } catch (err) {
      if (err instanceof EabError) {
        deps.db.prepare('UPDATE kb_docs SET index_error = ? WHERE id = ?').run(err.message.slice(0, 500), row.id)
      }
    }
    return ok({
      doc: {
        id: row.id,
        collectionId: row.collection_id,
        title,
        classification,
        chunks: chunks.length,
        content,
      },
    })
  })

  app.delete<{ Params: { docId: string } }>('/api/console/kb/docs/:docId', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT d.id, d.collection_id, k.source_kind
           FROM kb_docs d
           JOIN kb_collections k ON k.id = d.collection_id
          WHERE d.id = ? AND d.company_id = ? AND d.deleted_at IS NULL`,
      )
      .get(String(req.params.docId), companyId) as
      | { id: string; collection_id: string; source_kind: string | null }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '文档不存在')
    if (row.source_kind === 'dify' || row.source_kind === 'generic') {
      throw new EabError(EC.VALIDATION, '外部知识库文档由上游管理，不能在 EAB 里删除')
    }
    const now = Date.now()
    deps.db.exec('BEGIN')
    try {
      deps.db.prepare('DELETE FROM kb_chunks WHERE doc_id = ? AND company_id = ?').run(row.id, companyId)
      deps.db
        .prepare(`UPDATE kb_docs SET status = 'deleted', deleted_at = ?, chunk_count = 0, updated_at = ?
                   WHERE id = ?`)
        .run(now, now, row.id)
      deps.db.exec('COMMIT')
    } catch (error) {
      deps.db.exec('ROLLBACK')
      throw error
    }
    return ok({ deleted: true })
  })

  app.post<{ Params: { id: string } }>('/api/console/kb/collections/:id/test', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT id, name, source_kind, source_config, source_secret_ref
           FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(String(req.params.id), companyId) as
      | { id: string; name: string; source_kind: string | null; source_config: string | null; source_secret_ref: string | null }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '知识库不存在')
    const outcome = await probeExternalCollection(deps.config.dbPath, {
      id: row.id,
      name: row.name,
      source_kind: row.source_kind ?? 'local',
      source_config: row.source_config,
      source_secret_ref: row.source_secret_ref,
    })
    return ok({ sourceKind: row.source_kind ?? 'local', ...outcome })
  })

  app.post<{ Params: { id: string } }>('/api/console/kb/collections/:id/sync', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT id, name, source_kind, source_config, source_secret_ref
           FROM kb_collections WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(String(req.params.id), companyId) as
      | { id: string; name: string; source_kind: string | null; source_config: string | null; source_secret_ref: string | null }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '知识库不存在')
    if (row.source_kind !== 'obsidian') {
      throw new EabError(EC.VALIDATION, '只有 Obsidian 库需要同步；Dify / 通用 HTTP 走在线检索')
    }
    const outcome = await syncObsidianCollection(deps.db, companyId, {
      id: row.id,
      name: row.name,
      source_kind: row.source_kind,
      source_config: row.source_config,
      source_secret_ref: row.source_secret_ref,
    })
    deps.db
      .prepare('UPDATE kb_collections SET last_synced_at = ?, updated_at = ? WHERE id = ?')
      .run(Date.now(), Date.now(), row.id)
    try {
      startKbIndexJob(deps.db, deps.config.dbPath, companyId, row.id)
    } catch (err) {
      if (err instanceof EabError) {
        deps.db
          .prepare('UPDATE kb_docs SET index_error = ? WHERE collection_id = ? AND company_id = ? AND deleted_at IS NULL')
          .run(err.message.slice(0, 500), row.id, companyId)
      }
    }
    return ok({ sourceKind: row.source_kind, ...outcome })
  })

  /* ---------------- 模型接入 ---------------- */

  app.get('/api/console/model-kinds', async (req) => {
    requireConsole(req, deps)
    return ok({ kinds: PROVIDER_KINDS })
  })

  app.get('/api/console/providers', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const rows = deps.db
      .prepare(
        `SELECT p.id, p.kind, p.name, p.base_url, p.api_key_env, p.status, p.created_at,
                (SELECT COUNT(*) FROM models m WHERE m.provider_id = p.id AND m.deleted_at IS NULL) AS models
           FROM model_providers p
          WHERE p.company_id = ? AND p.deleted_at IS NULL
          ORDER BY p.created_at ASC`,
      )
      .all(companyId) as unknown as Array<{
      id: string
      kind: string
      name: string
      base_url: string | null
      api_key_env: string | null
      status: string
      created_at: number
      models: number
    }>

    return ok({
      companyId,
      kinds: PROVIDER_KINDS,
      providers: [
        ...rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          kindLabel: PROVIDER_KINDS.find((item) => item.kind === row.kind)?.label ?? row.kind,
          name: row.name,
          baseUrl: row.base_url,
          apiKeyEnv: row.api_key_env,
          keyPresent: row.api_key_env ? secretConfigured(deps.config.dbPath, row.api_key_env) : null,
          status: row.status,
          models: Number(row.models),
          source: 'db' as const,
          readonly: false,
        })),
        ...listPluginChannels(companyId).map((channel) => ({
          id: channel.id,
          kind: 'plugin',
          kindLabel: 'DSH 插件通道',
          name: channel.name,
          baseUrl: '',
          apiKeyEnv: '',
          keyPresent: null,
          status: channel.status,
          models: channel.models,
          source: 'plugin' as const,
          readonly: true,
          pluginId: channel.pluginId,
          route: channel.route,
          configurable: channel.configurable,
          discovery: channel.discovery,
          settingsNs: channel.settingsNs,
          settingsPath: channel.settingsPath,
        })),
      ],
    })
  })

  app.post<{ Params: { id: string } }>('/api/console/plugin-channels/:id/refresh', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const channelId = String(req.params.id)
    const channels = listPluginChannels(companyId)
    if (!channels.some((channel) => channel.id === channelId)) {
      throw new EabError(EC.NOT_FOUND, '插件通道不存在、未启用或尚未完成注册')
    }
    /**
     * 探测每个模型最多 15 秒，6 个模型就可能把 HTTP 请求占住一分半。
     * 改成提交异步作业：接口立刻返回 jobId，由 worker 在后台跑，
     * 页面轮询 /api/console/jobs/:jobId 拿最终结果。
     */
    const job = await submitJob(relationalStoreFor(deps.db), {
      companyId,
      kind: JOB_KINDS.pluginChannelRefresh,
      title: `刷新插件通道 ${channelId}`,
      payload: { channelId },
      total: 1,
    })
    return ok({ jobId: job.id, queued: true })
  })

  /** 异步作业状态：任何实例都能回读（状态在库里，不在进程内）。 */
  app.get<{ Params: { jobId: string } }>('/api/console/jobs/:jobId', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const job = await getJob(relationalStoreFor(deps.db), companyId, String(req.params.jobId))
    if (!job) throw new EabError(EC.NOT_FOUND, '作业不存在或已过期')
    return ok({
      jobId: job.id,
      kind: job.kind,
      title: job.title,
      status: job.status,
      progress: job.progress,
      total: job.total,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      nextRetryAt: job.nextRetryAt,
      deadLetterAt: job.deadLetterAt,
      error: job.error,
      result: job.result,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    })
  })

  app.get<{ Querystring: { limit?: string } }>('/api/console/jobs', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const limit = Number(req.query?.limit ?? 20)
    return ok({
      jobs: await listJobs(relationalStoreFor(deps.db), companyId, Number.isFinite(limit) ? limit : 20),
      stats: await jobQueueStats(relationalStoreFor(deps.db), companyId),
      leader: await readLeaderOwner(JOB_WORKER_LEADER_KEY),
    })
  })

  /** 取消排队中的作业；已经跑起来的作业由处理器自己收尾，不在这里强杀。 */
  app.post<{ Params: { jobId: string } }>('/api/console/jobs/:jobId/cancel', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const jobId = String(req.params.jobId)
    const job = await getJob(relationalStoreFor(deps.db), companyId, jobId)
    if (!job) throw new EabError(EC.NOT_FOUND, '作业不存在或已过期')
    if (job.status !== 'queued') {
      throw new EabError(EC.CONFLICT, '只有还在排队的作业可以取消；已经在执行的作业请等它结束')
    }
    return ok({ cancelled: await cancelJob(relationalStoreFor(deps.db), jobId) })
  })

  app.post<{
    Body: { kind?: string; name?: string; baseUrl?: string; apiKeyEnv?: string; apiKey?: string }
  }>('/api/console/providers', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const kind = String(req.body?.kind ?? '')
    if (!PROVIDER_KIND_SET.has(kind as ProviderKind)) {
      throw new EabError(EC.VALIDATION, `不支持的供应商类型：${kind}`)
    }
    const name = String(req.body?.name ?? '').trim()
    if (!name) throw new EabError(EC.VALIDATION, '供应商名称不能为空')
    const baseUrl = String(req.body?.baseUrl ?? '').trim()
    if (baseUrl && !/^https?:\/\//.test(baseUrl)) {
      throw new EabError(EC.VALIDATION, 'baseUrl 必须是 http(s) 地址')
    }
    let apiKeyEnv = String(req.body?.apiKeyEnv ?? '').trim()
    if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
      throw new EabError(EC.VALIDATION, 'apiKeyEnv 必须是环境变量名（字母/数字/下划线）')
    }

    const duplicate = deps.db
      .prepare('SELECT id FROM model_providers WHERE company_id = ? AND name = ? AND deleted_at IS NULL')
      .get(companyId, name)
    if (duplicate) throw new EabError(EC.VALIDATION, `同名供应商已存在：${name}`)

    const apiKey = String(req.body?.apiKey ?? '').trim()
    if (apiKey) {
      apiKeyEnv = storeSecret(deps.config.dbPath, apiKeyEnv, apiKey, `EAB_PROVIDER_${kind.toUpperCase()}`)
    }

    const id = `prov_${randomUUID()}`
    const now = Date.now()
    deps.db
      .prepare(
        `INSERT INTO model_providers (id, company_id, kind, name, base_url, api_key_env, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(id, companyId, kind, name, baseUrl || null, apiKeyEnv || null, now, now)

    const preset = PROVIDER_KINDS.find((item) => item.kind === kind)
    return ok({ provider: { id, kind, name, baseUrl: baseUrl || null, apiKeyEnv: apiKeyEnv || null, protocol: preset?.protocol ?? 'openai' } })
  })

  app.patch<{
    Params: { id: string }
    Body: { kind?: string; name?: string; baseUrl?: string; apiKeyEnv?: string; apiKey?: string; status?: string }
  }>('/api/console/providers/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const id = String(req.params.id)
    const row = deps.db
      .prepare('SELECT id, kind, name, base_url, api_key_env, status FROM model_providers WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(id, companyId) as
      | { id: string; kind: string; name: string; base_url: string | null; api_key_env: string | null; status: string }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '供应商不存在')

    const kind = req.body?.kind === undefined ? row.kind : String(req.body.kind)
    if (!PROVIDER_KIND_SET.has(kind as ProviderKind)) {
      throw new EabError(EC.VALIDATION, `不支持的供应商类型：${kind}`)
    }
    const name = req.body?.name === undefined ? row.name : String(req.body.name).trim()
    if (!name) throw new EabError(EC.VALIDATION, '供应商名称不能为空')
    const baseUrl = req.body?.baseUrl === undefined ? row.base_url : String(req.body.baseUrl).trim()
    if (baseUrl && !/^https?:\/\//.test(baseUrl)) throw new EabError(EC.VALIDATION, 'baseUrl 必须是 http(s) 地址')
    let apiKeyEnv = req.body?.apiKeyEnv === undefined ? row.api_key_env : String(req.body.apiKeyEnv).trim()
    if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
      throw new EabError(EC.VALIDATION, 'apiKeyEnv 必须是环境变量名')
    }
    const apiKey = String(req.body?.apiKey ?? '').trim()
    if (apiKey) {
      apiKeyEnv = storeSecret(deps.config.dbPath, apiKeyEnv, apiKey, 'EAB_PROVIDER')
    }
    const status = req.body?.status === undefined ? row.status : String(req.body.status)
    if (status !== 'active' && status !== 'disabled') {
      throw new EabError(EC.VALIDATION, 'status 只能是 active / disabled')
    }

    deps.db
      .prepare('UPDATE model_providers SET kind = ?, name = ?, base_url = ?, api_key_env = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(kind, name, baseUrl || null, apiKeyEnv || null, status, Date.now(), id)
    await modelCatalogChanged(companyId)
    return ok({ provider: { id, kind, name, baseUrl: baseUrl || null, apiKeyEnv: apiKeyEnv || null, status } })
  })

  app.delete<{ Params: { id: string } }>('/api/console/providers/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const id = String(req.params.id)
    const models = deps.db
      .prepare('SELECT COUNT(*) AS n FROM models WHERE provider_id = ? AND deleted_at IS NULL')
      .get(id) as { n: number }
    if (Number(models.n) > 0) {
      throw new EabError(EC.VALIDATION, '这个供应商下还有模型，先删模型或换供应商再删它')
    }
    const row = deps.db
      .prepare('SELECT id FROM model_providers WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(id, companyId)
    if (!row) throw new EabError(EC.NOT_FOUND, '供应商不存在')
    deps.db.prepare('UPDATE model_providers SET deleted_at = ?, updated_at = ? WHERE id = ?').run(Date.now(), Date.now(), id)
    return ok({ deleted: true })
  })

  app.post<{ Params: { id: string } }>('/api/console/providers/:id/test', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = deps.db
      .prepare(
        `SELECT id, kind, name, base_url, api_key_env FROM model_providers
          WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(String(req.params.id), companyId) as
      | { id: string; kind: string; name: string; base_url: string | null; api_key_env: string | null }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '供应商不存在')

    const preset = PROVIDER_KINDS.find((item) => item.kind === row.kind)
    const baseUrl = (row.base_url || (preset?.defaultBaseUrl ?? '')).replace(/\/$/, '')
    if (!baseUrl) return ok({ ok: false, tested: false, message: '还没填 Base URL' })
    if (preset?.protocol === 'demo') {
      return ok({ ok: true, tested: false, message: '演示供应商不需要联网探测，可直接建模型' })
    }

    const key = resolveSecret(deps.config.dbPath, row.api_key_env)
    if (row.api_key_env && !key) {
      return ok({ ok: false, tested: true, message: `密钥 ${row.api_key_env} 还没配置，请在编辑里填入 API Key` })
    }

    let url = `${baseUrl}/models`
    const headers: Record<string, string> = { accept: 'application/json' }
    if (preset?.protocol === 'anthropic') {
      url = `${baseUrl}/models`
      if (key) headers['x-api-key'] = key
      headers['anthropic-version'] = '2023-06-01'
    } else if (preset?.protocol === 'gemini') {
      url = `${baseUrl}/models${key ? `?key=${encodeURIComponent(key)}` : ''}`
    } else if (preset?.protocol === 'azure') {
      url = `${baseUrl}/openai/models?api-version=2024-02-01`
      if (key) headers['api-key'] = key
    } else if (key) {
      headers.authorization = `Bearer ${key}`
    }

    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 6000)
      const response = await fetch(url, { headers, signal: controller.signal })
      clearTimeout(timer)
      if (!response.ok) {
        return ok({ ok: false, tested: true, message: `端点返回 HTTP ${response.status}`, baseUrl })
      }
      const body = (await response.json()) as { data?: unknown[]; models?: unknown[] }
      const count = Array.isArray(body.data) ? body.data.length : Array.isArray(body.models) ? body.models.length : 0
      return ok({
        ok: true,
        tested: true,
        message: `连接成功，端点报告 ${count} 个模型`,
        baseUrl,
      })
    } catch (error) {
      return ok({
        ok: false,
        tested: true,
        message: `连不上：${error instanceof Error ? error.message : String(error)}`,
        baseUrl,
      })
    }
  })

  /* ---------------- 模型清单自动发现 ---------------- */

  interface ProviderDetailRow {
    id: string
    kind: string
    name: string
    base_url: string | null
    api_key_env: string | null
  }

  interface DiscoveredModel {
    id: string
    label: string
    suggested: ModelProfileSuggestion
  }

  function providerDetailOf(id: string, companyId: string): ProviderDetailRow {
    const row = deps.db
      .prepare(
        `SELECT id, kind, name, base_url, api_key_env FROM model_providers
          WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(id, companyId) as ProviderDetailRow | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '供应商不存在')
    return row
  }

  async function discoverModelsOfProvider(row: ProviderDetailRow): Promise<{
    models: DiscoveredModel[]
    baseUrl: string
    message: string
    promotedFromDemo: boolean
  }> {
    const preset = PROVIDER_KINDS.find((item) => item.kind === row.kind)
    let protocol = preset?.protocol ?? 'openai'
    let promotedFromDemo = false
    const baseUrl = (row.base_url || (preset?.defaultBaseUrl ?? '')).replace(/\/+$/, '')
    if (!baseUrl) throw new EabError(EC.VALIDATION, '还没填 Base URL，无法读取模型清单')
    if (protocol === 'demo') {
      if (row.base_url) {
        // 演示类型却填了真实地址：按 OpenAI 兼容端点探测，导入成功后自动切换类型
        protocol = 'openai'
        promotedFromDemo = true
      } else {
        return {
          models: [],
          baseUrl,
          message: '演示供应商没有远端模型清单，填入真实 Base URL 后会自动探测',
          promotedFromDemo: false,
        }
      }
    }
    if (protocol === 'azure') {
      throw new EabError(EC.VALIDATION, 'Azure OpenAI 不提供模型清单接口，请手动填写部署名（deployment）')
    }

    const key = resolveSecret(deps.config.dbPath, row.api_key_env)
    if (row.api_key_env && !key) {
      throw new EabError(EC.VALIDATION, `密钥 ${row.api_key_env} 还没配置`)
    }

    let url = `${baseUrl}/models`
    const headers: Record<string, string> = { accept: 'application/json' }
    if (protocol === 'anthropic') {
      if (key) headers['x-api-key'] = key
      headers['anthropic-version'] = '2023-06-01'
    } else if (protocol === 'gemini') {
      url = `${baseUrl}/models${key ? `?key=${encodeURIComponent(key)}` : ''}`
    } else if (key) {
      headers.authorization = `Bearer ${key}`
    }

    let response: Response
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(12_000) })
    } catch (error) {
      throw new EabError(
        EC.UPSTREAM,
        `连不上 ${baseUrl}：${error instanceof Error ? error.message : String(error)}`,
        { hint: '确认地址是 OpenAI 兼容的 /v1 根路径，服务器能访问该地址' },
      )
    }
    if (!response.ok) {
      throw new EabError(EC.UPSTREAM, `模型清单返回 HTTP ${response.status}：${await readProviderError(response)}`, {
        hint: '检查 Base URL 是否为 /v1 根路径、API Key 是否正确、账号是否有模型列表权限',
      })
    }

    let payload: { data?: unknown; models?: unknown }
    try {
      payload = (await response.json()) as { data?: unknown; models?: unknown }
    } catch {
      throw new EabError(EC.UPSTREAM, '模型清单返回的不是 JSON')
    }
    const rawList = Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : []
    const seen = new Set<string>()
    const models: DiscoveredModel[] = []
    for (const raw of rawList.slice(0, 300)) {
      let id = ''
      let label = ''
      if (typeof raw === 'string') {
        id = raw
      } else if (raw && typeof raw === 'object') {
        const item = raw as Record<string, unknown>
        const candidate = item.id ?? item.model ?? item.name
        if (typeof candidate === 'string') id = candidate
        const nameCandidate = item.display_name ?? item.displayName ?? item.name
        if (typeof nameCandidate === 'string') label = nameCandidate
      }
      id = id.trim().replace(/^models\//, '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      label = (label.trim().replace(/^models\//, '') || id).trim()
      models.push({ id, label: label === id ? '' : label, suggested: inferModelProfile(id) })
    }

    return {
      models,
      baseUrl,
      message: models.length
        ? `从 ${baseUrl}/models 读到 ${models.length} 个模型${
            promotedFromDemo ? '（该供应商原为演示类型，导入后会自动切换为 OpenAI 兼容）' : ''
          }`
        : `${baseUrl}/models 没有返回可用模型`,
      promotedFromDemo,
    }
  }

  async function readProviderError(response: Response): Promise<string> {
    const text = await response.text()
    try {
      const json = JSON.parse(text) as Record<string, unknown>
      const error = json.error as Record<string, unknown> | string | undefined
      if (typeof error === 'string') return error
      if (error && typeof error.message === 'string') return error.message
      if (typeof json.message === 'string') return json.message
    } catch {
      // 非 JSON 截断原文
    }
    return text.slice(0, 240)
  }

  app.get<{ Params: { id: string } }>('/api/console/providers/:id/models', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = providerDetailOf(String(req.params.id), companyId)
    const result = await discoverModelsOfProvider(row)
    return ok({
      providerId: row.id,
      providerName: row.name,
      protocol: PROVIDER_KINDS.find((item) => item.kind === row.kind)?.protocol ?? 'openai',
      models: result.models,
      count: result.models.length,
      baseUrl: result.baseUrl,
      promotedFromDemo: result.promotedFromDemo,
      message: result.message,
    })
  })

  app.post<{
    Params: { id: string }
    Body: {
      models?: Array<
        | string
        | {
            modelKey?: string
            id?: string
            name?: string
            capabilities?: string[]
            endpointKind?: string
            tags?: string[]
            maxContext?: number | null
            embeddingDim?: number | null
          }
      >
      roles?: string[]
      tags?: string[]
      enabled?: boolean
    }
  }>('/api/console/providers/:id/models/import', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const row = providerDetailOf(String(req.params.id), companyId)
    const requested = Array.isArray(req.body?.models) ? req.body.models : []
    if (requested.length === 0) throw new EabError(EC.VALIDATION, 'models 不能为空')
    const defaultTags = req.body?.tags === undefined ? null : req.body.tags
    if (defaultTags !== null && !Array.isArray(defaultTags)) throw new EabError(EC.VALIDATION, 'tags 必须是数组')

    const knownRoleCodes = (
      deps.db
        .prepare('SELECT code FROM roles WHERE company_id = ? AND deleted_at IS NULL ORDER BY code')
        .all(companyId) as unknown as Array<{ code: string }>
    ).map((item) => item.code)
    let roles = req.body?.roles === undefined ? knownRoleCodes : req.body.roles
    if (!Array.isArray(roles)) throw new EabError(EC.VALIDATION, 'roles 必须是数组')
    roles = [...new Set(roles.map((code) => String(code).trim()).filter(Boolean))]
    if (roles.length > 0) {
      const unknown = roles.filter((code) => !knownRoleCodes.includes(code))
      if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知角色：${unknown.join('、')}`)
    }

    const existing = deps.db
      .prepare(
        `SELECT id, name, model_key FROM models
          WHERE company_id = ? AND provider_id = ? AND deleted_at IS NULL`,
      )
      .all(companyId, row.id) as unknown as Array<{ id: string; name: string; model_key: string }>
    const existingIds = existing.map((item) => item.id)
    const existingKeys = new Set(existing.map((item) => item.model_key))
    const companyNames = new Set(
      (
        deps.db.prepare('SELECT name FROM models WHERE company_id = ? AND deleted_at IS NULL').all(companyId) as unknown as Array<{
          name: string
        }>
      ).map((item) => item.name),
    )

    const added: Array<{ id: string; name: string; modelKey: string; endpointKind: string }> = []
    const skipped: Array<{ modelKey: string; reason: string }> = []
    const insert = deps.db.prepare(
      `INSERT INTO models
         (id, company_id, provider_id, name, model_key, tags, capabilities, endpoint_kind,
          roles, priority, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const raw of requested.slice(0, 300)) {
      const item = typeof raw === 'string' ? { modelKey: raw } : raw && typeof raw === 'object' ? raw : null
      const modelKey = String(item?.modelKey ?? item?.id ?? '').trim()
      if (!modelKey) continue
      if (existingKeys.has(modelKey)) {
        skipped.push({ modelKey, reason: '已存在' })
        continue
      }

      const inferred = inferModelProfile(modelKey)
      const declaredCaps = validateCapabilityList(item?.capabilities)
      const declaredTags = stringArrayField(item?.tags, 'tags')
      const capabilities = [
        ...new Set(
          declaredCaps ??
            declaredTags?.map((tag) => normalizeCapability(tag)) ??
            (defaultTags ? defaultTags.map((tag) => normalizeCapability(tag)) : inferred.capabilities),
        ),
      ]
      const unknown = capabilities.filter((item) => !(MODEL_CAPABILITIES as readonly string[]).includes(item))
      if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知能力：${unknown.join('、')}`)
      const tags = [...new Set(declaredTags ?? capabilities)]
      const endpointKind =
        validateEndpointKind(item?.endpointKind) ??
        (capabilities.includes('rerank')
          ? 'rerank'
          : capabilities.includes('embedding')
            ? 'embeddings'
            : capabilities.includes('video')
              ? 'video'
              : capabilities.includes('audio')
                ? (inferred.endpointKind === 'tts' ? 'tts' : 'asr')
                : 'chat')
      let name = modelKey
      if (companyNames.has(name)) name = `${modelKey} · ${row.name}`
      if (companyNames.has(name)) name = `${modelKey} · ${row.name} #2`
      let index = 3
      while (companyNames.has(name)) name = `${modelKey} · ${row.name} #${index++}`
      const id = `model_${randomUUID()}`
      const now = Date.now()
      insert.run(
        id,
        companyId,
        row.id,
        name,
        modelKey,
        JSON.stringify(tags),
        JSON.stringify(capabilities),
        endpointKind,
        JSON.stringify(roles),
        Math.max(1, 100 - added.length),
        req.body?.enabled === false ? 0 : 1,
        now,
        now,
      )
      existingKeys.add(modelKey)
      companyNames.add(name)
      added.push({ id, name, modelKey, endpointKind })
    }

    let promotedFromDemo = false
    if (row.kind === 'demo' && row.base_url && added.length > 0) {
      // 演示供应商填了真实地址：导入真实模型后切换成 OpenAI 兼容，并停用原演示模型
      deps.db
        .prepare("UPDATE model_providers SET kind = 'openai_compatible', updated_at = ? WHERE id = ?")
        .run(Date.now(), row.id)
      for (const oldId of existingIds) {
        deps.db.prepare('UPDATE models SET enabled = 0, updated_at = ? WHERE id = ?').run(Date.now(), oldId)
      }
      promotedFromDemo = true
    }

    appendAudit(deps.db, {
      companyId,
      actorUserId: 'console-operator',
      action: 'model.discover.import',
      resourceType: 'provider',
      resourceId: row.id,
      result: 'success',
      detail: {
        provider: row.name,
        added: added.length,
        skipped: skipped.length,
        modelKeys: added.map((item) => item.modelKey),
        promotedFromDemo,
      },
      ip: req.ip ?? null,
      channel: 'console',
    })

    if (added.length > 0 || promotedFromDemo) await modelCatalogChanged(companyId)

    return ok({
      providerId: row.id,
      added,
      skipped,
      promotedFromDemo,
      message: `已加入 ${added.length} 个模型${skipped.length ? `，跳过 ${skipped.length} 个已存在的` : ''}${
        promotedFromDemo ? '；供应商已从演示回声切换为 OpenAI 兼容' : ''
      }`,
    })
  })

  app.get('/api/console/models', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const rows = deps.db
      .prepare(
        `SELECT m.id, m.provider_id, m.name, m.model_key, m.tags, m.roles, m.priority, m.enabled,
                m.capabilities, m.endpoint_kind, m.input_modalities, m.output_modalities,
                m.max_context, m.max_output_tokens, m.context_compression,
                m.embedding_dim, m.input_price_micros_per_million, m.output_price_micros_per_million,
                m.config_json,
                p.kind AS provider_kind, p.name AS provider_name, p.status AS provider_status
           FROM models m
           JOIN model_providers p ON p.id = m.provider_id
          WHERE m.company_id = ? AND m.deleted_at IS NULL AND p.deleted_at IS NULL
          ORDER BY m.priority DESC, m.name ASC`,
      )
      .all(companyId) as unknown as ModelRow[]

    const roles = deps.db
      .prepare('SELECT code, name FROM roles WHERE company_id = ? AND deleted_at IS NULL ORDER BY code')
      .all(companyId) as unknown as Array<{ code: string; name: string }>

    const pluginChannels = listPluginChannels(companyId)
    const channels = new Map(pluginChannels.map((channel) => [channel.id, channel]))
    const channelPluginIds = new Set(pluginChannels.map((channel) => channel.pluginId))
    const pluginSettings = loadPluginModelSettingsMap(deps.db, companyId)
    await hydrateModelHealth(companyId)
    const pluginModels = applyPluginModelSettings(
      filterHealthyModels(companyId, listPluginModels(companyId)),
      pluginSettings,
    ).map((model) => {
      const channel = channels.get(model.channelId)
      return {
        id: model.id,
        providerId: model.channelId,
        providerKind: 'plugin',
        providerName: channel?.name ?? model.providerName,
        providerStatus: 'active',
        name: model.name,
        modelKey: model.modelKey,
        tags: model.tags,
        capabilities: model.capabilities,
        endpointKind: model.endpointKind,
        inputModalities: model.inputModalities,
        outputModalities: model.outputModalities,
        maxContext: model.maxContext,
        maxOutputTokens: model.maxOutputTokens,
        contextCompression: model.contextCompression,
        embeddingDim: null,
        inputPriceMicrosPerMillion: Number((model as { inputPriceMicrosPerMillion?: number }).inputPriceMicrosPerMillion ?? 0),
        outputPriceMicrosPerMillion: Number((model as { outputPriceMicrosPerMillion?: number }).outputPriceMicrosPerMillion ?? 0),
        config: {},
        thinking: model.thinking,
        roles: model.roles,
        priority: model.priority,
        enabled: true,
        source: 'plugin' as const,
        readonly: true,
        pluginId: model.pluginId,
        channelId: model.channelId,
      }
    })

    // 插件来源状态：仍活跃的模型通道 + 已停用/清单不完整的 DSH 插件。
    // 停用后模型会被宿主清掉，但这里仍要把“插件已停用”告诉控制台，而不是让模型静默消失。
    const pluginStates = loadPlugins(deps.db, companyId)
      .filter((plugin) => plugin.format === 'dsh' && plugin.companyInstall && plugin.companyInstall.removedAt === null)
      .filter((plugin) => channelPluginIds.has(plugin.id) || !plugin.enabled || !plugin.valid)
      .map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        enabled: plugin.enabled && plugin.valid,
        valid: plugin.valid,
        error: plugin.error,
        modelCount: pluginModels.filter((model) => model.pluginId === plugin.id).length,
        channelCount: pluginChannels.filter((channel) => channel.pluginId === plugin.id).length,
      }))

    const models = [
      ...rows.map((row) => ({
        id: row.id,
        providerId: row.provider_id,
        providerKind: row.provider_kind,
        providerName: row.provider_name,
        providerStatus: row.provider_status,
        name: row.name,
        modelKey: row.model_key,
        tags: parseList(row.tags),
        capabilities: capabilitiesOf(row.capabilities ?? null, row.tags),
        endpointKind: row.endpoint_kind ?? 'chat',
        inputModalities: parseList(row.input_modalities ?? null),
        outputModalities: parseList(row.output_modalities ?? null),
        maxContext: row.max_context ?? null,
        maxOutputTokens: row.max_output_tokens ?? null,
        contextCompression: row.context_compression === null || row.context_compression === undefined
          ? true
          : Number(row.context_compression) !== 0,
        embeddingDim: row.embedding_dim ?? null,
        inputPriceMicrosPerMillion: Number(row.input_price_micros_per_million ?? 0) || 0,
        outputPriceMicrosPerMillion: Number(row.output_price_micros_per_million ?? 0) || 0,
        config: parseObject(row.config_json),
        thinking: thinkingConfigOf(parseObject(row.config_json)),
        roles: parseList(row.roles),
        priority: Number(row.priority),
        enabled: row.enabled === 1,
        source: 'db' as const,
        readonly: false,
      })),
      ...pluginModels,
    ]

    return ok({
      companyId,
      roles,
      pluginStates,
      models,
    })
  })

  app.post<{
    Body: {
      name?: string
      providerId?: string
      modelKey?: string
      tags?: string[]
      capabilities?: string[]
      endpointKind?: string
      inputModalities?: string[]
      outputModalities?: string[]
      maxContext?: number | null
      maxOutputTokens?: number | null
      contextCompression?: boolean
      embeddingDim?: number | null
      inputPriceMicrosPerMillion?: number
      outputPriceMicrosPerMillion?: number
      config?: Record<string, unknown>
      roles?: string[]
      priority?: number
      enabled?: boolean
    }
  }>('/api/console/models', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const providerId = String(req.body?.providerId ?? '')
    const provider = deps.db
      .prepare('SELECT id FROM model_providers WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(providerId, companyId)
    if (!provider) throw new EabError(EC.VALIDATION, '供应商不存在或不属于当前公司')

    const name = String(req.body?.name ?? '').trim()
    const modelKey = String(req.body?.modelKey ?? '').trim()
    if (!name) throw new EabError(EC.VALIDATION, '模型显示名不能为空')
    if (!modelKey) throw new EabError(EC.VALIDATION, '模型标识（vendor model id）不能为空')

    const dup = deps.db
      .prepare('SELECT id FROM models WHERE company_id = ? AND name = ? AND deleted_at IS NULL')
      .get(companyId, name)
    if (dup) throw new EabError(EC.VALIDATION, `同名模型已存在：${name}`)

    const roles = req.body?.roles === undefined ? [] : req.body.roles
    if (!Array.isArray(roles)) throw new EabError(EC.VALIDATION, 'roles 必须是数组')
    const known = deps.db
      .prepare('SELECT code FROM roles WHERE company_id = ? AND deleted_at IS NULL')
      .all(companyId) as unknown as Array<{ code: string }>
    const unknown = roles.map(String).filter((code) => !known.some((row) => row.code === code))
    if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知角色：${unknown.join('、')}`)

    const tags = req.body?.tags === undefined ? [] : req.body.tags
    if (!Array.isArray(tags)) throw new EabError(EC.VALIDATION, 'tags 必须是数组')
    const capabilities = validateCapabilityList(req.body?.capabilities) ?? tags.map(String)
    const endpointKind = validateEndpointKind(req.body?.endpointKind) ??
      (capabilities.includes('embedding')
        ? 'embeddings'
        : capabilities.includes('rerank')
          ? 'rerank'
          : capabilities.includes('video')
            ? 'video'
            : capabilities.includes('audio')
              ? 'asr'
              : 'chat')
    const inputModalities =
      stringArrayField(req.body?.inputModalities, 'inputModalities') ??
      (capabilities.some((item) => item === 'vision' || item === 'multimodal')
        ? ['text', 'image']
        : capabilities.includes('audio')
          ? ['audio']
          : capabilities.includes('video')
            ? ['text', 'video']
            : ['text'])
    const outputModalities = stringArrayField(req.body?.outputModalities, 'outputModalities') ?? ['text']
    const maxContext = optionalIntField(req.body?.maxContext, 'maxContext') ?? null
    const maxOutputTokens = optionalIntField(req.body?.maxOutputTokens, 'maxOutputTokens') ?? null
    assertModelTokenLimits(maxContext, maxOutputTokens, endpointKind)
    const contextCompression = req.body?.contextCompression === false ? 0 : 1
    const embeddingDim = optionalIntField(req.body?.embeddingDim, 'embeddingDim') ?? null
    const inputPriceMicrosPerMillion = nonNegativeIntField(
      req.body?.inputPriceMicrosPerMillion,
      'inputPriceMicrosPerMillion',
    ) ?? 0
    const outputPriceMicrosPerMillion = nonNegativeIntField(
      req.body?.outputPriceMicrosPerMillion,
      'outputPriceMicrosPerMillion',
    ) ?? 0
    const config = normalizeModelConfig(
      req.body?.config && typeof req.body.config === 'object' ? req.body.config : {},
    )
    const priority = Number(req.body?.priority ?? 10)
    if (!Number.isFinite(priority)) throw new EabError(EC.VALIDATION, 'priority 必须是数字')

    const id = `model_${randomUUID()}`
    const now = Date.now()
    deps.db
      .prepare(
        `INSERT INTO models
           (id, company_id, provider_id, name, model_key, tags, capabilities, endpoint_kind,
            input_modalities, output_modalities, max_context, max_output_tokens, context_compression,
            embedding_dim, input_price_micros_per_million, output_price_micros_per_million,
            config_json, roles, priority, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        companyId,
        providerId,
        name,
        modelKey,
        JSON.stringify(tags.map(String)),
        JSON.stringify(capabilities.map(String)),
        endpointKind,
        JSON.stringify(inputModalities),
        JSON.stringify(outputModalities),
        maxContext,
        maxOutputTokens,
        contextCompression,
        embeddingDim,
        inputPriceMicrosPerMillion,
        outputPriceMicrosPerMillion,
        JSON.stringify(config),
        JSON.stringify(roles.map(String)),
        Math.trunc(priority),
        req.body?.enabled === false ? 0 : 1,
        now,
        now,
      )
    await modelCatalogChanged(companyId)
    return ok({
      model: {
        id,
        name,
        modelKey,
        providerId,
        roles,
        tags,
        capabilities,
        endpointKind,
        inputModalities,
        outputModalities,
        maxContext,
        maxOutputTokens,
        contextCompression: contextCompression !== 0,
        embeddingDim,
        inputPriceMicrosPerMillion,
        outputPriceMicrosPerMillion,
        config,
        thinking: thinkingConfigOf(config),
        priority: Math.trunc(priority),
      },
    })
  })
  app.patch<{
    Params: { id: string }
    Body: {
      name?: string
      modelKey?: string
      tags?: string[]
      capabilities?: string[]
      endpointKind?: string
      inputModalities?: string[]
      outputModalities?: string[]
      maxContext?: number | null
      maxOutputTokens?: number | null
      contextCompression?: boolean
      embeddingDim?: number | null
      inputPriceMicrosPerMillion?: number
      outputPriceMicrosPerMillion?: number
      config?: Record<string, unknown>
      roles?: string[]
      priority?: number
      enabled?: boolean
      providerId?: string
    }
  }>('/api/console/models/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const id = String(req.params.id)
    const row = deps.db
      .prepare(
        `SELECT id, provider_id, name, model_key, tags, capabilities, endpoint_kind,
                input_modalities, output_modalities, max_context, max_output_tokens,
                context_compression, embedding_dim,
                input_price_micros_per_million, output_price_micros_per_million, config_json,
                roles, priority, enabled
           FROM models WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
      )
      .get(id, companyId) as
      | {
          id: string
          provider_id: string
          name: string
          model_key: string
          tags: string | null
          capabilities: string | null
          endpoint_kind: string | null
          input_modalities: string | null
          output_modalities: string | null
          max_context: number | null
          max_output_tokens: number | null
          context_compression: number | null
          embedding_dim: number | null
          input_price_micros_per_million: number | null
          output_price_micros_per_million: number | null
          config_json: string | null
          roles: string | null
          priority: number
          enabled: number
        }
      | undefined
    if (!row) throw new EabError(EC.NOT_FOUND, '模型不存在')

    const name = req.body?.name === undefined ? row.name : String(req.body.name).trim()
    const modelKey = req.body?.modelKey === undefined ? row.model_key : String(req.body.modelKey).trim()
    if (!name || !modelKey) throw new EabError(EC.VALIDATION, '模型显示名与模型标识都不能为空')
    const providerId = req.body?.providerId === undefined ? row.provider_id : String(req.body.providerId)
    const provider = deps.db
      .prepare('SELECT id FROM model_providers WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(providerId, companyId)
    if (!provider) throw new EabError(EC.VALIDATION, '供应商不存在或不属于当前公司')

    let roles = parseList(row.roles)
    if (req.body?.roles !== undefined) {
      if (!Array.isArray(req.body.roles)) throw new EabError(EC.VALIDATION, 'roles 必须是数组')
      roles = req.body.roles.map(String)
      const known = deps.db
        .prepare('SELECT code FROM roles WHERE company_id = ? AND deleted_at IS NULL')
        .all(companyId) as unknown as Array<{ code: string }>
      const unknown = roles.filter((code) => !known.some((item) => item.code === code))
      if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知角色：${unknown.join('、')}`)
    }
    let tags = parseList(row.tags)
    if (req.body?.tags !== undefined) {
      if (!Array.isArray(req.body.tags)) throw new EabError(EC.VALIDATION, 'tags 必须是数组')
      tags = req.body.tags.map(String)
    }
    const capabilities =
      validateCapabilityList(req.body?.capabilities) ??
      (row.capabilities ? parseList(row.capabilities) : tags)
    const endpointKind =
      validateEndpointKind(req.body?.endpointKind) ??
      row.endpoint_kind ??
      (capabilities.includes('embedding')
        ? 'embeddings'
        : capabilities.includes('rerank')
          ? 'rerank'
          : capabilities.includes('video')
            ? 'video'
            : capabilities.includes('audio')
              ? 'asr'
              : 'chat')
    const inputModalities =
      stringArrayField(req.body?.inputModalities, 'inputModalities') ??
      parseList(row.input_modalities)
    const outputModalities =
      stringArrayField(req.body?.outputModalities, 'outputModalities') ??
      parseList(row.output_modalities)
    const maxContext =
      req.body?.maxContext === undefined
        ? row.max_context ?? null
        : optionalIntField(req.body.maxContext, 'maxContext') ?? null
    const maxOutputTokens =
      req.body?.maxOutputTokens === undefined
        ? row.max_output_tokens ?? null
        : optionalIntField(req.body.maxOutputTokens, 'maxOutputTokens') ?? null
    assertModelTokenLimits(maxContext, maxOutputTokens, endpointKind)
    const contextCompression =
      req.body?.contextCompression === undefined
        ? row.context_compression === null || Number(row.context_compression) !== 0
        : req.body.contextCompression !== false
    const embeddingDim =
      req.body?.embeddingDim === undefined
        ? row.embedding_dim ?? null
        : optionalIntField(req.body.embeddingDim, 'embeddingDim') ?? null
    const inputPriceMicrosPerMillion =
      req.body?.inputPriceMicrosPerMillion === undefined
        ? Number(row.input_price_micros_per_million ?? 0) || 0
        : nonNegativeIntField(req.body.inputPriceMicrosPerMillion, 'inputPriceMicrosPerMillion') ?? 0
    const outputPriceMicrosPerMillion =
      req.body?.outputPriceMicrosPerMillion === undefined
        ? Number(row.output_price_micros_per_million ?? 0) || 0
        : nonNegativeIntField(req.body.outputPriceMicrosPerMillion, 'outputPriceMicrosPerMillion') ?? 0
    const config = normalizeModelConfig(
      req.body?.config && typeof req.body.config === 'object'
        ? req.body.config
        : parseObject(row.config_json),
    )
    const priority = req.body?.priority === undefined ? Number(row.priority) : Number(req.body.priority)
    if (!Number.isFinite(priority)) throw new EabError(EC.VALIDATION, 'priority 必须是数字')
    const enabled = req.body?.enabled === undefined ? row.enabled === 1 : req.body.enabled

    deps.db
      .prepare(
        `UPDATE models
            SET provider_id = ?, name = ?, model_key = ?, tags = ?, capabilities = ?, endpoint_kind = ?,
                input_modalities = ?, output_modalities = ?, max_context = ?, max_output_tokens = ?,
                context_compression = ?, embedding_dim = ?,
                input_price_micros_per_million = ?, output_price_micros_per_million = ?,
                config_json = ?, roles = ?, priority = ?, enabled = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        providerId,
        name,
        modelKey,
        JSON.stringify(tags),
        JSON.stringify(capabilities),
        endpointKind,
        JSON.stringify(inputModalities),
        JSON.stringify(outputModalities),
        maxContext,
        maxOutputTokens,
        contextCompression ? 1 : 0,
        embeddingDim,
        inputPriceMicrosPerMillion,
        outputPriceMicrosPerMillion,
        JSON.stringify(config),
        JSON.stringify(roles),
        Math.trunc(priority),
        enabled ? 1 : 0,
        Date.now(),
        id,
      )
    await modelCatalogChanged(companyId)
    return ok({
      model: {
        id,
        name,
        modelKey,
        providerId,
        roles,
        tags,
        capabilities,
        endpointKind,
        inputModalities,
        outputModalities,
        maxContext,
        maxOutputTokens,
        contextCompression,
        embeddingDim,
        inputPriceMicrosPerMillion,
        outputPriceMicrosPerMillion,
        config,
        thinking: thinkingConfigOf(config),
        priority: Math.trunc(priority),
        enabled,
      },
    })
  })

  app.put<{
    Params: { id: string }
    Body: {
      roles?: string[]
    }
  }>(
    '/api/console/models/:id/plugin-settings',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const id = String(req.params.id)
      const model = listAllPluginModels(companyId).find((item) => item.id === id)
      if (!model) throw new EabError(EC.NOT_FOUND, '插件模型不存在、插件已停用或尚未完成注册')
      const current = loadPluginModelSettingsMap(deps.db, companyId).get(id)
      if (req.body?.roles !== undefined && !Array.isArray(req.body.roles)) {
        throw new EabError(EC.VALIDATION, 'roles 必须是数组')
      }
      const roles = req.body?.roles === undefined
        ? current?.roles ?? [...DEFAULT_PLUGIN_MODEL_ROLES]
        : [...new Set(req.body.roles.map(String).filter(Boolean))]
      if (roles.length > 0) {
        const known = deps.db
          .prepare('SELECT code FROM roles WHERE company_id = ? AND deleted_at IS NULL')
          .all(companyId) as unknown as Array<{ code: string }>
        const unknown = roles.filter((code) => !known.some((item) => item.code === code))
        if (unknown.length > 0) throw new EabError(EC.VALIDATION, `未知角色：${unknown.join('、')}`)
      }
      savePluginModelSettings(deps.db, companyId, id, { roles })
      await modelCatalogChanged(companyId)
      return ok({
        model: {
          id,
          roles,
          maxContext: model.maxContext,
          maxOutputTokens: model.maxOutputTokens,
          contextCompression: model.contextCompression,
        },
      })
    },
  )

  app.delete<{ Params: { id: string } }>('/api/console/models/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const id = String(req.params.id)
    const row = deps.db
      .prepare('SELECT id FROM models WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .get(id, companyId)
    if (!row) throw new EabError(EC.NOT_FOUND, '模型不存在')
    deps.db.prepare('UPDATE models SET deleted_at = ?, updated_at = ? WHERE id = ?').run(Date.now(), Date.now(), id)
    await modelCatalogChanged(companyId)
    return ok({ deleted: true })
  })

  app.post<{
    Params: { id: string }
    Body: { concurrency?: number; requests?: number; prompt?: string; maxTokens?: number }
  }>('/api/console/models/:id/stress-test', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const modelId = String(req.params.id)
    const model = deps.db
      .prepare(
        `SELECT m.id, m.name, m.model_key, m.endpoint_kind, m.enabled,
                p.kind AS provider_kind, p.name AS provider_name, p.status AS provider_status
           FROM models m
           JOIN model_providers p ON p.id = m.provider_id
          WHERE m.id = ? AND m.company_id = ? AND m.deleted_at IS NULL AND p.deleted_at IS NULL`,
      )
      .get(modelId, companyId) as
      | {
          id: string
          name: string
          model_key: string
          endpoint_kind: string | null
          enabled: number
          provider_kind: string
          provider_name: string
          provider_status: string
        }
      | undefined
    if (!model) throw new EabError(EC.NOT_FOUND, '模型不存在')
    if (model.enabled !== 1) throw new EabError(EC.VALIDATION, '这个模型已停用，先启用再做压测')
    if (model.provider_status !== 'active') throw new EabError(EC.VALIDATION, '供应商已停用，先启用再做压测')
    if ((model.endpoint_kind ?? 'chat') !== 'chat') {
      throw new EabError(EC.VALIDATION, '压测目前只支持对话模型；向量、重排、语音和视频模型不适用')
    }
    if (model.provider_kind === 'demo') {
      throw new EabError(EC.VALIDATION, '演示回声模型没有真实上游，不能做压力测试')
    }

    const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
      const number = Number(value)
      if (!Number.isFinite(number)) return fallback
      return Math.min(max, Math.max(min, Math.trunc(number)))
    }
    const total = clampInt(req.body?.requests, 1, 100, 10)
    const concurrency = Math.min(total, clampInt(req.body?.concurrency, 1, 20, 3))
    const prompt = String(req.body?.prompt ?? '').trim() || '请只回复 OK。'
    if (prompt.length > 2000) throw new EabError(EC.VALIDATION, '测试提示词最多 2000 字')
    const maxTokens = clampInt(req.body?.maxTokens, 16, 512, 128)

    const jobId = `stress_${randomUUID()}`
    const state = createModelStressState(total, concurrency)
    stressJobs.set(jobId, { companyId, modelId, modelName: model.name, state })
    for (const [key, job] of stressJobs) {
      if (stressJobs.size <= 32) break
      if (!job.state.running && job.companyId === companyId) stressJobs.delete(key)
    }

    void runModelStress(state, async () => {
      const result = await callModel(deps.db, deps.config.dbPath, companyId, modelId, [
        { role: 'user' as const, content: prompt },
      ], maxTokens)
      if (!result) throw new EabError(EC.UPSTREAM, '模型没有返回真实结果')
      if (!result.text.trim()) throw new EabError(EC.UPSTREAM, '模型返回了空正文')
      return result
    }).catch((error) => {
      state.running = false
      state.finishedAt = Date.now()
      state.errors.push({
        index: state.completed,
        code: error instanceof EabError ? error.code : 'EAB_STRESS_FAILED',
        message: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      })
    })

    return ok({
      jobId,
      status: 'running',
      model: {
        id: model.id,
        name: model.name,
        modelKey: model.model_key,
        providerName: model.provider_name,
        providerKind: model.provider_kind,
      },
      total,
      concurrency,
      prompt,
      maxTokens,
      startedAt: state.startedAt,
    })
  })

  app.get<{ Params: { jobId: string } }>('/api/console/model-stress-tests/:jobId', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const job = stressJobs.get(String(req.params.jobId))
    if (!job || job.companyId !== companyId) throw new EabError(EC.NOT_FOUND, '压测任务不存在或已过期')
    return ok({
      jobId: req.params.jobId,
      modelId: job.modelId,
      modelName: job.modelName,
      ...modelStressSnapshot(job.state),
    })
  })

  /* ---------------- 模型用途路由：把"要干什么"绑定到"哪个模型" ---------------- */

  app.get('/api/console/model-routes', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const rows = deps.db
      .prepare(
        `SELECT r.id, r.purpose, r.model_id, r.priority, r.enabled,
                m.name AS model_name, m.model_key, m.endpoint_kind
           FROM model_routes r
           JOIN models m ON m.id = r.model_id
          WHERE r.company_id = ? AND r.deleted_at IS NULL AND m.deleted_at IS NULL
          ORDER BY r.purpose, r.priority DESC`,
      )
      .all(companyId) as unknown as Array<{
      id: string
      purpose: string
      model_id: string
      priority: number
      enabled: number
      model_name: string
      model_key: string
      endpoint_kind: string | null
    }>
    const bound = new Map(rows.filter((row) => row.enabled === 1).map((row) => [row.purpose, row]))
    return ok({
      companyId,
      purposes: MODEL_ROUTE_PURPOSES,
      capabilities: MODEL_CAPABILITIES,
      endpointKinds: MODEL_ENDPOINT_KINDS,
      routes: MODEL_ROUTE_PURPOSES.map((item) => {
        const explicit = bound.get(item.purpose)
        const effective = explainModelRoute(deps.db, companyId, item.purpose)
        return {
          ...item,
          boundModelId: explicit?.model_id ?? null,
          boundModelName: explicit?.model_name ?? null,
          boundModelKey: explicit?.model_key ?? null,
          effectiveModelId: effective.model?.id ?? null,
          effectiveModelName: effective.model?.name ?? null,
          effectiveModelKey: effective.model?.modelKey ?? null,
          effectiveEndpointKind: effective.model?.endpointKind ?? null,
          source: effective.source,
        }
      }),
    })
  })

  app.put<{
    Params: { purpose: string }
    Body: { modelId?: string | null }
  }>('/api/console/model-routes/:purpose', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const purpose = String(req.params.purpose)
    if (!MODEL_ROUTE_PURPOSES.some((item) => item.purpose === purpose)) {
      throw new EabError(EC.VALIDATION, `未知用途：${purpose}`)
    }

    const modelId = req.body?.modelId === undefined || req.body.modelId === null || req.body.modelId === ''
      ? null
      : String(req.body.modelId)
    const now = Date.now()

    if (modelId) {
      const model = findModelById(deps.db, companyId, modelId)
      if (!model) throw new EabError(EC.NOT_FOUND, '模型不存在、已停用或所属供应商已停用')
      if (!modelSupportsPurpose(model, purpose)) {
        throw new EabError(EC.VALIDATION, `模型「${model.name}」不支持用途「${purpose}」`, {
          hint: '请检查模型的能力标签与 endpointKind：向量用途要选 embedding 模型，语音转写要选 endpointKind=asr 的模型。',
        })
      }
    }

    // 只有校验通过才动旧绑定：避免"改错一次把原来好用的路由也清掉"。
    deps.db
      .prepare('UPDATE model_routes SET deleted_at = ?, updated_at = ? WHERE company_id = ? AND purpose = ? AND deleted_at IS NULL')
      .run(now, now, companyId, purpose)

    if (modelId) {
      deps.db
        .prepare(
          `INSERT INTO model_routes
             (id, company_id, purpose, model_id, priority, enabled, config_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 10, 1, '{}', ?, ?)`,
        )
        .run(`route_${randomUUID()}`, companyId, purpose, modelId, now, now)
    }

    const effective = explainModelRoute(deps.db, companyId, purpose)
    return ok({
      purpose,
      boundModelId: modelId,
      effectiveModelId: effective.model?.id ?? null,
      effectiveModelName: effective.model?.name ?? null,
      source: effective.source,
    })
  })

  /* ---------------- 渠道接入配置（飞书 / 钉钉 / 企业微信） ---------------- */

  const CHANNEL_PROVIDERS = new Set(['feishu', 'dingtalk', 'wecom'])
  const CHANNEL_LABEL: Record<string, string> = { feishu: '飞书', dingtalk: '钉钉', wecom: '企业微信' }

  function signWebhook(provider: string, secret: string): Record<string, string> {
    if (!secret) return {}
    const timestamp = String(Date.now())
    if (provider === 'dingtalk') {
      const sign = encodeURIComponent(
        createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64'),
      )
      return { timestamp, sign }
    }
    if (provider === 'feishu') {
      const sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
      return { timestamp, sign }
    }
    return {}
  }

  async function sendWebhook(
    provider: string,
    url: string,
    secret: string,
    text: string,
  ): Promise<{ ok: boolean; status: number; message: string }> {
    const sign = signWebhook(provider, secret)
    let target = url
    let body: Record<string, unknown>
    if (provider === 'dingtalk') {
      const query = new URLSearchParams(sign).toString()
      target = `${url}${url.includes('?') ? '&' : '?'}${query}`
      body = { msgtype: 'text', text: { content: text } }
    } else if (provider === 'feishu') {
      body = { msg_type: 'text', content: { text }, ...sign }
    } else {
      body = { msgtype: 'text', text: { content: text } }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const response = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      clearTimeout(timer)
      const raw = await response.text()
      return {
        ok: response.ok,
        status: response.status,
        message: raw.slice(0, 240) || `HTTP ${response.status}`,
      }
    } catch (error) {
      clearTimeout(timer)
      return { ok: false, status: 0, message: `连不上：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  app.get('/api/console/channels', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    // 回调令牌：渠道配置还没保存过也要有，否则企业后台没法配回调地址
    const insertChannel = deps.db.prepare(
      `INSERT OR IGNORE INTO channel_configs (id, company_id, provider, enabled, status, sync_mode, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'unconfigured', 'off', ?, ?)`,
    )
    const ensureToken = deps.db.prepare(
      `UPDATE channel_configs SET callback_token = ?
        WHERE company_id = ? AND provider = ? AND (callback_token IS NULL OR callback_token = '')`,
    )
    const now = Date.now()
    for (const provider of ['feishu', 'dingtalk', 'wecom']) {
      insertChannel.run(`ch_${randomUUID()}`, companyId, provider, now, now)
      ensureToken.run(randomUUID().replace(/-/g, ''), companyId, provider)
    }
    const rows = deps.db
      .prepare(
        `SELECT provider, enabled, status, app_id, agent_id, corp_id, secret_ref,
                webhook_url, webhook_secret_ref, callback_token, encoding_aes_key_ref,
                tenant_id, tenant_name, bound_at
           FROM channel_configs WHERE company_id = ?`,
      )
      .all(companyId) as unknown as Array<{
      provider: string
      enabled: number
      status: string
      app_id: string | null
      agent_id: string | null
      corp_id: string | null
      secret_ref: string | null
      webhook_url: string | null
      webhook_secret_ref: string | null
      callback_token: string | null
      encoding_aes_key_ref: string | null
      tenant_id: string | null
      tenant_name: string | null
      bound_at: number | null
    }>
    const byProvider = new Map(rows.map((row) => [row.provider, row]))
    const org = deps.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM departments d
             WHERE d.company_id = ? AND d.deleted_at IS NULL) AS departments,
           (SELECT COUNT(*) FROM departments d
             WHERE d.company_id = ? AND d.deleted_at IS NULL AND d.channel_dept_id IS NOT NULL) AS channel_departments,
           (SELECT COUNT(*) FROM departments d
             WHERE d.company_id = ? AND d.deleted_at IS NULL AND d.id LIKE 'd_dingtalk_%') AS dingtalk_departments,
           (SELECT COUNT(*) FROM users u
             WHERE u.company_id = ? AND u.deleted_at IS NULL) AS members,
           (SELECT COUNT(*) FROM users u
             WHERE u.company_id = ? AND u.deleted_at IS NULL AND u.id LIKE 'u_dingtalk_%') AS dingtalk_members`,
      )
      .get(companyId, companyId, companyId, companyId, companyId) as {
      departments: number
      channel_departments: number
      dingtalk_departments: number
      members: number
      dingtalk_members: number
    }
    // 回调挂在对话端口上（控制台开在管理端口），地址只能服务端拼。
    const callbackBase = (
      process.env.EAB_PUBLIC_URL?.trim() || `http://${req.hostname}:${deps.config.port}`
    ).replace(/\/+$/, '')
    const organization = {
      departments: Number(org.departments),
      channelDepartments: Number(org.channel_departments),
      dingtalkDepartments: Number(org.dingtalk_departments),
      dingtalkMembers: Number(org.dingtalk_members),
      members: Number(org.members),
      source:
        Number(org.dingtalk_departments) > 0
          ? 'dingtalk'
          : Number(org.channel_departments) > 0
            ? 'channel'
            : Number(org.departments) > 1 || Number(org.members) > 0
              ? 'local'
              : 'empty',
    }
    // 钉钉是主动连网关的长连接，“已绑定”不等于机器人能收消息；
    // 把 Stream 的 connected / registered / error 一并交给控制台，避免静默失联。
    const dingTalkStream = await import('../dingtalk-bot.js')
      .then((bot) => bot.dingTalkStreamStatus())
      .catch(() => null)
    // 飞书也是主动连开放平台的长连接；绑定成功但事件订阅/权限没配时，
    // 控制台必须能看到“已连接但 0 条事件”，而不是只显示已绑定。
    const feishuBot = await import('../feishu-bot.js').catch(() => null)
    const feishuStream = feishuBot?.feishuStreamStatus() ?? null
    // 动态读取开放平台真实订阅/权限，长连接正常也不代表会收到消息事件。
    const feishuCheck =
      feishuBot && rows.some((row) => row.provider === 'feishu' && row.enabled && row.status === 'bound')
        ? await feishuBot.checkFeishuSetup(deps).catch(() => null)
        : null
    return ok({
      autoSync: {
        enabled: true,
        intervalMs: resolveOrgSyncIntervalMs(),
      },
      organization,
      // 控制台开在管理端口（默认 8788），回调却挂在对话端口（默认 8787），
      // 所以回调地址必须由服务端拼，不能用前端 location.origin。
      callbackBase,
      channels: ['feishu', 'dingtalk', 'wecom'].map((provider) => {
        const row = byProvider.get(provider)
        return {
          provider,
          label: CHANNEL_LABEL[provider],
          enabled: Boolean(row?.enabled),
          status: row?.status ?? 'unconfigured',
          appId: row?.app_id ?? '',
          agentId: row?.agent_id ?? '',
          corpId: row?.corp_id ?? '',
          appSecretConfigured: secretConfigured(deps.config.dbPath, row?.secret_ref),
          webhookUrl: row?.webhook_url ?? '',
          webhookSecretConfigured: secretConfigured(deps.config.dbPath, row?.webhook_secret_ref),
          tenantName: row?.tenant_name ?? '',
          tenantId: row?.tenant_id ?? '',
          bound: Boolean(row?.tenant_id),
          callbackPath: `/api/channel/webhooks/${provider}`,
          callbackUrl: `${callbackBase}/api/channel/webhooks/${provider}`,
          callbackToken: row?.callback_token ?? '',
          // 企微回调是加密模式，这条只回“配没配”，不回密钥本身。
          encodingAesKeyConfigured: secretConfigured(deps.config.dbPath, row?.encoding_aes_key_ref),
          stream: provider === 'dingtalk' ? dingTalkStream : provider === 'feishu' ? feishuStream : null,
          feishuCheck: provider === 'feishu' ? feishuCheck : null,
        }
      }),
    })
  })

  app.post<{
    Params: { provider: string }
    Body: {
      appId?: string
      agentId?: string
      corpId?: string
      appSecret?: string
      webhookUrl?: string
      webhookSecret?: string
      /** 企业微信回调加密密钥（43 位），只在企微渠道有意义 */
      encodingAesKey?: string
      enabled?: boolean
    }
  }>('/api/console/channels/:provider', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const provider = String(req.params.provider)
    if (!CHANNEL_PROVIDERS.has(provider)) throw new EabError(EC.VALIDATION, `不支持的渠道：${provider}`)

    const existing = deps.db
      .prepare(
        `SELECT id, secret_ref, webhook_secret_ref, callback_token, encoding_aes_key_ref, enabled, status
           FROM channel_configs WHERE company_id = ? AND provider = ?`,
      )
      .get(companyId, provider) as
      | {
          id: string
          secret_ref: string | null
          webhook_secret_ref: string | null
          callback_token: string | null
          encoding_aes_key_ref: string | null
          enabled: number
          status: string
        }
      | undefined

    const appId = String(req.body?.appId ?? '').trim().slice(0, 120)
    const agentId = String(req.body?.agentId ?? '').trim().slice(0, 120)
    const corpId = String(req.body?.corpId ?? '').trim().slice(0, 120)
    const webhookUrl = String(req.body?.webhookUrl ?? '').trim().slice(0, 500)
    if (webhookUrl && !/^https?:\/\//.test(webhookUrl)) {
      throw new EabError(EC.VALIDATION, 'Webhook 必须是 http(s) 地址')
    }

    let secretRef = existing?.secret_ref ?? null
    const appSecret = String(req.body?.appSecret ?? '').trim()
    if (appSecret) {
      secretRef = storeSecret(deps.config.dbPath, secretRef, appSecret, `EAB_${provider.toUpperCase()}_APP_SECRET`)
    }
    let webhookSecretRef = existing?.webhook_secret_ref ?? null
    const webhookSecret = String(req.body?.webhookSecret ?? '').trim()
    if (webhookSecret) {
      webhookSecretRef = storeSecret(
        deps.config.dbPath,
        webhookSecretRef,
        webhookSecret,
        `EAB_${provider.toUpperCase()}_WEBHOOK_SECRET`,
      )
    }

    // 企微 EncodingAESKey 必须 43 位，长度不对直接拒，避免把错 key 存进去后回调全 500。
    let encodingAesKeyRef = existing?.encoding_aes_key_ref ?? null
    const encodingAesKey = String(req.body?.encodingAesKey ?? '').trim()
    if (encodingAesKey) {
      if (provider !== 'wecom') throw new EabError(EC.VALIDATION, '只有企业微信需要 EncodingAESKey')
      if (encodingAesKey.length !== 43) throw new EabError(EC.VALIDATION, 'EncodingAESKey 必须是 43 位')
      encodingAesKeyRef = storeSecret(
        deps.config.dbPath,
        encodingAesKeyRef,
        encodingAesKey,
        'EAB_WECOM_ENCODING_AES_KEY',
      )
    }

    const callbackToken = existing?.callback_token ?? randomUUID().replace(/-/g, '')
    const enabled = req.body?.enabled === undefined ? Boolean(existing?.enabled) : req.body.enabled
    // 企业微信只填 corpId + agentId + 密钥，没有 appId；只认 appId 会把它判成未配置。
    const configured = Boolean(appId || webhookUrl || corpId || agentId)
    // 已绑定的渠道改 AppSecret 时不能把 status 退回 configured，
    // 否则飞书/钉钉长连接会因“未绑定”直接停掉。
    const status =
      existing?.status === 'bound' ? 'bound' : configured ? 'configured' : 'unconfigured'
    const now = Date.now()
    const id = existing?.id ?? `ch_${randomUUID()}`

    if (existing) {
      deps.db
        .prepare(
          `UPDATE channel_configs
              SET app_id = ?, agent_id = ?, corp_id = ?, secret_ref = ?, webhook_url = ?,
                  webhook_secret_ref = ?, callback_token = ?, encoding_aes_key_ref = ?, enabled = ?, status = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(
          appId || null,
          agentId || null,
          corpId || null,
          secretRef,
          webhookUrl || null,
          webhookSecretRef,
          callbackToken,
          encodingAesKeyRef,
          enabled ? 1 : 0,
          status,
          now,
          id,
        )
    } else {
      deps.db
        .prepare(
          `INSERT INTO channel_configs
             (id, company_id, provider, enabled, status, app_id, agent_id, corp_id, secret_ref,
              webhook_url, webhook_secret_ref, callback_token, encoding_aes_key_ref, sync_mode, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
        )
        .run(
          id,
          companyId,
          provider,
          enabled ? 1 : 0,
          status,
          appId || null,
          agentId || null,
          corpId || null,
          secretRef,
          webhookUrl || null,
          webhookSecretRef,
          callbackToken,
          encodingAesKeyRef,
          now,
          now,
        )
    }

    if (provider === 'feishu') {
      // 改 App ID/Secret 后不重启进程也能切换长连接；失败不阻塞保存结果。
      void import('../feishu-bot.js')
        .then((bot) => bot.refreshFeishuStream(deps))
        .catch((error) => console.warn('[eab] 保存飞书配置后启动长连接失败：', (error as Error).message))
    }

    return ok({
      channel: {
        provider,
        label: CHANNEL_LABEL[provider],
        status,
        enabled,
        appSecretConfigured: secretConfigured(deps.config.dbPath, secretRef),
        webhookSecretConfigured: secretConfigured(deps.config.dbPath, webhookSecretRef),
        encodingAesKeyConfigured: secretConfigured(deps.config.dbPath, encodingAesKeyRef),
        callbackPath: `/api/channel/webhooks/${provider}`,
        callbackToken,
      },
    })
  })

  async function testChannelCredentials(
    provider: string,
    appId: string | null,
    appSecret: string | null,
    corpId: string | null,
  ): Promise<{ tested: boolean; ok: boolean; message: string }> {
    if (provider === 'wecom') {
      if (!corpId || !appSecret) return { tested: false, ok: false, message: '未填写企业 ID 或应用密钥' }
      try {
        const url = new URL('https://qyapi.weixin.qq.com/cgi-bin/gettoken')
        url.searchParams.set('corpid', corpId)
        url.searchParams.set('corpsecret', appSecret)
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
        const data = (await res.json()) as { errcode?: number; errmsg?: string }
        if (data.errcode === 0) return { tested: true, ok: true, message: '企业微信应用凭证有效' }
        return {
          tested: true,
          ok: false,
          message: `企业微信返回错误 ${data.errcode ?? res.status}：${data.errmsg ?? '未知错误'}`,
        }
      } catch (err) {
        return { tested: true, ok: false, message: `请求企业微信失败：${(err as Error).message}` }
      }
    }
    if (!appId || !appSecret) return { tested: false, ok: false, message: '未填写应用凭证或密钥' }
    if (provider === 'feishu') {
      try {
        const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
          signal: AbortSignal.timeout(8000),
        })
        const data = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string }
        if (data.code === 0 && data.tenant_access_token) {
          return { tested: true, ok: true, message: '飞书应用凭证有效，可继续授权通讯录' }
        }
        return { tested: true, ok: false, message: `飞书返回错误 ${data.code ?? res.status}：${data.msg ?? '未知错误'}` }
      } catch (err) {
        return { tested: true, ok: false, message: `请求飞书失败：${(err as Error).message}` }
      }
    }
    if (provider === 'dingtalk') {
      try {
        const res = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ appKey: appId, appSecret }),
          signal: AbortSignal.timeout(8000),
        })
        const data = (await res.json()) as { accessToken?: string; message?: string }
        if (data.accessToken) return { tested: true, ok: true, message: '钉钉应用凭证有效' }
        return { tested: true, ok: false, message: `钉钉返回错误 ${res.status}：${data.message ?? '未知错误'}` }
      } catch (err) {
        return { tested: true, ok: false, message: `请求钉钉失败：${(err as Error).message}` }
      }
    }
    return { tested: false, ok: false, message: '该渠道暂不支持凭证测试' }
  }

  app.post<{ Params: { provider: string }; Body: { text?: string; publicUrl?: string } }>(
    '/api/console/channels/:provider/test',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const provider = String(req.params.provider)
      if (!CHANNEL_PROVIDERS.has(provider)) throw new EabError(EC.VALIDATION, `不支持的渠道：${provider}`)
      const row = deps.db
        .prepare(
          `SELECT app_id, corp_id, secret_ref, webhook_url, webhook_secret_ref, status
             FROM channel_configs WHERE company_id = ? AND provider = ?`,
        )
        .get(companyId, provider) as
        | {
            app_id: string | null
            corp_id: string | null
            secret_ref: string | null
            webhook_url: string | null
            webhook_secret_ref: string | null
            status: string
          }
        | undefined

      const appSecret = resolveSecret(deps.config.dbPath, row?.secret_ref)

      /**
       * 企微只发 access_token 探针太弱：_Secret、AgentId、EncodingAESKey、Token、
       * 公网地址、成员绑定任何一项错，员工发消息都表现为“没反应”。
       * 所以 wecom 的「测试连接」直接跑整套自检，逐项告诉管理员错在哪。
       */
      if (provider === 'wecom') {
        const { checkWeComSetup } = await import('../wecom-check.js')
        // 控制台在管理端口，回调在对话端口：前端给不出正确的公网地址，
        // 只认显式传参（脚本/探针）或 EAB_PUBLIC_URL，否则按本机对话端口兜底。
        const publicUrl =
          String(req.body?.publicUrl ?? '').trim() ||
          process.env.EAB_PUBLIC_URL?.trim() ||
          `http://${req.hostname}:${deps.config.port}`
        const check = await checkWeComSetup(deps, { publicUrl, force: true })
        return ok({
          ok: check.ok,
          tested: true,
          status: null,
          message: check.message,
          response: null,
          credential: { tested: true, ok: check.ok, message: check.message },
          check,
        })
      }

      const credential = await testChannelCredentials(provider, row?.app_id ?? null, appSecret, row?.corp_id ?? null)
      const text = String(req.body?.text ?? '').trim() || `EAB 渠道连通性测试 · ${new Date().toLocaleString('zh-CN')}`

      if (row?.webhook_url) {
        const result = await sendWebhook(
          provider,
          row.webhook_url,
          resolveSecret(deps.config.dbPath, row.webhook_secret_ref),
          text,
        )
        const prefix = credential.tested ? `${credential.ok ? '✓' : '✗'} ${credential.message}；` : ''
        return ok({
          ok: result.ok,
          tested: true,
          status: result.status,
          message: `${prefix}群机器人${result.ok ? '已收到测试消息' : `发送失败：${result.message}`}`,
          response: result.message,
          credential,
        })
      }
      if (credential.tested) {
        return ok({
          ok: credential.ok,
          tested: true,
          status: null,
          message: credential.message,
          response: null,
          credential,
        })
      }
      return ok({
        ok: false,
        tested: false,
        message: `${credential.message}；也没有配置群机器人 Webhook`,
        credential,
      })
    },
  )

  app.post<{ Params: { provider: string } }>(
    '/api/console/channels/:provider/sync',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const provider = String(req.params.provider)
      if (!CHANNEL_PROVIDERS.has(provider)) throw new EabError(EC.VALIDATION, `不支持的渠道：${provider}`)
      const result = await syncChannelOrg(
        deps.db,
        deps.config,
        companyId,
        provider as ChannelProvider,
      )
      return ok(result)
    },
  )

  /**
   * 飞书 / 企业微信统一开通：
   * - 扫码：企业微信直接走官方扫码接口；飞书走 dsh-im 插件的 app registration 流程。
   * - 手工：填 App ID + App Secret（飞书）或 Bot ID + Secret（企业微信）。
   * - 组织通讯录：企业微信必须另填 CorpId + CorpSecret；飞书复用 App 凭据。
   */
  const onboardingProviders = new Set(['feishu', 'wecom'])
  const pluginIdForFeishu = 'xmanrui-dsh-im'

  const readOnboardingProvider = (raw: unknown): 'feishu' | 'wecom' => {
    const provider = String(raw ?? '')
    if (!onboardingProviders.has(provider)) {
      throw new EabError(EC.VALIDATION, `不支持的渠道：${provider}`, { hint: '本期只统一飞书与企业微信的开通入口' })
    }
    return provider as 'feishu' | 'wecom'
  }

  const writeChannelBinding = (input: {
    companyId: string
    provider: 'feishu' | 'wecom'
    tenantId: string
    tenantName: string
    bindMode: 'scan' | 'manual'
    userId: string
    appId?: string | null
    corpId?: string | null
    secretRef?: string | null
    botId?: string | null
    botSecretRef?: string | null
  }): void => {
    const now = Date.now()
    const existing = deps.db
      .prepare('SELECT id FROM channel_configs WHERE company_id = ? AND provider = ?')
      .get(input.companyId, input.provider) as { id?: string } | undefined
    if (existing?.id) {
      deps.db
        .prepare(
          `UPDATE channel_configs
              SET enabled = 1, status = 'bound', tenant_id = ?, tenant_name = ?, bind_mode = ?,
                  app_id = COALESCE(?, app_id), corp_id = COALESCE(?, corp_id),
                  secret_ref = COALESCE(?, secret_ref), bot_id = COALESCE(?, bot_id),
                  bot_secret_ref = COALESCE(?, bot_secret_ref),
                  bound_at = COALESCE(bound_at, ?), bot_bound_at = COALESCE(bot_bound_at, ?),
                  bot_bound_by_user_id = COALESCE(bot_bound_by_user_id, ?),
                  sync_mode = CASE WHEN sync_mode = 'off' THEN 'daily' ELSE sync_mode END,
                  updated_at = ?
            WHERE id = ?`,
        )
        .run(
          input.tenantId,
          input.tenantName,
          input.bindMode,
          input.appId ?? null,
          input.corpId ?? null,
          input.secretRef ?? null,
          input.botId ?? null,
          input.botSecretRef ?? null,
          now,
          now,
          input.userId,
          now,
          existing.id,
        )
      if (input.provider === 'feishu') {
        void import('../feishu-bot.js')
          .then((bot) => bot.refreshFeishuStream(deps))
          .catch((error) => console.warn('[eab] 飞书绑定后启动长连接失败：', (error as Error).message))
      }
      return
    }
    deps.db
      .prepare(
        `INSERT INTO channel_configs
           (id, company_id, provider, enabled, status, sync_mode, tenant_id, tenant_name,
            bound_at, bound_by_user_id, bind_mode, app_id, corp_id, secret_ref, bot_id,
            bot_secret_ref, bot_bound_at, bot_bound_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'bound', 'daily', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `ch_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        input.companyId,
        input.provider,
        input.tenantId,
        input.tenantName,
        now,
        input.userId,
        input.bindMode,
        input.appId ?? null,
        input.corpId ?? null,
        input.secretRef ?? null,
        input.botId ?? null,
        input.botSecretRef ?? null,
        now,
        input.userId,
        now,
        now,
      )
    if (input.provider === 'feishu') {
      void import('../feishu-bot.js')
        .then((bot) => bot.refreshFeishuStream(deps))
        .catch((error) => console.warn('[eab] 飞书绑定后启动长连接失败：', (error as Error).message))
    }
  }

  const dshImAvailable = (companyId: string): boolean => {
    const plugin = loadPlugins(deps.db, companyId).find((item) => item.id === pluginIdForFeishu)
    return Boolean(plugin && plugin.enabled && plugin.format === 'dsh')
  }

  /**
   * 机器人凭据优先交给 dsh-im；没有装插件、或插件 host 没起来时不让绑定失败，
   * EAB 仍保存自己的渠道配置，后续装上插件可再走同一条手工绑定补写。
   */
  const bindPluginBot = async (
    companyId: string,
    provider: 'feishu' | 'wecom',
    payload: Record<string, unknown>,
  ): Promise<boolean> => {
    if (!dshImAvailable(companyId)) return false
    const method = provider === 'feishu' ? 'bind-credentials' : 'bot.bind-credentials'
    const rpc = await dispatchPluginRpc(pluginIdForFeishu, provider, { method, payload })
    if (!rpc.ok) {
      const code = rpc.error?.code ?? ''
      if (code === 'host-not-running' || code === 'host-error' || code === 'channel-not-found') return false
      throw new EabError(
        EC.UPSTREAM,
        `${CHANNEL_LABEL[provider]}机器人凭据写入插件失败：${rpc.error?.message ?? '插件不可用'}`,
        {
          hint: '确认凭据属于同一个机器人；不需要插件也能先保存到 EAB，稍后可在插件页补装 dsh-im',
        },
      )
    }
    return true
  }

  const syncChannelNow = async (companyId: string, provider: 'feishu' | 'wecom') => {
    const result = await syncChannelOrg(deps.db, deps.config, companyId, provider)
    return {
      runId: result.runId,
      departments: result.departments,
      members: result.members,
      stats: result.stats,
      diffCount: result.diffCount,
      diffs: result.diffs,
    }
  }

  app.post<{ Params: { provider: string } }>(
    '/api/console/channels/:provider/onboard/start',
    async (req) => {
      requireConsole(req, deps)
      const provider = readOnboardingProvider(req.params.provider)
      const companyId = companyOf(req, deps)

      deps.db
        .prepare(
          `UPDATE channel_bind_sessions SET status = 'cancelled'
            WHERE company_id = ? AND provider = ? AND status IN ('pending', 'scanned')`,
        )
        .run(companyId, provider)

      const sessionId = `bnd_${randomUUID().replace(/-/g, '').slice(0, 20)}`
      const state = `st_${randomUUID().replace(/-/g, '').slice(0, 24)}`
      const now = Date.now()

      if (provider === 'wecom') {
        const started = await startWecomScan().catch((error) => {
          throw new EabError(EC.UPSTREAM, `企业微信扫码初始化失败：${(error as Error).message}`, {
            hint: '确认服务器能访问 work.weixin.qq.com，然后重新生成二维码',
          })
        })
        deps.db
          .prepare(
            `INSERT INTO channel_bind_sessions
               (id, company_id, provider, state, status, qr_content, qr_image_url, meta_json,
                created_by_user_id, created_at, expires_at)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            companyId,
            provider,
            state,
            started.qrContent,
            started.qrDataUrl,
            JSON.stringify({ kind: 'wecom-qc', scode: started.remoteId }),
            'console:admin',
            now,
            started.expiresAt,
          )
        return ok({
          sessionId,
          provider,
          mode: 'scan',
          qrContent: started.qrContent,
          qrImageUrl: started.qrDataUrl,
          expiresAt: started.expiresAt,
          pollIntervalMs: started.pollIntervalMs,
        })
      }

      let verificationUrl = ''
      let qrCodeDataUrl = ''
      let attemptId = ''
      let expiresAt = now + 5 * 60_000
      let pollIntervalMs = 1_800
      let meta: Record<string, unknown> = {}
      if (dshImAvailable(companyId)) {
        const rpc = await dispatchPluginRpc(pluginIdForFeishu, 'feishu', {
          method: 'provision.begin',
          payload: { locale: 'zh-CN' },
        })
        if (rpc.ok) {
          const value = (rpc.value ?? {}) as {
            provisioning?: Record<string, unknown>
            verificationUrl?: string
            qrCodeDataUrl?: string
            attemptId?: string
            expiresAt?: number
            pollIntervalMs?: number
          }
          const provisioning = value.provisioning ?? value
          verificationUrl = String(provisioning?.verificationUrl ?? '')
          qrCodeDataUrl = String(provisioning?.qrCodeDataUrl ?? '')
          attemptId = String(provisioning?.attemptId ?? '')
          expiresAt = Number(provisioning?.expiresAt ?? expiresAt)
          pollIntervalMs = Number(provisioning?.pollIntervalMs ?? pollIntervalMs)
          meta = { kind: 'feishu-plugin', attemptId }
        } else if (!['host-not-running', 'host-error', 'channel-not-found'].includes(rpc.error?.code ?? '')) {
          throw new EabError(EC.UPSTREAM, `飞书扫码初始化失败：${rpc.error?.message ?? '插件不可用'}`, {
            hint: '确认 dsh-im 插件的飞书 SDK 依赖完整，或卸载插件后使用 EAB 原生扫码',
          })
        }
      }
      if (!verificationUrl || !qrCodeDataUrl || !attemptId) {
        const native = await startFeishuScanNative().catch((error) => {
          throw new EabError(EC.UPSTREAM, `飞书扫码初始化失败：${(error as Error).message}`, {
            hint: '确认服务器能访问 accounts.feishu.cn，然后重新生成二维码',
          })
        })
        verificationUrl = native.qrContent
        qrCodeDataUrl = native.qrDataUrl
        attemptId = native.remoteId
        expiresAt = native.expiresAt
        pollIntervalMs = native.pollIntervalMs
        meta = { ...native.meta, deviceCode: native.remoteId }
      }
      deps.db
        .prepare(
          `INSERT INTO channel_bind_sessions
             (id, company_id, provider, state, status, qr_content, qr_image_url, meta_json,
              created_by_user_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          companyId,
          provider,
          state,
          verificationUrl,
          qrCodeDataUrl,
          JSON.stringify(meta),
          'console:admin',
          now,
          expiresAt,
        )
      return ok({
        sessionId,
        provider,
        mode: 'scan',
        qrContent: verificationUrl,
        qrImageUrl: qrCodeDataUrl,
        expiresAt,
        pollIntervalMs,
      })
    },
  )

  app.get<{ Params: { provider: string; sessionId: string } }>(
    '/api/console/channels/:provider/onboard/:sessionId',
    async (req) => {
      requireConsole(req, deps)
      const provider = readOnboardingProvider(req.params.provider)
      const companyId = companyOf(req, deps)
      const row = deps.db
        .prepare(
          `SELECT * FROM channel_bind_sessions
            WHERE id = ? AND company_id = ? AND provider = ?`,
        )
        .get(req.params.sessionId, companyId, provider) as
        | {
          id: string
          state: string
          status: string
          qr_content: string | null
          qr_image_url: string | null
          meta_json: string | null
          expires_at: number
        }
        | undefined
      if (!row) throw new EabError(EC.NOT_FOUND, '绑定会话不存在或已失效')
      if (row.status === 'success' || row.status === 'cancelled' || row.status === 'expired') {
        return ok({ status: row.status })
      }
      if (row.expires_at <= Date.now()) {
        deps.db.prepare(`UPDATE channel_bind_sessions SET status = 'expired' WHERE id = ?`).run(row.id)
        return ok({ status: 'expired', message: '二维码已过期，请重新生成' })
      }

      let meta: Record<string, unknown> = {}
      try {
        meta = row.meta_json ? JSON.parse(row.meta_json) : {}
      } catch {
        meta = {}
      }

      if (provider === 'wecom') {
        const scode = String(meta.scode ?? '')
        if (!scode) return ok({ status: 'failed', message: '扫码会话缺少 scode' })
        const polled = await pollWecomScan(scode)
        if (polled.status === 'waiting') return ok({ status: 'waiting' })
        if (polled.status === 'expired') {
          deps.db.prepare(`UPDATE channel_bind_sessions SET status = 'expired' WHERE id = ?`).run(row.id)
          return ok({ status: 'expired', message: polled.message })
        }
        if (polled.status === 'failed' || !polled.botId || !polled.botSecret) {
          deps.db
            .prepare(`UPDATE channel_bind_sessions SET status = 'error', error_message = ? WHERE id = ?`)
            .run(polled.message ?? '企业微信扫码授权失败', row.id)
          return ok({ status: 'failed', message: polled.message })
        }
        const botSecretRef = storeSecret(
          deps.config.dbPath,
          null,
          polled.botSecret,
          'EAB_WECOM_BOT_SECRET',
        )
        writeChannelBinding({
          companyId,
          provider,
          tenantId: polled.botId,
          tenantName: polled.tenantName ?? '企业微信机器人',
          bindMode: 'scan',
          userId: 'console:admin',
          botId: polled.botId,
          botSecretRef,
        })
        deps.db
          .prepare(
            `UPDATE channel_bind_sessions SET status = 'success', tenant_id = ?, tenant_name = ?, authorized_at = ? WHERE id = ?`,
          )
          .run(polled.botId, polled.tenantName ?? '企业微信机器人', Date.now(), row.id)
        return ok({
          status: 'success',
          tenantName: polled.tenantName,
          needsOrgCredentials: true,
          message: '机器人已连接；同步组织架构还需要企业 CorpId + CorpSecret',
        })
      }

      if (String(meta.kind ?? '') === 'feishu-native' || meta.deviceCode) {
        const deviceCode = String(meta.deviceCode ?? meta.attemptId ?? '')
        if (!deviceCode) {
          deps.db.prepare(`UPDATE channel_bind_sessions SET status = 'error', error_message = ? WHERE id = ?`).run('扫码会话缺少飞书 deviceCode', row.id)
          return ok({ status: 'failed', message: '扫码会话缺少飞书 deviceCode' })
        }
        let domain: 'feishu' | 'lark' = meta.domain === 'lark' ? 'lark' : 'feishu'
        const polled = await pollFeishuScanNative(deviceCode, domain).catch((error) => {
          throw new EabError(EC.UPSTREAM, `飞书扫码轮询失败：${(error as Error).message}`, {
            hint: '确认服务器能访问 accounts.feishu.cn / accounts.larksuite.com',
          })
        })
        if (polled.domain && polled.domain !== domain) {
          domain = polled.domain
          meta.domain = domain
          deps.db.prepare(`UPDATE channel_bind_sessions SET meta_json = ? WHERE id = ?`).run(JSON.stringify(meta), row.id)
        }
        if (polled.status === 'waiting') {
          if (polled.pollIntervalMs) {
            return ok({ status: 'waiting', pollIntervalMs: polled.pollIntervalMs, message: polled.message })
          }
          return ok({ status: 'waiting' })
        }
        if (polled.status !== 'success' || !polled.appId || !polled.appSecret) {
          const failed = polled.status === 'failed' || polled.status === 'expired'
          deps.db
            .prepare(`UPDATE channel_bind_sessions SET status = ?, error_message = ? WHERE id = ?`)
            .run(polled.status === 'expired' ? 'expired' : (failed ? 'error' : 'pending'), polled.message ?? null, row.id)
          return ok({ status: failed ? 'failed' : 'waiting', message: polled.message })
        }
        const appId = polled.appId
        const appSecret = polled.appSecret
        let tenantId = appId
        let tenantName = '飞书机器人'
        try {
          const verified = await verifyFeishuApp(appId, appSecret, domain)
          tenantId = verified.tenantId || appId
          tenantName = verified.tenantName
        } catch {
          // 应用刚创建时 bot info 可能短暂不可读；凭据已有效，绑定不因此失败。
        }
        const secretRef = storeSecret(deps.config.dbPath, null, appSecret, 'EAB_FEISHU_APP_SECRET')
        writeChannelBinding({
          companyId,
          provider,
          tenantId,
          tenantName,
          bindMode: 'scan',
          userId: 'console:admin',
          appId,
          secretRef,
        })
        deps.db
          .prepare(
            `UPDATE channel_bind_sessions SET status = 'success', tenant_id = ?, tenant_name = ?, authorized_at = ? WHERE id = ?`,
          )
          .run(tenantId, tenantName, Date.now(), row.id)
        let syncError: string | null = null
        try {
          await syncChannelNow(companyId, provider)
        } catch (error) {
          syncError = (error as Error).message
        }
        return ok({
          status: 'success',
          tenantName,
          needsOrgCredentials: false,
          syncError,
          message: syncError
            ? `飞书应用已绑定；通讯录同步未完成：${syncError}`
            : '飞书应用和机器人已绑定，组织架构已同步',
        })
      }

      const attemptId = String(meta.attemptId ?? '')
      if (!attemptId) return ok({ status: 'failed', message: '扫码会话缺少飞书 attemptId' })
      const rpc = await dispatchPluginRpc(pluginIdForFeishu, 'feishu', {
        method: 'provision.poll',
        payload: { attemptId },
      })
      if (!rpc.ok) {
        return ok({ status: 'failed', message: rpc.error?.message ?? '飞书插件轮询失败' })
      }
      const raw = (rpc.value ?? {}) as {
        status?: string
        message?: string
        bot?: { name?: string; tenantName?: string; botId?: string }
        connection?: {
          status?: string
          message?: string
          bot?: { name?: string; tenantName?: string; botId?: string }
        }
      }
      const value = raw.connection ?? raw
      if (value.status === 'connecting' || value.status === 'provisioning' || value.status === 'disconnected') {
        return ok({ status: 'waiting' })
      }
      if (value.status !== 'connected') {
        const failed = value.status === 'expired' || value.status === 'failed'
        deps.db
          .prepare(`UPDATE channel_bind_sessions SET status = ?, error_message = ? WHERE id = ?`)
          .run(failed ? 'error' : 'pending', value.message ?? null, row.id)
        return ok({ status: failed ? 'failed' : 'waiting', message: value.message })
      }
      const botId = String(value.bot?.botId ?? '')
      const tenantName = String(value.bot?.tenantName ?? value.bot?.name ?? '飞书机器人')
      writeChannelBinding({
        companyId,
        provider,
        tenantId: botId || `feishu-${row.id}`,
        tenantName,
        bindMode: 'scan',
        userId: 'console:admin',
      })
      deps.db
        .prepare(
          `UPDATE channel_bind_sessions SET status = 'success', tenant_id = ?, tenant_name = ?, authorized_at = ? WHERE id = ?`,
        )
        .run(botId || null, tenantName, Date.now(), row.id)
      return ok({
        status: 'success',
        tenantName,
        needsOrgCredentials: true,
        message: '飞书机器人已连接；同步组织架构请补 App ID + App Secret',
      })
    },
  )

  app.post<{ Params: { provider: string }; Body: Record<string, unknown> }>(
    '/api/console/channels/:provider/onboard/manual',
    async (req) => {
      requireConsole(req, deps)
      const provider = readOnboardingProvider(req.params.provider)
      const companyId = companyOf(req, deps)
      const body = req.body ?? {}
      const userId = 'console:admin'

      if (provider === 'feishu') {
        const appId = String(body.appId ?? '').trim()
        const appSecret = String(body.appSecret ?? '').trim()
        const domain = body.domain === 'lark' ? 'lark' : 'feishu'
        if (!appId || !appSecret) {
          throw new EabError(EC.VALIDATION, '飞书需要 App ID 和 App Secret', {
            hint: '在飞书开放平台「凭证与基础信息」里复制',
          })
        }
        const verified = await verifyFeishuApp(appId, appSecret, domain).catch((error) => {
          throw new EabError(EC.UPSTREAM, `飞书凭证校验失败：${(error as Error).message}`, {
            hint: '确认 App ID / App Secret 属于同一个应用，且应用已启用',
          })
        })
        const pluginBound = await bindPluginBot(companyId, 'feishu', { appId, appSecret, domain })
        const secretRef = storeSecret(deps.config.dbPath, null, appSecret, 'EAB_FEISHU_APP_SECRET')
        writeChannelBinding({
          companyId,
          provider,
          tenantId: verified.tenantId || appId,
          tenantName: verified.tenantName,
          bindMode: 'manual',
          userId,
          appId,
          secretRef,
        })
        let sync: unknown = null
        let syncError: string | null = null
        try {
          sync = await syncChannelNow(companyId, provider)
        } catch (error) {
          syncError = (error as Error).message
        }
        return ok({
          provider,
          mode: 'manual',
          tenantName: verified.tenantName,
          appName: verified.appName,
          pluginBound,
          sync,
          syncError,
        })
      }

      const botId = String(body.botId ?? body.botid ?? '').trim()
      const botSecret = String(body.botSecret ?? body.secret ?? '').trim()
      if (!botId || !botSecret) {
        throw new EabError(EC.VALIDATION, '企业微信机器人需要 Bot ID 和 Secret', {
          hint: '在企业微信管理后台「智能机器人」里取',
        })
      }
      const corpId = String(body.corpId ?? '').trim()
      const corpSecret = String(body.corpSecret ?? '').trim()
      const pluginBound = await bindPluginBot(companyId, 'wecom', { botId, secret: botSecret })
      const botSecretRef = storeSecret(deps.config.dbPath, null, botSecret, 'EAB_WECOM_BOT_SECRET')
      const secretRef = corpSecret
        ? storeSecret(deps.config.dbPath, null, corpSecret, 'EAB_WECOM_CORP_SECRET')
        : null
      writeChannelBinding({
        companyId,
        provider,
        tenantId: corpId || botId,
        tenantName: String(body.tenantName ?? '').trim() || '企业微信机器人',
        bindMode: 'manual',
        userId,
        corpId: corpId || null,
        secretRef,
        botId,
        botSecretRef,
      })
      let sync: unknown = null
      let syncError: string | null = null
      if (corpId && corpSecret) {
        try {
          sync = await syncChannelNow(companyId, provider)
        } catch (error) {
          syncError = (error as Error).message
        }
      }
      return ok({
        provider,
        mode: 'manual',
        tenantName: String(body.tenantName ?? '').trim() || '企业微信机器人',
        pluginBound,
        sync,
        syncError,
        needsOrgCredentials: !corpId || !corpSecret,
      })
    },
  )

  app.post<{ Params: { provider: string }; Body: Record<string, unknown> }>(
    '/api/console/channels/:provider/org',
    async (req) => {
      requireConsole(req, deps)
      const provider = readOnboardingProvider(req.params.provider)
      const companyId = companyOf(req, deps)
      const body = req.body ?? {}
      if (provider === 'wecom') {
        const corpId = String(body.corpId ?? '').trim()
        const corpSecret = String(body.corpSecret ?? '').trim()
        if (!corpId || !corpSecret) {
          throw new EabError(EC.VALIDATION, '企业微信同步通讯录需要 CorpId 和 CorpSecret', {
            hint: '机器人凭据（Bot ID + Secret）不能拉通讯录，必须使用企业应用的通讯录 Secret',
          })
        }
        const secretRef = storeSecret(deps.config.dbPath, null, corpSecret, 'EAB_WECOM_CORP_SECRET')
        deps.db
          .prepare(
            `UPDATE channel_configs
                SET corp_id = ?, secret_ref = ?, enabled = 1, status = 'bound',
                    last_sync_status = 'pending', last_sync_error = NULL, updated_at = ?
              WHERE company_id = ? AND provider = 'wecom'`,
          )
          .run(corpId, secretRef, Date.now(), companyId)
      }
      if (provider === 'feishu') {
        const appId = String(body.appId ?? '').trim()
        const appSecret = String(body.appSecret ?? '').trim()
        if (appId && appSecret) {
          const verified = await verifyFeishuApp(appId, appSecret).catch((error) => {
            throw new EabError(EC.UPSTREAM, `飞书凭证校验失败：${(error as Error).message}`)
          })
          const secretRef = storeSecret(deps.config.dbPath, null, appSecret, 'EAB_FEISHU_APP_SECRET')
          deps.db
            .prepare(
              `UPDATE channel_configs
                  SET app_id = ?, secret_ref = ?, tenant_id = ?, tenant_name = ?,
                      enabled = 1, status = 'bound', last_sync_status = 'pending', last_sync_error = NULL, updated_at = ?
                WHERE company_id = ? AND provider = 'feishu'`,
            )
            .run(appId, secretRef, verified.tenantId || appId, verified.tenantName, Date.now(), companyId)
        }
      }
      try {
        const sync = await syncChannelNow(companyId, provider)
        return ok({ provider, sync })
      } catch (error) {
        deps.db
          .prepare(
            `UPDATE channel_configs SET last_sync_status = 'error', last_sync_error = ?, updated_at = ?
              WHERE company_id = ? AND provider = ?`,
          )
          .run((error as Error).message, Date.now(), companyId, provider)
        throw error
      }
    },
  )


  app.post<{ Body: { appId?: string; appSecret?: string; corpId?: string; replaceDemo?: boolean } }>(
    '/api/console/channels/dingtalk/bind',
    async (req) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const existing = deps.db
        .prepare(
          `SELECT id, app_id, corp_id, secret_ref, tenant_id, tenant_name
             FROM channel_configs WHERE company_id = ? AND provider = 'dingtalk'`,
        )
        .get(companyId) as
        | {
            id: string
            app_id: string | null
            corp_id: string | null
            secret_ref: string | null
            tenant_id: string | null
            tenant_name: string | null
          }
        | undefined

      const appId = String(req.body?.appId ?? existing?.app_id ?? '').trim().slice(0, 120)
      const corpId = String(req.body?.corpId ?? existing?.corp_id ?? '').trim().slice(0, 120)
      if (!appId) throw new EabError(EC.VALIDATION, '缺少钉钉 AppKey')
      if (!corpId) throw new EabError(EC.VALIDATION, '缺少钉钉企业 CorpId', {
        hint: 'CorpId 用来确认这是哪家钉钉企业，也是跨公司唯一绑定的依据。',
      })

      let secretRef = existing?.secret_ref ?? null
      const typedSecret = String(req.body?.appSecret ?? '').trim()
      const appSecret = typedSecret || resolveSecret(deps.config.dbPath, secretRef)
      if (!appSecret) {
        throw new EabError(EC.VALIDATION, '缺少钉钉 AppSecret', {
          hint: '在钉钉开发者后台的企业内部应用里复制 AppSecret；已有密钥可留空。',
        })
      }

      let tenant: { tenantId: string; name: string }
      let remote: Awaited<ReturnType<typeof fetchChannelOrg>>
      try {
        tenant = await fetchDingTalkTenant({ provider: 'dingtalk', appId, corpId, appSecret })
        remote = await fetchChannelOrg('dingtalk', { provider: 'dingtalk', appId, corpId, appSecret })
      } catch (err) {
        const raw = (err as Error).message
        if (/invalidClientIdOrSecret|无效的clientId|invalid appkey|invalid appsecret/i.test(raw)) {
          throw new EabError(EC.UPSTREAM, '钉钉应用凭证不匹配：AppKey 与 AppSecret 不属于同一个应用', {
            hint: '当前保存的 AppSecret 对该 AppKey 无效（可能来自旧应用或被重置）。请在弹窗里重新粘贴这个应用当前的 AppSecret，不要留空沿用旧密钥，再点「绑定并同步」。',
            details: { reason: 'invalid_credentials', original: raw.slice(0, 400) },
            cause: err,
          })
        }
        if (/60011|应用尚未开通|requiredScopes/.test(raw)) {
          const parsedScopes = (raw.match(/requiredScopes=\[([^\]]+)\]/)?.[1] ?? '')
            .split(',')
            .map((scope) => scope.trim())
            .filter(Boolean)
          const requiredScopes = parsedScopes.length
            ? parsedScopes
            : ['qyapi_get_department_list', 'qyapi_get_member', 'qyapi_get_department_member']
          const applyUrls = Object.fromEntries(
            requiredScopes.map((scope) => [
              scope,
              `https://open-dev.dingtalk.com/appscope/apply?content=${encodeURIComponent(`${appId}#${scope}`)}`,
            ]),
          )
          throw new EabError(
            EC.UPSTREAM,
            `钉钉应用权限未生效（60011）：钉钉这次要求 ${requiredScopes.join('、')}`,
            {
              hint: `钉钉这次点名的权限是 ${requiredScopes.join('、')}。如果它已经显示「已开通」，请到「版本管理与发布」创建并发布一个新版本，等状态变成「已上线」后再回来重试；如果还没开通，点下面的按钮开通。注意：拉取成员列表用的是「通讯录部门成员读权限 qyapi_get_department_member」，不是 qyapi_get_member。钉钉的权限变更属于配置变更，只在权限页点「立即开通」不够，必须走版本发布才会对接口生效。`,
              details: {
                reason: 'permission_not_effective',
                requiredScopes,
                applyUrls,
                versionUrl: 'https://open-dev.dingtalk.com/fe/ai',
                original: raw.slice(0, 400),
              },
              cause: err,
            },
          )
        }
        throw new EabError(EC.UPSTREAM, `钉钉授权/读取通讯录失败：${raw}`, {
          hint: '检查 AppKey/AppSecret、CorpId 是否匹配，并在钉钉开发者后台给该应用开通「通讯录部门信息读权限 qyapi_get_department_list」和「通讯录成员信息读权限 qyapi_get_member」；只开 qyapi_manage_addresslist 不够。',
          cause: err,
        })
      }
      if (remote.depts.length === 0 && remote.users.length === 0) {
        throw new EabError(EC.UPSTREAM, '钉钉通讯录返回为空，拒绝绑定', {
          hint: '确认应用的通讯录权限范围已包含要同步的部门与成员。',
        })
      }

      const boundElsewhere = deps.db
        .prepare(
          `SELECT company_id FROM channel_configs
            WHERE provider = 'dingtalk' AND tenant_id = ? AND company_id <> ?`,
        )
        .get(tenant.tenantId, companyId) as { company_id?: string } | undefined
      if (boundElsewhere?.company_id) {
        throw new EabError(EC.CONFLICT, '该钉钉企业已被其他 EAB 公司绑定', {
          hint: '一个钉钉 CorpId 只能绑定一家公司；请让对应公司先解绑，或使用贵司自己的钉钉企业。',
          details: { provider: 'dingtalk', tenantId: tenant.tenantId, boundTo: boundElsewhere.company_id },
        })
      }
      const demoExisting = Boolean(
        existing?.tenant_id &&
          (existing.tenant_id.startsWith('demo-') || String(existing.tenant_name ?? '').includes('演示')),
      )
      if (existing?.tenant_id && existing.tenant_id !== tenant.tenantId && !demoExisting) {
        throw new EabError(EC.CONFLICT, '本公司已绑定另一个钉钉企业', {
          hint: '要换企业请先在渠道页解绑，再重新绑定。',
          details: { currentTenantId: existing.tenant_id, nextTenantId: tenant.tenantId },
        })
      }

      if (typedSecret) {
        secretRef = storeSecret(deps.config.dbPath, secretRef, typedSecret, 'EAB_DINGTALK_APP_SECRET')
      }

      const now = Date.now()
      const id = existing?.id ?? `ch_${randomUUID()}`
      if (existing) {
        deps.db
          .prepare(
            `UPDATE channel_configs
                SET app_id = ?, corp_id = ?, secret_ref = ?, tenant_id = ?, tenant_name = ?,
                    bound_at = ?, bound_by_user_id = ?, enabled = 1, status = 'bound',
                    sync_mode = 'daily', updated_at = ?
              WHERE id = ?`,
          )
          .run(appId, corpId, secretRef, tenant.tenantId, tenant.name, now, 'console:dingtalk-bind', now, id)
      } else {
        deps.db
          .prepare(
            `INSERT INTO channel_configs
               (id, company_id, provider, enabled, status, sync_mode, app_id, corp_id, secret_ref,
                tenant_id, tenant_name, bound_at, bound_by_user_id, created_at, updated_at)
             VALUES (?, ?, 'dingtalk', 1, 'bound', 'daily', ?, ?, ?, ?, ?, ?, 'console:dingtalk-bind', ?, ?)`,
          )
          .run(id, companyId, appId, corpId, secretRef, tenant.tenantId, tenant.name, now, now, now)
      }

      const root = deps.db
        .prepare(
          `SELECT id, path, depth FROM departments
            WHERE company_id = ? AND parent_id IS NULL AND deleted_at IS NULL
            ORDER BY path LIMIT 1`,
        )
        .get(companyId) as { id: string; path: string; depth: number } | undefined
      if (!root) throw new EabError(EC.VALIDATION, '库里没有公司根部门，无法导入钉钉组织')

      const plan = mapRemoteOrg(remote, {
        companyId,
        provider: 'dingtalk',
        root,
        rootChannelDeptIds: ['1'],
      })
      const orgBefore = deps.db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM departments d
               WHERE d.company_id = ? AND d.deleted_at IS NULL) AS departments,
             (SELECT COUNT(*) FROM departments d
               WHERE d.company_id = ? AND d.deleted_at IS NULL AND d.channel_dept_id IS NOT NULL) AS channel_departments,
             (SELECT COUNT(*) FROM departments d
               WHERE d.company_id = ? AND d.deleted_at IS NULL AND d.id LIKE 'd_dingtalk_%') AS dingtalk_departments,
             (SELECT COUNT(*) FROM users u
               WHERE u.company_id = ? AND u.deleted_at IS NULL) AS members`,
        )
        .get(companyId, companyId, companyId, companyId) as {
        departments: number
        channel_departments: number
        dingtalk_departments: number
        members: number
      }
      const outcome = applyOrgSync(deps.db, { plan, now: Date.now(), recycleAfter: 2 })

      let archived = { departments: 0, members: 0 }
      const replaceable =
        Number(orgBefore.dingtalk_departments) === 0 &&
        (Number(orgBefore.departments) > 1 || Number(orgBefore.members) > 0)
      if (req.body?.replaceDemo && replaceable) {
        const members = deps.db
          .prepare(
            `UPDATE users
                SET deleted_at = ?, disabled_at = ?, updated_at = ?
              WHERE company_id = ? AND deleted_at IS NULL
                AND id NOT LIKE 'u_dingtalk_%'`,
          )
          .run(now, now, now, companyId)
        const departments = deps.db
          .prepare(
            `UPDATE departments
                SET deleted_at = ?
              WHERE company_id = ? AND deleted_at IS NULL
                AND id <> ?
                AND id NOT LIKE 'd_dingtalk_%'`,
          )
          .run(now, companyId, root.id)
        archived = { departments: Number(departments.changes), members: Number(members.changes) }
      }

      appendAudit(deps.db, {
        companyId,
        actorUserId: 'console-operator',
        action: 'channel.dingtalk.bind',
        resourceType: 'channel',
        resourceId: 'dingtalk',
        result: 'success',
        detail: {
          tenantId: tenant.tenantId,
          tenantName: tenant.name,
          departments: remote.depts.length,
          members: remote.users.length,
          runId: outcome.runId,
          archived,
        },
        ip: req.ip ?? null,
        channel: 'console',
      })

      return ok({
        binding: {
          provider: 'dingtalk',
          tenantId: tenant.tenantId,
          tenantName: tenant.name,
          boundAt: now,
        },
        sync: {
          runId: outcome.runId,
          departments: remote.depts.length,
          members: remote.users.length,
          stats: outcome.stats,
          archived,
          diffCount: outcome.diffs.length,
          diffs: outcome.diffs.slice(0, 60),
        },
      })
    },
  )

  /* ---------------- 渠道身份绑定（CHN-03） ---------------- */

  app.get<{ Querystring: { limit?: string; offset?: string } }>('/api/console/channel-identities', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const rawLimit = Number(req.query?.limit ?? '20')
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100) : 20
    const rawOffset = Number(req.query?.offset ?? '0')
    const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
    const total = Number(
      (
        deps.db
          .prepare(
            `SELECT COUNT(*) AS n FROM channel_identities ci
               JOIN users u ON u.id = ci.user_id
              WHERE ci.company_id = ? AND ci.revoked_at IS NULL`,
          )
          .get(companyId) as { n: number }
      ).n,
    )
    const items = deps.db
      .prepare(
        `SELECT ci.id, ci.provider, ci.external_id, ci.user_id, ci.created_at,
                u.name AS user_name, u.employee_no
           FROM channel_identities ci
           JOIN users u ON u.id = ci.user_id
          WHERE ci.company_id = ? AND ci.revoked_at IS NULL
          ORDER BY ci.provider, ci.created_at DESC
          LIMIT ? OFFSET ?`,
      )
      .all(companyId, limit, offset)
    return ok({ items, total, limit, offset })
  })

  app.post<{ Body: { provider?: string; externalId?: string; userId?: string } }>(
    '/api/console/channel-identities',
    async (req, reply) => {
      requireConsole(req, deps)
      const companyId = companyOf(req, deps)
      const provider = String(req.body?.provider ?? '')
      if (!CHANNEL_PROVIDERS.has(provider)) throw new EabError(EC.VALIDATION, '渠道类型不合法')
      const externalId = String(req.body?.externalId ?? '').trim()
      const userId = String(req.body?.userId ?? '').trim()
      if (!externalId || !userId) throw new EabError(EC.VALIDATION, '外部账号 ID 与成员都不能为空')
      const user = deps.db
        .prepare('SELECT id, name FROM users WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
        .get(userId, companyId) as { id: string; name: string } | undefined
      if (!user) throw new EabError(EC.NOT_FOUND, '成员不存在或不属于当前公司')
      deps.db
        .prepare(
          `INSERT INTO channel_identities (id, company_id, provider, external_id, user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`ci_${randomUUID()}`, companyId, provider, externalId, userId, Date.now())
      appendAudit(deps.db, {
        companyId,
        actorUserId: 'console-operator',
        action: 'channel.identity.bind',
        resourceType: 'user',
        resourceId: userId,
        result: 'success',
        detail: { provider, externalId },
        ip: req.ip ?? null,
        channel: 'console',
      })
      reply.code(201)
      return ok({ provider, externalId, userId, userName: user.name })
    },
  )

  app.delete<{ Params: { id: string } }>('/api/console/channel-identities/:id', async (req) => {
    requireConsole(req, deps)
    const companyId = companyOf(req, deps)
    const id = String(req.params.id)
    const row = deps.db
      .prepare('SELECT id FROM channel_identities WHERE id = ? AND company_id = ? AND revoked_at IS NULL')
      .get(id, companyId)
    if (!row) throw new EabError(EC.NOT_FOUND, '绑定不存在')
    deps.db.prepare('UPDATE channel_identities SET revoked_at = ? WHERE id = ?').run(Date.now(), id)
    appendAudit(deps.db, {
      companyId,
      actorUserId: 'console-operator',
      action: 'channel.identity.unbind',
      resourceType: 'channel_identity',
      resourceId: id,
      result: 'success',
      ip: req.ip ?? null,
      channel: 'console',
    })
    return ok({ id, revoked: true })
  })

  /** 渠道回调入口：URL 验证 + 钉钉机器人回显；带事件去重、身份绑定与频控。 */
  /**
   * 企业微信回调：
   * - URL 验证是 GET + echostr，解密后原样返回明文；
   * - 消息推送是 POST XML（Content-Type: text/xml），body 必须按原始字符串收，
   *   由 offline 解析器接管，不能让 fastify 当 JSON 解析。
   */
  for (const xmlType of ['text/xml', 'application/xml', 'text/plain'] as const) {
    app.addContentTypeParser(xmlType, { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) =>
      done(null, body),
    )
  }

  app.get<{
    Params: { provider: string }
    Querystring: { msg_signature?: string; timestamp?: string; nonce?: string; echostr?: string }
  }>('/api/channel/webhooks/:provider', async (req, reply) => {
    const provider = String(req.params.provider)
    if (provider !== 'wecom') throw new EabError(EC.NOT_FOUND, '该渠道不支持 URL 验证')
    const query = req.query ?? {}
    const signature = String(query.msg_signature ?? '').trim()
    const timestamp = String(query.timestamp ?? '').trim()
    const nonce = String(query.nonce ?? '').trim()
    const echostr = String(query.echostr ?? '').trim()
    if (!signature || !timestamp || !nonce || !echostr) {
      throw new EabError(EC.VALIDATION, '企业微信 URL 验证缺少 msg_signature / timestamp / nonce / echostr')
    }
    const { findWeComChannelBySignature } = await import('../wecom-bot.js')
    const { decryptWeComPayload } = await import('../wecom-crypt.js')
    const handle = findWeComChannelBySignature(
      deps.db,
      deps.config,
      { signature, timestamp, nonce, encrypt: echostr },
      // 保存回调地址时管理员通常还没点“启用”，验证必须能通过，否则配置永远存不上。
      { requireEnabled: false },
    )
    if (!handle) throw new EabError(EC.FORBIDDEN, '企业微信回调签名校验失败：Token 与后台配置不一致')
    let plain = ''
    try {
      plain = decryptWeComPayload({
        encodingAesKey: handle.config.encodingAesKey,
        encrypt: echostr,
        corpId: handle.config.corpId,
      }).message
    } catch (error) {
      throw new EabError(EC.FORBIDDEN, `企业微信 echostr 解密失败：${(error as Error).message}`)
    }
    reply.type('text/plain; charset=utf-8')
    return reply.send(plain)
  })

  app.post<{ Params: { provider: string }; Querystring: { token?: string }; Body: Record<string, unknown> }>(
    '/api/channel/webhooks/:provider',
    async (req, reply) => {
      const provider = String(req.params.provider)
      if (!CHANNEL_PROVIDERS.has(provider)) throw new EabError(EC.NOT_FOUND, '未知渠道')

      if (provider === 'wecom') {
        /**
         * 企微同样要求 5 秒内响应，且响应体必须是纯文本（空串表示“已收到、不被动回复”）；
         * 真正的回答用应用消息 API 主动推回，所以这里 ack 完就丢后台。
         */
        const query = (req.query ?? {}) as { msg_signature?: string; timestamp?: string; nonce?: string }
        const rawBody = typeof req.body === 'string' ? (req.body as unknown as string) : ''
        if (!rawBody) throw new EabError(EC.VALIDATION, '企业微信回调 body 为空')
        const { findWeComChannelByCorpId, findWeComChannelBySignature, handleWeComTextMessage, sendWeComText } = await import(
          '../wecom-bot.js'
        )
        const { decryptWeComPayload, parseWeComXml, wecomSignatureMatches } = await import('../wecom-crypt.js')

        const outer = parseWeComXml(rawBody)
        const signature = String(query.msg_signature ?? '').trim()
        const timestamp = String(query.timestamp ?? '').trim()
        const nonce = String(query.nonce ?? '').trim()
        const handle =
          findWeComChannelByCorpId(deps.db, deps.config, outer.toUserName) ??
          findWeComChannelBySignature(deps.db, deps.config, {
            signature,
            timestamp,
            nonce,
            encrypt: outer.encrypt,
          })
        if (!handle) {
          console.warn('[eab] 企业微信回调找不到匹配渠道：corpId=%s', outer.toUserName || '(空)')
          reply.type('text/plain; charset=utf-8')
          return reply.send('')
        }
        if (
          !signature ||
          !wecomSignatureMatches({
            token: handle.config.callbackToken,
            timestamp,
            nonce,
            encrypt: outer.encrypt,
            signature,
          })
        ) {
          console.warn('[eab] 企业微信回调签名校验失败：corpId=%s', handle.config.corpId)
          throw new EabError(EC.FORBIDDEN, '企业微信回调签名校验失败')
        }

        let inner: ReturnType<typeof parseWeComXml>
        try {
          inner = parseWeComXml(
            decryptWeComPayload({
              encodingAesKey: handle.config.encodingAesKey,
              encrypt: outer.encrypt,
              corpId: handle.config.corpId,
            }).message,
          )
        } catch (error) {
          console.warn('[eab] 企业微信回调解密失败：%s', (error as Error).message)
          throw new EabError(EC.FORBIDDEN, '企业微信回调解密失败：EncodingAESKey 与后台不一致')
        }

        const senderId = inner.fromUserName
        // CHN-02 幂等：企微超时会重推，MsgId 是天然的去重键。
        const eventKey = inner.msgId || createHash('sha256').update(rawBody).digest('hex').slice(0, 32)
        const existingEvent = deps.db
          .prepare('SELECT id FROM channel_events WHERE provider = ? AND event_key = ?')
          .get('wecom', eventKey) as { id: string } | undefined
        if (existingEvent) {
          reply.type('text/plain; charset=utf-8')
          return reply.send('')
        }
        deps.db
          .prepare(
            `INSERT INTO channel_events (id, company_id, provider, event_key, sender_id, received_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(`evt_${randomUUID()}`, handle.companyId, 'wecom', eventKey, senderId || null, Date.now())

        if (senderId) {
          const verdict = await hitRate(`wecom:${senderId}`, 20, 60)
          if (!verdict.allowed) {
            reply.type('text/plain; charset=utf-8')
            return reply.send('')
          }
        }

        if (inner.msgType === 'event') {
          // 关注应用、进入会话等事件不回复，只留痕，避免打扰。
          reply.type('text/plain; charset=utf-8')
          return reply.send('')
        }
        if (inner.msgType !== 'text') {
          void sendWeComText({
            corpId: handle.config.corpId,
            appSecret: handle.config.appSecret,
            agentId: handle.config.agentId,
            toUser: senderId,
            text: '企业微信这边目前只处理文字消息。图片、语音、文件还需要额外开通对应的消息权限，请把要问的内容发成文字。',
          }).catch((error) => console.warn('[eab] 企业微信不支持消息类型提示发送失败：', (error as Error).message))
          reply.type('text/plain; charset=utf-8')
          return reply.send('')
        }

        const text = String(inner.content ?? '').trim()
        if (text) {
          void handleWeComTextMessage(deps, {
            companyId: handle.companyId,
            fromUser: senderId,
            text,
            msgId: eventKey,
          }).catch((error) => console.warn('[eab] 企业微信消息处理失败：', (error as Error).message))
        }
        reply.type('text/plain; charset=utf-8')
        return reply.send('')
      }

      const token = String((req.query as { token?: string } | undefined)?.token ?? '')
      if (!token) throw new EabError(EC.FORBIDDEN, '缺少回调 token')
      const row = deps.db
        .prepare('SELECT callback_token, company_id, secret_ref FROM channel_configs WHERE provider = ? AND callback_token = ?')
        .get(provider, token) as { callback_token: string; company_id: string; secret_ref: string | null } | undefined
      if (!row) throw new EabError(EC.FORBIDDEN, '回调 token 不匹配')

      if (provider === 'dingtalk') {
        const headerOf = (name: string): string => {
          const value = req.headers[name]
          return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')
        }
        const timestamp = headerOf('timestamp')
        const sign = headerOf('sign')
        if (!timestamp || !sign) throw new EabError(EC.FORBIDDEN, '钉钉回调缺少 timestamp/sign 签名')
        const appSecret = row.secret_ref ? resolveSecret(deps.config.dbPath, row.secret_ref) : ''
        if (!appSecret) throw new EabError(EC.FORBIDDEN, '钉钉渠道 AppSecret 未配置')
        const { verifyDingTalkCallbackSignature } = await import('../dingtalk-bot.js')
        if (!verifyDingTalkCallbackSignature({ timestamp, sign, appSecret })) {
          throw new EabError(EC.FORBIDDEN, '钉钉回调签名校验失败')
        }
      }

      const body = req.body ?? {}
      if (provider === 'feishu' && body.type === 'url_verification') {
        return ok({ challenge: body.challenge })
      }

      // CHN-02 幂等：同一事件重推不重复处理
      const header = (body.header ?? {}) as { event_id?: unknown }
      const eventKey =
        (typeof header.event_id === 'string' && header.event_id) ||
        (typeof body.event_id === 'string' && body.event_id) ||
        (typeof body.msgId === 'string' && body.msgId) ||
        (typeof body.MsgId === 'string' && body.MsgId) ||
        createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 32)
      const existing = deps.db
        .prepare('SELECT id FROM channel_events WHERE provider = ? AND event_key = ?')
        .get(provider, eventKey) as { id: string } | undefined
      if (existing) return ok({ received: true, duplicate: true, eventKey })

      const senderId =
        (typeof body.senderStaffId === 'string' && body.senderStaffId) ||
        (typeof body.senderId === 'string' && body.senderId) ||
        (typeof body.FromUserName === 'string' && body.FromUserName) ||
        (() => {
          const sender = (body.event as { sender?: { sender_id?: { open_id?: unknown } } } | undefined)?.sender
          return typeof sender?.sender_id?.open_id === 'string' ? sender.sender_id.open_id : ''
        })()

      deps.db
        .prepare(
          `INSERT INTO channel_events (id, company_id, provider, event_key, sender_id, received_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`evt_${randomUUID()}`, row.company_id, provider, eventKey, senderId || null, Date.now())

      // CHN-03 外部身份绑定：未绑定不进入检索，也不消耗模型 token
      const binding = senderId
        ? (deps.db
            .prepare(
              `SELECT ci.user_id, u.name
                 FROM channel_identities ci
                 JOIN users u ON u.id = ci.user_id
                WHERE ci.provider = ? AND ci.external_id = ? AND ci.revoked_at IS NULL
                  AND u.deleted_at IS NULL
                LIMIT 1`,
            )
            .get(provider, senderId) as { user_id: string; name: string } | undefined)
        : undefined

      // CHN-06 频控：同一发送者每分钟最多 20 条。Redis 在线时跨实例共享额度，离线回退进程内计数。
      if (senderId) {
        const verdict = await hitRate(`${provider}:${senderId}`, 20, 60)
        if (!verdict.allowed) {
          return ok({
            received: true,
            throttled: true,
            limitPerMinute: verdict.limit,
            retryAfterSec: verdict.retryAfterSec,
          })
        }
      }

      if (provider === 'dingtalk') {
        /**
         * 钉钉回调必须立刻 200，否则钉钉会判定超时并重推；
         * 模型回答放到后台跑，完成后用 sessionWebhook 回给用户。
         */
        const payload = body as {
          msgtype?: string
          text?: { content?: string }
          content?: {
            downloadCode?: string
            fileName?: string
            richText?: Array<{ type?: string; text?: string; downloadCode?: string; fileName?: string }>
          }
          senderStaffId?: string
          senderId?: string
          sessionWebhook?: string
          msgId?: string
          createAt?: number
        }
        const sessionWebhook = typeof payload.sessionWebhook === 'string' ? payload.sessionWebhook : ''
        let safeWebhook = ''
        if (sessionWebhook) {
          try {
            const { normalizeDingTalkSessionWebhook } = await import('../dingtalk-bot.js')
            safeWebhook = normalizeDingTalkSessionWebhook(sessionWebhook)
          } catch (error) {
            console.warn('[eab] 钉钉 sessionWebhook 被拒绝：', (error as Error).message)
          }
        }
        void import('../dingtalk-bot.js')
          .then(async (bot) => {
            const result = await bot.handleDingTalkMessage(deps, payload, { dedupe: false })
            let textSent = !result.text
            if (result.text && safeWebhook) {
              await bot.replySessionWebhook(deps, safeWebhook, result.text)
              textSent = true
            }
            if (result.voice && textSent) {
              try {
                const { sendDingTalkVoiceReply } = await import('../dingtalk-voice.js')
                await sendDingTalkVoiceReply(deps, result.voice.companyId, result.voice.userId, result.voice.text)
              } catch (error) {
                console.warn('[eab] 钉钉语音回复发送失败：', (error as Error).message)
              }
            }
            return result
          })
          .catch((error) => console.warn('[eab] 钉钉回调处理失败：', (error as Error).message))
        return ok({
          received: true,
          queued: true,
          bound: Boolean(binding),
          senderId: senderId || null,
        })
      }

      if (provider === 'feishu') {
        /**
         * 飞书要求回调 3 秒内返回，模型回答不能在这里同步等；
         * 先 ack，再后台复用长连接同一份 handleFeishuEvent 处理并用开放平台 API 回复。
         */
        void import('../feishu-bot.js')
          .then((bot) =>
            bot.handleFeishuEvent(deps, body as never, {
              eventKey,
              eventRecorded: true,
              skipRateLimit: true,
            }),
          )
          .catch((error) => console.warn('[eab] 飞书回调处理失败：', (error as Error).message))
        return ok({
          received: true,
          queued: true,
          replied: 'async',
          bound: Boolean(binding),
          senderId: senderId || null,
          note: binding
            ? '飞书消息事件已接收，正在后台生成回复'
            : '飞书消息事件已接收；发送者未绑定 EAB 账号，若公司没有飞书通讯录会自动建立访客身份',
        })
      }

      // 企业微信在上面已经单独走完，不会落到这里。
      throw new EabError(EC.VALIDATION, `渠道 ${provider} 的回调处理尚未实现`)
    },
  )
}