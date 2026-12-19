import type { FastifyInstance } from 'fastify'
import { hostname } from 'node:os'
import { EC, EabError, resolveVisibleCollections, SC, scopeAllows, chartCatalogForChannel, chartCountForChannel, type ChartChannel } from '@eab/domain'
import { loadKbCollectionAcls, sqliteBusyStats } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { coordinationBackendStatus } from '../backends/coordination.js'
import { capabilitiesReady } from '../backends/capabilities.js'
import { ensureDingTalkUserAvatar } from '../dingtalk/dingtalk-avatar.js'
import {
  companyAssistantView,
  readCompanyAssistantAvatar,
  resolveAssistantDataDir,
} from '../agent/company-assistant.js'
import { isConsoleRequest, hasConsoleSession } from '../console/console-auth.js'
import { pluginToolSemaphore, sharedPluginCapacityStats } from '../plugin/plugin-tools.js'
import { pluginSandboxPoolStats } from '../plugin/plugin-sandbox.js'
import { sharedToolCapacityStats, toolConcurrencyStats } from './tools.js'
import { activeAgentRunCount, cancelAgentRunTree, getAgentRunDetail, listAgentRuns } from '../agent/agent-runtime.js'
import { toolDurationStats } from '../tool/tool-metrics.js'
import { getTrace, listTraces, traceMetrics } from '../runtime/runtime-trace.js'
import { relationalStoreFor } from '../backends/relational-store.js'
import { runtimeBreaker } from '../runtime/breaker-registry.js'
import { toolInflightCount, toolInflightSnapshot } from '../tool/tool-inflight.js'
import { requestCancelAgentRun } from '../runtime/realtime-control.js'
import { API_CONTRACT_VERSION, capabilityList, ok, readVersion } from '../http.js'
import { actorFor, listPersonas, resolveActor, roleCodesOf } from '../auth/session.js'
import { contactViewOf } from '../auth/login-identities.js'
import { callSpeech } from '../llm.js'
import { ensureVoiceAnchor } from '../voice/voice-anchor.js'
import { resolveModelForPurpose } from '../model/model-registry.js'
import {
  DEFAULT_VOICE,
  DEFAULT_VOICE_ID,
  DEFAULT_VOICE_INSTRUCTIONS,
  MAX_VOICE_INSTRUCTIONS,
  createVoicePreset,
  deleteVoicePreset,
  listVoicePresets,
  resolveVoiceProfile,
  saveVoiceProfile,
  updateVoicePreset,
  voiceProfileView,
} from '../voice/voice-profile.js'

/** 只代理钉钉自己的头像域名，避免把 users.avatar 当作任意 URL 去抓。 */
function isAllowedAvatarUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'dingtalk.com' || url.hostname.endsWith('.dingtalk.com'))
    )
  } catch {
    return false
  }
}

function chatSendModeOf(value: unknown): 'queue' | 'interrupt' {
  return value === 'interrupt' ? 'interrupt' : 'queue'
}

export function registerSystemRoutes(app: FastifyInstance, deps: ServerDeps): void {
  /**
   * 公开健康检查：只给"活着没、哪个版本"。
   * 库路径 / 迁移 / 控制台口令属于部署侧信息，只经环境变量与启动日志，不从任何接口回显。
   */
  app.get('/api/health', async () =>
    ok({
      version: readVersion(),
      // 更新器用 pid + uptime 确认健康响应来自新进程，而不是还在运行的旧进程。
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      instanceId: (process.env.EAB_INSTANCE_ID ?? '').trim() || `${hostname()}:${process.pid}`,
      role: deps.config.serverRole ?? 'all',
      multiInstance: deps.config.multiInstance === true,
      devAuth: deps.config.devAuth,
      host: deps.config.host,
      chatPort: deps.config.port,
      adminPort: deps.config.adminPort,
      allowRemoteConsole: deps.config.allowRemoteConsole,
      companyId: deps.companyId,
      singleCompany: true,
      objectStorage: deps.config.objectStorage
        ? {
            driver: deps.config.objectStorage.driver,
            bucket: deps.config.objectStorage.bucket,
            prefix: deps.config.objectStorage.prefix,
            required: deps.config.objectStorage.required,
          }
        : null,
      backends: deps.backends?.statuses().map((item) => ({ id: item.id, state: item.state })) ?? [],
    }),
  )

  /**
   * 公开图表能力清单：Agent、网页渲染器、钉钉映射都以这份目录为准。
   * 只回类型定义，不回任何业务数据；以后新增图表只改 @eab/domain 的目录。
   */
  app.get('/api/charts/catalog', async (req) => {
    const raw = (req.query as { channel?: string } | undefined)?.channel
    const channel: ChartChannel = raw === 'dingtalk' ? 'dingtalk' : 'web'
    const types = chartCatalogForChannel(channel)
    return ok({
      channel,
      count: chartCountForChannel(channel),
      total: chartCountForChannel('web'),
      types: types.map((item) => ({
        id: item.id,
        aliases: item.aliases,
        name: item.name,
        purpose: item.purpose,
        shape: item.shape,
        limits: item.limits,
        enabled: item.enabled,
        web: true,
        dingtalk: {
          ...item.dingtalk,
          supported: item.dingtalk.fidelity === 'native',
        },
        example: item.example,
      })),
    })
  })

  /**
   * 控制台「系统 > 数据与运维」用：只回能力与健康状态，不回连接串/账号密码。
   * 未接入 PostgreSQL/Redis 时也会返回 disabled/ready 的内置实现，方便部署时确认组合。
   */
  app.get('/api/console/backends', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看后端状态')
    }
    return ok({
      backends: [...(deps.backends?.statuses() ?? []), coordinationBackendStatus()],
      capabilities: deps.backends?.capabilities() ?? [],
      config: {
        runtimeProfile: deps.config.runtimeProfile,
        cache: deps.config.cacheBackend,
        postgres: deps.config.postgresBackend,
        auditRead: deps.config.auditRead,
        chatRead: deps.config.chatRead,
        chatWrite: deps.config.chatWrite,
        strict: deps.config.backendsStrict,
      },
    })
  })

  app.get('/healthz', async () => ok({ status: 'ok', version: readVersion() }))

  /**
   * 桌面 / 手机启动时先读这一份契约元数据。
   * 页面不再由服务端提供，客户端只能靠它判断"这台服务当前支持什么、我这个包还能不能用"。
   */
  app.get('/api/meta', async (_req, reply) => {
    reply.header('cache-control', 'no-store')
    return ok({
      serverVersion: readVersion(),
      apiContract: API_CONTRACT_VERSION,
      // 安装包版本落后于这个值时，客户端应提示升级而不是继续发请求。
      minClients: { desktop: '2026.12.10', mobile: '2026.12.10' },
      features: [
        'auth.bearer',
        'chat',
        'chat.shared-sessions',
        'chat.active-runs',
        'chat.cross-device',
        'workspace',
        'desktop.bridge',
        'sse',
      ],
    })
  })

  app.get('/readyz', async (_req, reply) => {
    deps.db.prepare('SELECT 1 AS ok').get()
    const capabilities = deps.backends?.capabilities() ?? []
    const ready = capabilitiesReady(capabilities)
    const body = {
      status: ready ? 'ready' : 'not-ready',
      version: readVersion(),
      profile: deps.config.runtimeProfile,
      role: deps.config.serverRole ?? 'all',
      capabilities,
      instanceId: (process.env.EAB_INSTANCE_ID ?? '').trim() || `${hostname()}:${process.pid}`,
    }
    if (!ready) {
      reply.code(503)
      return {
        ok: false,
        error: { code: 'NOT_READY', message: '当前运行时能力未就绪，请查看 capabilities' },
        data: body,
      }
    }
    return ok(body)
  })

  /** Prometheus 文本格式指标（OPS-08）：库内计数 + 进程内存/运行时长 */
  app.get('/metrics', async (_req, reply) => {
    const users = Number((deps.db.prepare('SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL').get() as { n: number }).n)
    const chats = Number((deps.db.prepare('SELECT COUNT(*) AS n FROM chat_messages').get() as { n: number }).n)
    const audits = Number((deps.db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get() as { n: number }).n)
    const uptime = Math.round(process.uptime())
    const memory = process.memoryUsage()
    const capacity = deps.chatCapacity?.stats()
    const toolStats = toolConcurrencyStats()
    const pluginStats = pluginToolSemaphore.stats()
    const sandboxPool = pluginSandboxPoolStats()
    const sqliteBusy = sqliteBusyStats().count
    const trace = await traceMetrics(relationalStoreFor(deps.db), deps.companyId, 7)
    const breakerOpenTotal = runtimeBreaker.list().reduce((sum, entry) => sum + entry.openCount, 0)
    const capabilities = deps.backends?.capabilities() ?? []
    const runtimeProfile = deps.backends?.profile ?? deps.config.runtimeProfile
    const capabilityLines = capabilities.map(
      (capability) =>
        `eab_capability_state{capability="${capability.id}",provider="${capability.provider}",state="${capability.state}"} 1`,
    )
    const capacityLines = capacity
      ? [
          '# HELP eab_chat_turns_active 当前正在生成的对话 turn 数',
          '# TYPE eab_chat_turns_active gauge',
          `eab_chat_turns_active ${capacity.active}`,
          '# HELP eab_chat_turns_queued 排队等待对话 turn 的数量',
          '# TYPE eab_chat_turns_queued gauge',
          `eab_chat_turns_queued ${capacity.queued}`,
          '# HELP eab_chat_turns_queued_priority 按优先级拆分的排队数',
          '# TYPE eab_chat_turns_queued_priority gauge',
          `eab_chat_turns_queued_priority{priority="interactive"} ${capacity.interactiveQueued}`,
          `eab_chat_turns_queued_priority{priority="background"} ${capacity.backgroundQueued}`,
          ...capacity.models.flatMap((model) => [
            `eab_chat_model_turns_active{model="${model.modelId.replace(/["\\]/g, '_')}"} ${model.active}`,
            `eab_chat_model_turns_queued{model="${model.modelId.replace(/["\\]/g, '_')}"} ${model.queued}`,
          ]),
        ]
      : []
    const toolLines = [
      '# HELP eab_tool_active 当前正在执行的内置工具数',
      '# TYPE eab_tool_active gauge',
      `eab_tool_active ${toolStats.active}`,
      '# HELP eab_tool_queued 排队等待工具名额的数量',
      '# TYPE eab_tool_queued gauge',
      `eab_tool_queued ${toolStats.queued}`,
      '# HELP eab_tool_runs_total 工具执行次数',
      '# TYPE eab_tool_runs_total counter',
      `eab_tool_runs_total ${toolStats.runs}`,
      '# HELP eab_tool_failures_total 工具执行失败次数',
      '# TYPE eab_tool_failures_total counter',
      `eab_tool_failures_total ${toolStats.failures}`,
      '# HELP eab_tool_duration_ms_avg 工具平均执行耗时（毫秒）',
      '# TYPE eab_tool_duration_ms_avg gauge',
      `eab_tool_duration_ms_avg ${toolStats.avgDurationMs}`,
      '# HELP eab_tool_duration_ms_max 工具最大执行耗时（毫秒）',
      '# TYPE eab_tool_duration_ms_max gauge',
      `eab_tool_duration_ms_max ${toolStats.maxDurationMs}`,
      '# HELP eab_tool_lock_wait_ms_total 工具等待资源锁累计耗时（毫秒）',
      '# TYPE eab_tool_lock_wait_ms_total counter',
      `eab_tool_lock_wait_ms_total ${toolStats.lockWaitMs}`,
      '# HELP eab_plugin_tool_active 当前正在执行的插件工具数',
      '# TYPE eab_plugin_tool_active gauge',
      `eab_plugin_tool_active ${pluginStats.active}`,
      '# HELP eab_plugin_tool_queued 排队等待插件工具名额的数量',
      '# TYPE eab_plugin_tool_queued gauge',
      `eab_plugin_tool_queued ${pluginStats.queued}`,
      '# HELP eab_plugin_sandbox_workers 插件工具子进程 worker 数',
      '# TYPE eab_plugin_sandbox_workers gauge',
      `eab_plugin_sandbox_workers{state="idle"} ${sandboxPool.idle}`,
      `eab_plugin_sandbox_workers{state="busy"} ${sandboxPool.busy}`,
      `eab_plugin_sandbox_workers{state="queued"} ${sandboxPool.queued}`,
      '# HELP eab_agent_runs_active 当前进程内仍在运行的多 Agent 节点数',
      '# TYPE eab_agent_runs_active gauge',
      `eab_agent_runs_active ${activeAgentRunCount()}`,
      '# HELP eab_sqlite_busy_total 事务遇到 SQLITE_BUSY 的次数',
      '# TYPE eab_sqlite_busy_total counter',
      `eab_sqlite_busy_total ${sqliteBusy}`,
      '# HELP eab_runtime_trace_spans_total 近 7 天模型/工具/插件/子 Agent span 总数',
      '# TYPE eab_runtime_trace_spans_total gauge',
      `eab_runtime_trace_spans_total ${trace.modelCalls + trace.toolCalls + trace.pluginCalls + trace.subagents}`,
      '# HELP eab_model_ttft_p50_ms 近 7 天模型首 Token P50（毫秒）',
      '# TYPE eab_model_ttft_p50_ms gauge',
      `eab_model_ttft_p50_ms ${trace.ttftP50Ms}`,
      '# HELP eab_model_ttft_p95_ms 近 7 天模型首 Token P95（毫秒）',
      '# TYPE eab_model_ttft_p95_ms gauge',
      `eab_model_ttft_p95_ms ${trace.ttftP95Ms}`,
      '# HELP eab_model_call_duration_p50_ms 近 7 天模型调用耗时 P50（毫秒）',
      '# TYPE eab_model_call_duration_p50_ms gauge',
      `eab_model_call_duration_p50_ms ${trace.modelP50Ms}`,
      '# HELP eab_model_call_duration_p95_ms 近 7 天模型调用耗时 P95（毫秒）',
      '# TYPE eab_model_call_duration_p95_ms gauge',
      `eab_model_call_duration_p95_ms ${trace.modelP95Ms}`,
      '# HELP eab_tool_duration_p50_ms 近 7 天工具耗时 P50（毫秒）',
      '# TYPE eab_tool_duration_p50_ms gauge',
      `eab_tool_duration_p50_ms ${trace.toolP50Ms}`,
      '# HELP eab_tool_duration_p95_ms 近 7 天工具耗时 P95（毫秒）',
      '# TYPE eab_tool_duration_p95_ms gauge',
      `eab_tool_duration_p95_ms ${trace.toolP95Ms}`,
      '# HELP eab_runtime_trace_failures_total 近 7 天按错误分类的 span 失败数',
      '# TYPE eab_runtime_trace_failures_total gauge',
      ...Object.entries(trace.failuresByClass).map(([category, count]) =>
        `eab_runtime_trace_failures_total{category="${category.replace(/["\\]/g, '_')}"} ${count}`),
      '# HELP eab_breaker_open_total 进程内熔断累计打开次数（单机，不跨实例）',
      '# TYPE eab_breaker_open_total counter',
      `eab_breaker_open_total ${breakerOpenTotal}`,
    ]
    const text = [
      '# HELP eab_uptime_seconds 进程运行秒数',
      '# TYPE eab_uptime_seconds gauge',
      `eab_uptime_seconds ${uptime}`,
      '# HELP eab_users_total 有效成员数',
      '# TYPE eab_users_total gauge',
      `eab_users_total ${users}`,
      '# HELP eab_chat_messages_total 累计对话消息数',
      '# TYPE eab_chat_messages_total counter',
      `eab_chat_messages_total ${chats}`,
      '# HELP eab_audit_entries_total 累计审计条目数',
      '# TYPE eab_audit_entries_total counter',
      `eab_audit_entries_total ${audits}`,
      '# HELP eab_runtime_profile_info 当前运行时形态（1 表示当前 profile）',
      '# TYPE eab_runtime_profile_info gauge',
      `eab_runtime_profile_info{profile="${runtimeProfile}"} 1`,
      '# HELP eab_capability_state 运行时能力健康状态（1 表示当前状态）',
      '# TYPE eab_capability_state gauge',
      ...capabilityLines,
      '# HELP eab_process_resident_memory_bytes 常驻内存',
      '# TYPE eab_process_resident_memory_bytes gauge',
      `eab_process_resident_memory_bytes ${memory.rss}`,
      '# HELP eab_process_heap_used_bytes V8 已用堆内存',
      '# TYPE eab_process_heap_used_bytes gauge',
      `eab_process_heap_used_bytes ${memory.heapUsed}`,
      '# HELP eab_process_external_bytes V8 外部内存（Buffer 等）',
      '# TYPE eab_process_external_bytes gauge',
      `eab_process_external_bytes ${memory.external}`,
      '# HELP eab_process_active_resources 进程活跃资源数（定时器/句柄/请求）',
      '# TYPE eab_process_active_resources gauge',
      `eab_process_active_resources ${process.getActiveResourcesInfo().length}`,
      ...capacityLines,
      ...toolLines,
      '',
    ].join('\n')
    reply.type('text/plain; version=0.0.4; charset=utf-8')
    return reply.send(text)
  })

  app.get('/api/console/concurrency', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看并发状态')
    }
    const chat = deps.chatCapacity?.stats()
    const tools = toolConcurrencyStats()
    const plugins = pluginToolSemaphore.stats()
    // 共享名额（Redis）在线时，并发数回读全局值；否则仍显示本实例统计。
    const sharedTools = await sharedToolCapacityStats()
    const sharedPlugins = await sharedPluginCapacityStats()
    return ok({
      updatedAt: new Date().toISOString(),
      chat: {
        active: chat?.active ?? 0,
        queued: chat?.queued ?? 0,
        users: chat?.users ?? 0,
        models: chat?.models ?? [],
        companies: chat?.companies ?? [],
        limits: {
          maxConcurrent: deps.config.chatMaxConcurrent ?? 8,
          queueLimit: deps.config.chatQueueLimit ?? 100,
          queueTimeoutMs: deps.config.chatQueueTimeoutMs ?? 240_000,
          userMaxInFlight: deps.config.chatUserMaxInFlight ?? 0,
          userMessagesPerMinute: deps.config.chatUserMessagesPerMinute ?? 20,
          modelMaxConcurrent: deps.config.chatModelMaxConcurrent ?? 4,
          companyMaxConcurrent: deps.config.chatCompanyMaxConcurrent ?? deps.config.chatMaxConcurrent ?? 8,
        },
      },
      tools: {
        ...tools,
        active: sharedTools ? sharedTools.total : tools.active,
        keys: sharedTools ? sharedTools.keys : tools.keys,
        shared: sharedTools !== null,
        limits: {
          maxConcurrent: deps.config.toolMaxConcurrent ?? 8,
          queueLimit: deps.config.toolQueueLimit ?? 200,
          timeoutMs: deps.config.toolTimeoutMs ?? 30_000,
        },
      },
      plugins: {
        ...plugins,
        active: sharedPlugins ? sharedPlugins.total : plugins.active,
        keys: sharedPlugins ? sharedPlugins.keys : plugins.keys,
        shared: sharedPlugins !== null,
        limits: {
          maxConcurrent: deps.config.pluginToolMaxConcurrent ?? 4,
          timeoutMs: deps.config.pluginToolTimeoutMs ?? 60_000,
        },
      },
      sqlite: { busyTotal: sqliteBusyStats().count },
      inflight: toolInflightSnapshot(10),
      inflightTotal: toolInflightCount(),
    })
  })

  app.get('/api/console/tool-metrics', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看工具耗时')
    }
    const query = req.query as { days?: string; limit?: string } | undefined
    const days = Number(query?.days ?? 7)
    const limit = Number(query?.limit ?? 10)
    return ok(
      toolDurationStats(deps.db, {
        days: Number.isFinite(days) ? days : 7,
        limit: Number.isFinite(limit) ? limit : 10,
      }),
    )
  })

  /** R3-2：最近 trace 列表；只返回结构统计，不返回正文。 */
  app.get('/api/console/runtime/traces', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看链路追踪')
    }
    const query = req.query as { limit?: string; status?: string } | undefined
    const limit = Number(query?.limit ?? 20)
    const status = query?.status === 'ok' || query?.status === 'error' || query?.status === 'running'
      || query?.status === 'cancelled'
      ? query.status
      : undefined
    return ok({
      items: await listTraces(relationalStoreFor(deps.db), deps.companyId, {
        limit: Number.isFinite(limit) ? limit : 20,
        ...(status ? { status } : {}),
      }),
    })
  })

  /** R3-2：单条 trace 的 span 树与近 7 天统计。 */
  app.get('/api/console/runtime/traces/:id', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看链路追踪')
    }
    const id = (req.params as { id?: string }).id ?? ''
    const detail = await getTrace(relationalStoreFor(deps.db), deps.companyId, id)
    if (!detail) throw new EabError(EC.NOT_FOUND, '链路不存在或不属于当前公司')
    return ok({
      ...detail,
      metrics: await traceMetrics(relationalStoreFor(deps.db), deps.companyId, 7),
    })
  })

  app.get('/api/console/runtime/trace-metrics', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看链路统计')
    }
    const query = req.query as { days?: string } | undefined
    const days = Number(query?.days ?? 7)
    return ok(await traceMetrics(relationalStoreFor(deps.db), deps.companyId, Number.isFinite(days) ? days : 7))
  })

  app.get('/api/console/agent-runs', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看 Agent 运行树')
    }
    const query = req.query as { limit?: string; sessionId?: string } | undefined
    const parsedLimit = Number(query?.limit ?? 50)
    return ok({
      active: activeAgentRunCount(),
      runs: listAgentRuns(deps.db, deps.companyId, {
        limit: Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : 50,
        sessionId: typeof query?.sessionId === 'string' && query.sessionId ? query.sessionId : undefined,
      }),
    })
  })

  app.get('/api/console/agent-runs/:id', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再查看任务详情')
    }
    const id = (req.params as { id?: string } | undefined)?.id ?? ''
    if (!id) throw new EabError(EC.VALIDATION, '缺少运行 id')
    const detail = getAgentRunDetail(deps.db, deps.companyId, id)
    if (!detail) throw new EabError(EC.NOT_FOUND, '任务不存在或不属于当前公司')
    return ok(detail)
  })

  app.post('/api/console/agent-runs/:id/cancel', async (req) => {
    if (!isConsoleRequest(req, deps.config)) {
      throw new EabError(EC.FORBIDDEN, '需要控制台登录后再取消 Agent 任务')
    }
    const id = (req.params as { id?: string } | undefined)?.id ?? ''
    if (!id) throw new EabError(EC.VALIDATION, '缺少运行 id')
    const reason = '控制台取消了任务'
    const cancelled = cancelAgentRunTree(deps.db, id, reason)
    // 本进程没有这棵树（跑在另一台实例上）时，广播出去让持有它的实例真正 abort。
    const forwarded = cancelled.length === 0 ? requestCancelAgentRun(id, reason) : false
    return ok({ cancelled, count: cancelled.length, forwarded })
  })

  app.get('/api/me', async (req) => {
    const { subject, person: basePerson } = resolveActor(deps.db, deps.config, req, deps.companyId)
    let person = basePerson
    /**
     * 老成员的组织同步跑在「加头像字段」之前，库里 avatar 还是 null。
     * 第一次打开工作台时补一次；成功后写库，后续请求不再打钉钉接口。
     */
    if (person.avatar === null) {
      const avatar = await ensureDingTalkUserAvatar(deps.db, deps.config.dbPath, person.companyId, person.id)
      if (avatar) person = { ...person, avatar }
    }
    const passwordRow = deps.db
      .prepare('SELECT password_set_at FROM users WHERE id = ?')
      .get(person.id) as { password_set_at?: number | null } | undefined
    const sendModeRow = deps.db
      .prepare('SELECT chat_send_mode FROM users WHERE id = ?')
      .get(person.id) as { chat_send_mode?: string | null } | undefined
    const safePerson = { ...person, email: null, mobile: null }
    return ok({
      person: safePerson,
      company: { id: person.companyId, name: person.companyName },
      assistant: companyAssistantView(deps.db, person.companyId),
      roles: [...subject.roles],
      dataScope: subject.dataScope,
      channelType: subject.channelType,
      capabilities: capabilityList(subject),
      passwordConfigured: passwordRow?.password_set_at != null,
      chatSendMode: chatSendModeOf(sendModeRow?.chat_send_mode),
      contact: contactViewOf(deps.db, person.id),
    })
  })

  /** 个人对话偏好：回复中再发消息时排队，或直接打断当前回复。 */
  app.patch<{ Body: { chatSendMode?: unknown } }>('/api/me/chat-send-mode', async (req) => {
    const mode = req.body?.chatSendMode
    if (mode !== 'queue' && mode !== 'interrupt') {
      throw new EabError(EC.VALIDATION, 'chatSendMode 只能是 queue 或 interrupt')
    }
    const { person } = resolveActor(deps.db, deps.config, req, deps.companyId)
    deps.db
      .prepare('UPDATE users SET chat_send_mode = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .run(mode, Date.now(), person.id, person.companyId)
    return ok({ chatSendMode: mode })
  })

  /** 当前员工的语音回复配置；网页与钉钉共用。 */
  app.get('/api/me/voice', async (req) => {
    const { person } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const profile = await resolveVoiceProfile(relationalStoreFor(deps.db), person.companyId, person.id)
    const presets = await listVoicePresets(relationalStoreFor(deps.db), person.companyId, person.id)
    const tts = resolveModelForPurpose(deps.db, person.companyId, 'tts.default')
    return ok({
      ...voiceProfileView(profile, presets),
      defaults: { enabled: true, activeVoiceId: DEFAULT_VOICE_ID },
      speechAvailable: Boolean(tts),
    })
  })

  /** 只更新当前员工；activeVoiceId 必须指向系统默认或本人已保存的声音方案。 */
  app.patch<{ Body: { enabled?: unknown; activeVoiceId?: unknown; speechMode?: unknown } }>(
    '/api/me/voice',
    async (req) => {
      const { person } = resolveActor(deps.db, deps.config, req, deps.companyId)
      const body = req.body ?? {}
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        throw new EabError(EC.VALIDATION, 'enabled 必须是布尔值')
      }
      const patch: { enabled?: boolean; activeVoiceId?: string; speechMode?: 'stream' | 'whole' } = {}
      if (body.enabled !== undefined) patch.enabled = body.enabled
      if (body.activeVoiceId !== undefined) patch.activeVoiceId = String(body.activeVoiceId ?? '').trim()
      if (body.speechMode !== undefined) {
        const mode = String(body.speechMode ?? '').trim()
        if (mode !== 'stream' && mode !== 'whole') {
          throw new EabError(EC.VALIDATION, 'speechMode 只能是 stream 或 whole', { details: { speechMode: mode } })
        }
        patch.speechMode = mode
      }
      const profile = await saveVoiceProfile(relationalStoreFor(deps.db), person.companyId, person.id, patch)
      return ok(voiceProfileView(profile, await listVoicePresets(relationalStoreFor(deps.db), person.companyId, person.id)))
    },
  )

  /** 新建一段声音描述，并直接设为当前默认。 */
  app.post<{ Body: { name?: unknown; instructions?: unknown } }>(
    '/api/me/voice/presets',
    async (req) => {
      const { person } = resolveActor(deps.db, deps.config, req, deps.companyId)
      const body = req.body ?? {}
      const profile = await createVoicePreset(relationalStoreFor(deps.db), person.companyId, person.id, {
        name: body.name === undefined ? undefined : String(body.name ?? ''),
        instructions: String(body.instructions ?? ''),
      })
      return ok(voiceProfileView(profile, await listVoicePresets(relationalStoreFor(deps.db), person.companyId, person.id)))
    },
  )

  /** 修改声音名称或描述；若它是当前默认，保存后立即按新描述生效。 */
  app.patch<{ Params: { id: string }; Body: { name?: unknown; instructions?: unknown } }>(
    '/api/me/voice/presets/:id',
    async (req) => {
      const { person } = resolveActor(deps.db, deps.config, req, deps.companyId)
      const body = req.body ?? {}
      const profile = await updateVoicePreset(relationalStoreFor(deps.db), person.companyId, person.id, req.params.id, {
        name: body.name === undefined ? undefined : String(body.name ?? ''),
        instructions: body.instructions === undefined ? undefined : String(body.instructions ?? ''),
      })
      return ok(voiceProfileView(profile, await listVoicePresets(relationalStoreFor(deps.db), person.companyId, person.id)))
    },
  )

  /** 删除声音方案；删除当前默认时自动回到系统默认。 */
  app.delete<{ Params: { id: string } }>('/api/me/voice/presets/:id', async (req) => {
    const { person } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const profile = await deleteVoicePreset(relationalStoreFor(deps.db), person.companyId, person.id, req.params.id)
    return ok(voiceProfileView(profile, await listVoicePresets(relationalStoreFor(deps.db), person.companyId, person.id)))
  })

  /** 设置页试听：不保存配置，固定文本，最多 200 字描述。 */
  app.post<{ Body: { voiceId?: unknown; instructions?: unknown } }>(
    '/api/me/voice/preview',
    async (req) => {
      const { person } = resolveActor(deps.db, deps.config, req, deps.companyId)
      const body = req.body ?? {}
      const voiceId = String(body.voiceId ?? DEFAULT_VOICE_ID).trim() || DEFAULT_VOICE_ID
      let instructions = String(body.instructions ?? '').replace(/\u0000/g, '').trim()
      if (instructions.length > MAX_VOICE_INSTRUCTIONS) {
        instructions = instructions.slice(0, MAX_VOICE_INSTRUCTIONS)
      }
      if (!instructions && voiceId !== DEFAULT_VOICE_ID) {
        const preset = (await listVoicePresets(relationalStoreFor(deps.db), person.companyId, person.id)).find(
          (item) => item.id === voiceId,
        )
        if (!preset) throw new EabError(EC.VALIDATION, '没有找到这个声音方案')
        instructions = preset.instructions
      }
      // 系统默认必须用同一句固定描述，试听不能悄悄换脚本。
      if (!instructions && voiceId === DEFAULT_VOICE_ID) instructions = DEFAULT_VOICE_INSTRUCTIONS
      const tts = resolveModelForPurpose(deps.db, person.companyId, 'tts.default')
      if (!tts) throw new EabError(EC.VALIDATION, '还没有配置语音合成模型 tts.default')
      const profile = await resolveVoiceProfile(relationalStoreFor(deps.db), person.companyId, person.id)
      const anchorProfile =
        voiceId === profile.activeVoiceId && (!instructions || instructions === profile.instructions)
          ? profile
          : null
      const anchor = anchorProfile
        ? await ensureVoiceAnchor(deps.db, deps.config.dbPath, person.companyId, person.id, tts.id, anchorProfile)
        : undefined
      const result = await callSpeech(
        deps.db,
        deps.config.dbPath,
        person.companyId,
        tts.id,
        '你好，我是 EAB 企业智能助手，很高兴为你服务。',
        { voice: DEFAULT_VOICE, instructions, seed: profile.seed, format: 'mp3', anchor },
      )
      return ok({
        mime: result.mime,
        audio: `data:${result.mime};base64,${Buffer.from(result.audio).toString('base64')}`,
      })
    },
  )

  /**
   * 公司助手头像：只按当前登录人的公司取，避免把任意文件路径带进接口。
   * URL 带 updatedAt 版本号，换图后前端缓存自动失效。
   */
  app.get('/api/company/assistant-avatar', async (req, reply) => {
    // 控制台「公司资料」也用同一个地址做预览；图片请求带不了自定义头，所以控制台只认会话 Cookie。
    const companyId = hasConsoleSession(req)
      ? deps.companyId
      : resolveActor(deps.db, deps.config, req, deps.companyId).person.companyId
    const avatar = readCompanyAssistantAvatar(
      deps.db,
      resolveAssistantDataDir(deps.config.dataDir, deps.config.dbPath),
      companyId,
    )
    if (!avatar) return reply.code(404).send()
    const etag = `"${avatar.updatedAt}"`
    if (req.headers['if-none-match'] === etag) return reply.code(304).send()
    reply
      .header('cache-control', 'private, max-age=31536000, immutable')
      .header('etag', etag)
      .type(avatar.mime)
    return reply.send(avatar.bytes)
  })

  /**
   * 钉钉头像代理：浏览器直连 static-legacy.dingtalk.com 可能被防盗链/网络策略拦掉，
   * 由服务端按当前登录人取一次头像二进制再回给前端，前端只认同源的 /api/me/avatar。
   */
  app.get('/api/me/avatar', async (req, reply) => {
    const { person: basePerson } = resolveActor(deps.db, deps.config, req, deps.companyId)
    let avatar = basePerson.avatar
    if (avatar === null) {
      avatar = await ensureDingTalkUserAvatar(deps.db, deps.config.dbPath, basePerson.companyId, basePerson.id)
    }
    if (!avatar || !isAllowedAvatarUrl(avatar)) return reply.code(404).send()
    try {
      const response = await fetch(avatar, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok) return reply.code(404).send()
      const type = response.headers.get('content-type') || 'image/jpeg'
      if (!type.startsWith('image/')) return reply.code(404).send()
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.byteLength > 5 * 1024 * 1024) return reply.code(404).send()
      reply.header('cache-control', 'private, max-age=86400').header('vary', 'Cookie').type(type)
      return reply.send(bytes)
    } catch (error) {
      req.log.warn({ err: error }, '读取钉钉头像失败')
      return reply.code(404).send()
    }
  })

  /** 开发预览：身份切换列表（单公司模式下只列唯一公司的成员） */
  app.get('/api/dev/personas', async () => {
    if (!deps.config.devAuth) throw new EabError(EC.NOT_FOUND, '未开放')
    const personas = listPersonas(deps.db, deps.companyId).map((person) => ({
      ...person,
      roles: roleCodesOf(deps.db, person.id),
    }))
    return ok({ personas })
  })

  /** 开发预览：视野矩阵（谁看得到哪个知识库），只画"当前身份那家公司" */
  app.get('/api/dev/kb-matrix', async (req) => {
    if (!deps.config.devAuth) throw new EabError(EC.NOT_FOUND, '未开放')

    const { subject } = resolveActor(deps.db, deps.config, req, deps.companyId)
    const companyId = subject.companyId

    const collections = loadKbCollectionAcls(deps.db, companyId)
    const libraryRows = deps.db
      .prepare(
        `SELECT id, name, acl_mode FROM kb_collections
          WHERE company_id = ? AND deleted_at IS NULL AND status = 'active'
          ORDER BY name`,
      )
      .all(companyId) as unknown as Array<{ id: string; name: string; acl_mode: string }>

    const personas = listPersonas(deps.db, companyId).map((person) => {
      const { subject: personSubject } = actorFor(deps.db, person)
      // 和真实接口同一条链：缺 kb:read 功能权限时一个库都不该出现，否则矩阵会骗人
      const canRead = scopeAllows(personSubject.scopes, SC.KB_READ)
      const visible = canRead ? resolveVisibleCollections(personSubject, collections) : new Set<string>()
      return {
        userId: person.id,
        name: person.name,
        deptName: person.deptName,
        roles: roleCodesOf(deps.db, person.id),
        blocked: canRead ? null : 'missing-scope',
        visibleCount: visible.size,
        visibleIds: [...visible],
      }
    })

    return ok({ collections: libraryRows, personas, companyId })
  })
}
