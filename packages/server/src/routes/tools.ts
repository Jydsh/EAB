/**
 * 工具注册表（TOOL-01 ~ TOOL-06）。
 *
 * 注册的工具都有：id、中文名、说明、所需 scope、是否高危（需审批）、参数 JSON Schema。
 * 调用统一走 `POST /api/tools/:id/invoke`，先鉴权、再审批、再执行、再审计。
 * 不在本地执行任意脚本；工具白名单是代码常量，插件想加工具必须走插件清单。
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { EC, EabError, SC, ulid, type Scope } from '@eab/domain'
import { appendAudit } from '@eab/storage'
import { assertScoped, buildScopeFilter, predicateToSql } from '@eab/authz'
import type { Db } from '@eab/storage'
import type { ToolParameterSchema } from '../llm.js'
import { safeJoin, isWithinRoot } from '@eab/workspace'
import { parseTabularText } from '../delimited.js'
import { buildXlsx, buildXlsxFromTabular, type XlsxSheet } from '../xlsx-create.js'
import { buildDocxFromMarkdown, tablesFromMarkdown } from '../docx-create.js'
import type { ServerDeps } from '../deps.js'
import { observeDesktopScreenshot, renderUiSnapshotText, type UiSnapshotPayload } from '../desktop/desktop-observe.js'
import { ok, requireScope } from '../http.js'
import { resolveDesktopDeviceForContext } from '../desktop/desktop-device-resolve.js'
import { resolveActor, type RequestActor } from '../session.js'
import { deriveClientVerifier, hashClientVerifier } from '../password.js'
import { KeyedMutex, KeyedSemaphore, LockAbortedError, LockTimeoutError, SemaphoreQueueFullError, SemaphoreTimeoutError } from '../concurrency.js'
import { acquireCoordinationSlot, coordinationStatus, readCapacityCount } from '../backends/coordination.js'
import { beginToolInflight } from '../tool/tool-inflight.js'
import {
  channelConfirmLevelOf,
  COMPUTER_CONTROL_TOOL_ID,
  createPendingControlApproval,
  ensureToolApproval,
  normalizeTerminalApprovalMode,
  requiresToolApprovalForArgs,
  summarizeToolArgs,
  toolApprovalPolicy,
  toolRisk,
  waitForControlDecision,
  type ControlDecisionResult,
  type TerminalApprovalMode,
  type ToolApprovalMode,
  type ToolApprovalPolicy,
  type ToolApprovalRequest,
  type ToolRisk,
} from '../tool/tool-approval.js'
import {
  beginToolOperation,
  completeToolOperation,
  failToolOperation,
  resolveToolOperationKey,
  type ToolOperationEffect,
} from '../tool/tool-idempotency.js'
import { retrieveExternalKb } from '../kb/kb-external.js'
import { getDocAsset } from '../kb/kb-assets.js'
import { classifyRuntimeError } from '../error-classifier.js'
import { breakerKey, runtimeBreaker } from '../breaker-registry.js'
import { endSpan, startSpan } from '../runtime/runtime-trace.js'
import { CHAT_MODE_LABEL, toolAllowedInMode, toolClassOf, type ChatMode } from '../chat/chat-mode.js'
import { TOOLS, AGENT_CORE_TOOL_IDS, toolFunctionName } from './tools-catalog.js'
export { TOOLS, adminPasswordLockKey, toolFunctionName, resolveToolByFunctionName } from './tools-catalog.js'
import { executePluginTool, pluginToolCatalogFor, pluginToolSpecsFor, pluginToolSpecsForQuery, prefersPersonalPluginTools, resolvePluginToolByCatalogId, invalidatePluginToolSpecsEverywhere, resolvePluginToolForActor } from '../plugin/plugin-tools.js'
import { prewarmPluginToolSandbox } from '../plugin/plugin-sandbox.js'
import { mcpToolSpecsFor, resolveMcpToolForActor } from '../mcp/mcp-registry.js'
import { remoteBotToolSpecsFor, resolveRemoteBotForActor } from '../remote/remote-bots.js'
import { hasUsableA2APeers, delegateA2ATask, cancelA2ADelegation } from '../a2a/a2a-registry.js'
import { refreshPluginHosts } from '../plugin/plugin-host.js'
import { createPluginDevScaffold, installPluginDevBundle, normalizePluginDevId, pluginDevIdFromDir, pluginPreviewLink, PLUGIN_DEV_DIR } from '../plugin/plugin-dev.js'
import { createSkillDevScaffold, installSkillDevBundle, normalizeSkillDevId, skillDevIdFromDir, skillPreviewLink, SKILL_DEV_DIR } from '../skill/skill-dev.js'
import {
  companySkillPolicy,
  ensureSkillInstallApproval,
  loadPersonalSkills,
  previewSkillInstall,
} from '../skills.js'
import { loadPersonalPluginsForUser } from '../plugins.js'
import {
  readToolRoleAccessMap,
  toolAllowedForActor,
  toolAllowedForRoles,
} from '../tool/tool-role-access.js'
import type { ActiveSpace } from '../space.js'
import {
  resolveUserWorkspaceQuota,
  workspaceCapacity,
  workspaceUsedBytes,
} from '../workspace/workspace-quota.js'
import { CAPABILITY_TOOL_GROUPS, DESKTOP_ALWAYS_TOOL_IDS, OFFICE_BASE_TOOL_IDS, isSingleFileOfficeEdit, officeToolIdsForQuery, routeCapabilities } from '../capability/capability-route.js'
import { getWeather } from '../weather.js'
import { webFetch } from '../web/web-fetch.js'
import { searchWeb } from '../web/web-search.js'
import { effectiveWebSearchEnv } from '../web/web-search-config.js'
import { assertWebToolRateLimit, type WebToolId } from '../web/web-rate-limit.js'
import { browserStatus, executeBrowserAction, type BrowserAction } from '../browser/browser-session.js'
import { assertPublicHttpUrl } from '../net-policy.js'
import { browserNetworkSettingsView } from '../browser/browser-network-config.js'
import { issuePreviewTicket } from '../preview-ticket.js'
import { publishAgentArtifact } from '../agent/agent-artifacts.js'
import {
  updateAgentPlanStep,
  writeAgentPlan,
  type AgentPlanPhase,
  type AgentPlanStepInput,
  type AgentPlanStepStatus,
} from '../agent/agent-plan.js'
import { relationalStoreFor } from '../backends/relational-store.js'
import type { AgentTeamStore } from '../agent/agent-team.js'
import {
  MEMORY_TYPE_LABELS,
  embedMemoryRow,
  findMemoryDuplicateOrConflict,
  findStructuredFactConflict,
  memoryLooksSensitive,
  memoryStatus,
  normalizeFactKey,
  normalizeMemoryType,
  type MemoryType,
} from '../memory/memory-os.js'
import { memoryAutoConfirmEnabled, personalMemoryAutoActivates, structuredFactFromContent } from '../memory/memory-extractor.js'
import { DINGTALK_OUTBOUND_FILE_LIMIT_BYTES, sendDingTalkFileToUser } from '../dingtalk/dingtalk-outbound.js'
import { sendDingTalkFileToConversation, uploadFileToUserDrive } from '../dingtalk/dingtalk-drive.js'
import {
  createRobotUserFileSend,
  markRobotUserFileSendFailed,
  markRobotUserFileSendSent,
} from '../dingtalk/dingtalk-file-echo.js'
import {
  applyWorkspaceTextEdits,
  buildWorkspaceEditDiff,
  createWorkspaceFileSnapshot,
  createUserWorkspaceFolder,
  deleteUserWorkspaceFile,
  deleteUserWorkspaceFolder,
  exportWorkspaceFileToPdf,
  getWorkspaceGuiFallback,
  isTextEditableFile,
  listWorkspaceFileVersions,
  prepareWorkspaceGuiFallback,
  publishWorkspaceFilesChanged,
  readUserWorkspaceFile,
  renameUserWorkspaceFile,
  renameUserWorkspaceFolder,
  reportWorkspaceGuiFallback,
  restoreWorkspaceFileVersion,
  saveUserWorkspaceFile,
  editUserWorkspaceFile,
  userScopeDir,
  workspaceFolderSummaries,
  type WorkspaceTextEdit,
} from './workspace.js'
import { generateImageToWorkspace, analyzeVideoToWorkspace } from './content.js'
import { countTextLines, readTextFileRange, searchWorkspaceText, type TextRangeResult, type TextSearchResult } from '../workspace/workspace-text.js'
import { saveTextBatch } from '../batch-results.js'
import { analyzeWorkspaceFile } from '../workspace/workspace-analyze.js'
import {
  type LocalProject,
} from '../local-project.js'
import { getWorkTask } from '../work/work-tasks.js'
import {
  getWorkTaskChangeByOp,
  listWorkTaskChanges,
  markWorkTaskChange,
} from '../work/work-task-changes.js'
import {
  applyMachineBatch,
  archiveMachinePathEntry,
  contentDigest,
  deleteProjectEntry,
  editProjectText,
  listMachineDirEntries,
  listProjectEntries,
  moveProjectEntry,
  planMachineBatch,
  readMachineBinary,
  readMachineTextFile,
  readProjectBinary,
  readProjectText,
  searchProjectText,
  statMachineEntry,
  statProjectEntry,
  trashMachineEntry,
  undoDesktopChange,
  unpackMachineArchive,
  writeMachineBinary,
  writeProjectBinary,
  writeProjectText,
} from '../project/project-files.js'
import {
  assertProjectExecEnabled,
  killProjectJob,
  listProjectJobs,
  parseProjectCommandAllowlist,
  projectSandboxCapability,
  readProjectJob,
  resolveProjectExecMode,
  runProjectCommand,
  startProjectJob,
} from '../project/project-runner.js'
import { createSchedule, listSchedules, removeSchedule } from '../schedule.js'
import {
  addDocxComment,
  addXlsxCellComment,
  appendXlsxSheet,
  applyDocxRevisions,
  deleteDocxComment,
  deleteDocxTable,
  deleteXlsxCellComment,
  deleteXlsxSheet,
  findInOutline,
  findInPptx,
  findInXlsx,
  formatDocxText,
  formatXlsxCell,
  formatXlsxDimension,
  insertDocxTable,
  insertDocxText,
  insertXlsxColumn,
  insertXlsxRow,
  mergeDocxTableCells,
  readDocxComments,
  readDocxOutline,
  readDocxRange,
  readDocxRevisions,
  readDocxTrackChanges,
  readPptxOutline,
  readXlsxComments,
  readXlsxOutline,
  replyDocxComment,
  replaceDocxText,
  rewriteDocxElementText,
  replacePptxText,
  replaceXlsxCellText,
  resolveDocxComment,
  setDocxTrackChanges,
  splitDocxTableMergedCells,
} from '../office/office-content.js'
import { checkOfficeDocument, isOfficeCheckExt } from '../office/office-check.js'
import { describeOfficeTemplates, officeTemplatesDir, renderOfficeTemplate } from '../office/office-template.js'

export interface ToolDef {
  id: string
  name: string
  description: string
  scope: Scope
  dangerous: boolean
  input: Record<string, Omit<ToolParameterSchema, 'required'> & { required?: boolean }>
  /** 并发属性：read 只读；write 按资源键互斥；exclusive 全局/公司级互斥。默认 read */
  concurrency?: 'read' | 'write' | 'exclusive'
  /**
   * 风险分级。不填时按 id / dangerous / concurrency 推导：
   * project.exec 等为 exec，删除/发消息/改密码为 irreversible，普通写入为 write。
   */
  risk?: ToolRisk
  /** 显式覆盖审批策略；高危工具默认 always，普通工具 never。 */
  approval?: ToolApprovalPolicy
  /** 互斥资源键；返回 null 表示该次调用不需要加锁 */
  lockKey?: (
    deps: ServerDeps,
    actor: RequestActor,
    args: Record<string, unknown>,
    space: ActiveSpace,
  ) => string | null
  /** 是否对外部副作用做幂等去重；只对发送、删除、改名、建任务这类不可重复动作开启。 */
  idempotent?: boolean
}

export interface ToolExecutionContext {
  /** 当前对话的会话 id；定时任务创建时用它绑定结果回到哪个会话 */
  sessionId?: string
  /** 当前入口：web / dingtalk 等，决定定时任务默认回推通道 */
  channel?: 'web' | 'dingtalk'
  /** 用户停止生成时用它中断等待中的资源锁 */
  signal?: AbortSignal
  /** 一次用户消息内的 Agent 回合 id；同一回合重复调用按参数去重 */
  turnId?: string
  /** 当前 Agent run 的 trace id；A2A 远端任务沿用它回写映射 */
  traceId?: string
  /** 运行时 span 归属的根 trace id；子 Agent 的 runId 不同于根 traceId */
  runtimeTraceId?: string
  /** 当前 Agent 回合的父 span id；工具 span 挂到 turn/agent span 下 */
  traceParentId?: string
  /** 调用方显式提供的幂等键，优先于 turnId */
  idempotencyKey?: string
  /**
   * 右侧预览/编辑中的文件。模型漏传 fileId、path 时用它兜底，
   * 避免「明明开着文件还要反问是哪个文件」。
   */
  activeFile?: { id: string; relPath?: string }
  /**
   * 发起本轮对话的桌面客户端设备 id。
   * 只有桌面页面会带 x-eab-desktop-device；浏览器工具据此把动作路由到右侧原生标签页。
   */
  desktopDeviceId?: string
  /**
   * 是否允许在没带设备 id 时自动挑第一台在线设备。
   * 网页端缺省 true（保持现状）；IM 渠道回合显式传 false，避免消息悄悄跑到员工电脑上。
   */
  desktopAutoPick?: boolean
  /** 渠道回合的短时执行票据；没有有效票就不能把工具路由到桌面。 */
  desktopTicketId?: string
  /** 本轮是否来自 EAB 桌面端；只有桌面端才下发本机终端工具。 */
  desktopOrigin?: boolean
  /** 当前子 Agent 的任务行；只有子 Agent 轮次才有，用于产物登记 */
  agentTaskId?: string
  /** 当前主 Agent 正在执行的 WorkTask；计划写入和产物登记都挂到它上面。 */
  workTaskId?: string
  /** 当前会话的团队存储；产物登记和 trace 归属都从这里取 */
  agentTeam?: AgentTeamStore
  /**
   * 工具审批模式：
   * wait=网页聊天，生成待办后推送卡片并等待；defer=返回待办 id；
   * bypass=已由入口完成权限校验的内部路径。默认 defer（测试环境为 bypass）。
   */
  approval?: ToolApprovalMode
  /** 直接工具 API 在管理员审批后带回的审批 id。 */
  approvalId?: string
  /** 当前对话保存的终端审批方式；缺省时从 chat_sessions 读取，旧会话默认 smart。 */
  terminalApprovalMode?: TerminalApprovalMode
  /** 当前 assistant 消息 id；审批卡片用它定位聊天气泡。 */
  messageId?: string
  /** 审批待办产生时回调，聊天入口用它发布 SSE。 */
  onApprovalPending?: (request: ToolApprovalRequest) => void
  /**
   * 会话模式：执行 / 计划 / 问答。
   * 目录按模式裁剪之外，这里再拦一次的兜底：模型硬调也执行不了写类与执行类工具。
   */
  chatMode?: ChatMode
}

/**
 * 工具参数声明保留 JSON Schema 结构：除了普通字符串参数，也允许澄清选项这类数组参数。
 * 这里只描述发给模型的 schema，实际参数仍由各工具自行校验。
 */
export type ChatToolParameterSchema = ToolParameterSchema

export interface ChatToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, ChatToolParameterSchema>
      required: string[]
      additionalProperties: false
    }
  }
}

type Actor = ReturnType<typeof resolveActor>

/** 文件名纠错只做空白差异匹配；不做模糊相似度，避免把模型带到另一个文件。 */
function nearestWorkspacePath(deps: ServerDeps, actor: RequestActor, rawPath: string): string | null {
  const normalized = rawPath.replace(/[\s\u3000]+/g, '').replace(/\\/g, '/').toLowerCase()
  if (!normalized) return null
  const rows = deps.db
    .prepare(
      'SELECT name, rel_path FROM workspace_files WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL',
    )
    .all(actor.subject.companyId, actor.subject.userId) as unknown as Array<{ name: string; rel_path: string }>
  const matches = rows.filter((row) => {
    const rel = String(row.rel_path || '').replace(/\\/g, '/')
    const name = String(row.name || '')
    return rel.replace(/[\s\u3000]+/g, '').toLowerCase() === normalized
      || name.replace(/[\s\u3000]+/g, '').toLowerCase() === normalized
  })
  return matches.length === 1 ? matches[0].rel_path : null
}

/**
 * 文件不存在时给候选清单。
 *
 * 只给“最接近的那一个”不够：实测模型拿到 `README.md` 不存在时会连着猜
 * `docs/README.md`、`README.txt`，每次都是一次失败回合。这里把同目录的文件
 * （以及全库里文件名包含关键词的文件）列出来，模型看一眼就能改用真实路径。
 */
function workspacePathCandidates(
  deps: ServerDeps,
  actor: RequestActor,
  rawPath: string,
  limit = 8,
): { sameDir: string[]; keyword: string[] } {
  const rel = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
  const base = rel.split('/').pop() ?? ''
  const stem = base.replace(/\.[^.]+$/, '')
  const rows = deps.db
    .prepare(
      'SELECT name, rel_path FROM workspace_files WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL',
    )
    .all(actor.subject.companyId, actor.subject.userId) as unknown as Array<{ name: string; rel_path: string }>
  const paths = rows.map((row) => String(row.rel_path || '').replace(/\\/g, '/')).filter(Boolean)
  const sameDir = paths
    .filter((item) => (dir ? item.startsWith(`${dir}/`) : !item.includes('/')))
    .filter((item) => item.split('/').pop() !== base)
    .slice(0, limit)
  const keyword = stem.length >= 2
    ? paths
        .filter((item) => item !== rel && !sameDir.includes(item) && item.toLowerCase().includes(stem.toLowerCase()))
        .slice(0, limit)
    : []
  return { sameDir, keyword }
}

/** 文件不存在时的统一报错：先给最接近的一个，再给同目录/同关键词的候选清单。 */
function workspaceMissingError(deps: ServerDeps, actor: RequestActor, path: string): EabError {
  const suggestion = nearestWorkspacePath(deps, actor, path)
  const candidates = workspacePathCandidates(deps, actor, path)
  const lines: string[] = [`云空间文件不存在: ${path}`]
  if (suggestion) lines.push(`最接近的是 ${suggestion}，请直接使用这个 path`)
  if (candidates.sameDir.length > 0) lines.push(`同目录现有文件：${candidates.sameDir.join('、')}`)
  if (candidates.keyword.length > 0) lines.push(`文件名含关键词的其它文件：${candidates.keyword.join('、')}`)
  if (!suggestion && candidates.sameDir.length === 0 && candidates.keyword.length === 0) {
    lines.push('这个云端空间里没有相似文件；不要继续猜路径，先用 workspace.search 按文件名或正文找，或告诉用户文件尚未上传')
  }
  return new EabError(EC.NOT_FOUND, lines.join('；'), { hint: '用上面列出的真实 path 重新读取，不要重复读一个不存在的路径' })
}

/**
 * 工具级资源锁。只在当前 EAB 进程内有效，用于挡住“同一文件/同一任务被两个 Agent
 * 同时读改写”。跨进程部署需要换成数据库/Redis 锁（见 P0-4）。
 */
export const toolResourceLocks = new KeyedMutex()

/** 工具级并发名额；不同工具互不占名额，同一工具超过上限时排队。 */
export const toolSemaphore = new KeyedSemaphore()

interface ToolMetric {
  runs: number
  failures: number
  totalDurationMs: number
  maxDurationMs: number
  lockWaitMs: number
}

const toolMetrics = new Map<string, ToolMetric>()

/** 记录一次工具执行的耗时和锁等待，供 /metrics 与控制台并发面板读取。 */
export function recordToolRun(toolId: string, durationMs: number, status: 'ok' | 'failed' | 'replay', lockWaitMs: number): void {
  const item = toolMetrics.get(toolId) ?? { runs: 0, failures: 0, totalDurationMs: 0, maxDurationMs: 0, lockWaitMs: 0 }
  item.runs += 1
  if (status === 'failed') item.failures += 1
  item.totalDurationMs += Math.max(0, durationMs)
  item.maxDurationMs = Math.max(item.maxDurationMs, durationMs)
  item.lockWaitMs += Math.max(0, lockWaitMs)
  toolMetrics.set(toolId, item)
}

/**
 * 共享模式下把工具并发数从 Redis 读回来。
 *
 * 升级前控制台看到的是「本实例」的并发；多个实例各持一份，数字对不上实际负载。
 * 共享名额在 Redis 里是全局计数，这里按当前注册的工具逐个读回，让面板显示全局值。
 * 未接 Redis 时返回 null，调用方继续使用本实例统计。
 */
export async function sharedToolCapacityStats(): Promise<{
  total: number
  keys: Array<{ key: string; active: number; queued: number }>
} | null> {
  if (!coordinationStatus().shared) return null
  const keys = TOOLS.map((tool) => `tool:${tool.id}`)
  const counts = await Promise.all(keys.map((key) => readCapacityCount(key)))
  if (counts.every((count) => count === null)) return null
  const entries = keys
    .map((key, index) => ({ key, active: counts[index] ?? 0, queued: 0 }))
    .filter((item) => item.active > 0)
  return {
    total: entries.reduce((sum, item) => sum + item.active, 0),
    keys: entries,
  }
}

export function toolConcurrencyStats(): {
  active: number
  queued: number
  keys: ReadonlyArray<{ key: string; active: number; queued: number }>
  runs: number
  failures: number
  avgDurationMs: number
  maxDurationMs: number
  lockWaitMs: number
  byTool: ReadonlyArray<{ toolId: string; runs: number; failures: number; avgDurationMs: number; maxDurationMs: number; lockWaitMs: number }>
} {
  const semaphore = toolSemaphore.stats()
  const byTool = [...toolMetrics.entries()]
    .map(([toolId, item]) => ({
      toolId,
      runs: item.runs,
      failures: item.failures,
      avgDurationMs: item.runs ? Math.round(item.totalDurationMs / item.runs) : 0,
      maxDurationMs: item.maxDurationMs,
      lockWaitMs: item.lockWaitMs,
    }))
    .sort((a, b) => b.runs - a.runs)
  const runs = byTool.reduce((sum, item) => sum + item.runs, 0)
  const failures = byTool.reduce((sum, item) => sum + item.failures, 0)
  const totalDurationMs = [...toolMetrics.values()].reduce((sum, item) => sum + item.totalDurationMs, 0)
  return {
    ...semaphore,
    runs,
    failures,
    avgDurationMs: runs ? Math.round(totalDurationMs / runs) : 0,
    maxDurationMs: [...toolMetrics.values()].reduce((max, item) => Math.max(max, item.maxDurationMs), 0),
    lockWaitMs: [...toolMetrics.values()].reduce((sum, item) => sum + item.lockWaitMs, 0),
    byTool,
  }
}

function toolConcurrencyLimit(tool: ToolDef, deps: ServerDeps): number {
  const max = Math.max(1, deps.config.toolMaxConcurrent ?? 8)
  if (tool.concurrency === 'exclusive') return 1
  // 写工具通常还要拿资源锁，名额比读工具少，避免大量写一起排队抢锁。
  if (tool.concurrency === 'write') return Math.max(1, Math.min(4, max))
  return max
}

const DINGTALK_IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
}

function dingTalkImageMimeOf(name: string, mime?: string | null): string | null {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  const byExt = ext ? DINGTALK_IMAGE_MIME_BY_EXT[ext] : undefined
  if (!byExt) return null
  return mime && /^image\//i.test(mime) ? mime : byExt
}

interface WorkspaceImageFile {
  readonly name: string
  readonly relPath: string
  readonly size: number
  readonly mime: string
  readonly buffer: Buffer
}

/** 知识库图片在对话里是相对地址；钉钉客户端没有 EAB 的登录态和域名，不能直接加载。 */
function kbAssetRefOf(raw: string): { docId: string; assetId: string } | null {
  let pathname = raw
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) pathname = new URL(raw).pathname
  } catch {
    return null
  }
  const clean = pathname.split('?')[0]?.split('#')[0] ?? ''
  const match =
    clean.match(/^\/api\/kb\/assets\/([^/]+)\/([^/]+)\/?$/) ??
    clean.match(/^\/api\/console\/kb\/docs\/([^/]+)\/assets\/([^/]+)\/?$/)
  if (!match) return null
  return { docId: decodeURIComponent(match[1]!), assetId: decodeURIComponent(match[2]!) }
}

/**
 * 发送图片时允许读取个人云空间里已落盘、但还没登记进 workspace_files 的文件。
 * `project.exec`、图片导出等工具会直接把 PNG/JPG 写在用户工作区，模型拿到的是
 * 相对路径；如果只查元数据表，这些图片会被误判成“云空间里没有”。
 * 只读、只允许图片、限制在用户自己的云空间根目录内，符号链接也做了真实路径校验。
 */
function readWorkspaceImageFileByPath(
  deps: ServerDeps,
  actor: RequestActor,
  rawPath: string,
): WorkspaceImageFile {
  const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
  if (!existsSync(root)) {
    throw new EabError(EC.NOT_FOUND, `云空间里没有找到文件: ${rawPath}`)
  }
  const rootReal = realpathSync(root)
  const normalized = rawPath.replace(/\\/g, '/')
  let candidate: string
  if (isAbsolute(rawPath)) {
    const rel = relative(rootReal, rawPath)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new EabError(EC.FORBIDDEN, '图片必须位于当前员工的个人云空间内')
    }
    candidate = safeJoin(rootReal, rel)
  } else {
    candidate = safeJoin(rootReal, normalized)
  }
  if (!existsSync(candidate)) {
    throw new EabError(EC.NOT_FOUND, `云空间里没有找到文件: ${rawPath}`)
  }
  const real = realpathSync(candidate)
  if (!isWithinRoot(rootReal, real)) {
    throw new EabError(EC.FORBIDDEN, '图片必须位于当前员工的个人云空间内')
  }
  const stat = statSync(real)
  if (!stat.isFile()) throw new EabError(EC.VALIDATION, `不是文件: ${rawPath}`)
  const mime = dingTalkImageMimeOf(real)
  if (!mime) {
    throw new EabError(EC.VALIDATION, '只有图片可以作为图片消息发送', {
      details: { path: rawPath },
      hint: '支持 png、jpg、jpeg、gif、bmp、webp；其它文件请用文件发送能力。',
    })
  }
  if (stat.size > DINGTALK_OUTBOUND_FILE_LIMIT_BYTES) {
    throw new EabError(EC.VALIDATION, '图片超过钉钉发送上限（20 MB），没有发出去', {
      details: { size: stat.size, limit: DINGTALK_OUTBOUND_FILE_LIMIT_BYTES },
      hint: '请压缩图片后再发送。',
    })
  }
  return {
    name: basename(real),
    relPath: relative(rootReal, real).replace(/\\/g, '/'),
    size: stat.size,
    mime,
    buffer: readFileSync(real),
  }
}

/**
 * 全文分析不是把整份文件塞进模型上下文，而是服务端分块读取后逐段分析再汇总。
 * 单次上限 2,000,000 字符，按 40,000 字符分块约 50 段，避免一次分析无限调用模型；
 * 小文件直接全文返回，让模型自己做精确核对。
 */
const WORKSPACE_ANALYZE_MAX_CHARS = 2_000_000
const WORKSPACE_ANALYZE_DIRECT_CHARS = 50_000

/**
 * 内置工具静态快照：不随身份变化的字段（描述、参数、风险、审批策略、scope）模块级算一次；
 * `available` 仍按当前 actor 的 scope 与角色现算，不进快照。
 */
const BUILTIN_TOOL_STATIC = TOOLS.map((tool) => ({
  id: tool.id,
  name: tool.name,
  description: tool.description,
  scope: tool.scope,
  dangerous: tool.dangerous,
  risk: toolRisk(tool),
  approval: toolApprovalPolicy(tool),
  input: tool.input,
  source: 'builtin' as const,
}))

function requireEnabled(actor: ReturnType<typeof resolveActor>): void {
  if (actor.subject.status !== 'active') throw new EabError(EC.FORBIDDEN, '账号已被停用')
}

function audit(deps: ServerDeps, req: FastifyRequest, action: string, detail: Record<string, unknown>): void {
  const actor = resolveActor(deps.db, deps.config, req)
  appendAudit(deps.db, {
    companyId: actor.subject.companyId,
    actorUserId: actor.subject.userId,
    action,
    resourceType: 'tool',
    resourceId: String(detail.toolId ?? ''),
    resourceScope: null,
    result: 'success',
    detail,
    traceId: String(req.id),
    ip: req.ip,
    channel: 'web',
  })
}

/**
 * 联网工具审计：只记调用动作、目标 URL/搜索词、结果规模，不记网页正文和密钥。
 * 审计写入失败不能覆盖工具本身的成功或失败结果。
 */
function auditWebTool(
  deps: ServerDeps,
  actor: Actor,
  toolId: WebToolId,
  detail: Record<string, unknown>,
  result: 'success' | 'failure',
  startedAt: number,
  context: ToolExecutionContext,
  error?: unknown,
): void {
  try {
    appendAudit(deps.db, {
      companyId: actor.subject.companyId,
      actorUserId: actor.subject.userId,
      action: `net.${toolId}`,
      resourceType: 'network',
      resourceId: toolId,
      resourceScope: null,
      result,
      detail: {
        ...detail,
        toolId,
        durationMs: Date.now() - startedAt,
        ...(error ? { error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300) } : {}),
        sessionId: context.sessionId ?? null,
        channel: context.channel ?? null,
      },
      traceId: context.turnId ?? null,
      ip: null,
      channel: context.channel === 'dingtalk' ? 'dingtalk' : 'web',
    })
  } catch {
    // 审计存储故障不阻断工具返回
  }
}

/** 只允许数字、括号、四则运算；用递归下降，不用 eval */
function evaluate(expression: string): number {
  const tokens = expression.replace(/\s+/g, '')
  if (!/^[0-9+\-*/().%]+$/.test(tokens)) throw new EabError(EC.VALIDATION, '表达式只允许数字与 + - * / ( ) %')
  let index = 0
  function number(): number {
    const start = index
    while (index < tokens.length && /[0-9.]/.test(tokens[index])) index++
    if (start === index) throw new EabError(EC.VALIDATION, '表达式格式错误')
    return Number(tokens.slice(start, index))
  }
  function factor(): number {
    if (tokens[index] === '+') {
      index++
      return factor()
    }
    if (tokens[index] === '-') {
      index++
      return -factor()
    }
    if (tokens[index] === '(') {
      index++
      const value = addsub()
      if (tokens[index] !== ')') throw new EabError(EC.VALIDATION, '括号不匹配')
      index++
      return value
    }
    return number()
  }
  function muldiv(): number {
    let value = factor()
    while (tokens[index] === '*' || tokens[index] === '/' || tokens[index] === '%') {
      const op = tokens[index++]
      const right = factor()
      if ((op === '/' || op === '%') && right === 0) throw new EabError(EC.VALIDATION, '不能除以 0')
      value = op === '*' ? value * right : op === '/' ? value / right : value % right
    }
    return value
  }
  function addsub(): number {
    let value = muldiv()
    while (tokens[index] === '+' || tokens[index] === '-') {
      const op = tokens[index++]
      const right = muldiv()
      value = op === '+' ? value + right : value - right
    }
    return value
  }
  const result = addsub()
  if (index !== tokens.length) throw new EabError(EC.VALIDATION, '表达式有未解析的字符')
  if (!Number.isFinite(result)) throw new EabError(EC.VALIDATION, '结果超出范围')
  return result
}

/**
 * 汇总一组数值：模型常把时长/金额口头心算，漏行或算错。
 * 这里统一解析数字与“10.3小时”“10:18”这类时长写法，按小时求和并给出条数。
 */
function summaryValueAt(item: unknown, index: number, depth = 0): unknown {
  if (item && typeof item === 'object') {
    if (Array.isArray(item) || depth >= 2) {
      throw new EabError(
        EC.VALIDATION,
        `values[${index}] 必须是数字或时长字符串，不能是数组/嵌套对象。请传纯数值，例如 [65.15, 55.2, 57.43]`,
      )
    }
    const record = item as Record<string, unknown>
    // 兼容模型把“周标签 + 数值”包成 {label, value}；只取 value，标签不参与计算。
    if ('value' in record) return summaryValueAt(record.value, index, depth + 1)
    throw new EabError(
      EC.VALIDATION,
      `values[${index}] 不是有效数字：收到对象但不含 value。values 只收纯数字或 {value: 数字}；标签请留在图表数据里`,
    )
  }
  return item
}

function summarizeValues(raw: unknown[]): { count: number; sum: number; avg: number; min: number; max: number; unit: 'hours' | 'number' } {
  if (!raw.length) throw new EabError(EC.VALIDATION, 'values 不能为空')
  if (raw.length > 500) throw new EabError(EC.VALIDATION, 'values 最多 500 项')
  let unit: 'hours' | 'number' = 'number'
  const nums = raw.map((item, index) => {
    const valueItem = summaryValueAt(item, index)
    if (typeof valueItem === 'number') {
      if (!Number.isFinite(valueItem)) throw new EabError(EC.VALIDATION, `values[${index}] 不是有效数字`)
      return valueItem
    }
    const text = String(valueItem ?? '').trim()
    if (!text) throw new EabError(EC.VALIDATION, `values[${index}] 为空`)
    const clock = text.match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/)
    if (clock) {
      const minutes = Number(clock[2]) + (clock[3] ? Number(clock[3]) / 60 : 0)
      if (minutes >= 60) throw new EabError(EC.VALIDATION, `values[${index}] 的分钟数不能超过 59`)
      unit = 'hours'
      return Number(clock[1]) + minutes / 60
    }
    const hoursSuffix = /(小时|个小时|hours?|hrs?|h)$/i.test(text)
    const numeric = text.replace(/(小时|个小时|hours?|hrs?|h)$/i, '').trim()
    const value = Number(numeric)
    if (!Number.isFinite(value)) throw new EabError(EC.VALIDATION, `values[${index}] 不是有效数字：${text}`)
    if (hoursSuffix) unit = 'hours'
    return value
  })
  const sum = nums.reduce((total, value) => total + value, 0)
  const round = (value: number) => Math.round(value * 100) / 100
  return {
    count: nums.length,
    sum: round(sum),
    avg: round(sum / nums.length),
    min: round(Math.min(...nums)),
    max: round(Math.max(...nums)),
    unit,
  }
}

/** 组织通讯录工具：只读，不返回手机号；按 subject 的 dataScope 裁剪可见成员。 */
function visibleUserIds(db: Db, actor: Actor): string[] | null {
  if (!actor.subject.scopes.has(SC.ORG_MEMBER_READ)) return null
  const filter = buildScopeFilter(actor.subject, SC.ORG_MEMBER_READ, 'user')
  assertScoped(filter, actor.subject)
  const compiled = predicateToSql(filter.predicate, {
    allowedFields: ['company_id', 'dept_path', 'id'],
  })
  const rows = db
    .prepare(`SELECT id FROM users WHERE ${compiled.sql}`)
    .all(...(compiled.params as string[])) as unknown as Array<{ id: string }>
  return rows.map((row) => row.id)
}

function leaderOfDept(db: Db, companyId: string, deptId: string): { deptName: string; name: string; title: string | null; level: 'own' | 'ancestor' } | null {
  const dept = db
    .prepare('SELECT id, name, path FROM departments WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
    .get(deptId, companyId) as { id: string; name: string; path: string } | undefined
  if (!dept) return null
  const segments = dept.path.split('/').filter(Boolean)
  // 自身 → 逐级上级部门；取第一个配了负责人的部门
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const candidate = db
      .prepare(
        `SELECT d.name AS dept_name, u.name, u.title
           FROM departments d JOIN users u ON u.id = d.manager_user_id
          WHERE d.id = ? AND d.company_id = ? AND d.deleted_at IS NULL
            AND u.deleted_at IS NULL AND u.status = 'active'`,
      )
      .get(segments[index], companyId) as { dept_name: string; name: string; title: string | null } | undefined
    if (candidate) {
      return {
        deptName: candidate.dept_name,
        name: candidate.name,
        title: candidate.title,
        level: index === segments.length - 1 ? 'own' : 'ancestor',
      }
    }
  }
  return null
}

function companyDisplayName(db: Db, companyId: string): string {
  const row = db.prepare('SELECT name FROM companies WHERE id = ?').get(companyId) as
    | { name?: string }
    | undefined
  return row?.name?.trim() || '公司'
}

function orgDirectory(db: Db, actor: Actor, args: Record<string, unknown>): unknown {
  const intent = String(args.intent ?? '').trim()
  if (intent === 'me' || intent === 'leader') {
    const leader = leaderOfDept(db, actor.subject.companyId, actor.person.deptId)
    return {
      intent,
      me: {
        name: actor.person.name,
        title: actor.person.title,
        deptName: actor.person.deptName,
      },
      leader,
      note:
        leader === null
          ? '这个部门在组织数据里没有登记负责人，无法确认组长；可以请管理员在「组织与权限」里配置部门负责人。'
          : leader.level === 'ancestor'
            ? `你所在部门没有单独登记负责人，已取上级部门「${leader.deptName}」的负责人。`
            : '',
    }
  }

  if (intent === 'departments') {
    const companyName = companyDisplayName(db, actor.subject.companyId)
    const rows = db
      .prepare(
        `SELECT d.name, d.parent_id, d.depth, d.path, m.name AS leader_name,
                (SELECT COUNT(*) FROM users u
                  WHERE u.dept_id = d.id AND u.company_id = d.company_id
                    AND u.deleted_at IS NULL AND u.status = 'active') AS member_count
           FROM departments d LEFT JOIN users m ON m.id = d.manager_user_id
          WHERE d.company_id = ? AND d.deleted_at IS NULL
          ORDER BY d.path LIMIT 100`,
      )
      .all(actor.subject.companyId) as unknown as Array<{
      name: string
      parent_id: string | null
      depth: number
      path: string
      leader_name: string | null
      member_count: number
    }>
    return {
      intent,
      company: companyName,
      totalDepartments: rows.length,
      departments: rows.map((row) => ({
        // 根部门是公司容器；公司改名后，通讯录工具展示的顶层名称也必须跟着改。
        name: row.parent_id === null ? companyName : row.name,
        depth: row.depth,
        leader: row.leader_name,
        memberCount: Number(row.member_count),
      })),
    }
  }

  if (intent === 'members' || intent === 'search') {
    const query = String(args.query ?? '').trim()
    const visible = visibleUserIds(db, actor)
    if (visible === null) {
      return {
        intent,
        denied: true,
        reason: '当前角色没有查看成员名单的权限（org:member:read），只能查看自己的部门、组长和部门列表。',
      }
    }
    const placeholders = visible.length > 0 ? visible.map(() => '?').join(',') : 'NULL'
    if (intent === 'members') {
      if (!query) throw new EabError(EC.VALIDATION, '查部门成员时 query 填部门名')
      const dept = db
        .prepare(
          `SELECT id, name FROM departments
            WHERE company_id = ? AND deleted_at IS NULL AND name LIKE ? LIMIT 1`,
        )
        .get(actor.subject.companyId, `%${query}%`) as { id: string; name: string } | undefined
      if (!dept) return { intent, query, found: false, message: `没有找到名称包含「${query}」的部门。` }
      const people = db
        .prepare(
          `SELECT u.name, u.title, d.name AS dept_name, m.name AS leader_name
             FROM users u JOIN departments d ON d.id = u.dept_id
             LEFT JOIN users m ON m.id = d.manager_user_id
            WHERE u.company_id = ? AND u.dept_id = ? AND u.deleted_at IS NULL AND u.status = 'active'
              AND u.id IN (${placeholders})
            ORDER BY u.name LIMIT 50`,
        )
        .all(actor.subject.companyId, dept.id, ...visible) as unknown as Array<{
        name: string
        title: string | null
        dept_name: string
        leader_name: string | null
      }>
      return {
        intent,
        department: dept.name,
        visible: people.length,
        people: people.map((row) => ({
          name: row.name,
          title: row.title,
          deptName: row.dept_name,
          leader: row.leader_name,
        })),
      }
    }
    if (!query) throw new EabError(EC.VALIDATION, '查人时 query 不能为空')
    const people = db
      .prepare(
        `SELECT u.name, u.title, u.employee_no, d.name AS dept_name, m.name AS leader_name
           FROM users u JOIN departments d ON d.id = u.dept_id
           LEFT JOIN users m ON m.id = d.manager_user_id
          WHERE u.company_id = ? AND u.deleted_at IS NULL AND u.status = 'active'
            AND u.id IN (${placeholders})
            AND (u.name LIKE ? OR u.employee_no LIKE ? OR u.title LIKE ?)
          ORDER BY u.name LIMIT 20`,
      )
      .all(actor.subject.companyId, ...visible, `%${query}%`, `%${query}%`, `%${query}%`) as unknown as Array<{
      name: string
      title: string | null
      employee_no: string | null
      dept_name: string
      leader_name: string | null
    }>
    return {
      intent,
      query,
      people: people.map((row) => ({
        name: row.name,
        title: row.title,
        employeeNo: row.employee_no,
        deptName: row.dept_name,
        leader: row.leader_name,
      })),
    }
  }

  throw new EabError(EC.VALIDATION, `不支持的 intent: ${intent}`, {
    hint: '可用 leader / me / departments / members / search',
  })
}

function orgSearch(db: Db, companyId: string, query: string) {
  return db
    .prepare(
      `SELECT u.name, u.title, u.employee_no, d.name AS dept_name
         FROM users u JOIN departments d ON d.id = u.dept_id
        WHERE u.company_id = ? AND u.deleted_at IS NULL AND u.status = 'active'
          AND (u.name LIKE ? OR u.employee_no LIKE ? OR u.title LIKE ?)
        ORDER BY u.name LIMIT 20`,
    )
    .all(companyId, `%${query}%`, `%${query}%`, `%${query}%`)
}

/** OpenAI function 名只允许字母数字下划线；工具 id 里的点换成下划线。 */

export interface ToolSearchHit {
  toolId: string
  functionName: string
  name: string
  description: string
  source: 'builtin' | 'plugin' | 'mcp' | 'bot'
  serverName?: string
  parameters: Array<{ name: string; type: string; description: string; required: boolean }>
  score: number
}

export interface ToolSearchResult {
  query: string
  total: number
  tools: ToolSearchHit[]
  hint: string
}

/** 把中文查询拆成短词，避免用户说“把文件发到钉钉”时整句匹配不到。 */
function toolSearchTerms(query: string): string[] {
  const lower = query.toLowerCase().trim()
  const terms = new Set<string>()
  if (lower) terms.add(lower)
  for (const token of lower.split(/[^a-z0-9_\u4e00-\u9fff]+/i)) {
    if (token) terms.add(token)
  }
  const han = lower.replace(/[^\u4e00-\u9fff]+/g, '')
  for (let i = 0; i < han.length - 1; i += 1) {
    const bigram = han.slice(i, i + 2)
    if (bigram.length === 2) terms.add(bigram)
  }
  const stopwords = new Set(['的', '了', '吗', '呢', '把', '给', '我', '你', '他', '她', '它', '请', '帮', '一个', '一下', '怎么', '如何', '什么', '哪些'])
  return [...terms].filter((term) => term.length >= 2 && !stopwords.has(term))
}

/** 工具描述之外的可检索同义词：中文口语、英文和常见叫法。 */
const TOOL_SEARCH_ALIASES: Record<string, string> = {
  'time.now': '时间 现在 几点 日期 今天 星期 time date now clock',
  'weather.now': '天气 气温 温度 多少度 几度 下雨 降雨 降水 下雪 降雪 预报 冷不冷 热不热 湿度 风力 weather forecast temperature rain snow',
  'web.search': '上网 联网 搜索 搜一下 查一下 查资料 最新 新闻 公告 网页 网站 链接 互联网 search web internet google baidu bing',
  'web.fetch': '读取网页 打开链接 总结链接 网页正文 网址 网页内容 公告原文 文章 链接 fetch url webpage article link read',
  browser: '浏览器 内置浏览器 打开网页 网页截图 点开 点击 页面快照 渲染 动态网页 登录后 网页操作 browser screenshot click snapshot',
  'schedule.create': '提醒 定时 日程 每天 每周 几点 定时任务 remind schedule timer',
  'schedule.list': '查看定时任务 我的任务 提醒列表 任务状态 schedule list',
  'schedule.delete': '取消定时任务 删除提醒 停止任务 cancel schedule delete',
  'math.eval': '计算 算一下 四则运算 加减乘除 数学 求和 合计 总计 汇总 平均 平均时长 小时 加班时长 金额合计 math calculate calculator sum total average',
  'org.directory': '通讯录 组织架构 部门 组长 上级 同事 成员 查找人 org directory',
  'org.search': '找人 搜索成员 姓名 工号 岗位 search member',
  'kb.search': '知识库 文档 资料 检索 搜索 制度 流程 kb rag search',
  'memory.propose': '团队学习 共享记忆 记住 规范 以后都这样 扩散 经验 沉淀 个人偏好 我的偏好 记住我的 我的格式 以后给我 我习惯 team memory learn share preference personal',
  'content.generate_image': '生成图片 画图 画一张 插图 插画 海报 配图 头像 文生图 image generate draw picture poster illustration',
  'content.analyze_video': '分析视频 看看视频 视频里讲了什么 视频内容 抽帧 视频理解 video analyze',
  'workspace.list': '文件 列表 我的文件 云空间 workspace file list',
  'workspace.capacity': '容量 空间 剩余 配额 满了吗 capacity quota space',
  'workspace.write': '写文件 保存 新建文件 文本 整篇 write file save',
  'workspace.edit': '局部修改 局部编辑 只改一段 改字段 替换片段 修订 patch edit replace',
  'plugin.dev': '插件 自开发插件 给自己开发插件 开发插件 插件包 热安装 热更新 安装插件 预览插件 UI 挂件 小组件 卡片 页面 bundle dsh cordis slot plugin install hot reload preview widget',
  'skill.dev': '技能 自开发技能 给自己开发技能 开发技能 技能包 热安装 热更新 安装技能 预览技能 技能说明 提示词技能 SKILL.md skill install hot reload preview prompt skill',
  'workspace.read': '读文件 查看文件 打开文件 内容 read file',
  'office.read_outline': '读取文档结构 文档大纲 段落 表格 单元格 工作表 幻灯片 docx xlsx Excel pptx PowerPoint Office 文档结构 read outline document structure paragraph table sheet slide',
  'office.check': '文档体检 回读检查 质量检查 结构检查 生成后检查 打开是坏的 空白 页码 目录 越界 公式报错 重名工作表 check validate lint quality verify docx xlsx pptx',
  'office.create': '新建文档 新建word 新建Excel 生成docx 生成xlsx 写周报 写会议纪要 写汇报 套模板 用模板 模板库 自定义模板 模板目录 公文模板 台账模板 任务清单 从零生成 create new docx xlsx template weekly minutes report ledger checklist',
  'office.read_range': '读取文档范围 读全文 读段落全文 读表格 读单元格 读整行 读整列 文本区间 格式摘要 range read full text paragraph table cell row column runs font format docx',
  'office.find': '文档查找 在文档中找 定位文本 查找段落 查找单元格 查找幻灯片 xlsx pptx Excel PowerPoint find document search cell slide',
  'office.revisions': '读取修订 查看修订 修订记录 插入删除 作者 接受修订 拒绝修订 开启修订 关闭修订 track changes revision accept reject w:ins w:del docx',
  'office.replace': '替换文档文本 改段落 改单元格 修改word 修改Excel 修改PPT xlsx xlsm pptx replace office text update cell formula slide paragraph',
  'office.rewrite': '整段重写 整段改写 统一格式 统一加粗 统一字号 rewrite paragraph uniform format docx',
  'office.insert': '插入段落 新增段落 插入整行 插入整列 删除整行 删除整列 合并单元格 拆分单元格 删除表格行 删除表格列 xlsx Excel insert delete merge split paragraph row column office',
  'office.format': '设置格式 加粗 斜体 下划线 字体颜色 高亮 填充 数字格式 字号 format bold italic underline color highlight fill numberFormat number format font size xlsx',
  'office.comment': '加批注 批注 评论 单元格批注 工作表批注 Excel批注 回复批注 解决批注 删除批注 批注列表 短语批注 comment annotation note list reply resolve delete xlsx Excel cell comment',
  'office.versions': '历史版本 版本列表 版本快照 手动快照 恢复到历史版本 回退 撤销 旧版本 version versions snapshot restore rollback history',
  'office.export': '导出PDF 转PDF 文档转PDF 导出图片 export pdf convert print',
  'office.gui': '打印 打印设置 宏 宏管理器 导出选项 页面设置 页眉页脚 原生对话框 GUI兜底 人工兜底 print macro export dialog fallback',
  'workspace.send_dingtalk': '发送文件 发文件 发给我 钉钉 发图片 图片发我 发送图片 发图 send file image picture dingtalk attachment',
  'workspace.rename': '重命名 改名 文件名 rename file',
  'workspace.delete': '删除文件 删掉 清理文件 delete file remove',
  'workspace.folder': '文件夹 目录 新建文件夹 创建文件夹 建目录 重命名文件夹 改名文件夹 删除文件夹 移除目录 folder directory mkdir rmdir rename folder delete folder',
  'fs.list': '看看文件夹里有什么 列出目录 浏览文件夹 目录内容 文件列表 有哪些文件 桌面 下载 下载目录 整理文件夹 list directory ls dir browse folder',
  'fs.read': '读文件内容 打开文本 看日志 读日志 读代码 读csv 读json 读配置 内容是什么 全文 text read cat log code config',
  'fs.search': '搜索本机文件 找文件 文件名搜索 找一下这个文件 在电脑里找 search file find locate',
  'fs.stat': '文件大小 修改时间 占用 文件状态 被占用 有没有被打开 stat size mtime locked',
  'fs.batch': '批量整理 批量移动 批量改名 批量删除 一次改多个 batch bulk organize',
  'fs.archive': '打包 压缩 压缩包 打zip 打包成zip 打包文件夹 zip tar 归档 archive compress pack',
  'fs.unpack': '解压 解压缩 解开压缩包 解到 提取压缩包 unzip extract untar expand',
  'task.rollback': '撤回任务改动 回滚任务 撤销本轮 恢复改过的文件 整批撤回 rollback revert task undo',
  'admin.password.reset': '重置密码 改密码 成员密码 password reset',
}

/**
 * 在当前员工可见、当前空间可用的工具里做轻量检索。
 * 只返回名称、用途和参数提示，不返回完整 JSON Schema；完整 Schema 由 Agent 循环按命中结果加载。
 */
export function searchToolCatalog(
  db: Db,
  actor: Actor,
  space: ActiveSpace = { kind: 'cloud' },
  query: string,
  limit = 8,
  options: { desktopOrigin?: boolean } = {},
): ToolSearchResult {
  const clean = query.trim()
  if (!clean) throw new EabError(EC.VALIDATION, 'query 不能为空')
  const capped = Math.min(12, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 8))
  const specs = toolSpecsForActor(db, actor, space, clean, options)
  const builtinByFunction = new Map(TOOLS.map((tool) => [toolFunctionName(tool.id), tool]))
  const terms = toolSearchTerms(clean)
  const hits: ToolSearchHit[] = []

  for (const spec of specs) {
    if (spec.function.name === 'tool_search') continue
    const def = builtinByFunction.get(spec.function.name)
    const mcpEntry = !def && spec.function.name.startsWith('mcp_')
      ? resolveMcpToolForActor(db, actor, spec.function.name)
      : null
    const botEntry = !def && !mcpEntry && spec.function.name.startsWith('bot_')
      ? resolveRemoteBotForActor(db, actor, spec.function.name)
      : null
    const name = def?.name
      ?? (mcpEntry ? `${mcpEntry.tool.name}（${mcpEntry.server.name}）` : botEntry ? `${botEntry.bot.name}（远程专家）` : spec.function.name)
    const description = def?.description ?? spec.function.description
    const id = def?.id ?? mcpEntry?.toolId ?? botEntry?.toolId ?? spec.function.name
    const alias = TOOL_SEARCH_ALIASES[id] ?? (mcpEntry ? `mcp 外部工具 服务器 ${mcpEntry.server.name} ${mcpEntry.tool.name}` : botEntry ? `远程专家 ${botEntry.bot.name}` : '')
    const haystack = `${spec.function.name} ${id} ${name} ${description} ${alias} ${mcpEntry?.server.name ?? ''}`.toLowerCase()
    let score = 0
    if (haystack.includes(clean.toLowerCase())) score += 50
    for (const term of terms) {
      if (spec.function.name.toLowerCase() === term) score += 120
      else if (spec.function.name.toLowerCase().includes(term)) score += 22
      if (name.toLowerCase() === term) score += 100
      else if (name.toLowerCase().includes(term)) score += 30
      if (id.toLowerCase().includes(term)) score += 14
      if (alias.includes(term)) score += 12
      if (description.toLowerCase().includes(term)) score += 9
    }
    if (score <= 0) continue
    const required = spec.function.parameters.required ?? []
    hits.push({
      toolId: id,
      functionName: spec.function.name,
      name,
      description: description.length > 220 ? `${description.slice(0, 220)}…` : description,
      source: def ? 'builtin' : mcpEntry ? 'mcp' : botEntry ? 'bot' : 'plugin',
      ...(mcpEntry ? { serverName: mcpEntry.server.name } : {}),
      parameters: Object.entries(spec.function.parameters.properties ?? {}).map(([key, value]) => ({
        name: key,
        type: value.type,
        description: value.description ?? '',
        required: required.includes(key),
      })),
      score,
    })
  }

  hits.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh-CN'))
  return {
    query: clean,
    total: hits.length,
    tools: hits.slice(0, capped),
    hint: hits.length
      ? '这些工具已按匹配度排序，并会在本次工具结果之后自动加载完整参数；直接继续调用即可，不需要让用户再次确认，也不要向用户解释工具加载机制。'
      : '没有匹配到可用工具；换一个中文/英文能力词再试，或直接说明做不到。',
  }
}

/** Agent 首轮只提交核心工具 + 当前能力路由命中的工具组；其余按需加载。 */
export function toolSpecsForAgent(
  db: Db,
  actor: Actor,
  space: ActiveSpace = { kind: 'cloud' },
  query = '',
  options: {
    activeFile?: { name?: string | null }
    allowPlanTools?: boolean
    /** 独立验收员专用：把 review.verdict 放进本轮工具目录 */
    allowReviewTools?: boolean
    /** 岗位卡硬 allowlist：卡里登记的工具必须直接可见，不能等能力路由命中 */
    toolIdAllowlist?: readonly string[]
    /** 本轮是否来自 EAB 桌面端；网页端不下发本机终端。 */
    desktopOrigin?: boolean
    /** 会话模式：计划/问答模式下写类与执行类工具不进工具表。 */
    mode?: ChatMode
    /**
     * 同一会话上一轮用过 computer：桌面任务是一条动作链，后续「把状态栏关掉」
     * 这类续指令不会再命中启动类动词，靠关键词路由会把 computer 丢掉。
     */
    previousComputerTurn?: boolean
  } = {},
): ChatToolSpec[] {
  // 计划是主 Agent 的编排对象；子 Agent 的 sessionId 是隔离的 agent:* 会话，
  // 让它写计划只会污染计划表并让前端看不到，所以默认不给子 Agent。
  const coreNames = new Set(
    AGENT_CORE_TOOL_IDS
      .filter((id) => options.allowPlanTools !== false || !id.startsWith('plan.'))
      .map(toolFunctionName),
  )
  if (options.allowReviewTools) coreNames.add(toolFunctionName('review.verdict'))
  /**
   * 本机能力包只在桌面端存在，且是「随手可用」的一类：常驻，不靠关键词命中。
   * 能力路由里没有对应分组，若不常驻，用户说「跑一下我装的那个能力」时模型
   * 在工具表里根本看不到 capability_run，只能拿终端硬凑。
   */
  if (options.desktopOrigin === true) coreNames.add(toolFunctionName('capability.run'))
  /**
   * 桌面端常用工具常驻：Office、本机文件搜索、电脑接管、云空间读写。
   * 这些不是「能力包里那种随手可用」的冷门能力，而是桌面端的日常动作：
   * 靠关键词路由命中就会漏（用户只说「把标题改一下」并不含文档词），
   * 表里没有工具时强模型会直接回答「我没有这个能力」，用户感知为功能缺失。
   */
  if (options.desktopOrigin === true) {
    for (const id of DESKTOP_ALWAYS_TOOL_IDS) coreNames.add(toolFunctionName(id))
  }
  /**
   * 电脑接管不常驻：它的 schema 很大（20+ 参数），常驻会让每轮工具表明显变长，
   * 对本地小模型是实打实的负担（实测桌面端普通对话一轮 prompt 已到 21.8k）。
   * 仍走 COMPUTER_TEXT 关键词路由；没命中的轮次可在需要时用 tool_search 加载。
   */
  /**
   * 能力路由只决定“直接下发哪些工具组”，不绕过角色/空间/权限过滤。
   * 没命中的工具仍可通过 tool_search 加载，避免每轮把所有 Office/项目/开发工具都塞进上下文。
   */
  const route = routeCapabilities(query, { activeFile: options.activeFile })
  const routedIds: string[] = []
  // 没有 query 的调用（定时任务旧入口、内部目录枚举）保持原有文件能力，避免未知上下文丢工具。
  if (query.trim() === '' || route.workspace) routedIds.push(...CAPABILITY_TOOL_GROUPS.workspace)
  if (route.office) routedIds.push(...officeToolIdsForQuery(query))
  if (route.project) routedIds.push(...CAPABILITY_TOOL_GROUPS.project)
  // 本地项目空间把文件工具常驻，不依赖关键词命中：用户可能只说“继续做”。
  if (space.kind === 'local') {
    routedIds.push(...CAPABILITY_TOOL_GROUPS.projectFiles)
    // 桌面端的主力场景就是改本地 Office 文档；基础读取三件套常驻，
    // 否则用户只说“看看这份周报”时模型手里没有 office.*，只能拿 project.read 读乱码。
    routedIds.push(...OFFICE_BASE_TOOL_IDS)
  }
  if (route.pluginDev) routedIds.push(...CAPABILITY_TOOL_GROUPS.pluginDev)
  if (route.skillDev) routedIds.push(...CAPABILITY_TOOL_GROUPS.skillDev)
  if (route.schedule) routedIds.push(...CAPABILITY_TOOL_GROUPS.schedule)
  if (route.org) routedIds.push(...CAPABILITY_TOOL_GROUPS.org)
  if (route.weather) routedIds.push(...CAPABILITY_TOOL_GROUPS.weather)
  if (route.web) routedIds.push(...CAPABILITY_TOOL_GROUPS.web)
  if (route.browser) routedIds.push(...CAPABILITY_TOOL_GROUPS.browser)
  if (route.computer) routedIds.push(...CAPABILITY_TOOL_GROUPS.computer)
  // 桌面动作链的续指令（“把状态栏关掉”“再点一次”）不含启动动词，
  // 靠上一轮用了 computer 这个事实把工具续上，避免模型突然“没有能力”。
  if (options.previousComputerTurn === true && options.desktopOrigin === true) {
    routedIds.push(...CAPABILITY_TOOL_GROUPS.computer)
  }
  if (route.memoryRule) routedIds.push(...CAPABILITY_TOOL_GROUPS.memoryRule)
  if (route.content) routedIds.push(...CAPABILITY_TOOL_GROUPS.content)
  if (route.video) routedIds.push(...CAPABILITY_TOOL_GROUPS.video)
  const allowedCore = new Set([...coreNames, ...routedIds.map(toolFunctionName)])
  // 岗位卡工具是硬合同：只要卡里登记且空间/权限允许，就直接进入工具表，
  // 不要求任务的提问文本一定命中 workspace/project/office 路由关键词。
  if (options.toolIdAllowlist) {
    for (const id of options.toolIdAllowlist) allowedCore.add(toolFunctionName(id))
  }
  // A2A 远端 Agent 已同步时，主 Agent 本轮就能直接看见派遣工具；没有可用 Peer 时仍可按需搜索，不占上下文。
  if (hasUsableA2APeers(db, actor.subject.companyId)) {
    allowedCore.add(toolFunctionName('a2a.delegate'))
    allowedCore.add(toolFunctionName('a2a.cancel'))
  }
  // 单文件局部编辑直接走 office.find → replace/format → read_range，
  // 不下发团队工具，避免模型把“定位一段”拆成子任务后误以为已经写入。
  if (isSingleFileOfficeEdit(query, { activeFile: options.activeFile })) {
    for (const name of allowedCore) {
      if (name.startsWith('agent_') || name.startsWith('a2a_')) allowedCore.delete(name)
    }
  }
  /**
   * 插件工具不能只依赖 tool_search：插件通常是业务数据入口，模型按
   * “查工区/班次/某个组织的数据”搜索时，工具名和描述未必命中业务词。
   * 因此业务意图命中时整包下发；普通闲聊只下发与问题词面相关的插件工具，
   * 其余插件工具仍可由 tool_search 加载，不再每轮固定携带全部 schema。
   */
  const pluginNames = new Set(
    pluginToolSpecsForQuery(db, actor, query, { preferPersonal: prefersPersonalPluginTools(query) }).map((spec) => {
      const fn = spec.function as { name?: unknown } | undefined
      return String(fn?.name ?? '')
    }),
  )
  /**
   * 把这些插件工具的 worker 提前热起来。
   * 插件首次调用要冷启动 10–18 秒（启动 Node + 解包 + apply 全部接口），
   * 原来的注册等待只有 10 秒，第一次调用必失败一次。预热与模型生成重叠，
   * 正式调用直接命中已 apply 的常驻 worker。失败静默，不影响本轮工具表。
   */
  for (const name of pluginNames) {
    try {
      const tool = resolvePluginToolForActor(db, actor, name, { preferPersonal: prefersPersonalPluginTools(query) })
      if (tool?.sandbox) prewarmPluginToolSandbox(tool.sandbox, tool.name)
    } catch {
      // 预热失败只是慢一点，绝不能影响工具下发
    }
  }
  const specs = toolSpecsForActor(db, actor, space, query, { desktopOrigin: options.desktopOrigin, mode: options.mode })
  return specs.filter((spec) => allowedCore.has(spec.function.name) || pluginNames.has(spec.function.name))
}

/** 云空间是唯一可用的文件空间；none 不暴露文件工具。 */
function resolvePluginDevDir(root: string, raw: unknown): string {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  if (isAbsolute(value)) {
    const rel = relative(root, value)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new EabError(EC.VALIDATION, `插件目录必须位于当前云空间内：${value}`)
    }
    return value
  }
  return safeJoin(root, value.replace(/\\/g, '/'))
}

function resolveSkillDevDir(root: string, raw: unknown): string {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  if (isAbsolute(value)) {
    const rel = relative(root, value)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new EabError(EC.VALIDATION, `技能目录必须位于当前云空间内：${value}`)
    }
    return value
  }
  return safeJoin(root, value.replace(/\\/g, '/'))
}

/**
 * 云空间项目的前缀（`projects/<名>/`）；普通云空间为空串。
 * 会话在云空间项目里时，项目文件只认这个目录，不碰云空间根下的其它文件。
 */
function cloudProjectPrefixOf(space: ActiveSpace): string {
  if (space.kind !== 'cloud' || !space.project?.prefix) return ''
  return `${String(space.project.prefix).replace(/\/+$/, '')}/`
}

/**
 * 把工具入参里的相对路径落到项目目录里：模型写 `说明.md` 或
 * `projects/云上验收/说明.md` 都指向同一个文件，避免文件散落到云空间根。
 * 绝对路径与云空间根下的既有顶层目录不改写。
 */
function spaceScopedPath(space: ActiveSpace, rawPath: string): string {
  if (isAbsolute(rawPath)) return rawPath
  const rel = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const prefix = cloudProjectPrefixOf(space)
  if (!prefix || !rel) return rel
  if (rel === prefix.slice(0, -1) || rel.startsWith(prefix)) return rel
  return `${prefix}${rel}`
}

function toolAllowedInSpace(toolId: string, space: ActiveSpace): boolean {
  if (toolId === 'plugin.dev') return space.kind === 'cloud'
  if (toolId === 'skill.dev') return space.kind === 'cloud'
  if (toolId.startsWith('workspace.')) return space.kind === 'cloud'
  // office.* 内核是纯 OOXML 处理，不依赖 OnlyOffice；云空间和本地项目都能用，
  // 具体读哪份文件由 resolveOfficeFile 按 fileId / 相对路径 / 绝对路径判定。
  if (toolId.startsWith('office.')) return space.kind === 'cloud' || space.kind === 'local'
  // 本地文件工具只在本地项目空间出现；云空间继续使用 workspace.*。
  if (toolId.startsWith('project.') && !['project.exec', 'project.job'].includes(toolId)) {
    return space.kind === 'local'
  }
  if (toolId === 'project.exec' || toolId === 'project.job') {
    if (resolveProjectExecMode() === 'off') return false
    // 云空间仍保留原有的项目命令能力；本地项目空间使用自己的根目录。
    return space.kind === 'cloud' || space.kind === 'local'
  }
  return true
}

/** 本地项目工具直接使用会话已校验的空间对象，不重新查库，避免子 Agent 跨员工拿项目。 */
function localProjectForSpace(space: ActiveSpace): LocalProject {
  if (space.kind !== 'local') {
    throw new EabError(EC.FORBIDDEN, '当前不在本地项目空间，不能使用本地项目文件工具')
  }
  return {
    id: space.id,
    name: space.name,
    origin: 'local',
    rootPath: space.root,
    rootRealPath: space.root,
    mode: space.mode,
    allowSensitive: space.allowSensitive,
    deviceId: space.deviceId,
    instructions: space.instructions,
    cloudRefs: space.cloudRefs,
    createdAt: 0,
    updatedAt: 0,
    lastUsedAt: null,
  }
}

function projectRootForSpace(
  deps: ServerDeps,
  actor: RequestActor,
  space: ActiveSpace,
): string {
  if (space.kind === 'local') return space.root
  const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
  const prefix = cloudProjectPrefixOf(space)
  return prefix ? join(root, prefix) : root
}

/** 模型有时把 steps 作为 JSON 字符串传；两种都接住，非法输入在写库前就报清楚。 */
function parsePlanStepsArgument(raw: unknown): AgentPlanStepInput[] {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      throw new EabError(EC.VALIDATION, 'plan.write 的 steps 必须是 JSON 数组，或按 schema 直接传数组')
    }
  }
  if (!Array.isArray(value)) {
    throw new EabError(EC.VALIDATION, 'plan.write 的 steps 必须是数组')
  }
  return value.map((step, index) => {
    if (!step || typeof step !== 'object') {
      throw new EabError(EC.VALIDATION, `plan.write 第 ${index + 1} 步必须是对象`)
    }
    const record = step as Record<string, unknown>
    return {
      title: String(record.title ?? ''),
      detail: record.detail === undefined ? undefined : String(record.detail),
      owner: record.owner === undefined ? undefined : String(record.owner),
      status: record.status === undefined ? undefined : String(record.status) as AgentPlanStepStatus,
      phase: record.phase === undefined ? undefined : String(record.phase) as AgentPlanPhase,
      acceptance: record.acceptance === undefined ? undefined : String(record.acceptance),
    }
  })
}

interface OfficeFileRef {
  /** 文件来自哪：云空间、当前本地项目、项目外的本机绝对路径。 */
  source: 'cloud' | 'project' | 'machine'
  fileId: string
  name: string
  relPath: string
  version: string
  buffer: Buffer
  /** 解析时的空间与设备，写回时据此回到同一个位置。 */
  space: ActiveSpace
  deviceId: string
}

/** xlsx 与 xlsm 共用 OOXML 内容层；xlsm 只多一个 vbaProject 部件，局部改 XML 不会丢宏。 */
function isXlsxFileName(name: string): boolean {
  return /\.(xlsx|xlsm)$/i.test(name)
}

function isPptxFileName(name: string): boolean {
  return /\.pptx$/i.test(name)
}

/** Windows 盘符绝对路径或 POSIX 绝对路径；用来判断模型是不是把本机路径塞进了 path。 */
function looksLikeAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

/** 本轮可用的桌面设备：优先当前本地项目绑定的电脑，其次发起对话的桌面客户端。 */
function officeDeviceId(space: ActiveSpace, context: ToolExecutionContext): string {
  if (space.kind === 'local' && space.deviceId) return space.deviceId
  return String(context.desktopDeviceId ?? '').trim()
}

/** `office.create` 的 sheets 参数：容忍 JSON 字符串，单元格非原始值统一转字符串。 */
function parseCreateSheets(raw: unknown): XlsxSheet[] {
  let value: unknown = raw
  if (typeof value === 'string' && value.trim()) {
    try {
      value = JSON.parse(value)
    } catch {
      throw new EabError(EC.VALIDATION, 'sheets 必须是数组，或按 schema 直接传数组')
    }
  }
  if (!Array.isArray(value)) return []
  return value.slice(0, 255).map((sheet, index) => {
    if (!sheet || typeof sheet !== 'object') {
      throw new EabError(EC.VALIDATION, `第 ${index + 1} 张工作表必须是对象`)
    }
    const record = sheet as Record<string, unknown>
    const rows = Array.isArray(record.rows) ? record.rows : []
    if (rows.length === 0) throw new EabError(EC.VALIDATION, `第 ${index + 1} 张工作表没有 rows`)
    return {
      name: String(record.name ?? `Sheet${index + 1}`),
      rows: rows.map((row) => {
        if (!Array.isArray(row)) throw new EabError(EC.VALIDATION, `第 ${index + 1} 张工作表的每一行必须是数组`)
        return row.map((cell) => {
          if (cell === null || cell === undefined) return null
          if (typeof cell === 'number' || typeof cell === 'string') return cell
          if (typeof cell === 'boolean') return cell ? '是' : '否'
          return String(cell)
        })
      }),
    }
  })
}

/** 批量文件操作的预演令牌：只在内存里活 10 分钟，防止“预演过后环境变了还照旧执行”。 */
const fsBatchPlans = new Map<
  string,
  { ops: Array<Record<string, unknown>>; overwrite: boolean; userId: string; companyId: string; expiresAt: number }
>()
const FS_BATCH_PLAN_TTL_MS = 10 * 60_000
const FS_BATCH_MAX_OPS = 200

function pruneFsBatchPlans(): void {
  const now = Date.now()
  for (const [id, plan] of fsBatchPlans) {
    if (plan.expiresAt < now) fsBatchPlans.delete(id)
  }
}

/** 批量清单只收 move / trash：复制与建目录不涉及“撤错”风险，单独调用即可。 */
function normalizeFsBatchOps(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new EabError(EC.VALIDATION, 'ops 不能为空：每条形如 {op:"move",from,to} 或 {op:"trash",path}')
  }
  if (raw.length > FS_BATCH_MAX_OPS) {
    throw new EabError(EC.VALIDATION, `单批最多 ${FS_BATCH_MAX_OPS} 条，请分批处理`)
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new EabError(EC.VALIDATION, `第 ${index + 1} 条不是对象`)
    }
    const op = String((item as Record<string, unknown>).op ?? 'move').trim().toLowerCase()
    if (op === 'trash') {
      const path = String((item as Record<string, unknown>).path ?? '').trim()
      if (!path) throw new EabError(EC.VALIDATION, `第 ${index + 1} 条 trash 需要 path`)
      return { op, path }
    }
    if (op !== 'move') throw new EabError(EC.VALIDATION, `第 ${index + 1} 条操作不支持：${op}`)
    const from = String((item as Record<string, unknown>).from ?? '').trim()
    const to = String((item as Record<string, unknown>).to ?? '').trim()
    if (!from || !to) throw new EabError(EC.VALIDATION, `第 ${index + 1} 条 move 需要 from 和 to`)
    return { op, from, to }
  })
}

/**
 * 解析 office 工具的 fileId / path。
 *
 * 三路来源，模型只需要记住「传哪个路径」：
 * - `fileId` 或云空间相对 `path` → 云空间（原有行为，不变）；
 * - 当前在本地项目里且 `path` 是相对路径 → 该项目目录里的真实文件；
 * - `path` 是绝对路径（`D:\资料\周报.docx`）→ 本机固定磁盘上的文件。
 * 判定顺序保证老调用不受影响：只有本地空间或绝对路径才会走新通道。
 */
async function resolveOfficeFile(
  deps: ServerDeps,
  actor: RequestActor,
  args: Record<string, unknown>,
  options: { space?: ActiveSpace; context?: ToolExecutionContext } = {},
): Promise<OfficeFileRef> {
  const fileIdArg = String(args.fileId ?? '').trim()
  const pathArg = String(args.path ?? '').trim()
  const space = options.space ?? { kind: 'cloud' as const }
  const context = options.context ?? {}

  if (!fileIdArg && pathArg) {
    if (looksLikeAbsolutePath(pathArg)) {
      const deviceId = officeDeviceId(space, context)
      const binary = await readMachineBinary(deps, actor.subject.companyId, actor.subject.userId, deviceId, pathArg)
      return {
        source: 'machine',
        fileId: '',
        name: binary.name,
        relPath: binary.path,
        version: String(binary.updatedAt),
        buffer: binary.buffer,
        space,
        deviceId,
      }
    }
    if (space.kind === 'local') {
      const project = localProjectForSpace(space)
      try {
        const binary = await readProjectBinary(
          deps,
          project,
          actor.subject.companyId,
          actor.subject.userId,
          pathArg,
        )
        return {
          source: 'project',
          fileId: '',
          name: binary.name,
          relPath: binary.path,
          version: String(binary.updatedAt),
          buffer: binary.buffer,
          space,
          deviceId: officeDeviceId(space, context),
        }
      } catch (error) {
        // 本地项目里找不到时再回云空间找一次：老会话经常把云文件挂在本地项目下改。
        if (!(error instanceof EabError) || error.code !== EC.NOT_FOUND) throw error
      }
    }
  }

  let row: { id: string; name: string; rel_path: string; updated_at: string } | undefined
  if (fileIdArg) {
    row = deps.db
      .prepare(
        `SELECT id, name, rel_path, updated_at FROM workspace_files
          WHERE id = ? AND company_id = ? AND deleted_at IS NULL LIMIT 1`,
      )
      .get(fileIdArg, actor.subject.companyId) as typeof row
  } else if (pathArg) {
    row = deps.db
      .prepare(
        `SELECT id, name, rel_path, updated_at FROM workspace_files
          WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL
            AND (rel_path = ? OR name = ?)
          ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(actor.subject.companyId, actor.subject.userId, pathArg, pathArg) as typeof row
  } else {
    throw new EabError(EC.VALIDATION, 'fileId 和 path 至少提供一个')
  }
  if (!row) {
    throw new EabError(EC.NOT_FOUND, space.kind === 'local' ? '本地项目和云空间里都没有找到该文件' : '云空间里没有找到该文件', {
      hint: '本机文件可以直接传绝对路径（例如 D:\\资料\\周报.docx），项目文件传项目内的相对路径。',
    })
  }
  const file = readUserWorkspaceFile(deps, actor, row.id)
  return {
    source: 'cloud',
    fileId: file.id,
    name: file.name,
    relPath: file.relPath,
    version: row.updated_at,
    buffer: file.buffer,
    space,
    deviceId: officeDeviceId(space, context),
  }
}

async function resolveOfficeDocx(
  deps: ServerDeps,
  actor: RequestActor,
  args: Record<string, unknown>,
  options: { space?: ActiveSpace; context?: ToolExecutionContext } = {},
): Promise<OfficeFileRef> {
  const file = await resolveOfficeFile(deps, actor, args, options)
  if (!/\.docx$/i.test(file.name)) {
    throw new EabError(EC.VALIDATION, `${file.name} 不是 docx；xlsx/xlsm/pptx 请用 office.find/office.replace 做局部替换`)
  }
  return file
}

/**
 * 把 Office 内核改完的字节写回去。
 *
 * 云空间走原来的版本快照 + 审计；本地项目/本机文件走原子覆盖，并回传新的
 * mtime 当版本号，前端据此判断“文件确实变了”。
 */
async function saveOfficeBuffer(
  deps: ServerDeps,
  actor: RequestActor,
  file: OfficeFileRef,
  buffer: Buffer,
  meta: {
    baseVersion: number
    source: string
    operationId: string
    elementId?: string
    replacements?: number
    [key: string]: unknown
  },
): Promise<{ updatedAt: number | string; path: string; undoId?: string }> {
  const opId = String(meta.operationId ?? '').trim() || undefined
  if (file.source === 'cloud') {
    const saved = editUserWorkspaceFile(deps, actor, file.fileId, buffer, meta)
    return { updatedAt: saved.updatedAt, path: file.relPath, undoId: opId }
  }
  if (file.source === 'project') {
    const space = file.space
    if (space.kind !== 'local') {
      throw new EabError(EC.CONFLICT, '本地项目的写入上下文丢失，请重新发起这次修改')
    }
    const saved = await writeProjectBinary(
      deps,
      localProjectForSpace(space),
      actor.subject.companyId,
      actor.subject.userId,
      file.relPath,
      buffer,
      { opId },
    )
    return { updatedAt: saved.updatedAt, path: saved.path, undoId: saved.undoId ?? opId }
  }
  const saved = await writeMachineBinary(
    deps,
    actor.subject.companyId,
    actor.subject.userId,
    file.deviceId,
    file.relPath,
    buffer,
    { opId },
  )
  return { updatedAt: saved.updatedAt, path: saved.path, undoId: saved.undoId ?? opId }
}

/** 取当前对话对应的钉钉机器人单聊 openConversationId；网页会话或旧会话可能为空。 */
function openConversationIdForTool(
  deps: ServerDeps,
  companyId: string,
  context: ToolExecutionContext,
): string {
  const sessionId = String(context.sessionId ?? '').trim()
  if (!sessionId) return ''
  const row = deps.db
    .prepare(
      `SELECT open_conversation_id FROM chat_sessions
        WHERE id = ? AND company_id = ? AND deleted_at IS NULL
        LIMIT 1`,
    )
    .get(sessionId, companyId) as { open_conversation_id: string | null } | undefined
  return String(row?.open_conversation_id ?? '').trim()
}

/** 给对话模型用的工具声明：内置工具 + 当前员工已安装且启用插件的工具。 */
export function toolSpecsForActor(
  db: Db,
  actor: Actor,
  space: ActiveSpace = { kind: 'cloud' },
  query = '',
  options: { desktopOrigin?: boolean; mode?: ChatMode } = {},
): ChatToolSpec[] {
  const roleAccess = readToolRoleAccessMap(db, actor.subject.companyId)
  const chatMode = options.mode ?? 'craft'
  const builtin: ChatToolSpec[] = TOOLS.filter(
    (tool) =>
      !tool.dangerous &&
      // 模式硬约束：计划/问答模式下不下发写类与执行类工具，模型看不见就不会调。
      toolAllowedInMode(tool.id, chatMode) &&
      // 本机终端只存在于 EAB 桌面客户端；网页端连“可见工具”都不应该有。
      (tool.id !== 'terminal' || options.desktopOrigin === true) &&
      // 能力包装在桌面端那台机器上，网页端给这个工具只会让模型空转。
      (tool.id !== 'capability.run' || options.desktopOrigin === true) &&
      (tool.id !== 'computer' || options.desktopOrigin === true) &&
      // fs.* 走桌面桥访问本机磁盘，网页端没有本机可操作。
      (!tool.id.startsWith('fs.') || options.desktopOrigin === true) &&
      toolAllowedForRoles(roleAccess.get(tool.id), actor.subject.roles ?? []) &&
      actor.subject.scopes.has(tool.scope) &&
      toolAllowedInSpace(tool.id, space),
  ).map((tool): ChatToolSpec => ({
    type: 'function' as const,
    function: {
      name: toolFunctionName(tool.id),
      description: tool.description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(tool.input).map(([key, value]) => {
            const { required: _required, ...schema } = value
            return [key, schema]
          }),
        ),
        required: Object.entries(tool.input)
          .filter(([, value]) => value.required)
          .map(([key]) => key),
        additionalProperties: false,
      },
    },
  }))
  const builtinNames = new Set(builtin.map((tool) => tool.function.name))
  const pluginSpecs = pluginToolSpecsFor(db, actor, {
    preferPersonal: prefersPersonalPluginTools(query),
  })
    .map((spec) => spec as unknown as ChatToolSpec)
    // 插件工具不能覆盖 EAB 内置工具的同名 function
    .filter((spec) => !builtinNames.has(spec.function.name))
  const pluginNames = new Set(pluginSpecs.map((spec) => spec.function.name))
  const mcpSpecs = mcpToolSpecsFor(db, actor)
    .map((spec) => spec as ChatToolSpec)
    // MCP 是外部工具源，不能覆盖内置或已安装插件的同名 function
    .filter((spec) => !builtinNames.has(spec.function.name) && !pluginNames.has(spec.function.name))
  const mcpNames = new Set(mcpSpecs.map((spec) => spec.function.name))
  const botSpecs = remoteBotToolSpecsFor(db, actor)
    .map((spec) => spec as ChatToolSpec)
    // 远程 Bot 是外部工具源，不能覆盖内置、插件或 MCP 的同名 function
    .filter((spec) => !builtinNames.has(spec.function.name) && !pluginNames.has(spec.function.name) && !mcpNames.has(spec.function.name))
  return [...builtin, ...pluginSpecs, ...mcpSpecs, ...botSpecs]
}

/** 执行一个工具。鉴权在本函数内再做一次，调用方仍需自己处理高危审批。 */
/**
 * 工具参数兜底：模型漏传 fileId / path 时，回落到右侧预览文件。
 * 规则刻意保守：
 * - 只在「fileId 和 path 都没给」时才补，绝不覆盖模型自己写的值；
 * - office_* 补 fileId；workspace.read 补相对路径；
 * - 其它工具一律不动，避免张冠李戴。
 */
export function withActiveFileDefaults(
  toolId: string,
  args: Record<string, unknown>,
  activeFile?: { id: string; relPath?: string },
): Record<string, unknown> {
  if (!activeFile?.id) return args
  const hasFileId = typeof args.fileId === 'string' && args.fileId.trim() !== ''
  const hasPath = typeof args.path === 'string' && args.path.trim() !== ''
  if (toolId.startsWith('office.')) {
    return hasFileId || hasPath ? args : { ...args, fileId: activeFile.id }
  }
  if (toolId === 'workspace.read' && !hasPath && activeFile.relPath) {
    return { ...args, path: activeFile.relPath }
  }
  return args
}

/** 终端审批方式跟着对话走；子 Agent、定时任务等没显式传入时以库内会话为准。 */
function resolveTerminalApprovalMode(
  db: Db,
  sessionId: string | undefined,
  explicit: TerminalApprovalMode | undefined,
): TerminalApprovalMode {
  if (explicit) return normalizeTerminalApprovalMode(explicit)
  if (!sessionId) return 'smart'
  try {
    const row = db
      .prepare('SELECT terminal_approval_mode FROM chat_sessions WHERE id = ?')
      .get(sessionId) as { terminal_approval_mode?: string | null } | undefined
    return normalizeTerminalApprovalMode(row?.terminal_approval_mode)
  } catch {
    // 老库尚未跑迁移时按默认“按需确认”，不影响其它工具。
    return 'smart'
  }
}

/**
 * 本地项目写入类工具统一回传撤回信息：桌面端按 opId 留了快照就能撤；
 * 项目没绑电脑时是服务端直接落盘，没有快照，得如实说清楚。
 */
function projectUndoFields(project: LocalProject, undoId: string): Record<string, unknown> {
  if (!project.deviceId) {
    return { undoable: false, undoHint: '本地项目没有绑定电脑，这次改动没有留快照' }
  }
  return { undoId, undoable: true }
}

export async function executeTool(
  deps: ServerDeps,
  actor: Actor,
  toolId: string,
  rawArgs: Record<string, unknown>,
  space: ActiveSpace = { kind: 'cloud' },
  context: ToolExecutionContext = {},
): Promise<unknown> {
  const tool = TOOLS.find((item) => item.id === toolId)
  if (!tool) throw new EabError(EC.NOT_FOUND, `工具不存在: ${toolId}`)
  const args = withActiveFileDefaults(tool.id, rawArgs, context.activeFile)
  if (!toolAllowedForActor(deps.db, actor, tool.id)) {
    throw new EabError(EC.FORBIDDEN, `当前角色不可使用工具「${tool.name}」`, {
      details: { toolId: tool.id, roles: actor.subject.roles ?? [] },
      hint: '请管理员在控制台「工具」页调整该工具的可用角色',
    })
  }
  requireScope(actor.subject, tool.scope)
  const chatMode = context.chatMode ?? 'craft'
  if (!toolAllowedInMode(tool.id, chatMode)) {
    throw new EabError(EC.FORBIDDEN, `当前是「${CHAT_MODE_LABEL[chatMode]}」模式，不能使用工具「${tool.name}」`, {
      details: { toolId: tool.id, mode: chatMode },
      hint: '需要动手改文件或执行命令时，先把会话切到「执行」模式再试',
    })
  }
  // 渠道回合（desktopAutoPick === false）按三级确认执行：
  // 只读直接跑；可逆写入直接跑并留审计；执行命令、不可逆动作、覆盖类写入与
  // 无法分类的插件工具必须逐次确认（审批单把参数哈希一起冻结，只能核销一次）。
  const channelTurn = context.desktopAutoPick === false
  const channelConfirm = channelTurn
    && channelConfirmLevelOf(tool, toolClassOf(tool.id)) === 'confirm'
  if (!toolAllowedInSpace(tool.id, space)) {
    throw new EabError(EC.FORBIDDEN, `工具 ${tool.id} 不属于当前文件空间`)
  }
  if (tool.id === 'terminal' && context.desktopOrigin !== true) {
    throw new EabError(EC.FORBIDDEN, '本机终端只在 EAB 桌面端可用，网页端不提供终端操作能力', {
      hint: '需要执行本机命令时，请打开 EAB 桌面客户端后在桌面端对话中操作。',
    })
  }
  if (tool.id === 'capability.run' && context.desktopOrigin !== true) {
    throw new EabError(EC.FORBIDDEN, '本机能力包只在 EAB 桌面端可用，网页端拿不到本机装了什么', {
      hint: '能力包装在桌面客户端那台电脑上；请打开 EAB 桌面端后在桌面端对话中调用。',
    })
  }

  // 连续瞬时失败先把同类调用挡住，避免每轮都重新撞同一个坏依赖。
  // 写工具在 open 期间同样 fail-closed；冷却结束后只放一个半开探针。
  const toolKey = breakerKey.tool(tool.id, actor.subject.companyId)
  const breakerDecision = runtimeBreaker.canAttempt(toolKey)
  if (!breakerDecision.allowed) {
    throw new EabError(EC.RATE_LIMITED, `工具「${tool.name}」连续失败，正在熔断冷却`, {
      details: { toolId: tool.id, retryAfterMs: breakerDecision.retryAfterMs },
      hint: '稍后会自动放行一个探针；现在请换用其他工具或先缩小任务范围。',
    })
  }

  // 高危工具先过审批门禁，再抢并发名额和资源锁：等待审批时不能占着工具槽位，
  // 否则一个没人点的审批会把整类工具卡死。
  const approvalMode: ToolApprovalMode =
    context.approval ?? (process.env.NODE_ENV === 'test' ? 'bypass' : 'defer')
  const operationApprovalMode = resolveTerminalApprovalMode(deps.db, context.sessionId, context.terminalApprovalMode)
  if (requiresToolApprovalForArgs(tool, args) || operationApprovalMode === 'always' || channelConfirm) {
    await ensureToolApproval(deps.db, actor.subject, tool, args, {
      mode: approvalMode,
      forceApproval: channelConfirm,
      terminalApprovalMode: operationApprovalMode,
      approvalId: context.approvalId,
      toolName: tool.name,
      messageId: context.messageId,
      sessionId: context.sessionId,
      runId: context.traceId,
      turnId: context.turnId,
      channel: context.channel,
      traceId: context.traceId,
      signal: context.signal,
      onPending: context.onApprovalPending,
    })
  } else if (channelTurn && !channelConfirm) {
    appendAudit(deps.db, {
      companyId: actor.subject.companyId,
      actorUserId: actor.subject.userId,
      action: 'tool.channel.auto_write',
      resourceType: 'tool',
      resourceId: tool.id,
      result: 'allow',
      detail: { toolId: tool.id, toolClass: toolClassOf(tool.id), channel: context.channel ?? null, turnId: context.turnId ?? null },
      channel: context.channel ?? 'im',
    })
  }

  const startedAt = Date.now()
  let toolRelease: (() => void) | null = null
  try {
    const lease = await acquireCoordinationSlot(`tool:${tool.id}`, {
      limit: toolConcurrencyLimit(tool, deps),
      ttlSec: 300,
      waitMs: deps.config.toolTimeoutMs ?? 30_000,
      queueLimit: deps.config.toolQueueLimit ?? 200,
      signal: context.signal,
    })
    // 从占到名额开始登记「正在执行」，随 release 一起注销（释放点只有一个，不会漏）。
    const inflight = beginToolInflight({ toolId: tool.id, channel: context.channel ?? null })
    toolRelease = () => {
      inflight.end()
      lease.release()
    }
  } catch (error) {
    recordToolRun(tool.id, Date.now() - startedAt, 'failed', 0)
    runtimeBreaker.noteFailure(toolKey, 'resource')
    if (error instanceof SemaphoreTimeoutError) {
      throw new EabError(EC.RATE_LIMITED, '工具并发已满，等待超时，请稍后重试', {
        details: { toolId: tool.id, timeoutMs: error.timeoutMs },
      })
    }
    if (error instanceof SemaphoreQueueFullError) {
      throw new EabError(EC.RATE_LIMITED, '工具排队已满，请稍后重试', {
        details: { toolId: tool.id, queueLimit: error.queueLimit },
      })
    }
    if (error instanceof LockAbortedError) {
      throw new EabError(EC.CONFLICT, '操作已取消')
    }
    throw error
  }

  const lockStartedAt = Date.now()
  const lockKey = tool.concurrency && tool.concurrency !== 'read'
    ? tool.lockKey?.(deps, actor, args, space) ?? null
    : null
  let release: (() => void) | null = null
  if (lockKey) {
    try {
      release = await toolResourceLocks.acquire(lockKey, {
        timeoutMs: 30_000,
        signal: context.signal,
      })
    } catch (error) {
      toolRelease?.()
      recordToolRun(tool.id, Date.now() - startedAt, 'failed', Date.now() - lockStartedAt)
      if (error instanceof LockTimeoutError) {
        throw new EabError(EC.CONFLICT, '资源正被其他 Agent 占用，等待超时，请稍后重试', {
          details: { resource: lockKey },
        })
      }
      if (error instanceof LockAbortedError) {
        throw new EabError(EC.CONFLICT, '操作已取消')
      }
      throw error
    }
  }
  const lockWaitMs = lockKey ? Date.now() - lockStartedAt : 0

  const operationKey = tool.idempotent
    ? resolveToolOperationKey({
        toolId: tool.id,
        args,
        turnId: context.turnId,
        idempotencyKey: context.idempotencyKey,
      })
    : null
  const effectScope: ToolOperationEffect = tool.id.startsWith('a2a.') || tool.id.startsWith('web.') || tool.id === 'browser'
    ? 'external'
    : tool.concurrency === 'write' || tool.concurrency === 'exclusive'
      ? 'write'
      : 'read'
  let operationId: string | null = null
  if (operationKey) {
    let start: ReturnType<typeof beginToolOperation>
    try {
      start = beginToolOperation({
        db: deps.db,
        companyId: actor.subject.companyId,
        userId: actor.subject.userId,
        toolId: tool.id,
        key: operationKey,
        effectScope,
      })
    } catch (error) {
      // 幂等表写入失败时不能把资源锁/工具名额留在手里。
      release?.()
      toolRelease?.()
      recordToolRun(tool.id, Date.now() - startedAt, 'failed', lockWaitMs)
      throw error
    }
    if (start.kind === 'replay') {
      release?.()
      toolRelease?.()
      runtimeBreaker.noteSuccess(toolKey)
      recordToolRun(tool.id, Date.now() - startedAt, 'replay', lockWaitMs)
      return start.result
    }
    if (start.kind === 'busy') {
      release?.()
      toolRelease?.()
      runtimeBreaker.noteFailure(toolKey, 'resource')
      recordToolRun(tool.id, Date.now() - startedAt, 'failed', lockWaitMs)
      throw new EabError(EC.CONFLICT, '同一操作正在执行，请稍后重试', {
        details: { toolId: tool.id, retryAfterMs: start.retryAfterMs },
      })
    }
    if (start.kind === 'reconcile') {
      release?.()
      toolRelease?.()
      runtimeBreaker.noteFailure(toolKey, 'unknown_side_effect')
      recordToolRun(tool.id, Date.now() - startedAt, 'failed', lockWaitMs)
      throw new EabError(EC.CONFLICT, start.message, {
        hint: '先让用户核对外部系统或工作区里的实际结果；确认未生效后才能换一个幂等键重试。',
        details: { toolId: tool.id, needsReconcile: true, operationId: start.id },
      })
    }
    operationId = start.id
  }

  if (tool.id === 'web.search' || tool.id === 'web.fetch' || tool.id === 'browser') {
    try {
      assertWebToolRateLimit(actor.subject.companyId, actor.subject.userId, tool.id)
    } catch (error) {
      release?.()
      toolRelease?.()
      if (operationId) failToolOperation(deps.db, operationId, error)
      recordToolRun(tool.id, Date.now() - startedAt, 'failed', lockWaitMs)
      throw error
    }
  }

  let toolStatus: 'ok' | 'failed' = 'ok'
  let toolErrorClass: string | null = null
  const toolTraceId = context.runtimeTraceId ?? context.traceId
  const toolSpanId = toolTraceId
    ? await startSpan(relationalStoreFor(deps.db), {
        traceId: toolTraceId,
        parentSpanId: context.traceParentId ?? null,
        runId: context.traceId ?? null,
        kind: 'tool',
        name: tool.name,
        toolId: tool.id,
        effectScope,
        attrs: { channel: context.channel ?? null, lockWaitMs },
      })
    : null
  let webAudit: { toolId: WebToolId; detail: Record<string, unknown> } | null = null
  try {
    let result: unknown
    const now = new Date()
    switch (tool.id) {
    case 'a2a.delegate': {
      const seconds = args.timeoutSeconds === undefined ? 120 : Number(args.timeoutSeconds)
      result = await delegateA2ATask({
        db: deps.db,
        dbPath: deps.config.dbPath,
        actor,
        peer: args.peer,
        prompt: args.prompt,
        skill: args.skill,
        contextId: args.contextId,
        traceId: context.traceId,
        timeoutMs: (Number.isFinite(seconds) ? seconds : 120) * 1_000,
        signal: context.signal,
      })
      break
    }
    case 'a2a.cancel':
      result = await cancelA2ADelegation({
        db: deps.db,
        dbPath: deps.config.dbPath,
        actor,
        delegationId: args.delegationId,
        timeoutMs: 30_000,
        signal: context.signal,
      })
      break
    case 'review.verdict': {
      if (!context.sessionId?.startsWith('agent:critic:')) {
        throw new EabError(EC.FORBIDDEN, '验收结论只能由独立验收员会话提交')
      }
      const verdict = String(args.verdict ?? '').trim().toLowerCase()
      if (verdict !== 'approve' && verdict !== 'reject') {
        throw new EabError(EC.VALIDATION, '验收结论必须是 approve 或 reject')
      }
      const reason = String(args.reason ?? '').replace(/\s+/g, ' ').trim()
      if (!reason) throw new EabError(EC.VALIDATION, '验收结论必须写明理由')
      const evidence = (Array.isArray(args.evidence) ? args.evidence : [])
        .map((item) => String(item ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 8)
      if (evidence.length === 0) throw new EabError(EC.VALIDATION, '验收结论至少需要 1 条具体证据')
      result = {
        accepted: true,
        verdict,
        reason: reason.slice(0, 2_000),
        evidence: evidence.map((item) => item.slice(0, 600)),
      }
      break
    }
    case 'plan.write': {
      if (!context.sessionId || context.sessionId.startsWith('agent:')) {
        throw new EabError(EC.VALIDATION, '任务计划只能由主 Agent 在用户对话会话内维护')
      }
      result = await writeAgentPlan(relationalStoreFor(deps.db), {
        companyId: actor.subject.companyId,
        userId: actor.person.id,
        sessionId: context.sessionId,
        traceId: context.traceId ?? null,
        planKey: args.planKey === undefined ? null : String(args.planKey),
        title: args.title === undefined ? null : String(args.title),
        taskId: context.workTaskId ?? null,
        steps: parsePlanStepsArgument(args.steps),
      })
      break
    }
    case 'plan.step': {
      if (!context.sessionId || context.sessionId.startsWith('agent:')) {
        throw new EabError(EC.VALIDATION, '任务计划只能由主 Agent 在用户对话会话内维护')
      }
      const status = String(args.status ?? '')
      if (!['pending', 'running', 'done', 'failed', 'skipped'].includes(status)) {
        throw new EabError(EC.VALIDATION, `计划步骤状态不合法: ${status || '空'}`)
      }
      result = await updateAgentPlanStep(relationalStoreFor(deps.db), {
        companyId: actor.subject.companyId,
        userId: actor.person.id,
        sessionId: context.sessionId,
        traceId: context.traceId ?? null,
        planKey: args.planKey === undefined ? null : String(args.planKey),
        seq: Number(args.seq),
        status: status as AgentPlanStepStatus,
        note: args.note === undefined ? null : String(args.note),
      })
      break
    }
    case 'agent.spawn':
      throw new EabError(EC.VALIDATION, 'agent.spawn 只能由对话 Agent 调度器执行')
    case 'agent.task':
      throw new EabError(EC.VALIDATION, 'agent.task 只能由对话 Agent 调度器执行')
    case 'agent.publish_artifact': {
      if (!context.agentTaskId || !context.agentTeam) {
        throw new EabError(EC.FORBIDDEN, '只有正在执行的子 Agent 任务可以登记产物')
      }
      const artifact = await publishAgentArtifact({
        db: deps.db,
        team: context.agentTeam,
        taskId: context.agentTaskId,
        companyId: actor.subject.companyId,
        userId: actor.person.id,
        workspaceRoot: userScopeDir(deps, actor.subject.companyId, actor.person.id),
        path: args.path === undefined ? undefined : String(args.path),
        fileId: args.fileId === undefined ? undefined : String(args.fileId),
        uri: args.uri === undefined ? undefined : String(args.uri),
        name: args.name === undefined ? undefined : String(args.name),
        mimeType: args.mimeType === undefined ? undefined : String(args.mimeType),
        preview: args.preview === undefined ? undefined : String(args.preview),
      })
      result = {
        ok: true,
        artifact,
        taskArtifactCount: context.agentTeam.listArtifacts(context.agentTaskId).length,
      }
      break
    }
    case 'tool.search':
      result = searchToolCatalog(
        deps.db,
        actor,
        space,
        String(args.query ?? ''),
        args.limit === undefined ? 8 : Number(args.limit),
        { desktopOrigin: context.desktopOrigin === true },
      )
      break
    case 'time.now':
      result = { iso: now.toISOString(), local: now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) }
      break
    case 'weather.now':
      result = await getWeather({
        location: String(args.location ?? ''),
        days: args.days === undefined ? undefined : Number(args.days),
      })
      break
    case 'web.search': {
      const query = String(args.query ?? '')
      webAudit = {
        toolId: 'web.search',
        detail: {
          query: query.slice(0, 120),
          site: args.site === undefined ? null : String(args.site).slice(0, 120),
          requestedCount: args.count === undefined ? null : Number(args.count),
        },
      }
      const searchResult = await searchWeb(
        {
          query,
          count: args.count === undefined ? undefined : Number(args.count),
          freshness:
            args.freshness === 'day' || args.freshness === 'week' || args.freshness === 'month'
              ? args.freshness
              : 'all',
          site: args.site === undefined ? undefined : String(args.site),
        },
        { env: effectiveWebSearchEnv(deps.config.dbPath) },
      )
      result = searchResult
      webAudit.detail = {
        ...webAudit.detail,
        provider: searchResult.provider,
        configured: searchResult.configured,
        total: searchResult.total,
      }
      break
    }
    case 'web.fetch': {
      const url = String(args.url ?? '')
      webAudit = {
        toolId: 'web.fetch',
        detail: {
          url: url.slice(0, 2_000),
          format: args.format === 'html' ? 'html' : 'text',
        },
      }
      const fetched = await webFetch({
        url,
        format: args.format === 'html' ? 'html' : 'text',
        maxChars: args.maxChars === undefined ? undefined : Number(args.maxChars),
        start: args.start === undefined ? undefined : Number(args.start),
      })
      result = fetched
      webAudit.detail = {
        ...webAudit.detail,
        finalUrl: fetched.finalUrl,
        title: fetched.title,
        chars: fetched.text.length,
        truncated: fetched.truncated,
      }
      break
    }
    case 'browser': {
      const status = browserStatus()
      if (!status.enabled) {
        throw new EabError(EC.VALIDATION, '内置浏览器已关闭', { hint: '让管理员设置 EAB_BROWSER_ENABLED=1' })
      }
      webAudit = {
        toolId: 'browser',
        detail: {
          action: String(args.action ?? ''),
          pageId: args.pageId === undefined ? null : String(args.pageId),
          url: args.url === undefined ? null : String(args.url).slice(0, 2_000),
        },
      }
      const browserPolicy = browserNetworkSettingsView()
      /**
       * 模型经常把界面上的 `eab-preview://project/<id>/index.html` 原样交给内置浏览器，
       * 这个协议内置浏览器打不开（原来是直接报“只支持 http/https 链接”）。
       * 这里把它翻成带票据的本机预览地址：票据绑公司+人+项目、10 分钟有效，
       * 页面用同一票据落 path 级 Cookie 取 css/js，不再需要工作台会话。
       */
      const previewTargetUrl = (raw: string): string | null => {
        if (!/^eab-preview:\/\//i.test(raw)) return null
        const rest = raw.replace(/^eab-preview:\/\//i, '').replace(/^\/+/, '').replace(/^project\//i, '')
        const slash = rest.indexOf('/')
        const projectId = (slash < 0 ? rest : rest.slice(0, slash)).split('?')[0] ?? ''
        const relPath = slash < 0 ? 'index.html' : rest.slice(slash + 1).split('?')[0] || 'index.html'
        if (!projectId) return null
        const ticket = issuePreviewTicket(deps.config.dbPath, {
          companyId: actor.subject.companyId,
          userId: actor.person.id,
          projectId,
        })
        const base = `http://127.0.0.1:${deps.config.port}`
        return `${base}/api/local-projects/${encodeURIComponent(projectId)}/preview/${relPath}?pt=${encodeURIComponent(ticket)}`
      }
      const incomingUrl = String(args.url ?? '').trim()
      if (incomingUrl && ['open', 'navigate'].includes(String(args.action ?? '').trim()) && /^eab-preview:/i.test(incomingUrl)) {
        const translated = previewTargetUrl(incomingUrl)
        if (!translated) {
          throw new EabError(EC.VALIDATION, `项目预览地址不完整：${incomingUrl}`, {
            hint: '格式是 eab-preview://project/<项目ID>/<文件路径>，缺项目 ID 或文件路径；请用项目列表里的完整地址。',
          })
        }
        args.url = translated
      }
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      const desktopAction = String(args.action ?? '').trim()
      const desktopBrowserActions = new Set([
        'open', 'snapshot', 'list', 'activate', 'click', 'type', 'press', 'scroll',
        'back', 'forward', 'reload', 'navigate', 'screenshot', 'close',
      ])
      if (desktopDeviceId && desktopBrowserActions.has(desktopAction)) {
        if (!['open', 'navigate'].includes(desktopAction) && args.url !== undefined && String(args.url).trim()) {
          throw new EabError(EC.VALIDATION, `action=${desktopAction} 不需要 url`)
        }
        let targetUrl = args.url === undefined ? undefined : String(args.url)
        if (desktopAction === 'open' || desktopAction === 'navigate') {
          if (!targetUrl || !targetUrl.trim()) throw new EabError(EC.VALIDATION, `${desktopAction} 需要 url`)
          targetUrl = (await assertPublicHttpUrl(targetUrl, {
            allowPrivateNetwork: browserPolicy.enabled,
            privateNetworkHosts: browserPolicy.enabled ? browserPolicy.allowedHosts : [],
            allowLocalPreview: true,
          })).href
        }
        const payload = await deps.desktopBridge!.browserCall<Record<string, unknown>>(
          actor.subject.companyId,
          actor.person.id,
          desktopDeviceId,
          {
            action: desktopAction,
            sessionId: context.sessionId ? String(context.sessionId) : undefined,
            url: targetUrl,
            pageId: args.pageId === undefined ? undefined : String(args.pageId),
            ref: args.ref === undefined ? undefined : String(args.ref),
            text: args.text === undefined ? undefined : String(args.text),
            key: args.key === undefined ? undefined : String(args.key),
            direction: args.direction === 'up' ? 'up' : 'down',
          },
          30_000,
        )
        let screenshot: { fileId: string; name: string; relPath: string; size: number; mime: string } | null = null
        if (typeof payload.screenshotBase64 === 'string' && payload.screenshotBase64) {
          const buffer = Buffer.from(payload.screenshotBase64, 'base64')
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const saved = saveUserWorkspaceFile(deps, actor, {
            relPath: `浏览器截图-${stamp}.png`,
            buffer,
            mime: 'image/png',
            channel: context.channel,
          })
          screenshot = {
            fileId: saved.id,
            name: saved.name,
            relPath: saved.relPath,
            size: saved.size,
            mime: saved.mime ?? 'image/png',
          }
        }
        const browserFields = { ...payload }
        delete browserFields.screenshotBase64
        delete browserFields.screenshotMime
        delete browserFields.screenshotWidth
        delete browserFields.screenshotHeight
        delete browserFields.tabs
        delete browserFields.activePageId
        delete browserFields.native
        const nativeResult = {
          action: desktopAction,
          pageId: typeof browserFields.pageId === 'string' ? browserFields.pageId : null,
          title: typeof browserFields.title === 'string' ? browserFields.title : null,
          url: typeof browserFields.url === 'string' ? browserFields.url : null,
          text: typeof browserFields.text === 'string' ? browserFields.text : null,
          elements: Array.isArray(browserFields.elements) ? browserFields.elements : [],
          screenshot,
          truncated: Boolean(browserFields.truncated),
          closed: Boolean(browserFields.closed),
          hint: typeof browserFields.hint === 'string' ? browserFields.hint : null,
          native: true,
          tabs: Array.isArray(payload.tabs) ? payload.tabs : undefined,
          activePageId: typeof payload.activePageId === 'string' ? payload.activePageId : undefined,
        }
        result = nativeResult
        webAudit.detail = {
          ...webAudit.detail,
          surface: 'desktop',
          deviceId: desktopDeviceId,
          action: desktopAction,
          url: nativeResult.url,
          title: nativeResult.title,
          elements: nativeResult.elements.length,
          screenshotFileId: screenshot?.fileId ?? null,
          closed: nativeResult.closed,
        }
        break
      }
      if (!desktopDeviceId && ['list', 'activate'].includes(desktopAction)) {
        throw new EabError(EC.CONFLICT, `action=${desktopAction} 只支持桌面端右侧浏览器`, {
          hint: '打开 EAB 桌面端并保持登录后重试；网页模式没有可列出的桌面标签页。',
        })
      }
      const browserResult = await executeBrowserAction(
        {
          action: String(args.action ?? '') as BrowserAction,
          url: args.url === undefined ? undefined : String(args.url),
          pageId: args.pageId === undefined ? undefined : String(args.pageId),
          ref: args.ref === undefined ? undefined : String(args.ref),
          text: args.text === undefined ? undefined : String(args.text),
          key: args.key === undefined ? undefined : String(args.key),
          direction: args.direction === 'up' ? 'up' : 'down',
          fullPage: args.fullPage === true,
        },
        {
          ownerKey: `${actor.subject.companyId}:${actor.subject.userId}`,
          signal: context.signal,
          allowPrivateNetwork: browserPolicy.enabled,
          privateNetworkHosts: browserPolicy.enabled ? browserPolicy.allowedHosts : [],
          saveScreenshot: (buffer, filename) => {
            const saved = saveUserWorkspaceFile(deps, actor, {
              relPath: filename,
              buffer,
              mime: 'image/png',
              channel: context.channel,
            })
            return {
              fileId: saved.id,
              name: saved.name,
              relPath: saved.relPath,
              size: saved.size,
              mime: saved.mime ?? 'image/png',
            }
          },
        },
      )
      result = browserResult
      webAudit.detail = {
        ...webAudit.detail,
        action: browserResult.action,
        url: browserResult.url,
        title: browserResult.title,
        elements: browserResult.elements.length,
        screenshotFileId: browserResult.screenshot?.fileId ?? null,
        privateAccess: browserPolicy.enabled,
        closed: browserResult.closed,
      }
      break
    }
    case 'computer': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) {
        throw new EabError(EC.CONFLICT, '桌面端电脑接管未连接', {
          hint: '电脑接管运行在 EAB 桌面客户端里；请打开桌面端并保持登录后重试。',
        })
      }
      const action = String(args.action ?? 'status').trim()
      const allowed = new Set([
        'status', 'screenshot', 'windows', 'focus', 'window', 'launch',
        'click', 'drag', 'scroll', 'type', 'key', 'clipboardRead', 'clipboardWrite', 'move',
        // D11 AX-first：axFind 按名称/AutomationId 找控件，axSnapshot 读整窗，再按 ref 走控件动作
        'axFind', 'axSnapshot', 'axInvoke', 'axClick', 'axSetValue', 'axFocus', 'axToggle', 'axSelect',
        // observe = 截一张图交给视觉模型转成文字，主模型不看图也知道界面上有什么
        'observe',
        // P2 独立桌面：在用户看不见的隐藏桌面上开工，不抢前台、不切屏
        'virtualCreate', 'virtualLaunch', 'virtualStatus', 'virtualProbe', 'virtualClose',
        // 经典菜单栏（记事本这类 Win32 菜单不在 UIA 里）：读菜单树 + WM_COMMAND 直接触发
        'menuList', 'menuClick',
        // 按需确认档里由助手自己发起的确认（只弹对话框、不执行动作）
        'confirm',
      ])
      if (!allowed.has(action)) throw new EabError(EC.VALIDATION, `不支持的电脑接管操作：${action}`)
      if (action === 'launch' && !String(args.target ?? '').trim()) {
        throw new EabError(EC.VALIDATION, 'action=launch 需要 target')
      }
      if (action === 'virtualLaunch' && !String(args.target ?? '').trim()) {
        throw new EabError(EC.VALIDATION, 'action=virtualLaunch 需要 target（exe 或文件路径）')
      }
      if (action === 'type' && args.text === undefined) {
        throw new EabError(EC.VALIDATION, 'action=type 需要 text')
      }
      if (action === 'axSetValue' && args.text === undefined) {
        throw new EabError(EC.VALIDATION, 'action=axSetValue 需要 text')
      }
      if (['axInvoke', 'axClick', 'axSetValue', 'axFocus', 'axToggle', 'axSelect'].includes(action)
        && !String(args.ref ?? '').trim()) {
        throw new EabError(EC.VALIDATION, `action=${action} 需要 ref（axSnapshot 返回的元素编号，如 e3）`)
      }
      if (action === 'axFind'
        && !String(args.query ?? '').trim()
        && !String(args.automationId ?? '').trim()
        && !String(args.controlType ?? '').trim()) {
        throw new EabError(EC.VALIDATION, 'action=axFind 需要 query（控件名）或 automationId / controlType')
      }
      if (action === 'axSelect' && !String(args.option ?? '').trim()) {
        throw new EabError(EC.VALIDATION, 'action=axSelect 需要 option（要选中的项目名）')
      }
      if (action === 'key' && !String(args.key ?? '').trim()) {
        throw new EabError(EC.VALIDATION, 'action=key 需要 key')
      }
      if (action === 'window' && !String(args.state ?? '').trim()) {
        throw new EabError(EC.VALIDATION, 'action=window 需要 state')
      }
      if (action === 'menuClick' && !String(args.menu ?? '').trim() && args.menuId === undefined) {
        throw new EabError(EC.VALIDATION, 'action=menuClick 需要 menu（形如「格式/自动换行」）或 menuId')
      }
      const numeric = (value: unknown): number | undefined => {
        if (value === undefined || value === null || value === '') return undefined
        const parsed = Number(value)
        return Number.isFinite(parsed) ? parsed : undefined
      }
      // observe 在桌面端没有同名动作：翻译成「截图」并强制补一张图，回来再交给视觉模型。
      let bridgeAction = action === 'observe' ? 'screenshot' : action
      // EAB 桌面端内置虚拟桌面：不需要用户在“执行位置”里选。GUI 动作默认落 isolated，
      // 只有用户明确要求看/操作当前屏幕时，模型才显式传 current。
      const requestedDesktopMode = String(args.desktop ?? '').trim().toLowerCase()
      if (requestedDesktopMode && requestedDesktopMode !== 'isolated' && requestedDesktopMode !== 'current') {
        throw new EabError(EC.VALIDATION, 'desktop 只能是 current 或 isolated')
      }
      const useIsolated = requestedDesktopMode !== 'current'
      // 默认在虚拟桌面时，模型常按老习惯调 launch/windows；这里直接改写成宿主动作，
      // 免得 launch 在用户当前桌面起进程、windows 又看不到隐藏桌面，白烧工具轮次。
      if (useIsolated) {
        if (bridgeAction === 'launch') bridgeAction = 'virtualLaunch'
        if (bridgeAction === 'windows') bridgeAction = 'virtualStatus'
      }
      // 会话「操作授权」随请求下发：桌面端只有在本地也登记过同一会话的授权时才把它算进来，
      // 这样胶囊档位能免去再开电脑接管，但网页端远程改会话不能绕过本机授权。
      const approvalMode = resolveTerminalApprovalMode(deps.db, context.sessionId, context.terminalApprovalMode)
      // 电脑动作授权预检：网页 wait 回合里，历史 always 档仍在这里挂一张授权卡逐条问；
      // 按需确认（smart）不挂卡——那一档的口径是“助手自己判断要不要问”，要问就走 action=confirm。
      let controlDecision: ControlDecisionResult | null = null
      if (
        action !== 'status' &&
        action !== 'confirm' &&
        context.approval !== 'bypass' &&
        approvalMode !== 'allow' &&
        approvalMode !== 'smart' &&
        context.approval === 'wait'
      ) {
        const controlRequest = createPendingControlApproval(deps.db, actor.subject, {
          action,
          argsSummary: summarizeToolArgs(args),
          sessionId: context.sessionId,
          messageId: context.messageId,
          runId: context.traceId,
          turnId: context.turnId,
          channel: context.channel,
        })
        await context.onApprovalPending?.({
          approvalId: controlRequest.approvalId,
          toolId: COMPUTER_CONTROL_TOOL_ID,
          toolName: '电脑接管授权',
          risk: 'exec',
          argsSummary: controlRequest.argsSummary,
          expiresAt: controlRequest.expiresAt,
          messageId: controlRequest.messageId,
          sessionId: controlRequest.sessionId,
          runId: controlRequest.runId,
          turnId: controlRequest.turnId,
          channel: controlRequest.channel,
        })
        controlDecision = await waitForControlDecision(deps.db, actor.subject, controlRequest.approvalId, context.signal)
      }
      // 授权通过后重读会话档位：session 档 decide 已把会话落 allow，本次动作按最新档位下发，
      // 不能继续沿用挂起前解析的旧 smart，否则桌面端双保险第一关仍会把本次动作挡下。
      const approvalModeResolved = resolveTerminalApprovalMode(deps.db, context.sessionId, context.terminalApprovalMode)
      // once（仅本次）：带一次性凭证透传，桌面端命中内存 grant 后收口核销；session 档维持会话档位。
      const oneShotGrantId = controlDecision?.scope === 'once' ? controlDecision.grantId : null
      const approvalModeForBridge = controlDecision?.scope === 'once' ? 'once' : approvalModeResolved
      const payloadArgs: Record<string, unknown> = {
        action: bridgeAction,
        sessionId: context.sessionId ? String(context.sessionId) : '',
        approvalMode: approvalModeForBridge,
        oneShotGrantId: oneShotGrantId ?? undefined,
        desktop: useIsolated ? 'isolated' : 'current',
        desktopName: args.desktopName === undefined ? undefined : String(args.desktopName).slice(0, 60),
        x: numeric(args.x),
        y: numeric(args.y),
        fromX: numeric(args.fromX),
        fromY: numeric(args.fromY),
        toX: numeric(args.toX),
        toY: numeric(args.toY),
        windowId: numeric(args.windowId),
        pid: numeric(args.pid),
        count: numeric(args.count),
        delta: numeric(args.delta),
        window: args.window === undefined ? undefined : String(args.window).slice(0, 200),
        state: args.state === undefined ? undefined : String(args.state),
        target: args.target === undefined ? undefined : String(args.target).slice(0, 500),
        arguments: args.arguments === undefined ? undefined : String(args.arguments).slice(0, 2000),
        cwd: args.cwd === undefined ? undefined : String(args.cwd).slice(0, 500),
        button: args.button === undefined ? undefined : String(args.button),
        key: args.key === undefined ? undefined : String(args.key).slice(0, 120),
        text: args.text === undefined ? undefined : String(args.text).slice(0, 10_000),
        enter: args.enter === true,
        ref: args.ref === undefined ? undefined : String(args.ref).slice(0, 20),
        option: args.option === undefined ? undefined : String(args.option).slice(0, 120),
        menu: args.menu === undefined ? undefined : String(args.menu).slice(0, 160),
        menuId: numeric(args.menuId),
        maxElements: numeric(args.maxElements),
        depth: numeric(args.depth),
        displayId: numeric(args.displayId),
        mode: args.mode === undefined ? undefined : String(args.mode).slice(0, 20),
        inputMethod: args.inputMethod === undefined ? undefined : String(args.inputMethod).slice(0, 20),
        noFocus: args.noFocus === undefined ? undefined : args.noFocus === true,
        maxDimension: numeric(args.maxDimension) ?? (action === 'observe' ? 1600 : undefined),
        observe: args.observe === true || action === 'observe',
        // 按需确认档里助手自己发起的确认：原样带到本机，由桌面端弹一次系统确认框。
        reason: args.reason === undefined ? undefined : String(args.reason).slice(0, 400),
        detail: args.detail === undefined ? undefined : String(args.detail).slice(0, 800),
      }
      const raw = await deps.desktopBridge!.computerCall<Record<string, unknown>>(
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        payloadArgs,
        30_000,
      )
      const payload = { ...raw }
      let screenshot: { fileId: string; name: string; relPath: string; size: number; mime: string } | null = null
      let screenshotBuffer: Buffer | null = null
      if (typeof payload.screenshotBase64 === 'string' && payload.screenshotBase64) {
        const buffer = Buffer.from(payload.screenshotBase64, 'base64')
        screenshotBuffer = buffer
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
        const saved = saveUserWorkspaceFile(deps, actor, {
          relPath: `电脑截图-${stamp}.png`,
          buffer,
          mime: 'image/png',
          channel: context.channel,
        })
        screenshot = {
          fileId: saved.id,
          name: saved.name,
          relPath: saved.relPath,
          size: saved.size,
          mime: saved.mime ?? 'image/png',
        }
      }
      delete payload.screenshotBase64
      // observe：把这张图换成文字再交给主模型。主模型看不到图，坐标要能直接用于 click。
      let observation: Record<string, unknown> | null = null
      if (action === 'observe') {
        const visual: Record<string, unknown> = !screenshotBuffer
          ? { unavailable: '桌面端没有返回截图；请确认电脑接管已开启后重试，或改用 axSnapshot。' }
          : { ...(await observeDesktopScreenshot(
            deps.db,
            deps.config.dbPath,
            actor.subject.companyId,
            screenshotBuffer,
            {
              width: Number(payload.screenshotWidth) || 0,
              height: Number(payload.screenshotHeight) || 0,
              userId: actor.person.id,
            },
          )) }
        observation = visual
        // 没有能看图的模型时退回 UIA：辅助功能树不依赖模型能力，是当前唯一稳的「看清楚界面」通道。
        if (typeof visual.unavailable === 'string') {
          try {
            const snapshot = await deps.desktopBridge!.computerCall<Record<string, unknown>>(
              actor.subject.companyId,
              actor.person.id,
              desktopDeviceId,
              {
                action: 'axSnapshot',
                sessionId: context.sessionId ? String(context.sessionId) : '',
                maxElements: 160,
                depth: 12,
                desktop: useIsolated ? 'isolated' : 'current',
                desktopName: payloadArgs.desktopName,
              },
              35_000,
            )
            const rendered = renderUiSnapshotText(snapshot as UiSnapshotPayload)
            observation = {
              source: 'uia',
              text: rendered.text,
              title: String(snapshot.title || ''),
              count: Number(snapshot.count) || 0,
              note: '这次没有能看图的模型，用系统控件树（UIA）描述界面：ref 可直接给 axInvoke / axSetValue / axFocus，坐标是元素中心点可给 click。',
            }
          } catch (err) {
            observation = {
              ...visual,
              uiaError: String((err as Error)?.message || err).slice(0, 200),
            }
          }
        }
      }
      result = {
        ...payload,
        screenshot,
        ...(observation ? { observation } : {}),
        surface: 'desktop',
        deviceId: desktopDeviceId,
      }
      break
    }
    case 'fs.search': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) {
        throw new EabError(EC.CONFLICT, '本机文件服务未连接', {
          hint: '搜索本机文件要通过 EAB 桌面客户端执行；请打开桌面端并保持登录后重试。',
        })
      }
      const budget = Math.min(30_000, Math.max(500, Number(args.timeBudgetMs) || 8000))
      const payload = await deps.desktopBridge!.call<Record<string, unknown>>(
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        'fsSearch',
        '',
        {
          query: args.query === undefined ? '' : String(args.query).slice(0, 200),
          path: args.path === undefined ? '' : String(args.path).slice(0, 500),
          ext: args.ext === undefined ? '' : String(args.ext).slice(0, 20),
          minSize: Number.isFinite(Number(args.minSize)) ? Number(args.minSize) : undefined,
          maxSize: Number.isFinite(Number(args.maxSize)) ? Number(args.maxSize) : undefined,
          modifiedAfter: Number.isFinite(Number(args.modifiedAfter)) ? Number(args.modifiedAfter) : undefined,
          maxDepth: Number.isFinite(Number(args.maxDepth)) ? Number(args.maxDepth) : undefined,
          limit: Number.isFinite(Number(args.limit)) ? Number(args.limit) : undefined,
          includeDirs: args.includeDirs === true,
          timeBudgetMs: budget,
        },
        budget + 20_000,
      )
      result = { ...payload, surface: 'desktop', deviceId: desktopDeviceId }
      break
    }
    case 'fs.mkdir': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      result = await deps.desktopBridge!.call(
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        'fsMkdir',
        '',
        { path: String(args.path ?? '').slice(0, 500) },
        30_000,
      )
      break
    }
    case 'fs.copy':
    case 'fs.move': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      const from = String(args.from ?? '').slice(0, 500)
      const to = String(args.to ?? '').slice(0, 500)
      if (!from || !to) throw new EabError(EC.VALIDATION, 'fs.copy / fs.move 需要 from 和 to 两个绝对路径')
      result = await deps.desktopBridge!.call(
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        toolId === 'fs.move' ? 'fsMove' : 'fsCopy',
        '',
        { from, to, overwrite: args.overwrite === true },
        120_000,
      )
      break
    }
    case 'fs.trash': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      const target = String(args.path ?? '').trim()
      if (!target) throw new EabError(EC.VALIDATION, 'fs.trash 需要 path')
      result = await trashMachineEntry(
        deps,
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        target,
      )
      break
    }
    case 'fs.stat': {
      const target = String(args.path ?? '').trim()
      if (!target) throw new EabError(EC.VALIDATION, 'fs.stat 需要 path')
      const describe = (info: Awaited<ReturnType<typeof statProjectEntry>>) => ({
        ...info,
        // 秒级时间戳模型读不懂，工具出口统一换成 ISO；内部字段仍是毫秒数。
        updatedAt: new Date(info.updatedAt).toISOString(),
        createdAt: new Date(info.createdAt).toISOString(),
        wrote: false,
      })
      if (!looksLikeAbsolutePath(target)) {
        if (space.kind !== 'local') {
          throw new EabError(EC.VALIDATION, 'fs.stat 只用于本机文件或本地项目文件', {
            hint: '云空间文件的大小与时间在文件列表里；这里请传本机绝对路径，或当前本地项目内的相对路径。',
          })
        }
        result = describe(
          await statProjectEntry(deps, localProjectForSpace(space), actor.subject.companyId, actor.person.id, target),
        )
        break
      }
      const deviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!deviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      result = describe(
        await statMachineEntry(deps, actor.subject.companyId, actor.person.id, deviceId, target),
      )
      break
    }
    case 'fs.list': {
      const target = String(args.path ?? '').trim()
      if (!target) throw new EabError(EC.VALIDATION, 'fs.list 需要 path')
      const limit = Number(args.limit ?? 0) > 0 ? Math.trunc(Number(args.limit)) : undefined
      const asListing = (data: {
        path: string
        parent?: string | null
        entries: unknown[]
        total?: number
        truncated: boolean
        hiddenSensitive?: number
      }) => ({
        path: data.path,
        parent: data.parent ?? null,
        total: data.total ?? data.entries.length,
        truncated: data.truncated,
        hiddenSensitive: data.hiddenSensitive ?? 0,
        entries: data.entries.map((raw) => {
          const entry = raw as { name: string; path: string; type: string; size: number; updatedAt: number }
          return {
            ...entry,
            updatedAt: entry.updatedAt ? new Date(entry.updatedAt).toISOString() : null,
          }
        }),
        wrote: false,
      })
      if (!looksLikeAbsolutePath(target)) {
        if (space.kind !== 'local') {
          throw new EabError(EC.VALIDATION, 'fs.list 只用于本机文件夹或本地项目文件夹', {
            hint: '云空间文件列表在前端已有视图；这里请传本机绝对路径，或当前本地项目内的相对路径。',
          })
        }
        result = asListing(
          await listProjectEntries(
            deps,
            localProjectForSpace(space),
            actor.subject.companyId,
            actor.person.id,
            target,
            { depth: 1, limit },
          ),
        )
        break
      }
      const deviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!deviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      result = asListing(
        await listMachineDirEntries(deps, actor.subject.companyId, actor.person.id, deviceId, target, { limit }),
      )
      break
    }
    case 'fs.read': {
      const target = String(args.path ?? '').trim()
      if (!target) throw new EabError(EC.VALIDATION, 'fs.read 需要 path')
      const maxBytes = Number(args.maxBytes ?? 0) > 0 ? Math.trunc(Number(args.maxBytes)) : undefined
      const offsetBytes = Number(args.offsetBytes ?? 0) > 0 ? Math.trunc(Number(args.offsetBytes)) : 0
      if (!looksLikeAbsolutePath(target)) {
        if (space.kind !== 'local') {
          throw new EabError(EC.VALIDATION, 'fs.read 只用于本机文本文件或本地项目文件', {
            hint: '云空间文档用 office.* 系列工具读；这里请传本机绝对路径，或当前本地项目内的相对路径。',
          })
        }
        const range = await readProjectText(
          deps,
          localProjectForSpace(space),
          actor.subject.companyId,
          actor.person.id,
          target,
          { offset: 1, limit: 2000 },
        )
        result = { ...range, encoding: 'utf-8', offsetBytes: 0, wrote: false }
        break
      }
      const deviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!deviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      result = {
        ...(await readMachineTextFile(
          deps,
          actor.subject.companyId,
          actor.person.id,
          deviceId,
          target,
          { offsetBytes, maxBytes },
        )),
        wrote: false,
      }
      break
    }
    case 'fs.archive': {
      const from = String(args.from ?? '').trim()
      const to = String(args.to ?? '').trim()
      if (!from || !to) throw new EabError(EC.VALIDATION, 'fs.archive 需要 from 和 to')
      if (!looksLikeAbsolutePath(to)) {
        throw new EabError(EC.VALIDATION, '压缩包必须落在本机绝对路径', {
          hint: '输出路径请写绝对路径，例如 D:\\下载\\资料.zip。',
        })
      }
      if (!/\.(zip|tar|tgz|tar\.gz)$/i.test(to)) {
        throw new EabError(EC.VALIDATION, '只支持 .zip / .tar / .tar.gz', {
          hint: '需要 7z、rar 请先用 7-Zip 转换；EAB 不假装支持这些格式。',
        })
      }
      const deviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!deviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      const sourcePath = looksLikeAbsolutePath(from)
        ? from
        : (() => {
            if (space.kind !== 'local') {
              throw new EabError(EC.VALIDATION, '相对路径只在本地项目里可用', {
                hint: '云空间文件请传本机绝对路径，或切到本地项目。',
              })
            }
            return join(localProjectForSpace(space).rootPath, from)
          })()
      result = await archiveMachinePathEntry(
        deps,
        actor.subject.companyId,
        actor.person.id,
        deviceId,
        sourcePath,
        to,
        { overwrite: args.overwrite === true, opId: `op_${ulid()}` },
      )
      break
    }
    case 'fs.unpack': {
      const from = String(args.from ?? '').trim()
      if (!from) throw new EabError(EC.VALIDATION, 'fs.unpack 需要 from')
      if (!looksLikeAbsolutePath(from)) {
        throw new EabError(EC.VALIDATION, '解压需要压缩包的本机绝对路径', {
          hint: '例如 D:\\下载\\资料.zip。',
        })
      }
      const to = String(args.to ?? '').trim()
      if (to && !looksLikeAbsolutePath(to)) {
        throw new EabError(EC.VALIDATION, '解压目标必须是本机绝对路径', {
          hint: '不传 to 时默认解到压缩包同名的文件夹。',
        })
      }
      const deviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!deviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      result = await unpackMachineArchive(
        deps,
        actor.subject.companyId,
        actor.person.id,
        deviceId,
        from,
        to || undefined,
        { opId: `op_${ulid()}` },
      )
      break
    }
    case 'task.rollback': {
      const store = relationalStoreFor(deps.db)
      const taskId = String(args.taskId ?? context.workTaskId ?? '').trim()
      if (!taskId) {
        throw new EabError(EC.VALIDATION, '当前会话没有绑定任务，无法按任务撤回', {
          hint: '可以直接传 opId 撤一条，或在工作任务会话里再试。',
        })
      }
      const task = await getWorkTask(store, actor.subject.companyId, actor.person.id, taskId)
      if (!task) throw new EabError(EC.NOT_FOUND, '工作任务不存在')
      const opId = String(args.opId ?? '').trim()
      let changes = []
      if (opId) {
        const one = await getWorkTaskChangeByOp(store, taskId, opId)
        if (!one) throw new EabError(EC.NOT_FOUND, '这个任务里没有这条改动记录')
        changes = [one]
      } else {
        changes = await listWorkTaskChanges(store, taskId, { status: 'active' })
      }
      if (!changes.length) {
        // 已经撤过的要区分开：否则用户会以为系统没看见那批改动。
        const undoneBefore = opId ? [] : await listWorkTaskChanges(store, taskId, { status: 'undone' })
        result = {
          taskId,
          total: 0,
          undone: 0,
          failed: 0,
          items: [],
          alreadyUndone: undoneBefore.length,
          summary: undoneBefore.length
            ? `这个任务改过的 ${undoneBefore.length} 条文件改动已经撤回过，没有新的待撤回改动`
            : '这个任务没有待撤回的文件改动',
        }
        break
      }
      const onlineDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      const items: Array<Record<string, unknown>> = []
      let undone = 0
      let failed = 0
      for (const change of changes) {
        const deviceId = change.deviceId || onlineDeviceId || ''
        if (!deviceId) {
          failed += 1
          items.push({ opId: change.opId, path: change.path, status: 'failed', reason: '本机文件服务未连接' })
          await markWorkTaskChange(store, change.id, 'failed', '本机文件服务未连接', null)
          continue
        }
        try {
          const undo = await undoDesktopChange(
            deps,
            actor.subject.companyId,
            actor.person.id,
            deviceId,
            change.opId,
          )
          if (undo.failed.length > 0 || undo.undoable === false) {
            failed += 1
            const reason = undo.failed[0]?.reason ?? '有文件没能还原'
            items.push({ opId: change.opId, path: change.path, status: 'failed', reason })
            await markWorkTaskChange(store, change.id, 'failed', reason, null)
            continue
          }
          undone += 1
          items.push({
            opId: change.opId,
            path: change.path,
            status: 'undone',
            restored: undo.restored.length,
          })
          await markWorkTaskChange(store, change.id, 'undone', `恢复 ${undo.restored.length} 项`)
        } catch (error) {
          const code = error instanceof EabError ? error.code : EC.INTERNAL
          const reason = error instanceof EabError ? error.message : String((error as Error)?.message ?? error)
          failed += 1
          items.push({ opId: change.opId, path: change.path, status: 'failed', reason })
          await markWorkTaskChange(store, change.id, code === EC.NOT_FOUND ? 'expired' : 'failed', reason, null)
        }
      }
      result = {
        taskId,
        total: changes.length,
        undone,
        failed,
        items,
        summary: `已撤回 ${undone} 条${failed ? `，${failed} 条没撤成` : ''}`,
      }
      break
    }
    case 'fs.undo': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      const opId = String(args.opId ?? '').trim()
      if (!opId) throw new EabError(EC.VALIDATION, 'fs.undo 需要 opId（写入结果里的 undoId）')
      const undone = await undoDesktopChange(
        deps,
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        opId,
      )
      result = {
        ...undone,
        wrote: true,
        summary: undone.alreadyUndone
          ? '这批改动之前已经撤回过了，没有重复执行'
          : `已恢复 ${undone.restored.length} 项${undone.failed.length ? `，${undone.failed.length} 项没恢复` : ''}`,
      }
      break
    }
    case 'fs.batch': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
      const action = (String(args.action ?? 'plan').trim().toLowerCase() || 'plan')
      const overwrite = args.overwrite === true
      if (action === 'plan') {
        const ops = normalizeFsBatchOps(args.ops)
        const planned = await planMachineBatch(
          deps,
          actor.subject.companyId,
          actor.person.id,
          desktopDeviceId,
          ops,
          { overwrite },
        )
        const planId = `bp_${ulid()}`
        pruneFsBatchPlans()
        fsBatchPlans.set(planId, {
          ops,
          overwrite,
          userId: actor.subject.userId,
          companyId: actor.subject.companyId,
          expiresAt: Date.now() + FS_BATCH_PLAN_TTL_MS,
        })
        result = {
          ...planned,
          planId,
          expiresAt: Date.now() + FS_BATCH_PLAN_TTL_MS,
          hint:
            planned.conflicts > 0
              ? `有 ${planned.conflicts} 条冲突，先把原因告诉用户，改完清单重新 plan，不要直接 apply`
              : '清单无冲突；把要动的文件数报给用户确认后，带 planId 执行 action=apply',
        }
        break
      }
      if (action === 'apply') {
        const planId = String(args.planId ?? '').trim()
        if (!planId) throw new EabError(EC.VALIDATION, 'apply 需要 planId；先 action=plan 拿清单')
        const plan = fsBatchPlans.get(planId)
        if (!plan || plan.companyId !== actor.subject.companyId || plan.userId !== actor.subject.userId) {
          throw new EabError(EC.NOT_FOUND, '预演清单不存在或已失效，请重新 plan', {
            hint: '预演清单只保留 10 分钟，且只能被发起人执行。',
          })
        }
        if (plan.expiresAt < Date.now()) {
          fsBatchPlans.delete(planId)
          throw new EabError(EC.CONFLICT, '预演清单已过期，请重新 plan 后再执行')
        }
        const applied = await applyMachineBatch(
          deps,
          actor.subject.companyId,
          actor.person.id,
          desktopDeviceId,
          plan.ops,
          { overwrite: plan.overwrite, opId: `op_${ulid()}` },
        )
        fsBatchPlans.delete(planId)
        result = { ...applied, planId, wrote: true }
        break
      }
      if (action === 'rollback') {
        const undoId = String(args.undoId ?? '').trim()
        if (!undoId) throw new EabError(EC.VALIDATION, 'rollback 需要 undoId（apply 结果里的那个）')
        const undone = await undoDesktopChange(
          deps,
          actor.subject.companyId,
          actor.person.id,
          desktopDeviceId,
          undoId,
        )
        result = {
          ...undone,
          wrote: true,
          summary: undone.alreadyUndone
            ? '这批改动之前已经撤回过了'
            : `整批回滚：恢复 ${undone.restored.length} 项${undone.failed.length ? `，${undone.failed.length} 项失败` : ''}`,
        }
        break
      }
      throw new EabError(EC.VALIDATION, 'action 只能是 plan、apply 或 rollback')
    }
    case 'terminal': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) {
        throw new EabError(EC.CONFLICT, '桌面端终端未连接', {
          hint: '本机终端运行在 EAB 桌面客户端里；请打开桌面端并保持登录后重试。',
        })
      }
      const conversationId = String(context.sessionId || '').trim()
      if (!conversationId) throw new EabError(EC.VALIDATION, '当前对话还没有会话标识，不能绑定终端')
      const action = String(args.action ?? 'run').trim().toLowerCase()
      const allowed = new Set([
        'run', 'open', 'ensure', 'read', 'send', 'input', 'interrupt', 'ctrl-c', 'snapshot', 'close', 'restart',
      ])
      if (!allowed.has(action)) throw new EabError(EC.VALIDATION, `不支持的终端操作：${action}`)
      if (action === 'run' && !String(args.command ?? '').trim()) {
        throw new EabError(EC.VALIDATION, 'action=run 需要 command')
      }
      if (['send', 'input'].includes(action) && args.data === undefined) {
        throw new EabError(EC.VALIDATION, 'action=send 需要 data')
      }
      const timeoutMs = Math.min(300_000, Math.max(5_000, Number(args.timeoutMs) || 120_000))
      const tailLines = Math.min(400, Math.max(10, Number(args.tailLines) || 80))
      const bridgeTimeout = action === 'run' && !args.detached ? timeoutMs + 15_000 : 45_000
      const payload = await deps.desktopBridge!.terminalCall<Record<string, unknown>>(
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        {
          action,
          sessionId: conversationId,
          command: args.command === undefined ? undefined : String(args.command),
          text: args.data === undefined ? undefined : String(args.data),
          enter: args.enter !== false,
          timeoutMs,
          detached: args.detached === true,
          cwd: args.cwd === undefined ? undefined : String(args.cwd),
          cols: args.cols === undefined ? undefined : Number(args.cols),
          rows: args.rows === undefined ? undefined : Number(args.rows),
          // 终端读接口按字符截断；按行换算成字符预算，避免把整段滚动历史塞进模型上下文。
          tailChars: Math.min(80_000, Math.max(2_000, tailLines * 220)),
        },
        bridgeTimeout,
      )
      result = payload
      break
    }
    case 'capability.run': {
      const desktopDeviceId = await resolveDesktopDeviceForContext(deps, { companyId: actor.subject.companyId, userId: actor.person.id }, context)
      if (!desktopDeviceId) {
        throw new EabError(EC.CONFLICT, '桌面端能力包服务未连接', {
          hint: '能力包只能在装它的那台电脑上跑；请打开 EAB 桌面端并保持登录后重试。',
        })
      }
      // 只认注册时上报、且目录仍在的包：卸掉之后模型拿旧 id 来调，要给出可读的失败而不是超时。
      const installed = (deps.desktopBridge?.capabilitiesFor(
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
      ) ?? []).filter((item) => item.present)
      const action = String(args.action ?? 'list').trim().toLowerCase()
      if (action === 'list') {
        result = {
          packages: installed.map((item) => ({
            id: item.id,
            name: item.name,
            version: item.version,
            publisher: item.publisher,
            description: item.description,
            timeoutMs: item.timeoutMs,
            permissions: item.permissions,
          })),
        }
        break
      }
      if (action !== 'run') throw new EabError(EC.VALIDATION, `不支持的能力包操作：${action}`)
      const capabilityId = String(args.id ?? '').trim()
      if (!capabilityId) throw new EabError(EC.VALIDATION, 'action=run 需要 id；先 action=list 拿已装清单')
      const installedTarget = installed.find((item) => item.id === capabilityId)
      if (!installedTarget) {
        throw new EabError(EC.NOT_FOUND, `这台电脑上没装能力包 ${capabilityId}`, {
          hint: installed.length
            ? `已装：${installed.map((item) => item.id).join('、')}；从里面选一个，或让用户去「设置 → 本地能力」安装。`
            : '本机还没有能力包；请用户在「设置 → 本地能力」安装后再调用。',
        })
      }
      const extraArgs = Array.isArray(args.args) ? args.args.map((value) => String(value)) : []
      const timeoutMs = Math.min(
        600_000,
        Math.max(1_000, Number(args.timeoutMs) || Number(installedTarget.timeoutMs) || 120_000),
      )
      const payload = await deps.desktopBridge!.capabilityCall<Record<string, unknown>>(
        actor.subject.companyId,
        actor.person.id,
        desktopDeviceId,
        { id: capabilityId, args: extraArgs, timeoutMs },
        timeoutMs + 15_000,
      )
      result = payload
      break
    }
    case 'schedule.create':
      result = createSchedule(
        deps.db,
        actor,
        {
          title: args.title === undefined ? undefined : String(args.title),
          prompt: String(args.prompt ?? ''),
          mode: String(args.mode ?? ''),
          at: args.at === undefined ? undefined : String(args.at),
          time: args.time === undefined ? undefined : String(args.time),
          days: args.days === undefined ? undefined : String(args.days),
          intervalMinutes: args.intervalMinutes === undefined ? undefined : String(args.intervalMinutes),
          intervalValue: args.intervalValue === undefined ? undefined : String(args.intervalValue),
          intervalUnit: args.intervalUnit === undefined ? undefined : String(args.intervalUnit),
          startAt: args.startAt === undefined ? undefined : String(args.startAt),
          afterSeconds: args.afterSeconds === undefined ? undefined : String(args.afterSeconds),
          everySeconds: args.everySeconds === undefined ? undefined : String(args.everySeconds),
          timezone: args.timezone === undefined ? undefined : String(args.timezone),
          channel: args.channel === undefined ? undefined : String(args.channel),
        },
        { sessionId: context.sessionId, channel: context.channel === 'dingtalk' ? 'dingtalk' : 'web' },
      )
      break
    case 'schedule.list':
      result = {
        schedules: listSchedules(deps.db, actor, args.status === undefined ? undefined : String(args.status)),
      }
      break
    case 'schedule.delete': {
      const id = String(args.id ?? '').trim()
      if (!id) throw new EabError(EC.VALIDATION, 'id 不能为空')
      result = removeSchedule(deps.db, actor, id)
      break
    }
    case 'math.eval': {
      const expression = String(args.expression ?? '').trim()
      const rawValues = Array.isArray(args.values) ? args.values : []
      if (!expression && !rawValues.length) {
        throw new EabError(EC.VALIDATION, '请提供 expression 或 values')
      }
      if (rawValues.length) {
        // 两项数字的“汇总”几乎都是把合计/条数又当成了两条记录（实测 [195.86,20] 被加成 215.86）；
        // 两项运算一律走 expression，values 只接受真正的明细序列。
        if (rawValues.length < 3) {
          throw new EabError(EC.VALIDATION, 'values 至少要有 3 个数；两项数字的运算请改用 expression，例如 195.86/20')
        }
        const summary = summarizeValues(rawValues)
        result = expression ? { ...summary, expression, value: evaluate(expression) } : summary
      } else {
        result = { expression, value: evaluate(expression) }
      }
      break
    }
    case 'org.directory':
      result = orgDirectory(deps.db, actor, args)
      break
    case 'org.search': {
      const query = String(args.query ?? '').trim()
      if (!query) throw new EabError(EC.VALIDATION, 'query 不能为空')
      result = { people: orgSearch(deps.db, actor.subject.companyId, query) }
      break
    }
    case 'kb.search': {
      const query = String(args.query ?? '').trim()
      if (!query) throw new EabError(EC.VALIDATION, 'query 不能为空')
      const { retrieveKb } = await import('./chat.js')
      const local = await retrieveKb(deps.db, deps.config.dbPath, actor, query)
      const external = await retrieveExternalKb(deps.db, deps.config.dbPath, actor, query, 4)
      const hits = [...local, ...external].slice(0, 6)
      result = {
        hits: hits.map((hit) => ({
          collection: hit.collectionName,
          title: hit.docTitle,
          text: hit.text,
          source: 'source' in hit ? hit.source : 'local',
          docId: 'docId' in hit ? hit.docId ?? null : null,
          chunkId: 'chunkId' in hit ? hit.chunkId ?? null : null,
          layout: 'layout' in hit ? hit.layout ?? null : null,
          freshness: 'freshness' in hit ? hit.freshness ?? null : null,
          images: 'images' in hit ? hit.images ?? [] : [],
        })),
        externalCount: external.length,
      }
      break
    }
    case 'workspace.list': {
      const allRows = deps.db
        .prepare(
          'SELECT id, name, rel_path, size, updated_at FROM workspace_files WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC',
        )
        .all(actor.subject.companyId, actor.subject.userId) as unknown as Array<{
        id: string
        name: string
        rel_path: string
        size: number
        updated_at: number
      }>
      // 在云空间项目里只列项目目录下的文件；路径仍是完整相对路径，可直接喂给其它工具。
      const prefix = cloudProjectPrefixOf(space)
      const rows = prefix
        ? allRows.filter((row) => String(row.rel_path || '').replace(/\\/g, '/').startsWith(prefix))
        : allRows
      result = {
        folders: workspaceFolderSummaries(rows),
        files: rows.filter((row) => row.name !== '.gitkeep'),
        ...(prefix
          ? { projectPath: prefix.slice(0, -1), note: '这里只列当前云空间项目里的文件；路径都从云空间根算起。' }
          : {}),
      }
      break
    }
    case 'workspace.capacity': {
      const policy = resolveUserWorkspaceQuota(deps.db, actor.subject.companyId, actor.subject.userId)
      const used = workspaceUsedBytes(deps.db, actor.subject.companyId, 'user', actor.subject.userId)
      const capacity = workspaceCapacity(policy.limitBytes, used)
      result = {
        scope: '个人云空间',
        usedBytes: capacity.usedBytes,
        limitBytes: capacity.limitBytes,
        remainingBytes: capacity.remainingBytes,
        percent: Number(capacity.percent.toFixed(1)),
        level: capacity.level,
        warning: { level: capacity.level, message: capacity.message },
        fileLimitBytes: policy.fileLimitBytes,
        quotaSource: policy.source,
        roleCodes: policy.roleCodes,
      }
      break
    }
    case 'workspace.read': {
      const path = spaceScopedPath(space, String(args.path ?? ''))
      const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
      const target = safeJoin(root, path)
      const mode = String(args.mode ?? 'lines').trim().toLowerCase() || 'lines'
      if (mode === 'analyze') {
        let size = 0
        let text = ''
        try {
          size = statSync(target).size
          text = readFileSync(target, 'utf8')
        } catch (error) {
          if (error instanceof EabError) throw error
          throw workspaceMissingError(deps, actor, path)
        }
        const question = String(args.question ?? '').trim()
          || '总结整份文件的内容、结构、关键数据、分布和异常；如果能确认总量，请给出总量。'
        const totalLines = countTextLines(text)
        if (text.length > WORKSPACE_ANALYZE_MAX_CHARS) {
          throw new EabError(
            EC.VALIDATION,
            `文件有 ${text.length.toLocaleString('en-US')} 字符，超过全文分析上限 ${WORKSPACE_ANALYZE_MAX_CHARS.toLocaleString('en-US')} 字符；请先用 workspace.search 缩小范围，或把文件拆分后再分析`,
          )
        }
        if (text.length <= WORKSPACE_ANALYZE_DIRECT_CHARS) {
          // 小文件直接全文返回：模型可以逐项核对，不额外消耗多轮模型调用。
          result = {
            path,
            mode: 'full',
            size,
            text,
            startLine: totalLines > 0 ? 1 : 0,
            endLine: totalLines,
            totalLines,
            truncated: false,
            truncatedByBytes: false,
            longLines: 0,
            nextOffset: null,
            coverage: '全文已返回，可直接基于 text 做精确分析',
          }
          break
        }
        // 大文件不做逐段模型调用：服务端直接解析/统计全文，避免上游限流或超时
        // 导致只分析了前面几段。结构化文件给出全量字段计数，文本给出全量行数和高频内容。
        const analysis = analyzeWorkspaceFile(text, path, question)
        result = {
          path,
          mode: 'overview',
          size,
          totalChars: text.length,
          totalLines,
          kind: analysis.kind,
          totalRows: analysis.totalRows,
          columns: analysis.columns,
          question,
          overview: analysis.overview,
          answer: analysis.overview,
          coverage: analysis.coverage,
        }
        break
      }
      if (mode !== 'lines') {
        throw new EabError(EC.VALIDATION, `mode 只能是 lines 或 analyze，收到: ${mode}`)
      }
      let range: TextRangeResult
      try {
        range = readTextFileRange(target, {
          offset: args.offset === undefined ? undefined : Number(args.offset),
          limit: args.limit === undefined ? undefined : Number(args.limit),
        })
      } catch (error) {
        if (error instanceof EabError) throw error
        throw workspaceMissingError(deps, actor, path)
      }
      result = {
        path,
        size: range.size,
        text: range.text,
        startLine: range.startLine,
        endLine: range.endLine,
        totalLines: range.totalLines,
        truncated: range.truncated,
        truncatedByBytes: range.truncatedByBytes,
        longLines: range.longLines,
        nextOffset: range.nextOffset,
        mode: 'lines',
        ...(range.truncated
          ? {
              analysisHint:
                '这次只返回了一页。如果问题需要基于整份文件统计或总结，请改用 mode="analyze" 并传 question，服务端会读完整份文件再分析；不要只读第一页就下结论。',
            }
          : {}),
      }
      break
    }
    case 'workspace.search': {
      const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
      const rawPath = spaceScopedPath(space, String(args.path ?? '').trim())
      // 在云空间项目里且没写路径时，默认搜项目目录，而不是整个云空间。
      const projectDir = cloudProjectPrefixOf(space) ? join(root, cloudProjectPrefixOf(space)) : root
      const target =
        rawPath === '' || rawPath === '.' || rawPath === './' || rawPath === '.\\' || rawPath === '/' || rawPath === '\\'
          ? projectDir
          : safeJoin(root, rawPath)
      let search: TextSearchResult
      try {
        search = searchWorkspaceText(root, target, {
          query: String(args.query ?? ''),
          maxResults: args.maxResults === undefined ? undefined : Number(args.maxResults),
          regex: Boolean(args.regex),
          caseSensitive: Boolean(args.caseSensitive),
        })
      } catch (error) {
        if (error instanceof EabError) throw error
        throw new EabError(EC.NOT_FOUND, `云空间路径不存在: ${String(args.path ?? '')}`)
      }
      result = {
        query: String(args.query ?? ''),
        path: String(args.path ?? ''),
        regex: Boolean(args.regex),
        caseSensitive: Boolean(args.caseSensitive),
        count: search.matches.length,
        total: search.total,
        filesScanned: search.filesScanned,
        truncated: search.truncated,
        timeLimitHit: search.timeLimitHit,
        matches: search.matches,
        nameMatches: search.nameMatches,
      }
      break
    }
    case 'project.list': {
      const project = localProjectForSpace(space)
      const listing = await listProjectEntries(
        deps,
        project,
        actor.subject.companyId,
        actor.subject.userId,
        String(args.path ?? ''),
        {
          depth: args.depth === undefined ? 1 : Number(args.depth),
          limit: args.limit === undefined ? undefined : Number(args.limit),
        },
      )
      result = {
        project: project.name,
        path: listing.path,
        entries: listing.entries,
        total: listing.total,
        truncated: listing.truncated,
        note: 'path 都是相对项目根的路径；目录条目 type=dir，文件 type=file。需要读内容时用 project.read。',
      }
      break
    }
    case 'project.read': {
      const project = localProjectForSpace(space)
      const range = await readProjectText(
        deps,
        project,
        actor.subject.companyId,
        actor.subject.userId,
        String(args.path ?? ''),
        {
          offset: args.offset === undefined ? undefined : Number(args.offset),
          limit: args.limit === undefined ? undefined : Number(args.limit),
        },
      )
      result = {
        project: project.name,
        path: range.path,
        size: range.size,
        text: range.text,
        startLine: range.startLine,
        endLine: range.endLine,
        totalLines: range.totalLines,
        truncated: range.truncated,
        truncatedByBytes: range.truncatedByBytes,
        longLines: range.longLines,
        nextOffset: range.nextOffset,
        mode: 'lines',
      }
      break
    }
    case 'project.search': {
      const project = localProjectForSpace(space)
      const search = await searchProjectText(
        deps,
        project,
        actor.subject.companyId,
        actor.subject.userId,
        String(args.path ?? ''),
        {
          query: String(args.query ?? ''),
          maxResults: args.maxResults === undefined ? undefined : Number(args.maxResults),
          regex: Boolean(args.regex),
          caseSensitive: Boolean(args.caseSensitive),
        },
      )
      result = {
        project: project.name,
        query: String(args.query ?? ''),
        path: String(args.path ?? ''),
        regex: Boolean(args.regex),
        caseSensitive: Boolean(args.caseSensitive),
        count: search.matches.length,
        total: search.total,
        filesScanned: search.filesScanned,
        truncated: search.truncated,
        timeLimitHit: search.timeLimitHit,
        matches: search.matches,
        nameMatches: search.nameMatches,
      }
      break
    }
    case 'project.write': {
      const project = localProjectForSpace(space)
      if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
      const rawPath = String(args.path ?? '').trim()
      const text = String(args.text ?? '')
      // 每次写入一个 opId：桌面端按它留快照，面板和任务台账都靠它撤回。
      const opId = `op_${ulid()}`
      const written = await writeProjectText(
        deps,
        project,
        actor.subject.companyId,
        actor.subject.userId,
        rawPath,
        text,
        { opId },
      )
      result = {
        project: project.name,
        path: written.path,
        size: written.size,
        created: written.created,
        overwritten: written.overwritten,
        // 台账指纹：同路径再次写入能看出改前改后是不是同一份内容；桌面桥写盘时留空。
        beforeHash: written.beforeHash ?? '',
        afterHash: written.afterHash ?? '',
        ...projectUndoFields(project, written.undoId ?? opId),
      }
      break
    }
    case 'project.edit': {
      const project = localProjectForSpace(space)
      if (project.mode === 'read_only') throw new EabError(EC.FORBIDDEN, '当前项目是只读模式')
      const rawPath = String(args.path ?? '').trim()
      if (!isTextEditableFile(rawPath)) {
        throw new EabError(EC.VALIDATION, '该文件类型暂不支持局部文本编辑')
      }
      let rawEdits: unknown = args.edits
      if (typeof rawEdits === 'string') {
        try {
          rawEdits = JSON.parse(rawEdits)
        } catch {
          throw new EabError(EC.VALIDATION, 'edits 必须是 JSON 数组')
        }
      }
      if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
        throw new EabError(EC.VALIDATION, 'edits 不能为空', { hint: '每项至少包含 find 和 replace' })
      }
      if (rawEdits.length > 50) throw new EabError(EC.VALIDATION, '一次最多修改 50 处')
      const edits: WorkspaceTextEdit[] = rawEdits.map((item, index) => {
        if (!item || typeof item !== 'object') {
          throw new EabError(EC.VALIDATION, `第 ${index + 1} 项不是有效对象`)
        }
        const value = item as Record<string, unknown>
        const find = String(value.find ?? '')
        const replace = String(value.replace ?? '')
        if (!find) throw new EabError(EC.VALIDATION, `第 ${index + 1} 项 find 不能为空`)
        return {
          find,
          replace,
          ...(value.occurrence === undefined ? {} : { occurrence: Number(value.occurrence) }),
        }
      })
      const opId = `op_${ulid()}`
      const edited = await editProjectText(
        deps,
        project,
        actor.subject.companyId,
        actor.subject.userId,
        rawPath,
        edits,
        { opId },
      )
      result = {
        project: project.name,
        path: edited.path,
        size: edited.size,
        changes: edited.changes,
        matchedEdits: edited.matchedEdits,
        edited: true,
        // 第一处改动的起始行：界面「在第 N 行查看原文」用它定位；算不出就是 0。
        line: edited.regions?.find((region) => Number(region.line) > 0)?.line ?? 0,
        diff: edited.diff,
        beforeHash: edited.beforeHash ?? '',
        afterHash: edited.afterHash ?? '',
        ...projectUndoFields(project, edited.undoId ?? opId),
      }
      break
    }
    case 'project.delete': {
      const project = localProjectForSpace(space)
      const opId = `op_${ulid()}`
      const deleted = await deleteProjectEntry(
        deps,
        project,
        actor.subject.companyId,
        actor.subject.userId,
        args.path,
        { opId },
      )
      result = {
        project: project.name,
        path: deleted.path,
        deleted: true,
        type: deleted.type,
        files: deleted.files,
        size: deleted.size,
        // 删文件夹能不能撤回取决于桌面端有没有把它挪进变更集；没有快照就不要编一个 opId 出来。
        ...(deleted.undoId
          ? projectUndoFields(project, deleted.undoId)
          : { undoable: false, undoHint: '这次删除没有留下快照，删掉的内容恢复不了' }),
      }
      break
    }
    case 'project.move': {
      const project = localProjectForSpace(space)
      const opId = `op_${ulid()}`
      const moved = await moveProjectEntry(
        deps,
        project,
        actor.subject.companyId,
        actor.subject.userId,
        args.path,
        args.to,
        { opId },
      )
      result = {
        project: project.name,
        from: moved.from,
        to: moved.to,
        name: moved.name,
        type: moved.type,
        moved: moved.moved === true,
        files: moved.files,
        size: moved.size,
        ...(moved.crossDisk ? { crossDisk: true, undoable: false, undoNote: '跨磁盘是复制后删原件，这次不能撤回' } : {}),
        ...(moved.moved === true && moved.undoId ? projectUndoFields(project, moved.undoId) : {}),
        ...(moved.moved === true ? {} : { hint: '源和目标在同一个地方，没有实际移动' }),
      }
      break
    }
    case 'project.exec': {
      assertProjectExecEnabled()
      if (space.kind === 'local' && localProjectForSpace(space).deviceId) {
        throw new EabError(
          EC.FORBIDDEN,
          '当前项目目录在桌面端电脑上，服务端不能直接在远端执行命令',
          { hint: '桌面本机命令请改用 terminal 工具：它操作用户右侧同一个 PowerShell 终端，可按当前对话 cwd 执行。' },
        )
      }
      const root = projectRootForSpace(deps, actor, space)
      const command = String(args.command ?? '')
      const cwd = args.cwd === undefined || args.cwd === null ? undefined : String(args.cwd)
      const timeoutMs = args.timeoutMs === undefined || args.timeoutMs === null ? undefined : Number(args.timeoutMs)
      const background = Boolean(args.runInBackground)

      if (background) {
        const view = startProjectJob(
          { companyId: actor.subject.companyId, userId: actor.subject.userId },
          { root, command, cwd, timeoutMs },
        )
        result = {
          ...view,
          mode: 'background',
          note: `命令已在后台运行，jobId=${view.jobId}。用 project.job action=output 查看输出，action=kill 终止。`,
        }
        break
      }

      const run = await runProjectCommand({ root, command, cwd, timeoutMs })
      const { fullOutput, ...publicResult } = run
      const payload: Record<string, unknown> = { ...publicResult }
      if (run.truncated && fullOutput && fullOutput.length > 0 && deps.config.dataDir) {
        const saved = saveTextBatch({
          dataDir: deps.config.dataDir,
          companyId: actor.subject.companyId,
          userId: actor.subject.userId,
          toolId: 'project.exec',
          text: fullOutput,
          minChars: 4_000,
        })
        if (saved) {
          payload.batch = saved
          payload.note = `stdout/stderr 超过 64 KB，模型只看到尾部；完整输出已保存为文本批次 ${saved.id}，需要全量日志时用 batch_read / batch_analyze。`
        }
      }
      if (run.status !== 'completed' && payload.note === undefined) {
        payload.note = run.timedOut
          ? `命令超过 ${timeoutMs ?? 120_000}ms 被终止；进程树已 kill。`
          : run.aborted
            ? '命令被调用方取消。'
            : `命令以 ${run.exitCode ?? 'signal'} 结束；非零退出是结果，不是工具错误，可以读 stderr 后继续修。`
      }
      result = payload
      break
    }
    case 'project.job': {
      assertProjectExecEnabled()
      const owner = { companyId: actor.subject.companyId, userId: actor.subject.userId }
      const action = String(args.action ?? 'output').trim().toLowerCase()
      if (action === 'list') {
        result = {
          jobs: listProjectJobs(owner),
          note: '后台任务只在内存保留 30 分钟；服务重启后不会恢复。',
        }
        break
      }
      const jobId = String(args.jobId ?? '').trim()
      if (jobId === '') throw new EabError(EC.VALIDATION, `action=${action} 需要 jobId`)
      if (action === 'output') {
        const view = readProjectJob(owner, jobId)
        result = {
          ...view,
          note:
            view.status === 'running'
              ? '任务仍在运行；等一会儿再 output。'
              : view.status === 'completed'
                ? '任务已完成。'
                : '任务已结束；读 stdout/stderr 判断结果。',
        }
        break
      }
      if (action === 'kill') {
        const view = killProjectJob(owner, jobId)
        result = { ...view, note: '已发送终止；进程树会被 kill。' }
        break
      }
      throw new EabError(EC.VALIDATION, `action 只能是 list/output/kill，收到: ${action}`)
    }
    case 'plugin.dev': {
      const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
      const action = String(args.action ?? '').trim().toLowerCase()
      if (action !== 'create' && action !== 'install' && action !== 'list') {
        throw new EabError(EC.VALIDATION, `action 只能是 create/install/list，收到: ${action || '空'}`)
      }
      if (action === 'list') {
        const plugins = loadPersonalPluginsForUser(deps.db, actor.subject.companyId, actor.subject.userId)
        result = {
          action: 'list',
          plugins: plugins.map((plugin) => {
            const preview = pluginPreviewLink(plugin, actor.subject.companyId)
            return {
              id: plugin.id,
              name: plugin.name,
              version: plugin.version,
              enabled: plugin.enabled,
              checksum: plugin.checksum,
              pageCount: plugin.pages.length,
              previewPath: preview.previewPath,
              source: plugin.install?.source ?? null,
            }
          }),
          note: '这里只列本人安装的插件；previewPath 可直接打开真实插件页。',
        }
        break
      }

      const requestedId = String(args.pluginId ?? '').trim()
      const pluginId = requestedId ? normalizePluginDevId(requestedId) : ''
      const rawDir = String(args.dir ?? '').trim() || (pluginId ? `${PLUGIN_DEV_DIR}/${pluginId}` : '')
      if (!rawDir) {
        throw new EabError(EC.VALIDATION, '需要 pluginId 或 dir 指定插件源码目录')
      }
      const dir = resolvePluginDevDir(root, rawDir)
      const dirRel = relative(root, dir).replace(/\\/g, '/')

      if (action === 'create') {
        if (!pluginId) throw new EabError(EC.VALIDATION, 'create 需要 pluginId')
        const scaffold = createPluginDevScaffold({
          dir,
          pluginId,
          title: String(args.title ?? '').trim() || pluginId,
          description: args.description === undefined ? undefined : String(args.description),
          accent: args.accent === undefined ? undefined : String(args.accent),
          overwrite: Boolean(args.overwrite),
        })
        result = {
          action: 'create',
          application: 'created',
          pluginId: scaffold.pluginId,
          dir: dirRel,
          files: scaffold.files,
          next: `用 workspace.read 读 ${dirRel}/client.js，再用 workspace.edit 改成目标页面；改完调用 plugin.dev action=install 热安装并拿 previewPath。`,
          note: 'create 只生成模板；第一次 install 之后插件页才会真实出现。',
        }
        break
      }

      const actualId = pluginId || pluginDevIdFromDir(dir)
      const installed = installPluginDevBundle(deps.db, {
        companyId: actor.subject.companyId,
        userId: actor.subject.userId,
        installedBy: actor.subject.userId,
        dir,
        sourceRef: dirRel || actualId,
      })
      await refreshPluginHosts(deps.db, {
        dbPath: deps.config.dbPath,
        dshHomeDir: deps.config.dshHomeDir,
        companyId: actor.subject.companyId,
      })
      invalidatePluginToolSpecsEverywhere()
      const preview = pluginPreviewLink(installed.plugin, actor.subject.companyId)
      const warnings = installed.plugin.pages.length === 0
        ? ['插件没有声明 dsh.ui.pages，安装成功但没有可打开的 UI 页面']
        : []
      result = {
        action: 'install',
        application: warnings.length === 0 ? 'applied' : 'applied_with_warnings',
        replaced: installed.replaced,
        plugin: {
          id: installed.plugin.id,
          name: installed.plugin.name,
          version: installed.plugin.version,
          checksum: installed.plugin.checksum,
          enabled: installed.plugin.enabled,
          pageCount: installed.plugin.pages.length,
          pages: installed.plugin.pages.map((page) => ({ id: page.id, title: page.title, file: page.file })),
        },
        dir: dirRel,
        previewPath: preview.previewPath,
        warnings,
        note: '安装已在当前进程热生效，无需重启服务；打开 previewPath 就是真实插件 UI。改完 client.js 再 install 一次，插件页会按 version+h 自动刷新。',
      }
      break
    }
    case 'skill.dev': {
      const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
      const action = String(args.action ?? '').trim().toLowerCase()
      if (action !== 'create' && action !== 'install' && action !== 'list') {
        throw new EabError(EC.VALIDATION, `action 只能是 create/install/list，收到: ${action || '空'}`)
      }
      if (action === 'list') {
        const skills = loadPersonalSkills(deps.db, actor.subject.companyId, actor.subject.userId)
        result = {
          action: 'list',
          skills: skills.map((skill) => {
            const preview = skillPreviewLink(skill, actor.subject.companyId)
            return {
              id: skill.id,
              name: skill.name,
              version: skill.version,
              level: skill.level,
              risk: skill.risk,
              enabled: skill.enabled,
              valid: skill.valid,
              checksum: skill.checksum,
              triggerCount: skill.triggers.length,
              previewPath: preview.previewPath,
              source: skill.source,
            }
          }),
          note: '这里只列本人安装的技能；previewPath 可直接打开技能工作台并选中该技能。',
        }
        break
      }

      const requestedId = String(args.skillId ?? '').trim()
      const skillId = requestedId ? normalizeSkillDevId(requestedId) : ''
      const rawDir = String(args.dir ?? '').trim() || (skillId ? `${SKILL_DEV_DIR}/${skillId}` : '')
      if (!rawDir) {
        throw new EabError(EC.VALIDATION, '需要 skillId 或 dir 指定技能源码目录')
      }
      const dir = resolveSkillDevDir(root, rawDir)
      const dirRel = relative(root, dir).replace(/\\/g, '/')

      if (action === 'create') {
        if (!skillId) throw new EabError(EC.VALIDATION, 'create 需要 skillId')
        const scaffold = createSkillDevScaffold({
          dir,
          skillId,
          title: String(args.title ?? '').trim() || skillId,
          description: args.description === undefined ? undefined : String(args.description),
          triggers: Array.isArray(args.triggers) ? args.triggers.map((item) => String(item)) : undefined,
          overwrite: Boolean(args.overwrite),
        })
        result = {
          action: 'create',
          application: 'created',
          skillId: scaffold.skillId,
          dir: dirRel,
          files: scaffold.files,
          next: `用 workspace.read 读 ${dirRel}/SKILL.md，再用 workspace.edit 改成目标技能说明；改完调用 skill.dev action=install 热安装并拿 previewPath。`,
          note: 'create 只生成模板；第一次 install 之后技能才会进入对话的技能目录。',
        }
        break
      }

      const actualId = skillId || skillDevIdFromDir(dir)
      const baseOptions = {
        companyId: actor.subject.companyId,
        installedBy: actor.subject.userId,
        scope: 'user' as const,
        userId: actor.subject.userId,
        overwrite: true,
        source: 'workspace-dev',
        sourceRef: dirRel || actualId,
      }
      let approvalId: string | undefined
      let expectedChecksum: string | undefined
      const policy = companySkillPolicy(deps.db, actor.subject.companyId)
      if (policy.requirePersonalInstallApproval) {
        const preview = previewSkillInstall(deps.db, dir, baseOptions)
        const approval = ensureSkillInstallApproval(deps.db, {
          companyId: actor.subject.companyId,
          requesterUserId: actor.subject.userId,
          scope: 'user',
          skillId: preview.skillId,
          skillName: preview.name,
          version: preview.version,
          checksum: preview.checksum,
          overwrite: true,
          sourceRef: baseOptions.sourceRef,
        })
        if (approval.status !== 'approved') {
          throw new EabError(
            EC.APPROVAL_REQUIRED,
            `个人技能安装按公司策略需要管理员审批（审批单 ${approval.approvalId}）。管理员在控制台「审批」页通过后，再次调用 skill.dev action=install 即可继续。`,
            {
              details: {
                approvalId: approval.approvalId,
                skillId: preview.skillId,
                checksum: preview.checksum,
                scope: 'user',
              },
            },
          )
        }
        approvalId = approval.approvalId
        expectedChecksum = preview.checksum
      }

      const installed = installSkillDevBundle(deps.db, {
        companyId: actor.subject.companyId,
        userId: actor.subject.userId,
        installedBy: actor.subject.userId,
        dir,
        sourceRef: baseOptions.sourceRef,
        expectedChecksum,
        approvalId,
      })
      const preview = skillPreviewLink(installed.skill, actor.subject.companyId)
      const warnings: string[] = []
      if (!policy.enabled) warnings.push('公司技能总开关已关闭，安装已落库但当前不会注入对话')
      if (!installed.skill.valid) warnings.push(`技能未通过安装后校验：${installed.skill.error || '未知原因'}`)
      if (installed.skill.risk !== 'low') warnings.push(`技能风险级别为 ${installed.skill.risk}，请检查扫描结论`)
      const instructionPreview = installed.skill.instructions
        .split(/\r?\n/)
        .slice(0, 12)
        .join('\n')
        .slice(0, 900)
      result = {
        action: 'install',
        application: warnings.length === 0 ? 'applied' : 'applied_with_warnings',
        replaced: installed.replaced,
        skill: {
          id: installed.skill.id,
          name: installed.skill.name,
          version: installed.skill.version,
          checksum: installed.skill.checksum,
          level: installed.skill.level,
          risk: installed.skill.risk,
          enabled: installed.skill.enabled,
          valid: installed.skill.valid,
          scope: installed.skill.scope,
          triggers: installed.skill.triggers,
          tools: installed.skill.tools,
        },
        dir: dirRel,
        previewPath: preview.previewPath,
        instructionPreview,
        warnings,
        note: '安装已写库并复制到 skills 目录；下一轮对话会重新扫描并加载技能，无需重启服务。改完 SKILL.md 再 install 一次即热更新。',
      }
      break
    }
    case 'office.check': {
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      const ext = String(file.name.split('.').pop() || '').toLowerCase()
      if (!isOfficeCheckExt(ext)) {
        throw new EabError(EC.VALIDATION, 'office.check 只支持 docx / xlsx / pptx', {
          hint: 'PDF 与旧版 .doc/.xls/.ppt 不在这条链路里，先用 office.read_outline 或直接预览。',
        })
      }
      const report = checkOfficeDocument(file.buffer, ext)
      result = {
        fileId: file.fileId,
        name: file.name,
        relPath: file.relPath,
        version: file.version,
        kind: report.kind,
        verdict: report.verdict,
        issueCount: report.issueCount,
        issues: report.issues,
        facts: report.facts,
        editorSync: false,
        wrote: false,
      }
      break
    }
    case 'office.read_outline': {
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      const operationId = `op_${ulid()}`
      if (isXlsxFileName(file.name)) {
        const maxCells = args.maxElements === undefined ? 200 : Number(args.maxElements)
        const outline = readXlsxOutline(file.buffer, Number.isFinite(maxCells) ? maxCells : 200)
        outline.fileName = file.name
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: file.version,
          operationId,
          kind: 'xlsx',
          sheetCount: outline.sheetCount,
          sheets: outline.sheets,
          truncated: outline.truncated,
          editorSync: false,
          wrote: false,
        }
        break
      }
      if (isPptxFileName(file.name)) {
        const maxElements = args.maxElements === undefined ? 200 : Number(args.maxElements)
        const outline = readPptxOutline(file.buffer, Number.isFinite(maxElements) ? maxElements : 200)
        outline.fileName = file.name
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: file.version,
          operationId,
          kind: 'pptx',
          slideCount: outline.slideCount,
          slides: outline.slides,
          truncated: outline.truncated,
          editorSync: false,
          wrote: false,
        }
        break
      }
      const docx = await resolveOfficeDocx(deps, actor, args, { space, context })
      const maxElements = args.maxElements === undefined ? 200 : Number(args.maxElements)
      const outline = readDocxOutline(docx.buffer, Number.isFinite(maxElements) ? maxElements : 200)
      outline.fileName = docx.name
      result = {
        fileId: docx.fileId,
        name: docx.name,
        relPath: docx.relPath,
        version: docx.version,
        operationId,
        elementCount: outline.elementCount,
        elements: outline.elements,
        truncated: outline.truncated,
        editorSync: false,
        wrote: false,
      }
      break
    }
    case 'office.read_range': {
      const elementId = String(args.elementId ?? '').trim()
      if (!elementId) throw new EabError(EC.VALIDATION, 'elementId 不能为空')
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      if (isXlsxFileName(file.name)) {
        throw new EabError(EC.VALIDATION, 'office.read_range 暂只支持 docx；xlsx/xlsm 请先用 office.read_outline 或 office.find', {
          hint: 'xlsx 单元格读取请用 sN-rN-cN；行列范围目前由 read_outline 的 cells 覆盖。',
        })
      }
      if (isPptxFileName(file.name)) {
        throw new EabError(EC.VALIDATION, 'office.read_range 暂只支持 docx；pptx 请先用 office.read_outline 或 office.find', {
          hint: 'pptx 段落读取请用 sN-pM。',
        })
      }
      const docx = await resolveOfficeDocx(deps, actor, args, { space, context })
      const start = args.start === undefined ? undefined : Number(args.start)
      const end = args.end === undefined ? undefined : Number(args.end)
      if (start !== undefined && !Number.isFinite(start)) throw new EabError(EC.VALIDATION, 'start 必须是数字')
      if (end !== undefined && !Number.isFinite(end)) throw new EabError(EC.VALIDATION, 'end 必须是数字')
      let range
      try {
        range = readDocxRange(docx.buffer, {
          elementId,
          ...(start === undefined ? {} : { start }),
          ...(end === undefined ? {} : { end }),
        })
      } catch (error) {
        throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
          hint: '先用 office.read_outline 确认 pN、tN、tN-rN、tN-cN 或 tN-rN-cN；start/end 只对 pN 和 tN-rN-cN 有效。',
        })
      }
      result = {
        fileId: docx.fileId,
        name: docx.name,
        relPath: docx.relPath,
        version: docx.version,
        operationId: `op_${ulid()}`,
        ...range,
        wrote: false,
        editorSync: false,
      }
      break
    }
    case 'office.find': {
      const query = String(args.query ?? '').trim()
      if (!query) throw new EabError(EC.VALIDATION, 'query 不能为空')
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      const operationId = `op_${ulid()}`
      if (isXlsxFileName(file.name)) {
        const limit = args.limit === undefined ? 20 : Number(args.limit)
        const matches = findInXlsx(file.buffer, query, {
          regex: args.regex === true,
          limit: Number.isFinite(limit) ? limit : 20,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: file.version,
          operationId,
          kind: 'xlsx',
          query,
          regex: args.regex === true,
          matches,
          matchCount: matches.length,
          wrote: false,
          hint: '调用 office.replace 时请原样传入本结果的 fileId（或同一个 path）和命中的 elementId。',
        }
        break
      }
      if (isPptxFileName(file.name)) {
        const limit = args.limit === undefined ? 20 : Number(args.limit)
        const matches = findInPptx(file.buffer, query, {
          regex: args.regex === true,
          limit: Number.isFinite(limit) ? limit : 20,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: file.version,
          operationId,
          kind: 'pptx',
          query,
          regex: args.regex === true,
          matches,
          matchCount: matches.length,
          wrote: false,
          hint: '调用 office.replace 时请原样传入本结果的 fileId（或同一个 path）和命中的 elementId（sN-pM）。',
        }
        break
      }
      const docx = await resolveOfficeDocx(deps, actor, args, { space, context })
      const outline = readDocxOutline(docx.buffer, 500, { includeTableRows: true })
      outline.fileName = docx.name
      const limit = args.limit === undefined ? 20 : Number(args.limit)
      const matches = findInOutline(outline, query, {
        regex: args.regex === true,
        limit: Number.isFinite(limit) ? limit : 20,
      })
      result = {
        fileId: docx.fileId,
        name: docx.name,
        relPath: docx.relPath,
        version: docx.version,
        operationId,
        query,
        regex: args.regex === true,
        matches,
        matchCount: matches.length,
        wrote: false,
        hint: '调用 office.replace 时请原样传入本结果的 fileId（或同一个 path）和命中的 elementId。',
      }
      break
    }
    case 'office.revisions': {
      const action = args.action === undefined ? 'read' : String(args.action)
      if (!['read', 'enable', 'disable', 'accept', 'reject'].includes(action)) {
        throw new EabError(EC.VALIDATION, 'action 只能是 read、enable、disable、accept 或 reject')
      }
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      if (!/\.docx$/i.test(file.name)) {
        throw new EabError(EC.VALIDATION, 'office.revisions 只支持 docx；xlsx/pptx 暂不支持修订和修订开关')
      }
      const operationId = `op_${ulid()}`
      if (action === 'read') {
        const maxRevisions = args.maxRevisions === undefined ? 200 : Number(args.maxRevisions)
        const report = readDocxRevisions(
          file.buffer,
          Number.isFinite(maxRevisions) ? maxRevisions : 200,
        )
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: file.version,
          operationId,
          revisionCount: report.revisionCount,
          insertions: report.insertions,
          deletions: report.deletions,
          authors: report.authors,
          revisions: report.revisions,
          truncated: report.truncated,
          trackChanges: readDocxTrackChanges(file.buffer),
          wrote: false,
          hint:
            report.revisionCount > 0
              ? '处理修订请用 action=accept/reject，并传 revisionId 或 all=true；接受/拒绝会原子保存。'
              : '当前文档没有 w:ins/w:del 修订；可用 office.replace 的 trackChanges=true 写入修订。',
        }
        break
      }
      if (action === 'enable' || action === 'disable') {
        let edit
        try {
          edit = setDocxTrackChanges(file.buffer, action === 'enable')
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: 'docx 需要可写的 word/settings.xml；当前实现会按需创建 settings 部件和关系项。',
          })
        }
        if (!edit.changed) {
          result = {
            fileId: file.fileId,
            name: file.name,
            relPath: file.relPath,
            version: file.version,
            operationId,
            trackChanges: edit.enabled,
            changed: false,
            wrote: false,
            saved: false,
            editorSync: false,
          }
          break
        }
        const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
          baseVersion: Number(file.version),
          source: 'office.revisions',
          operationId,
          action,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: saved.updatedAt,
          operationId,
          trackChanges: edit.enabled,
          changed: true,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      const revisionId = args.revisionId === undefined ? undefined : String(args.revisionId).trim()
      if (!revisionId && args.all !== true) {
        throw new EabError(EC.VALIDATION, 'accept/reject 需要 revisionId，或 all=true 处理全部修订')
      }
      let edit
      try {
        edit = applyDocxRevisions(file.buffer, {
          action: action === 'accept' ? 'accept' : 'reject',
          ...(revisionId ? { revisionId } : {}),
          ...(args.all === true ? { all: true } : {}),
        })
      } catch (error) {
        throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
          hint: '先用 action=read 确认 revision id；移动和格式修订不在当前覆盖范围。',
        })
      }
      if (edit.processed === 0) {
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: file.version,
          operationId,
          action: edit.action,
          processed: 0,
          revisionIds: [],
          remaining: edit.remaining,
          trackChanges: edit.trackChanges,
          wrote: false,
          saved: false,
          editorSync: false,
        }
        break
      }
      const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
        baseVersion: Number(file.version),
        source: 'office.revisions',
        operationId,
        action: edit.action,
        processed: edit.processed,
        revisionIds: edit.revisionIds,
      })
      result = {
        fileId: file.fileId,
        name: file.name,
        relPath: file.relPath,
        version: saved.updatedAt,
        operationId,
        action: edit.action,
        processed: edit.processed,
        revisionIds: edit.revisionIds,
        remaining: edit.remaining,
        trackChanges: edit.trackChanges,
        wrote: true,
        saved: true,
        editorSync: false,
      }
      break
    }
    case 'office.rewrite': {
      const elementId = String(args.elementId ?? '').trim()
      if (!elementId) throw new EabError(EC.VALIDATION, 'elementId 不能为空')
      if (typeof args.newText !== 'string') throw new EabError(EC.VALIDATION, 'newText 必须是字符串')
      const boolArg = (name: string): boolean | undefined => {
        const value = args[name]
        if (value === undefined) return undefined
        if (typeof value === 'boolean') return value
        if (value === 'true') return true
        if (value === 'false') return false
        throw new EabError(EC.VALIDATION, `${name} 必须是布尔值`)
      }
      const bold = boolArg('bold')
      const italic = boolArg('italic')
      let underline: boolean | string | undefined
      if (args.underline !== undefined) {
        if (typeof args.underline === 'boolean') underline = args.underline
        else if (typeof args.underline === 'string') {
          const value = args.underline.trim()
          underline = value === 'true' || value === 'false' ? value === 'true' : value
        } else throw new EabError(EC.VALIDATION, 'underline 必须是布尔值或下划线样式')
      }
      const color = args.color === undefined ? undefined : String(args.color)
      const fontFamily = args.fontFamily === undefined ? undefined : String(args.fontFamily)
      const align = args.align === undefined ? undefined : String(args.align)
      const fontSize = args.fontSize === undefined ? undefined : Number(args.fontSize)
      if (fontSize !== undefined && !Number.isFinite(fontSize)) {
        throw new EabError(EC.VALIDATION, 'fontSize 必须是数字')
      }
      if (
        bold === undefined &&
        italic === undefined &&
        underline === undefined &&
        color === undefined &&
        fontSize === undefined &&
        fontFamily === undefined &&
        align === undefined
      ) {
        throw new EabError(EC.VALIDATION, '至少指定一个统一格式属性：bold、italic、underline、color、fontSize、fontFamily 或 align')
      }
      const docx = await resolveOfficeDocx(deps, actor, args, { space, context })
      const operationId = `op_${ulid()}`
      let edit
      try {
        edit = rewriteDocxElementText(docx.buffer, {
          elementId,
          newText: args.newText,
          ...(bold === undefined ? {} : { bold }),
          ...(italic === undefined ? {} : { italic }),
          ...(underline === undefined ? {} : { underline }),
          ...(color === undefined ? {} : { color }),
          ...(fontSize === undefined ? {} : { fontSize }),
          ...(fontFamily === undefined ? {} : { fontFamily }),
          ...(align === undefined ? {} : { align }),
        })
      } catch (error) {
        throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
          hint: '整段重写只用于用户明确要求覆盖整个段落/单元格并统一格式；保留原格式的局部修改请改用 office.replace 并把 oldText 收窄到单个 run。',
        })
      }
      const saved = await saveOfficeBuffer(deps, actor, docx, edit.buffer, {
        baseVersion: Number(docx.version),
        source: 'office.rewrite',
        operationId,
        elementId: edit.elementId,
        replacements: edit.replacements,
      })
      result = {
        fileId: docx.fileId,
        name: docx.name,
        relPath: docx.relPath,
        version: saved.updatedAt,
        operationId,
        kind: 'docx',
        elementId: edit.elementId,
        elementKind: edit.kind,
        previousText: edit.previousText,
        nextText: edit.nextText,
        replacements: edit.replacements,
        applied: edit.applied,
        runCount: edit.runCount,
        wrote: true,
        saved: true,
        editorSync: false,
      }
      break
    }
    case 'office.create': {
      const rawPath = String(args.path ?? '').trim()
      if (!rawPath) throw new EabError(EC.VALIDATION, 'path 不能为空')
      const ext = extname(rawPath).toLowerCase()
      if (ext !== '.docx' && ext !== '.xlsx') {
        throw new EabError(EC.VALIDATION, `office.create 目前只能新建 docx 和 xlsx，收到 ${ext || '没有扩展名的路径'}`, {
          hint: 'pptx 需要母版和版式，排在模板库那一段；云空间新建请先写成本机或本地项目文件。',
        })
      }
      const overwrite = args.overwrite === true
      const templateId = typeof args.template === 'string' ? args.template.trim() : ''
      let rendered: ReturnType<typeof renderOfficeTemplate> = null
      if (templateId) {
        const variables: Record<string, string> = {}
        const rawVariables = args.variables
        const parsedVariables = typeof rawVariables === 'string'
          ? (() => {
              try {
                return JSON.parse(rawVariables) as unknown
              } catch {
                return null
              }
            })()
          : rawVariables
        if (parsedVariables && typeof parsedVariables === 'object' && !Array.isArray(parsedVariables)) {
          for (const [key, value] of Object.entries(parsedVariables as Record<string, unknown>)) {
            if (value === null || value === undefined) continue
            variables[key] = String(value)
          }
        }
        rendered = renderOfficeTemplate(templateId, variables)
        if (!rendered) {
          throw new EabError(EC.VALIDATION, `没有这个模板：${templateId}`, {
            hint: `可用模板：${describeOfficeTemplates()}；中文名也能认，比如「周报」「会议纪要」「隐患台账」。也可以自己写一份带头部（--- / id / name / kind / keywords ---）的 Markdown 放进模板目录：${officeTemplatesDir()}，改完即刻生效、不用重启。`,
          })
        }
        const wanted = ext === '.docx' ? 'docx' : 'xlsx'
        if (rendered.kind !== wanted) {
          throw new EabError(EC.VALIDATION, `模板「${templateId}」是 ${rendered.kind} 模板，和路径扩展名 ${ext} 不一致`, {
            hint: rendered.kind === 'docx' ? '把 path 的扩展名改成 .docx' : '把 path 的扩展名改成 .xlsx',
          })
        }
      }
      let buffer: Buffer
      let meta: Record<string, unknown>
      if (ext === '.docx') {
        const content = rendered && rendered.kind === 'docx'
          ? rendered.markdown
          : typeof args.content === 'string' ? args.content : ''
        if (!content.trim()) {
          throw new EabError(EC.VALIDATION, '新建 docx 需要 content（Markdown 文本）或 template', {
            hint: `也可以用模板：${describeOfficeTemplates()}。`,
          })
        }
        const toc = rendered?.kind === 'docx' ? rendered.toc : false
        buffer = buildDocxFromMarkdown(content, {
          title: String(args.title ?? '').trim() || (rendered?.kind === 'docx' ? rendered.title : ''),
          pageNumbers: true,
          toc,
        })
        meta = {
          kind: 'docx',
          ...(rendered?.kind === 'docx' ? { template: templateId } : {}),
          blocks: content.split('\n').filter((line) => line.trim()).length,
          pageNumbers: true,
          toc,
        }
      } else {
        const sheets = rendered?.kind === 'xlsx'
          ? rendered.sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows }))
          : parseCreateSheets(args.sheets)
        const parsed = sheets.length > 0 ? sheets : tablesFromMarkdown(String(args.content ?? ''))
        if (!parsed || parsed.length === 0) {
          throw new EabError(EC.VALIDATION, '新建 xlsx 需要 sheets 数组、content 里的 Markdown 表格，或 template', {
            hint: 'sheets 形如 [{"name":"台账","rows":[["姓名","日期"],["何工","2026-10-01"]]}]；模板可用 ledger / checklist。',
          })
        }
        buffer = buildXlsx(parsed, { headerRow: args.headerRow !== false })
        meta = {
          kind: 'xlsx',
          ...(rendered?.kind === 'xlsx' ? { template: templateId } : {}),
          sheets: parsed.map((sheet) => sheet.name),
        }
      }
      const operationId = `op_${ulid()}`
      let saved: { path: string; name: string; size: number; created?: boolean; overwritten?: boolean; updatedAt: number | string; undoId?: string }
      if (looksLikeAbsolutePath(rawPath)) {
        const deviceId = officeDeviceId(space, context)
        if (!deviceId) throw new EabError(EC.CONFLICT, '本机文件服务未连接：请打开 EAB 桌面客户端后重试')
        let existed = true
        try {
          await readMachineBinary(deps, actor.subject.companyId, actor.subject.userId, deviceId, rawPath)
        } catch (error) {
          if (error instanceof EabError && error.code === EC.NOT_FOUND) existed = false
          else throw error
        }
        if (existed && !overwrite) {
          throw new EabError(EC.CONFLICT, `目标文件已存在：${rawPath}`, {
            hint: '要覆盖请传 overwrite=true；覆盖会留撤回快照，能用右栏撤回或 fs.undo 还原。',
          })
        }
        saved = await writeMachineBinary(
          deps,
          actor.subject.companyId,
          actor.subject.userId,
          deviceId,
          rawPath,
          buffer,
          { opId: operationId },
        )
      } else {
        if (space.kind !== 'local') {
          throw new EabError(EC.VALIDATION, '云空间暂不支持直接新建 Office 文件', {
            hint: '给本机绝对路径（如 D:\\资料\\十月周报.docx），或在本地项目里用相对路径。',
          })
        }
        const project = localProjectForSpace(space)
        let existed = true
        try {
          await readProjectBinary(deps, project, actor.subject.companyId, actor.subject.userId, rawPath)
        } catch (error) {
          if (error instanceof EabError && error.code === EC.NOT_FOUND) existed = false
          else throw error
        }
        if (existed && !overwrite) {
          throw new EabError(EC.CONFLICT, `项目里已有同名文件：${rawPath}`, {
            hint: '要覆盖请传 overwrite=true；覆盖会留撤回快照，能用右栏撤回或 fs.undo 还原。',
          })
        }
        saved = await writeProjectBinary(
          deps,
          project,
          actor.subject.companyId,
          actor.subject.userId,
          rawPath,
          buffer,
          { opId: operationId },
        )
      }
      result = {
        ...meta,
        path: saved.path,
        name: saved.name,
        bytes: buffer.length,
        created: saved.created === true,
        overwritten: saved.overwritten === true,
        version: saved.updatedAt,
        operationId,
        wrote: true,
        saved: true,
      }
      break
    }
    case 'office.insert': {
      const elementId = String(args.elementId ?? '').trim()
      if (!elementId) throw new EabError(EC.VALIDATION, 'elementId 不能为空')
      const action = args.action === undefined ? 'insert' : String(args.action)
      if (action !== 'insert' && action !== 'delete' && action !== 'merge' && action !== 'split') {
        throw new EabError(EC.VALIDATION, 'action 只能是 insert、delete、merge 或 split')
      }
      if (action === 'insert' && typeof args.text !== 'string') {
        throw new EabError(EC.VALIDATION, 'action=insert 时 text 必须是字符串')
      }
      const text = typeof args.text === 'string' ? args.text : ''
      const position = args.position === undefined ? 'after' : String(args.position)
      if (position !== 'before' && position !== 'after') {
        throw new EabError(EC.VALIDATION, 'position 只能是 before 或 after')
      }
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      const operationId = `op_${ulid()}`
      if (isXlsxFileName(file.name)) {
        if (action === 'insert' && elementId === 'workbook') {
          let edit
          try {
            edit = appendXlsxSheet(file.buffer, text)
          } catch (error) {
            throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
              hint: '追加工作表用 elementId=workbook，text 传新工作表名称；名称不能超过 31 个字符，不能包含 \\ / ? * [ ] :，也不能与已有工作表重名。',
            })
          }
          const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
            baseVersion: Number(file.version),
            source: 'office.insert',
            operationId,
            elementId: 'workbook',
            text,
          })
          result = {
            fileId: file.fileId,
            name: file.name,
            relPath: file.relPath,
            version: saved.updatedAt,
            operationId,
            kind: 'xlsx',
            elementId: 'workbook',
            structureKind: 'sheet',
            sheetId: edit.sheetId,
            sheetName: edit.sheetName,
            sheetCount: edit.sheetCount,
            wrote: true,
            saved: true,
            editorSync: false,
          }
          break
        }
        if (action === 'delete' && /^s\d+$/i.test(elementId)) {
          let edit
          try {
            edit = deleteXlsxSheet(file.buffer, elementId)
          } catch (error) {
            throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
              hint: '删除工作表用 action=delete + elementId=sN；至少保留一个工作表。其他工作表公式或命名区域引用目标表时会拒绝删除，请先改引用。',
            })
          }
          const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
            baseVersion: Number(file.version),
            source: 'office.insert',
            operationId,
            elementId,
          })
          result = {
            fileId: file.fileId,
            name: file.name,
            relPath: file.relPath,
            version: saved.updatedAt,
            operationId,
            kind: 'xlsx',
            elementId,
            structureKind: 'sheet',
            deletedSheetId: edit.deletedSheetId,
            deletedSheetName: edit.deletedSheetName,
            remainingSheets: edit.remainingSheets,
            wrote: true,
            saved: true,
            editorSync: false,
          }
          break
        }
        if (action !== 'insert') {
          throw new EabError(EC.VALIDATION, 'xlsx 结构操作只支持插入/删除工作表、插入行/列；删除行/列、合并和拆分暂只支持 docx')
        }
        let edit
        let editKind: 'row' | 'column'
        try {
          if (/^s\d+-c\d+$/i.test(elementId)) {
            edit = insertXlsxColumn(file.buffer, {
              elementId,
              position: position as 'before' | 'after',
              text,
            })
            editKind = 'column'
          } else {
            edit = insertXlsxRow(file.buffer, {
              elementId,
              position: position as 'before' | 'after',
              text,
            })
            editKind = 'row'
          }
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: '先用 office.read_outline 确认工作表 sN、目标行号 rN 或列号 cN；行 text 用制表符分隔多列，列 text 用换行分隔各行值。含公式或数据验证的工作表会拒绝结构插入。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
          baseVersion: Number(file.version),
          source: 'office.insert',
          operationId,
          elementId: edit.elementId,
          text,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: saved.updatedAt,
          operationId,
          kind: 'xlsx',
          elementId: edit.elementId,
          structureKind: editKind,
          ...(editKind === 'row'
            ? { insertedRow: (edit as { insertedRow: number }).insertedRow }
            : { insertedColumn: (edit as { insertedColumn: number }).insertedColumn }),
          insertedValues: edit.insertedValues,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      if (isPptxFileName(file.name)) {
        throw new EabError(EC.VALIDATION, 'pptx 暂不支持结构插入、删除、合并或拆分；请用 office.replace 替换指定段落文本')
      }
      const docx = await resolveOfficeDocx(deps, actor, args, { space, context })
      const tableStructure = /^t\d+-r\d+$/i.test(elementId) || /^t\d+-c\d+$/i.test(elementId)
      if (action === 'split') {
        let split
        try {
          split = splitDocxTableMergedCells(docx.buffer, { elementId })
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: 'action=split 的 elementId 必须是整张表 tN；拆分后表格每行单元格数等于 gridCol 数。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, docx, split.buffer, {
          baseVersion: Number(docx.version),
          source: 'office.insert',
          operationId,
          action,
          elementId: split.elementId,
          splitCells: split.splitCells,
        })
        result = {
          fileId: docx.fileId,
          name: docx.name,
          relPath: docx.relPath,
          version: saved.updatedAt,
          operationId,
          action,
          elementId: split.elementId,
          kind: 'docx',
          structureKind: split.kind,
          splitCells: split.splitCells,
          remainingRows: split.remainingRows,
          remainingColumns: split.remainingColumns,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      if (action === 'merge') {
        let merged
        try {
          merged = mergeDocxTableCells(docx.buffer, { range: elementId })
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: 'action=merge 用 elementId=tN-rA-cA:tN-rB-cB；区域必须无合并单元格，且除左上角外不能有文本。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, docx, merged.buffer, {
          baseVersion: Number(docx.version),
          source: 'office.insert',
          operationId,
          action,
          elementId: merged.elementId,
          mergedRows: merged.mergedRows,
          mergedColumns: merged.mergedColumns,
        })
        result = {
          fileId: docx.fileId,
          name: docx.name,
          relPath: docx.relPath,
          version: saved.updatedAt,
          operationId,
          action,
          elementId: merged.elementId,
          kind: 'docx',
          structureKind: merged.kind,
          mergedRows: merged.mergedRows,
          mergedColumns: merged.mergedColumns,
          remainingRows: merged.remainingRows,
          remainingColumns: merged.remainingColumns,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      if (action === 'delete') {
        if (!tableStructure) {
          throw new EabError(EC.VALIDATION, 'action=delete 只支持 docx 表格行 tN-rN 或表格列 tN-cN')
        }
        let deletion
        try {
          deletion = deleteDocxTable(docx.buffer, { elementId })
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: '先用 office.read_outline 确认 tN-rN 或 tN-cN；表格至少保留一行/一列；删除列按 grid 列号计算，含 gridSpan/vMerge 的表会直接缩减或移除对应网格单元格。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, docx, deletion.buffer, {
          baseVersion: Number(docx.version),
          source: 'office.insert',
          operationId,
          action,
          elementId: deletion.elementId,
        })
        result = {
          fileId: docx.fileId,
          name: docx.name,
          relPath: docx.relPath,
          version: saved.updatedAt,
          operationId,
          action,
          elementId: deletion.elementId,
          kind: 'docx',
          structureKind: deletion.kind,
          ...(deletion.kind === 'table_row'
            ? { deletedRow: deletion.deletedRow }
            : { deletedColumn: deletion.deletedColumn }),
          remainingRows: deletion.remainingRows,
          remainingColumns: deletion.remainingColumns,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      let edit
      try {
        edit = tableStructure
          ? insertDocxTable(docx.buffer, { elementId, position, text })
          : insertDocxText(docx.buffer, { elementId, position, text })
      } catch (error) {
        throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
          hint: '先用 office.read_outline 确认 pN、tN、tN-rN-cN、tN-rN 或 tN-cN；行 text 用制表符分隔多列，列 text 用换行分隔各行值；目标行含纵向合并或表格含合并单元格时，请先 action=split。',
        })
      }
      const saved = await saveOfficeBuffer(deps, actor, docx, edit.buffer, {
        baseVersion: Number(docx.version),
        source: 'office.insert',
        operationId,
        elementId: edit.elementId,
        position: edit.position,
        text,
      })
      result = tableStructure
        ? {
            fileId: docx.fileId,
            name: docx.name,
            relPath: docx.relPath,
            version: saved.updatedAt,
            operationId,
            elementId: edit.elementId,
            kind: 'docx',
            structureKind: (edit as { kind: string }).kind,
            position: edit.position,
            insertedValues: (edit as { insertedValues: string[] }).insertedValues,
            wrote: true,
            saved: true,
            editorSync: false,
          }
        : {
            fileId: docx.fileId,
            name: docx.name,
            relPath: docx.relPath,
            version: saved.updatedAt,
            operationId,
            elementId: edit.elementId,
            kind: (edit as { kind: string }).kind,
            position: edit.position,
            insertedText: (edit as { insertedText: string }).insertedText,
            wrote: true,
            saved: true,
            editorSync: false,
          }
      break
    }
    case 'office.format': {
      const elementId = String(args.elementId ?? '').trim()
      if (!elementId) throw new EabError(EC.VALIDATION, 'elementId 不能为空')
      const boolArg = (name: string): boolean | undefined => {
        const value = args[name]
        if (value === undefined) return undefined
        if (typeof value !== 'boolean') throw new EabError(EC.VALIDATION, `${name} 必须是布尔值`)
        return value
      }
      const bold = boolArg('bold')
      const italic = boolArg('italic')
      let underline: boolean | string | undefined
      if (args.underline !== undefined) {
        if (typeof args.underline === 'boolean') underline = args.underline
        else if (typeof args.underline === 'string') {
          const value = args.underline.trim()
          if (value === 'true' || value === 'false') underline = value === 'true'
          else underline = value
        } else throw new EabError(EC.VALIDATION, 'underline 必须是布尔值或下划线样式')
      }
      const color = args.color === undefined ? undefined : String(args.color)
      const highlight = args.highlight === undefined ? undefined : String(args.highlight)
      const fill = args.fill === undefined ? undefined : String(args.fill)
      const numberFormat = args.numberFormat === undefined ? undefined : String(args.numberFormat)
      const fontFamily = args.fontFamily === undefined ? undefined : String(args.fontFamily)
      const align = args.align === undefined ? undefined : String(args.align)
      const fontSize = args.fontSize === undefined ? undefined : Number(args.fontSize)
      if (fontSize !== undefined && !Number.isFinite(fontSize)) {
        throw new EabError(EC.VALIDATION, 'fontSize 必须是数字')
      }
      const numberArg = (name: string): number | undefined => {
        if (args[name] === undefined) return undefined
        const value = Number(args[name])
        if (!Number.isFinite(value)) throw new EabError(EC.VALIDATION, `${name} 必须是数字`)
        return value
      }
      const lineSpacing = numberArg('lineSpacing')
      const spaceBefore = numberArg('spaceBefore')
      const spaceAfter = numberArg('spaceAfter')
      const columnWidth = numberArg('columnWidth')
      const rowHeight = numberArg('rowHeight')
      if (
        bold === undefined &&
        italic === undefined &&
        underline === undefined &&
        color === undefined &&
        highlight === undefined &&
        fill === undefined &&
        numberFormat === undefined &&
        fontSize === undefined &&
        fontFamily === undefined &&
        align === undefined &&
        lineSpacing === undefined &&
        spaceBefore === undefined &&
        spaceAfter === undefined &&
        columnWidth === undefined &&
        rowHeight === undefined
      ) {
        throw new EabError(EC.VALIDATION, '至少指定一个格式属性：bold、italic、underline、color、highlight、fill、fontSize、fontFamily、numberFormat、align、lineSpacing、spaceBefore、spaceAfter、columnWidth 或 rowHeight')
      }
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      const operationId = `op_${ulid()}`
      if (isXlsxFileName(file.name)) {
        if (highlight !== undefined) {
          throw new EabError(EC.VALIDATION, 'xlsx 单元格请用 fill 指定填充色，不用 highlight')
        }
        if (
          columnWidth !== undefined ||
          rowHeight !== undefined ||
          /^s\d+-[cr]\d+(?::[cr]\d+)?$/i.test(elementId)
        ) {
          const hasCellFormat =
            bold !== undefined ||
            italic !== undefined ||
            underline !== undefined ||
            color !== undefined ||
            fill !== undefined ||
            fontSize !== undefined ||
            numberFormat !== undefined ||
            fontFamily !== undefined ||
            align !== undefined ||
            lineSpacing !== undefined ||
            spaceBefore !== undefined ||
            spaceAfter !== undefined
          if (hasCellFormat) {
            throw new EabError(EC.VALIDATION, 'xlsx 列宽/行高不能和单元格样式同时设置；请分两次调用')
          }
          let edit
          try {
            edit = formatXlsxDimension(file.buffer, {
              elementId,
              ...(columnWidth === undefined ? {} : { columnWidth }),
              ...(rowHeight === undefined ? {} : { rowHeight }),
            })
          } catch (error) {
            throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
              hint: 'xlsx 列宽用 elementId=sN-cN 或 sN-c2:c4 + columnWidth（列号 1-16384）；行高用 elementId=sN-rN 或 sN-r2:r4 + rowHeight（行号 1-1048576，单次最多 20000 行）。',
            })
          }
          const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
            baseVersion: Number(file.version),
            source: 'office.format',
            operationId,
            elementId: edit.elementId,
            applied: edit.applied,
          })
          result = {
            fileId: file.fileId,
            name: file.name,
            relPath: file.relPath,
            version: saved.updatedAt,
            operationId,
            elementId: edit.elementId,
            kind: edit.kind,
            applied: edit.applied,
            ...(edit.columns === undefined ? {} : { columns: edit.columns }),
            ...(edit.rows === undefined ? {} : { rows: edit.rows }),
            wrote: true,
            saved: true,
            editorSync: false,
          }
          break
        }
        if (fontFamily !== undefined || align !== undefined || lineSpacing !== undefined || spaceBefore !== undefined || spaceAfter !== undefined) {
          throw new EabError(EC.VALIDATION, 'xlsx 暂不支持 fontFamily、align、lineSpacing、spaceBefore、spaceAfter；请改用 bold、italic、underline、color、fill、fontSize 或 numberFormat')
        }
        let edit
        try {
          edit = formatXlsxCell(file.buffer, {
            elementId,
            ...(bold === undefined ? {} : { bold }),
            ...(italic === undefined ? {} : { italic }),
            ...(underline === undefined ? {} : { underline }),
            ...(color === undefined ? {} : { color }),
            ...(fill === undefined ? {} : { fill }),
            ...(fontSize === undefined ? {} : { fontSize }),
            ...(numberFormat === undefined ? {} : { numberFormat }),
          })
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: 'xlsx 单元格用 sN-rN-cN；空单元格请先用 office.replace 写入内容，再设置格式。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
          baseVersion: Number(file.version),
          source: 'office.format',
          operationId,
          elementId: edit.elementId,
          applied: edit.applied,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: saved.updatedAt,
          operationId,
          elementId: edit.elementId,
          kind: edit.kind,
          applied: edit.applied,
          styleIndex: edit.styleIndex,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      if (!/\.docx$/i.test(file.name)) {
        throw new EabError(EC.VALIDATION, `${file.name} 不是 docx 或 xlsx/xlsm，暂不支持格式设置`)
      }
      if (columnWidth !== undefined || rowHeight !== undefined) {
        throw new EabError(EC.VALIDATION, 'columnWidth、rowHeight 只适用于 xlsx/xlsm，docx 请使用段落或表格单元格格式')
      }
      const docx = file
      let edit
      try {
        edit = formatDocxText(docx.buffer, {
          elementId,
          ...(bold === undefined ? {} : { bold }),
          ...(italic === undefined ? {} : { italic }),
          ...(underline === undefined ? {} : { underline }),
          ...(color === undefined ? {} : { color }),
          ...(highlight === undefined ? {} : { highlight }),
          ...(fontSize === undefined ? {} : { fontSize }),
          ...(fontFamily === undefined ? {} : { fontFamily }),
          ...(align === undefined ? {} : { align }),
          ...(lineSpacing === undefined ? {} : { lineSpacing }),
          ...(spaceBefore === undefined ? {} : { spaceBefore }),
          ...(spaceAfter === undefined ? {} : { spaceAfter }),
        })
      } catch (error) {
        throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
          hint: '先用 office.find 确认 pN 或 tN-rN-cN；只给目标元素设置格式，不要整篇重排。',
        })
      }
      const saved = await saveOfficeBuffer(deps, actor, docx, edit.buffer, {
        baseVersion: Number(docx.version),
        source: 'office.format',
        operationId,
        elementId: edit.elementId,
        applied: edit.applied,
      })
      result = {
        fileId: docx.fileId,
        name: docx.name,
        relPath: docx.relPath,
        version: saved.updatedAt,
        operationId,
        elementId: edit.elementId,
        kind: edit.kind,
        applied: edit.applied,
        runCount: edit.runCount,
        wrote: true,
        saved: true,
        editorSync: false,
      }
      break
    }
    case 'office.comment': {
      const action = args.action === undefined ? 'add' : String(args.action)
      if (!['add', 'list', 'reply', 'resolve', 'delete'].includes(action)) {
        throw new EabError(EC.VALIDATION, 'action 只能是 add、list、reply、resolve 或 delete')
      }
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      if (/\.(xlsx|xlsm)$/i.test(file.name)) {
        if (action === 'reply' || action === 'resolve') {
          throw new EabError(EC.VALIDATION, 'xlsx 单元格批注是扁平批注，不支持 reply 或 resolve；请用 add/list/delete')
        }
        const operationId = `op_${ulid()}`
        if (action === 'list') {
          const comments = readXlsxComments(file.buffer)
          result = {
            fileId: file.fileId,
            name: file.name,
            relPath: file.relPath,
            version: file.version,
            operationId,
            action: 'list',
            kind: 'xlsx',
            total: comments.total,
            resolved: comments.resolvedCount,
            unresolved: comments.open,
            comments: comments.comments,
            wrote: false,
            editorSync: false,
          }
          break
        }
        if (action === 'add') {
          const elementId = String(args.elementId ?? '').trim()
          if (!elementId) throw new EabError(EC.VALIDATION, 'xlsx add 时 elementId 不能为空，请传 sN-rN-cN')
          if (typeof args.text !== 'string' || !args.text.trim()) {
            throw new EabError(EC.VALIDATION, 'text 不能为空')
          }
          if (args.oldText !== undefined || args.start !== undefined || args.end !== undefined || args.occurrence !== undefined) {
            throw new EabError(EC.VALIDATION, 'xlsx 批注不支持 oldText/start/end/occurrence，请直接给单元格加批注')
          }
          const author = args.author === undefined ? undefined : String(args.author).trim()
          let edit
          try {
            edit = addXlsxCellComment(file.buffer, {
              elementId,
              text: args.text,
              ...(author ? { author } : {}),
            })
          } catch (error) {
            throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
              hint: '先用 office.find 或 office.read_outline 确认 xlsx 的 sN-rN-cN；同一单元格只能有一条批注。',
            })
          }
          const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
            baseVersion: Number(file.version),
            source: 'office.comment',
            operationId,
            action,
            elementId: edit.elementId,
            commentId: edit.commentId,
            author: edit.author,
            text: edit.text,
          })
          result = {
            fileId: file.fileId,
            name: file.name,
            relPath: file.relPath,
            version: saved.updatedAt,
            operationId,
            action,
            kind: edit.kind,
            elementId: edit.elementId,
            sheetId: edit.sheetId,
            sheetName: edit.sheetName,
            cell: edit.cell,
            commentId: edit.commentId,
            author: edit.author,
            wrote: true,
            saved: true,
            editorSync: false,
          }
          break
        }
        const elementIdArg = args.elementId === undefined ? '' : String(args.elementId).trim()
        const commentIdArg = args.commentId === undefined ? undefined : Number(args.commentId)
        if (commentIdArg !== undefined && (!Number.isInteger(commentIdArg) || commentIdArg < 1)) {
          throw new EabError(EC.VALIDATION, 'commentId 必须是正整数')
        }
        if (elementIdArg && commentIdArg !== undefined) {
          throw new EabError(EC.VALIDATION, 'xlsx delete 时 elementId 和 commentId 只能二选一')
        }
        if (!elementIdArg && commentIdArg === undefined) {
          throw new EabError(EC.VALIDATION, 'xlsx delete 需要 elementId 或 commentId')
        }
        let edit
        try {
          edit = deleteXlsxCellComment(file.buffer, {
            ...(elementIdArg ? { elementId: elementIdArg } : {}),
            ...(commentIdArg === undefined ? {} : { commentId: commentIdArg }),
          })
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: '先用 action=list 确认单元格和 commentId；删除最后一个批注会同时清理 comments、VML 和关系项。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
          baseVersion: Number(file.version),
          source: 'office.comment',
          operationId,
          action,
          elementId: edit.elementId,
          commentId: edit.commentId,
          remaining: edit.remaining,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: saved.updatedAt,
          operationId,
          action,
          kind: edit.kind,
          elementId: edit.elementId,
          sheetId: edit.sheetId,
          sheetName: edit.sheetName,
          cell: edit.cell,
          commentId: edit.commentId,
          deleted: edit.deleted,
          remaining: edit.remaining,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      const docx = await resolveOfficeDocx(deps, actor, args, { space, context })
      const operationId = `op_${ulid()}`
      if (action === 'list') {
        const comments = readDocxComments(docx.buffer)
        result = {
          fileId: docx.fileId,
          name: docx.name,
          relPath: docx.relPath,
          version: docx.version,
          operationId,
          action: 'list',
          total: comments.total,
          resolved: comments.resolvedCount,
          unresolved: comments.open,
          comments: comments.comments,
          wrote: false,
          editorSync: false,
        }
        break
      }
      const commentIdArg = args.commentId === undefined ? undefined : Number(args.commentId)
      if (action !== 'add' && (commentIdArg === undefined || !Number.isInteger(commentIdArg) || commentIdArg < 1)) {
        throw new EabError(EC.VALIDATION, 'commentId 必须是正整数')
      }
      const commentId = commentIdArg ?? 0
      const author = args.author === undefined ? undefined : String(args.author).trim()
      let edit
      try {
        if (action === 'add') {
          const elementId = String(args.elementId ?? '').trim()
          if (!elementId) throw new EabError(EC.VALIDATION, 'elementId 不能为空')
          if (typeof args.text !== 'string' || !args.text.trim()) throw new EabError(EC.VALIDATION, 'text 不能为空')
          const oldText = args.oldText === undefined ? undefined : String(args.oldText)
          const occurrenceArg = args.occurrence === undefined ? undefined : Number(args.occurrence)
          if (occurrenceArg !== undefined && (!Number.isInteger(occurrenceArg) || occurrenceArg < 1)) {
            throw new EabError(EC.VALIDATION, 'occurrence 必须是正整数')
          }
          const start = args.start === undefined ? undefined : Number(args.start)
          const end = args.end === undefined ? undefined : Number(args.end)
          if (oldText !== undefined && (start !== undefined || end !== undefined)) {
            throw new EabError(EC.VALIDATION, 'oldText 和 start/end 只能二选一')
          }
          edit = addDocxComment(docx.buffer, {
            elementId,
            text: args.text,
            ...(author ? { author } : {}),
            ...(oldText !== undefined ? { oldText } : {}),
            ...(occurrenceArg !== undefined ? { occurrence: occurrenceArg } : {}),
            ...(start === undefined ? {} : { start }),
            ...(end === undefined ? {} : { end }),
          })
          const saved = await saveOfficeBuffer(deps, actor, docx, edit.buffer, {
            baseVersion: Number(docx.version),
            source: 'office.comment',
            operationId,
            action,
            elementId: edit.elementId,
            commentId: edit.commentId,
            author: edit.author,
            text: edit.text,
          })
          result = {
            fileId: docx.fileId,
            name: docx.name,
            relPath: docx.relPath,
            version: saved.updatedAt,
            operationId,
            action,
            elementId: edit.elementId,
            kind: edit.kind,
            commentId: edit.commentId,
            author: edit.author,
            ...(edit.start === undefined ? {} : { start: edit.start }),
            ...(edit.end === undefined ? {} : { end: edit.end }),
            wrote: true,
            saved: true,
            editorSync: false,
          }
          break
        }
        if (action === 'reply') {
          if (typeof args.text !== 'string' || !args.text.trim()) throw new EabError(EC.VALIDATION, 'text 不能为空')
          edit = replyDocxComment(docx.buffer, {
            commentId,
            text: args.text,
            ...(author ? { author } : {}),
          })
        } else if (action === 'resolve') {
          edit = resolveDocxComment(docx.buffer, {
            commentId,
            resolved: args.resolved !== false,
          })
        } else {
          edit = deleteDocxComment(docx.buffer, { commentId })
        }
      } catch (error) {
        if (error instanceof EabError) throw error
        throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
          hint:
            action === 'add'
              ? '先用 office.find 确认 pN 或 tN-rN-cN；批注范围可传 oldText 或 start/end 收窄到短语。'
              : '先用 action=list 确认 commentId；删除会连同回复和锚点一起移除。',
        })
      }
      const saved = await saveOfficeBuffer(deps, actor, docx, edit.buffer, {
        baseVersion: Number(docx.version),
        source: 'office.comment',
        operationId,
        action: edit.action,
        commentId: edit.commentId,
        ...(edit.replyId === undefined ? {} : { replyId: edit.replyId }),
        ...(edit.deletedIds === undefined ? {} : { deletedIds: edit.deletedIds }),
      })
      result = {
        fileId: docx.fileId,
        name: docx.name,
        relPath: docx.relPath,
        version: saved.updatedAt,
        operationId,
        action: edit.action,
        commentId: edit.commentId,
        ...(edit.replyId === undefined ? {} : { replyId: edit.replyId }),
        ...(edit.resolved === undefined ? {} : { resolved: edit.resolved }),
        ...(edit.deletedIds === undefined ? {} : { deletedIds: edit.deletedIds }),
        wrote: true,
        saved: true,
        editorSync: false,
      }
      break
    }
    case 'office.replace': {
      const elementId = String(args.elementId ?? '').trim()
      if (!elementId) throw new EabError(EC.VALIDATION, 'elementId 不能为空')
      if (typeof args.newText !== 'string') throw new EabError(EC.VALIDATION, 'newText 必须是字符串')
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      const operationId = `op_${ulid()}`
      const occurrenceArg = args.occurrence === undefined ? undefined : Number(args.occurrence)
      const commonOptions = {
        elementId,
        ...(typeof args.oldText === 'string' ? { oldText: args.oldText } : {}),
        newText: args.newText,
        ...(occurrenceArg === undefined || !Number.isFinite(occurrenceArg) ? {} : { occurrence: occurrenceArg }),
      }
      if (isXlsxFileName(file.name)) {
        let edit
        try {
          edit = replaceXlsxCellText(file.buffer, commonOptions)
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: '先用 office.find 确认 xlsx 单元格 ID（sN-rN-cN）、工作表名和原文，再只替换目标单元格；不要整表覆盖。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
          baseVersion: Number(file.version),
          source: 'office.replace',
          operationId,
          elementId: edit.elementId,
          replacements: edit.replacements,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: saved.updatedAt,
          operationId,
          kind: 'xlsx',
          elementId: edit.elementId,
          cellKind: edit.kind,
          previousText: edit.previousText,
          nextText: edit.nextText,
          replacements: edit.replacements,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      if (isPptxFileName(file.name)) {
        if (occurrenceArg === 0) {
          throw new EabError(EC.VALIDATION, 'pptx 段落替换暂不支持 occurrence=0；请分别指定第几处')
        }
        let edit
        try {
          edit = replacePptxText(file.buffer, commonOptions)
        } catch (error) {
          throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
            hint: '先用 office.find 确认 pptx 段落 ID（sN-pM）和原文；跨 run 时新文本沿用第一个 run 的格式。',
          })
        }
        const saved = await saveOfficeBuffer(deps, actor, file, edit.buffer, {
          baseVersion: Number(file.version),
          source: 'office.replace',
          operationId,
          elementId: edit.elementId,
          replacements: edit.replacements,
        })
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: saved.updatedAt,
          operationId,
          kind: 'pptx',
          elementId: edit.elementId,
          paragraphKind: edit.kind,
          previousText: edit.previousText,
          nextText: edit.nextText,
          replacements: edit.replacements,
          wrote: true,
          saved: true,
          editorSync: false,
        }
        break
      }
      const docx = await resolveOfficeDocx(deps, actor, args, { space, context })
      let edit
      try {
        edit = replaceDocxText(docx.buffer, {
          ...commonOptions,
          ...(args.trackChanges === true ? { trackChanges: true } : {}),
          ...(typeof args.author === 'string' && args.author.trim() ? { author: args.author.trim() } : {}),
        })
      } catch (error) {
        throw new EabError(EC.VALIDATION, error instanceof Error ? error.message : String(error), {
          hint: '先用 office.find 确认 elementId 与原文，再只替换目标片段；不要整篇重写。需要保留修订标记时传 trackChanges=true。',
        })
      }
      const saved = await saveOfficeBuffer(deps, actor, docx, edit.buffer, {
        baseVersion: Number(docx.version),
        source: 'office.replace',
        operationId,
        elementId: edit.elementId,
        replacements: edit.replacements,
      })
      result = {
        fileId: docx.fileId,
        name: docx.name,
        relPath: docx.relPath,
        version: saved.updatedAt,
        operationId,
        elementId: edit.elementId,
        kind: edit.kind,
        previousText: edit.previousText,
        nextText: edit.nextText,
        replacements: edit.replacements,
        ...(edit.tracked ? { trackChanges: true } : {}),
        wrote: true,
        saved: true,
        editorSync: false,
      }
      break
    }
    case 'office.versions': {
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      if (file.source !== 'cloud') {
        // 本地文件不存历史版本：覆盖前由桌面端原子写兜底，版本能力降级返回而不是硬查云表。
        result = {
          fileId: '',
          name: file.name,
          relPath: file.relPath,
          version: Number(file.version) || 0,
          count: 0,
          versions: [],
          supported: false,
          wrote: false,
          hint: '本地文件暂不保留历史版本；需要对比或回滚时，先把它复制一份到云空间。',
        }
        break
      }
      const action = String(args.action ?? 'list').trim().toLowerCase() || 'list'
      if (action === 'list') {
        const versions = listWorkspaceFileVersions(deps, actor, file.fileId)
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          version: Number(file.version),
          count: versions.length,
          versions,
          wrote: false,
        }
        break
      }
      if (action === 'snapshot') {
        const snapshot = createWorkspaceFileSnapshot(deps, actor, file.fileId)
        result = {
          fileId: file.fileId,
          name: file.name,
          relPath: file.relPath,
          created: snapshot.created,
          version: snapshot.version,
          versionId: snapshot.id,
          size: snapshot.size,
          source: snapshot.source,
          summary: snapshot.summary,
          wrote: snapshot.created,
        }
        break
      }
      if (action === 'restore') {
        const versionId = String(args.versionId ?? '').trim()
        if (!versionId) throw new EabError(EC.VALIDATION, 'restore 需要 versionId；先调用 action=list 获取')
        const restored = restoreWorkspaceFileVersion(deps, actor, file.fileId, versionId)
        result = {
          fileId: restored.file.id,
          name: restored.file.name,
          relPath: restored.file.relPath,
          version: restored.file.updatedAt,
          size: restored.file.size,
          restoredVersion: {
            id: restored.restoredVersion.id,
            version: restored.restoredVersion.version,
            createdAt: restored.restoredVersion.createdAt,
          },
          snapshot: restored.file.snapshot ?? null,
          wrote: true,
        }
        break
      }
      throw new EabError(EC.VALIDATION, 'action 只能是 list、snapshot 或 restore')
    }
    case 'office.export': {
      const file = await resolveOfficeFile(deps, actor, args, { space, context })
      const format = (String(args.format ?? 'pdf').trim().toLowerCase() || 'pdf')
      if (format !== 'pdf') throw new EabError(EC.VALIDATION, '当前只支持导出 PDF')
      if (file.source !== 'cloud') {
        // PDF 转换走 OnlyOffice，它只认云空间文件；本地文件先落到云空间再转。
        throw new EabError(
          EC.CONFLICT,
          '导出 PDF 目前只支持云空间文件',
          { hint: '本地文件想转 PDF，先说一句“把这个文件传到云空间再导出 PDF”，我先把文件上传再转换。' },
        )
      }
      let exported: Awaited<ReturnType<typeof exportWorkspaceFileToPdf>>
      try {
        exported = await exportWorkspaceFileToPdf(deps, actor, file.fileId)
      } catch (error) {
        throw error instanceof EabError
          ? error
          : new EabError(EC.INTERNAL, `导出 PDF 失败：${error instanceof Error ? error.message : String(error)}`)
      }
      const stem = file.name.replace(/\.[^.]+$/, '')
      // 导出的 PDF 跟着源文件走：在项目里导出的就落在项目目录，不丢到云空间根。
      const exportDir = file.relPath.includes('/') ? `${file.relPath.slice(0, file.relPath.lastIndexOf('/'))}/` : ''
      const saved = saveUserWorkspaceFile(deps, actor, {
        relPath: `${exportDir}${stem}.pdf`,
        buffer: exported.buffer,
        mime: 'application/pdf',
        channel: 'agent',
      })
      result = {
        sourceFileId: file.fileId,
        sourceName: file.name,
        fileId: saved.id,
        name: saved.name,
        relPath: saved.relPath,
        size: saved.size,
        format: 'pdf',
        wrote: true,
      }
      break
    }
    case 'office.gui': {
      const action = (String(args.action ?? 'prepare').trim().toLowerCase() || 'prepare')
      if (action !== 'prepare' && action !== 'status' && action !== 'report') {
        throw new EabError(EC.VALIDATION, 'action 只能是 prepare、status 或 report')
      }
      const fallbackId = String(args.fallbackId ?? '').trim()
      let fileId = String(args.fileId ?? '').trim()
      if (action !== 'prepare' && !fileId) {
        if (!fallbackId) throw new EabError(EC.VALIDATION, 'status/report 需要 fallbackId，或同时提供 fileId')
        const row = deps.db
          .prepare(
            `SELECT file_id FROM workspace_gui_fallbacks
              WHERE id = ? AND company_id = ? AND user_id = ? LIMIT 1`,
          )
          .get(fallbackId, actor.subject.companyId, actor.subject.userId) as { file_id: string } | undefined
        if (!row) throw new EabError(EC.NOT_FOUND, 'GUI 兜底记录不存在')
        fileId = row.file_id
      }
      const ctx = {
        actor,
        traceId: context.turnId,
        channel: 'agent' as const,
      }
      if (action === 'prepare') {
        const prepared = prepareWorkspaceGuiFallback(deps, ctx, {
          fileId: fileId || undefined,
          path: String(args.path ?? '').trim() || undefined,
          action: String(args.guiAction ?? '').trim() || undefined,
          dialog: String(args.dialog ?? '').trim() || undefined,
          format: String(args.format ?? '').trim() || undefined,
          note: String(args.note ?? '').trim() || undefined,
        })
        result = {
          ...prepared,
          wrote: false,
          requiresUserConfirmation: true,
          agentCanConfirm: false,
          hint: '已生成兜底步骤；请让用户在前端“GUI 兜底”弹窗里点击确认，再由用户自己在 OnlyOffice 完成。不要自行确认或伪造结果。',
        }
        break
      }
      if (action === 'status') {
        const status = getWorkspaceGuiFallback(deps, ctx, fileId, fallbackId)
        result = {
          ...status,
          wrote: false,
          agentCanConfirm: false,
        }
        break
      }
      const reportStatus = String(args.result ?? '').trim().toLowerCase()
      if (reportStatus !== 'success' && reportStatus !== 'failure') {
        throw new EabError(EC.VALIDATION, 'report 需要 result=success 或 failure')
      }
      const reported = reportWorkspaceGuiFallback(
        deps,
        ctx,
        fileId,
        fallbackId,
        reportStatus,
        String(args.detail ?? '').trim(),
      )
      result = {
        ...reported,
        wrote: false,
        reported: true,
        retryable: reportStatus === 'success',
      }
      break
    }
    case 'workspace.send_dingtalk': {
      const fileIdArg = String(args.fileId ?? '').trim()
      const pathArg = String(args.path ?? '').trim()
      const urlArg = String(args.url ?? '').trim()
      if (urlArg) {
        const ref = kbAssetRefOf(urlArg)
        if (!ref) {
          throw new EabError(EC.VALIDATION, '只支持发送 EAB 知识库图片地址', {
            details: { url: urlArg },
            hint: 'url 只接受 /api/kb/assets/<docId>/<assetId> 或 /api/console/kb/docs/<docId>/assets/<assetId>。',
          })
        }
        requireScope(actor.subject, SC.KB_READ)
        const { row, buffer } = getDocAsset(
          deps.db,
          deps.config,
          actor.subject.companyId,
          ref.docId,
          ref.assetId,
        )
        const fileName = row.source_name || `${row.id}.png`
        const mime = dingTalkImageMimeOf(fileName, row.mime)
        if (!mime) {
          throw new EabError(EC.VALIDATION, '知识库资产不是支持的图片格式', {
            details: { docId: ref.docId, assetId: ref.assetId, mime: row.mime },
          })
        }
        const sent = await sendDingTalkFileToUser(deps, {
          companyId: actor.subject.companyId,
          userId: actor.subject.userId,
          fileName,
          mime,
          buffer,
        })
        result = {
          sent: true,
          delivery: 'image',
          source: 'kb-asset',
          to: '钉钉机器人私聊',
          fileName,
          size: buffer.length,
          docId: ref.docId,
          assetId: ref.assetId,
          mime,
          fileType: sent.fileType,
          mediaType: sent.mediaType,
          mediaId: sent.mediaId,
        }
        break
      }
      let targetId = fileIdArg
      let diskImage: WorkspaceImageFile | null = null
      if (!targetId) {
        if (!pathArg) throw new EabError(EC.VALIDATION, 'fileId 和 path 至少提供一个')
        const row = deps.db
          .prepare(
            `SELECT id FROM workspace_files
              WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL
                AND (rel_path = ? OR name = ?)
              ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(actor.subject.companyId, actor.subject.userId, pathArg, pathArg) as { id: string } | undefined
        if (row) {
          targetId = row.id
        } else {
          // 图片可能刚由 project.exec/导出工具写到磁盘，还没进 workspace_files；
          // 只在这类文件确实是用户工作区内的图片时放行。
          try {
            diskImage = readWorkspaceImageFileByPath(deps, actor, pathArg)
          } catch (error) {
            if (error instanceof EabError && error.code === EC.NOT_FOUND) {
              throw new EabError(EC.NOT_FOUND, `云空间里没有找到文件: ${pathArg}`, {
                hint: '先调用 workspace.list 查看文件名和相对路径，再用 path 或 fileId 发送；图片也可以是工作区里刚生成的相对路径。',
              })
            }
            throw error
          }
        }
      }
      const file = targetId ? readUserWorkspaceFile(deps, actor, targetId) : diskImage!
      const imageMime = dingTalkImageMimeOf(file.name, file.mime)
      if (imageMime) {
        // 图片走机器人原生图片消息，直接在钉钉里显示为图片气泡；不再走
        // convFile 用户方向文件消息，否则客户端只会把它当普通文件附件。
        const sent = await sendDingTalkFileToUser(deps, {
          companyId: actor.subject.companyId,
          userId: actor.subject.userId,
          fileName: file.name,
          mime: imageMime,
          buffer: file.buffer,
        })
        result = {
          sent: true,
          delivery: 'image',
          to: '钉钉机器人私聊',
          fileName: file.name,
          size: file.size,
          relPath: file.relPath,
          mime: imageMime,
          fileType: sent.fileType,
          mediaType: sent.mediaType,
          mediaId: sent.mediaId,
        }
        break
      }
      if (space.kind === 'cloud') {
        // 钉钉会话里优先用「用户方向」发文件：convFile/conversations/files/send 会以
        // 操作人 unionId 发出，文件落在机器人私聊右侧，客户端原生带预览/未查收/下载/编辑。
        // 机器人随后会收到同一条 file 入站消息，用 robot_user_file_sends 一次性标记拦截，
        // 跳过个人云空间保存，只回复「你要的文件已发送」。
        const openConversationId = openConversationIdForTool(deps, actor.subject.companyId, context)
        if (context.channel === 'dingtalk' && openConversationId) {
          const uploaded = await uploadFileToUserDrive(deps, {
            companyId: actor.subject.companyId,
            userId: actor.subject.userId,
            fileName: file.name,
            mime: file.mime,
            buffer: file.buffer,
          })
          const markerId = createRobotUserFileSend(deps.db, {
            companyId: actor.subject.companyId,
            userId: actor.subject.userId,
            conversationId: openConversationId,
            fileName: uploaded.fileName,
            sizeBytes: uploaded.size,
          })
          try {
            const sent = await sendDingTalkFileToConversation(deps, {
              companyId: actor.subject.companyId,
              userId: actor.subject.userId,
              openConversationId,
              spaceId: uploaded.spaceId,
              dentryId: uploaded.dentryId,
            })
            markRobotUserFileSendSent(deps.db, markerId, {
              fileId: sent.fileId,
              spaceId: sent.spaceId,
              fileName: sent.name || uploaded.fileName,
            })
            result = {
              sent: true,
              delivery: 'file-user-identity',
              to: '钉钉机器人私聊（用户方向）',
              fileName: sent.name || uploaded.fileName,
              size: uploaded.size,
              relPath: file.relPath,
              fileId: sent.fileId,
            }
          } catch (error) {
            markRobotUserFileSendFailed(deps.db, markerId)
            throw error
          }
          break
        }
        // 网页会话拿不到 openConversationId 时退回机器人 sampleFile，保证仍有文件送达。
        const sent = await sendDingTalkFileToUser(deps, {
          companyId: actor.subject.companyId,
          userId: actor.subject.userId,
          fileName: file.name,
          mime: file.mime,
          buffer: file.buffer,
        })
        result = {
          sent: true,
          delivery: 'file',
          to: '钉钉机器人私聊',
          fileName: file.name,
          size: file.size,
          relPath: file.relPath,
          fileType: sent.fileType,
          mediaType: sent.mediaType,
        }
        break
      }
      const sent = await sendDingTalkFileToUser(deps, {
        companyId: actor.subject.companyId,
        userId: actor.subject.userId,
        fileName: file.name,
        mime: file.mime,
        buffer: file.buffer,
      })
      result = {
        sent: true,
        delivery: 'file',
        to: '钉钉',
        fileName: file.name,
        size: file.size,
        relPath: file.relPath,
        fileType: sent.fileType,
        mediaType: sent.mediaType,
      }
      break
    }
    case 'workspace.rename': {
      const fileIdArg = String(args.fileId ?? '').trim()
      const pathArg = String(args.path ?? '').trim()
      let targetId = fileIdArg
      if (!targetId) {
        if (!pathArg) throw new EabError(EC.VALIDATION, 'fileId 和 path 至少提供一个')
        const row = deps.db
          .prepare(
            `SELECT id FROM workspace_files
              WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL
                AND (rel_path = ? OR name = ?)
              ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(actor.subject.companyId, actor.subject.userId, pathArg, pathArg) as { id: string } | undefined
        if (!row) {
          throw new EabError(EC.NOT_FOUND, `云空间里没有找到文件: ${pathArg}`, {
            hint: '先调用 workspace.list 查看文件名和相对路径，再用 path 或 fileId 重命名。',
          })
        }
        targetId = row.id
      }
      const newName = String(args.newName ?? args.name ?? '').trim()
      if (!newName) throw new EabError(EC.VALIDATION, 'newName 不能为空')
      const renamed = renameUserWorkspaceFile(deps, actor, targetId, newName)
      result = {
        renamed: true,
        fileId: renamed.file.id,
        from: renamed.from,
        to: renamed.to,
        name: renamed.file.name,
      }
      break
    }
    case 'workspace.delete': {
      const fileIdArg = String(args.fileId ?? '').trim()
      const pathArg = spaceScopedPath(space, String(args.path ?? '').trim())
      const batchPaths = Array.isArray(args.paths)
        ? (args.paths as unknown[]).map((item) => spaceScopedPath(space, String(item ?? '').trim())).filter(Boolean)
        : []
      const findByPath = (input: string) =>
        deps.db
          .prepare(
            `SELECT id FROM workspace_files
              WHERE company_id = ? AND owner_user_id = ? AND deleted_at IS NULL
                AND (rel_path = ? OR name = ?)
              ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(actor.subject.companyId, actor.subject.userId, input, input) as { id: string } | undefined
      if (batchPaths.length > 0) {
        // 批量删除：一次调用删完整批，用户只需要批一次（逐个调用会变成一文件一张审批卡）。
        const files: Array<{ fileId: string; fileName: string; relPath: string; size: number }> = []
        const missing: string[] = []
        const failed: Array<{ path: string; error: string }> = []
        for (const item of batchPaths) {
          const row = findByPath(item)
          if (!row) {
            missing.push(item)
            continue
          }
          try {
            const deleted = deleteUserWorkspaceFile(deps, actor, row.id)
            files.push({
              fileId: deleted.file.id,
              fileName: deleted.file.name,
              relPath: deleted.file.relPath,
              size: deleted.file.size,
            })
          } catch (error) {
            failed.push({ path: item, error: error instanceof Error ? error.message : String(error) })
          }
        }
        result = {
          deleted: files.length > 0,
          count: files.length,
          files,
          recycled: true,
          ...(missing.length > 0 ? { missing } : {}),
          ...(failed.length > 0 ? { failed } : {}),
        }
        break
      }
      let targetId = fileIdArg
      if (!targetId) {
        if (!pathArg) throw new EabError(EC.VALIDATION, 'fileId、path、paths 至少提供一个')
        const row = findByPath(pathArg)
        if (!row) {
          throw new EabError(EC.NOT_FOUND, `云空间里没有找到文件: ${pathArg}`, {
            hint: '先调用 workspace.list 查看文件名和相对路径，再用 path 或 fileId 删除。',
          })
        }
        targetId = row.id
      }
      const deleted = deleteUserWorkspaceFile(deps, actor, targetId)
      result = {
        deleted: true,
        fileId: deleted.file.id,
        fileName: deleted.file.name,
        relPath: deleted.file.relPath,
        size: deleted.file.size,
        recycled: true,
      }
      break
    }
    case 'workspace.folder': {
      const action = String(args.action ?? '').trim().toLowerCase()
      const pathArg = spaceScopedPath(space, String(args.path ?? '').trim())
      if (!action) throw new EabError(EC.VALIDATION, 'action 不能为空；可选 create、rename、delete')
      if (!pathArg) throw new EabError(EC.VALIDATION, 'path 不能为空')
      if (action === 'create') {
        const created = createUserWorkspaceFolder(deps, actor, pathArg)
        result = {
          created: true,
          folderPath: created.folderPath,
          name: created.folderPath.split('/').pop(),
          note: '文件夹已创建；空文件夹会保留在云空间列表和 workspace.list 的 folders 里。',
        }
        break
      }
      if (action === 'rename') {
        const newName = String(args.newName ?? args.name ?? '').trim()
        if (!newName) throw new EabError(EC.VALIDATION, 'action=rename 时 newName 不能为空')
        const renamed = renameUserWorkspaceFolder(deps, actor, pathArg, newName)
        result = {
          renamed: true,
          from: renamed.from,
          to: renamed.to,
          folderPath: renamed.to,
          fileCount: renamed.fileCount,
        }
        break
      }
      if (action === 'delete') {
        const deleted = deleteUserWorkspaceFolder(deps, actor, pathArg)
        result = {
          deleted: true,
          folderPath: deleted.folderPath,
          fileCount: deleted.fileCount,
          recycled: true,
          note: '文件夹内的本人文件已移到回收区；其他成员共享来的文件不会被删除。',
        }
        break
      }
      throw new EabError(EC.VALIDATION, `不支持的 action: ${action}`, {
        hint: 'action 只能是 create、rename 或 delete。',
      })
    }
    case 'memory.propose': {
      let content = String(args.content ?? '').trim()
      if (!content) throw new EabError(EC.VALIDATION, '记忆内容不能为空')
      if (content.length > 1000) throw new EabError(EC.VALIDATION, '单条记忆最多 1000 字')
      const requestedScope = args.scopeType === undefined ? 'company' : String(args.scopeType).trim().toLowerCase()
      if (requestedScope !== 'user' && requestedScope !== 'company') {
        throw new EabError(EC.VALIDATION, 'scopeType 只能是 user 或 company')
      }
      const scopeType: 'user' | 'company' = requestedScope
      const defaultType: MemoryType = scopeType === 'user' ? 'preference' : 'decision'
      const requestedType = args.memoryType === undefined ? defaultType : String(args.memoryType).trim().toLowerCase()
      const memoryType: MemoryType =
        requestedType === 'preference' || requestedType === 'fact' || requestedType === 'decision' || requestedType === 'episode'
          ? requestedType
          : normalizeMemoryType(requestedType, defaultType)
      const scopeId = scopeType === 'user' ? actor.person.id : actor.subject.companyId
      const subject = String(args.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
      const predicate = String(args.predicate ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
      const objectText = String(args.object ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
      const factKey = memoryType === 'fact' ? normalizeFactKey(args.factKey) : ''
      const derived = memoryType === 'fact' && !factKey ? structuredFactFromContent(content) : null
      const resolvedSubject = subject || derived?.subject || ''
      const resolvedPredicate = predicate || derived?.predicate || ''
      const resolvedObject = objectText || derived?.objectText || ''
      const resolvedFactKey = factKey || derived?.factKey || ''
      const resolvedConfidence = Number.isFinite(Number(args.confidence))
        ? Math.max(0, Math.min(1, Number(args.confidence)))
        : derived?.confidence ?? 1
      if (resolvedFactKey && !resolvedObject) {
        content = content || [resolvedSubject, resolvedPredicate].filter(Boolean).join(' ')
      }
      if (resolvedObject && !content.includes(resolvedObject)) {
        content = [content, resolvedObject].filter(Boolean).join('：')
      }
      if (memoryLooksSensitive(content) || (resolvedObject && memoryLooksSensitive(resolvedObject))) {
        throw new EabError(EC.VALIDATION, '这条内容包含敏感凭证或隐私信息，不能写入长期记忆')
      }
      const existing = resolvedFactKey
        ? findStructuredFactConflict(deps.db, {
            companyId: actor.subject.companyId,
            scopeType,
            scopeId,
            factKey: resolvedFactKey,
            objectText: resolvedObject || content,
          })
        : findMemoryDuplicateOrConflict(deps.db, {
            companyId: actor.subject.companyId,
            scopeType,
            scopeId,
            memoryType,
            content,
          })
      if (existing?.kind === 'duplicate') {
        result = {
          id: existing.memory.id,
          scopeType,
          memoryType,
          memoryTypeLabel: MEMORY_TYPE_LABELS[memoryType],
          factKey: (existing.memory.factKey ?? resolvedFactKey) || null,
          confirmed: existing.memory.confirmed === 1,
          status: memoryStatus({
            confirmed: existing.memory.confirmed,
            conflict_with: existing.memory.conflict_with ?? null,
          }),
          duplicate: true,
          note: scopeType === 'user'
            ? existing.memory.confirmed === 1
              ? '这条个人记忆已经生效'
              : '这条个人记忆已在你的待确认区，无需重复提交'
            : existing.memory.confirmed === 1
              ? '这条团队记忆已经生效'
              : '这条团队学习已经在待审核队列里，无需重复提交',
        }
        break
      }
      const id = `mem_${ulid()}`
      const now = Date.now()
      const conflictWith = existing?.kind === 'conflict' ? existing.memory.id : null
      // 用户明确让记住的个人事实/偏好/决策，高置信且不冲突就直接生效；团队记忆始终待管理员审核。
      const autoActivate =
        memoryAutoConfirmEnabled() &&
        scopeType === 'user' &&
        !conflictWith &&
        personalMemoryAutoActivates(memoryType, resolvedConfidence)
      deps.db
        .prepare(
          `INSERT INTO memories
             (id, company_id, scope_type, scope_id, user_id, content, memory_type, confirmed,
              conflict_with, subject, predicate, object_text, fact_key, confidence,
              valid_from, importance, sensitivity, extraction_source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', 'tool', ?)`,
        )
        .run(
          id,
          actor.subject.companyId,
          scopeType,
          scopeId,
          actor.person.id,
          content,
          memoryType,
          autoActivate ? 1 : 0,
          conflictWith,
          resolvedSubject || null,
          resolvedPredicate || null,
          resolvedObject || null,
          resolvedFactKey || null,
          resolvedConfidence,
          now,
          memoryType === 'fact' ? 0.7 : 0.6,
          now,
        )
      await embedMemoryRow(deps.db, deps.config.dbPath, actor.subject.companyId, {
        id,
        content,
        memory_type: memoryType,
        confirmed: autoActivate ? 1 : 0,
        conflict_with: conflictWith,
        created_at: now,
      })
      appendAudit(deps.db, {
        companyId: actor.subject.companyId,
        actorUserId: actor.person.id,
        action: 'memory.propose',
        resourceType: 'memory',
        resourceId: id,
        result: 'success',
        detail: {
          scopeType,
          memoryType,
          length: content.length,
          autoActivated: autoActivate,
          ...(conflictWith ? { conflictWith } : {}),
        },
        ip: null,
        channel: 'web',
      })
      result = {
        id,
        scopeType,
        memoryType,
        memoryTypeLabel: MEMORY_TYPE_LABELS[memoryType],
        ...(resolvedFactKey
          ? {
              factKey: resolvedFactKey,
              subject: resolvedSubject || null,
              predicate: resolvedPredicate || null,
              object: resolvedObject || null,
            }
          : {}),
        confirmed: autoActivate,
        status: conflictWith ? 'conflict' : autoActivate ? 'active' : 'pending',
        conflictWith,
        note: scopeType === 'user'
          ? conflictWith
            ? '这条个人记忆与你已确认的旧记忆高度相近，已标为冲突待确认；你在“我的记忆”里确认替换后才会生效'
            : autoActivate
              ? '已记住并自动生效，仅用于你个人的对话上下文，不会共享给团队；可随时在“我的记忆”里删除'
              : '已记为你的个人记忆候选，待你在“我的记忆”确认后生效；不会自动共享给团队'
          : conflictWith
            ? '这条团队学习与已确认的旧记忆高度相近，已标为冲突待确认；管理员确认后才会替换旧记忆'
            : '已提交团队学习候选，待管理员审核通过后对全公司所有智能体生效',
      }
      break
    }
    case 'content.generate_image': {
      const prompt = String(args.prompt ?? '').trim()
      if (!prompt) throw new EabError(EC.VALIDATION, 'prompt 不能为空')
      const asset = await generateImageToWorkspace(deps, actor, {
        prompt,
        size: typeof args.size === 'string' ? args.size : undefined,
        channel: context.channel ?? 'agent',
        traceId: context.traceId ?? null,
      })
      result = {
        fileId: asset.file.id,
        name: asset.file.name,
        relPath: asset.file.relPath,
        size: asset.file.size,
        mime: asset.file.mime,
        downloadUrl: asset.downloadUrl,
        modelKey: asset.modelKey,
        note: `已生成图片「${asset.file.name}」并保存到个人云空间；下载地址 ${asset.downloadUrl}`,
      }
      break
    }
    case 'content.analyze_video': {
      const fileId = String(args.fileId ?? '').trim()
      if (!fileId) throw new EabError(EC.VALIDATION, 'fileId 不能为空')
      const asset = await analyzeVideoToWorkspace(deps, actor, {
        fileId,
        prompt: typeof args.prompt === 'string' ? args.prompt : '',
        channel: context.channel ?? 'agent',
        traceId: context.traceId ?? null,
      })
      result = {
        summary: asset.result.summary,
        transcript: asset.result.transcript,
        visualDescription: asset.result.visualDescription,
        durationSec: asset.result.durationSec,
        width: asset.result.width,
        height: asset.result.height,
        hasAudio: asset.result.hasAudio,
        frames: asset.result.frames,
        truncated: asset.result.truncated,
        notes: asset.result.notes,
        modelKeys: asset.result.modelKeys,
        reportFileId: asset.reportFile.id,
        reportName: asset.reportFile.name,
        downloadUrl: asset.downloadUrl,
        note: `已分析视频并生成报告「${asset.reportFile.name}」；下载地址 ${asset.downloadUrl}`,
      }
      break
    }
    case 'workspace.write': {
      const path = spaceScopedPath(space, String(args.path ?? ''))
      const text = String(args.text ?? '')
      if (!path) throw new EabError(EC.VALIDATION, 'path 不能为空')
      if (text.startsWith('PK\u0003\u0004')) {
        throw new EabError(EC.VALIDATION, 'workspace.write 只接受文本内容，不能直接写二进制 Office 文件', {
          hint: '请把表格写成 CSV/TSV 文本并保存为 .csv，或保存为 .xlsx 让服务端自动转换成真实工作簿；docx/pptx 请用对应的 Office 工具处理。',
        })
      }
      const ext = extname(path).toLowerCase()
      if (ext === '.docx' || ext === '.docm' || ext === '.pptx' || ext === '.pptm' || ext === '.xls' || ext === '.xlsm') {
        throw new EabError(EC.VALIDATION, `workspace.write 不支持直接生成 ${ext} 文件`, {
          hint: 'docx/pptx/xls/xlsm 需要二进制结构，不能用一段文本冒充。表格请写 .csv/.tsv，或写 .xlsx 由服务端生成真实工作簿；Word/PowerPoint 请另存为文本或使用对应的 Office 编辑工具。',
        })
      }
      const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
      const target = safeJoin(root, path)
      if (!target) throw new EabError(EC.VALIDATION, '非法路径')
      mkdirSync(dirname(target), { recursive: true })
      let buffer: Buffer = Buffer.from(text, 'utf8')
      let mime = 'text/plain'
      let note: string | undefined
      if (ext === '.xlsx') {
        const table = parseTabularText(text)
        buffer = buildXlsxFromTabular({
          sheetName: basename(path, ext),
          columns: table.columns,
          rows: table.rows,
        })
        mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        const formatLabel = table.format === 'json'
          ? 'JSON 记录'
          : table.format === 'markdown'
            ? 'Markdown 表格'
            : table.format === 'csv' || table.format === 'tsv'
              ? table.format.toUpperCase()
              : '逐行文本'
        note = `已把${formatLabel}转换为真实 xlsx：${table.rows.length} 行数据、${table.columns.length} 列，可直接用 Excel/OnlyOffice 打开。`
        if (table.format === 'lines') {
          note += ' 当前内容没有识别出多列结构，已按每行一列保存；需要多列表格时请写 CSV、TSV 或 Markdown 表格。'
        }
      }
      // 改前指纹在写盘前取；新建文件没有改前状态，留空。
      const beforeHash = existsSync(target) ? contentDigest(readFileSync(target)) : ''
      writeFileSync(target, buffer)
      const row = deps.db
        .prepare(
          `SELECT id FROM workspace_files WHERE company_id = ? AND scope_type = 'user' AND scope_id = ? AND rel_path = ? AND deleted_at IS NULL`,
        )
        .get(actor.subject.companyId, actor.subject.userId, path) as { id: string } | undefined
      const size = buffer.byteLength
      const fileId = row?.id ?? ulid()
      const now = Date.now()
      if (row) {
        deps.db
          .prepare('UPDATE workspace_files SET size = ?, mime = ?, storage_path = ?, updated_at = ? WHERE id = ?')
          .run(size, mime, target, now, row.id)
      } else {
        deps.db
          .prepare(
            `INSERT INTO workspace_files (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, mime, storage_path, created_at, updated_at)
             VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(fileId, actor.subject.companyId, actor.subject.userId, actor.subject.userId, path, basename(path), size, mime, target, now, now)
      }
      publishWorkspaceFilesChanged(actor.subject.companyId, actor.subject.userId, row ? 'updated' : 'created', [fileId])
      result = { fileId, path, size, created: !row, mime, beforeHash, afterHash: contentDigest(buffer), ...(note ? { note } : {}) }
      break
    }
    case 'workspace.edit': {
      const path = spaceScopedPath(space, String(args.path ?? ''))
      if (!path) throw new EabError(EC.VALIDATION, 'path 不能为空')
      if (!isTextEditableFile(path)) {
        throw new EabError(EC.VALIDATION, '该文件类型暂不支持 Agent 文本局部编辑', {
          hint: 'docx 请先用 office.find 定位段落/单元格，xlsx/xlsm 请先定位单元格，pptx 请先定位段落 sN-pM，再用 office.replace 只替换该元素；workspace.edit 只支持 txt/md/csv/json/代码等文本文件。',
        })
      }
      let rawEdits: unknown = args.edits
      if (typeof rawEdits === 'string') {
        try {
          rawEdits = JSON.parse(rawEdits)
        } catch {
          throw new EabError(EC.VALIDATION, 'edits 必须是 JSON 数组')
        }
      }
      if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
        throw new EabError(EC.VALIDATION, 'edits 不能为空', { hint: '每项至少包含 find 和 replace' })
      }
      if (rawEdits.length > 50) throw new EabError(EC.VALIDATION, '一次最多修改 50 处')
      const edits: WorkspaceTextEdit[] = rawEdits.map((item, index) => {
        if (!item || typeof item !== 'object') {
          throw new EabError(EC.VALIDATION, `第 ${index + 1} 项不是有效对象`)
        }
        const value = item as Record<string, unknown>
        const find = String(value.find ?? '')
        const replace = String(value.replace ?? '')
        if (!find) throw new EabError(EC.VALIDATION, `第 ${index + 1} 项 find 不能为空`)
        return {
          find,
          replace,
          ...(value.occurrence === undefined ? {} : { occurrence: Number(value.occurrence) }),
        }
      })
      const root = userScopeDir(deps, actor.subject.companyId, actor.subject.userId)
      const target = safeJoin(root, path)
      if (!target) throw new EabError(EC.VALIDATION, '非法路径')
      if (!existsSync(target)) throw new EabError(EC.NOT_FOUND, '要修改的文件不存在', { hint: '新文件请先用 workspace.write 创建' })
      const source = readFileSync(target, 'utf8')
      if (Buffer.byteLength(source, 'utf8') > 5 * 1024 * 1024) {
        throw new EabError(EC.VALIDATION, '文件超过 5 MB，暂不支持局部编辑')
      }
      const applied = applyWorkspaceTextEdits(source, edits)
      writeFileSync(target, applied.text, 'utf8')
      const row = deps.db
        .prepare(
          `SELECT id FROM workspace_files WHERE company_id = ? AND scope_type = 'user' AND scope_id = ? AND rel_path = ? AND deleted_at IS NULL`,
        )
        .get(actor.subject.companyId, actor.subject.userId, path) as { id: string } | undefined
      const size = Buffer.byteLength(applied.text, 'utf8')
      const fileId = row?.id ?? ulid()
      const now = Date.now()
      if (row) {
        deps.db
          .prepare('UPDATE workspace_files SET size = ?, storage_path = ?, updated_at = ? WHERE id = ?')
          .run(size, target, now, row.id)
      } else {
        deps.db
          .prepare(
            `INSERT INTO workspace_files (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, mime, storage_path, created_at, updated_at)
             VALUES (?, ?, 'user', ?, ?, ?, ?, ?, 'text/plain', ?, ?, ?)`,
          )
          .run(fileId, actor.subject.companyId, actor.subject.userId, actor.subject.userId, path, basename(path), size, target, now, now)
      }
      publishWorkspaceFilesChanged(actor.subject.companyId, actor.subject.userId, row ? 'updated' : 'created', [fileId])
      result = {
        fileId,
        path,
        size,
        changes: applied.changes,
        matchedEdits: applied.matchedEdits,
        edited: true,
        diff: buildWorkspaceEditDiff(edits),
        beforeHash: contentDigest(source),
        afterHash: contentDigest(applied.text),
      }
      break
    }

    case 'admin.password.reset': {
      const userId = String(args.userId ?? '')
      const password = String(args.password ?? '')
      if (password.length < 8) throw new EabError(EC.VALIDATION, '密码至少 8 位')
      const user = deps.db
        .prepare('SELECT id, name FROM users WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
        .get(userId, actor.subject.companyId) as { id: string; name: string } | undefined
      if (!user) throw new EabError(EC.NOT_FOUND, '成员不存在')
      const now = Date.now()
      deps.db
        .prepare('UPDATE users SET password_hash = ?, password_set_at = ?, updated_at = ? WHERE id = ?')
        .run(hashClientVerifier(deriveClientVerifier(password)), now, now, user.id)
      result = { userId: user.id, name: user.name, reset: true }
      break
    }
    default:
      throw new EabError(EC.NOT_FOUND, `未实现的工具: ${tool.id}`)
  }
    if (webAudit) {
      auditWebTool(deps, actor, webAudit.toolId, webAudit.detail, 'success', startedAt, context)
    }
    // 写入类工具统一补撤回入口：撤回编号就是本次操作的 operationId，
    // 桌面端按同一编号记录备份；本地项目没有绑定电脑时如实标记为不可撤回。
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const payload = result as Record<string, unknown>
      if (
        payload.wrote === true &&
        typeof payload.operationId === 'string' &&
        payload.undoable === undefined
      ) {
        const isCloudFile = typeof payload.fileId === 'string' && payload.fileId !== ''
        const localWithoutDevice = space.kind === 'local' && !space.deviceId
        if (isCloudFile) {
          // 云空间文件有版本快照但没有桌面快照，撤回要走 office.versions 的 restore。
          payload.undoable = false
          payload.undoHint = '云空间文件回滚用 office.versions 的 restore 选历史版本'
        } else {
          payload.undoId = payload.operationId
          payload.undoable = !localWithoutDevice
          if (localWithoutDevice) payload.undoHint = '本地项目没有绑定电脑，这次改动没有留快照'
        }
      }
    }
    if (operationId) completeToolOperation(deps.db, operationId, result)
    runtimeBreaker.noteSuccess(toolKey)
    return result
  } catch (error) {
    toolStatus = 'failed'
    const errorClass = classifyRuntimeError(error, { kind: 'tool', effect: effectScope })
    toolErrorClass = errorClass.category
    runtimeBreaker.noteFailure(toolKey, errorClass.category)
    if (webAudit) {
      auditWebTool(deps, actor, webAudit.toolId, webAudit.detail, 'failure', startedAt, context, error)
    }
    if (operationId) {
      failToolOperation(deps.db, operationId, error, Date.now(), {
        unknownSideEffect: errorClass.category === 'unknown_side_effect',
        effectScope,
      })
    }
    throw error
  } finally {
    release?.()
    toolRelease?.()
    recordToolRun(tool.id, Date.now() - startedAt, toolStatus, lockWaitMs)
    await endSpan(relationalStoreFor(deps.db), toolSpanId, {
      status: toolStatus === 'ok' ? 'ok' : 'error',
      errorClass: toolErrorClass,
    })
  }
}

function projectExecStatus(): {
  mode: ReturnType<typeof resolveProjectExecMode>
  backend: string | null
  backendDetail: string
  network: 'unrestricted' | 'denied'
  strictReady: boolean
  allowlistRules: number
  allowlistError: string | null
} {
  const mode = resolveProjectExecMode()
  let allowlistRules = 0
  let allowlistError: string | null = null
  try {
    allowlistRules = parseProjectCommandAllowlist(process.env.EAB_PROJECT_COMMAND_ALLOWLIST).length
  } catch (error) {
    allowlistError = (error as Error).message
  }
  if (mode !== 'strict') {
    return {
      mode,
      backend: null,
      backendDetail: mode === 'local' ? '本地执行：仅路径锁和危险命令黑名单，没有 OS 隔离' : '未启用项目命令执行',
      network: 'unrestricted',
      strictReady: true,
      allowlistRules,
      allowlistError,
    }
  }
  const capability = projectSandboxCapability()
  return {
    mode,
    backend: capability.backend,
    backendDetail: capability.detail,
    network: capability.backend ? 'denied' : 'unrestricted',
    strictReady: Boolean(capability.backend) && !allowlistError && allowlistRules > 0,
    allowlistRules,
    allowlistError,
  }
}

export function registerToolRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/tools', async (req) => {
    const actor = resolveActor(deps.db, deps.config, req)
    requireEnabled(actor)
    requireScope(actor.subject, SC.AGENT_TOOL_LIST)
    const roleAccess = readToolRoleAccessMap(deps.db, actor.subject.companyId)
    return ok({
      projectExec: projectExecStatus(),
      tools: [
        ...BUILTIN_TOOL_STATIC.map((item) => ({
          id: item.id,
          name: item.name,
          description: item.description,
          dangerous: item.dangerous,
          risk: item.risk,
          approval: item.approval,
          available:
            actor.subject.scopes.has(item.scope) &&
            toolAllowedForRoles(roleAccess.get(item.id), actor.subject.roles ?? []),
          input: item.input,
          source: item.source,
        })),
        // 个人插件工具不进入平台通用工具目录；安装人只在个人工作台看到并调用自己的工具。
        ...pluginToolCatalogFor(deps.db, actor, { scope: 'company' }).map((tool) => ({
          id: tool.id,
          name: tool.name,
          description: tool.description,
          dangerous: false,
          available: tool.available,
          input: tool.input,
          source: 'plugin' as const,
          pluginId: tool.pluginId,
        })),
      ],
    })
  })

  app.post<{
    Params: { id: string }
    Body: { args?: Record<string, unknown>; approvalId?: string; sessionId?: string; idempotencyKey?: string }
  }>(
    '/api/tools/:id/invoke',
    async (req) => {
      const actor = resolveActor(deps.db, deps.config, req)
      requireEnabled(actor)
      const args = (req.body?.args ?? {}) as Record<string, unknown>

      // 插件工具：id 形如 plugin:<instanceKey>:<toolName>，权限与内置工具一致
      if (req.params.id.startsWith('plugin:')) {
        requireScope(actor.subject, SC.AGENT_TOOL_INVOKE)
        const pluginTool = resolvePluginToolByCatalogId(deps.db, actor, req.params.id)
        if (!pluginTool) {
          throw new EabError(EC.NOT_FOUND, `插件工具不存在或当前角色不可用: ${req.params.id}`)
        }
        const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : ''
        const result = await executePluginTool(
          pluginTool,
          args,
          {
            agent: { session: { id: sessionId } },
            session: { id: sessionId },
          },
          {
            maxConcurrent: deps.config.pluginToolMaxConcurrent ?? 4,
            timeoutMs: deps.config.pluginToolTimeoutMs ?? 60_000,
          },
        )
        audit(deps, req, `tool.invoke.plugin:${pluginTool.pluginId}:${pluginTool.name}`, {
          toolId: `plugin:${pluginTool.pluginId}:${pluginTool.name}`,
          args,
        })
        return ok({ toolId: req.params.id, result })
      }

      const tool = TOOLS.find((item) => item.id === req.params.id)
      if (!tool) throw new EabError(EC.NOT_FOUND, `工具不存在: ${req.params.id}`)
      if (!toolAllowedForActor(deps.db, actor, tool.id)) {
        throw new EabError(EC.FORBIDDEN, `当前角色不可使用工具「${tool.name}」`, {
          details: { toolId: tool.id, roles: actor.subject.roles ?? [] },
          hint: '请管理员在控制台「工具」页调整该工具的可用角色',
        })
      }
      requireScope(actor.subject, tool.scope)

      const result = await executeTool(deps, actor, tool.id, args, { kind: 'cloud' }, {
        idempotencyKey: typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined,
        // 直接 API 不阻塞等审批：没有可用审批就生成待办并返回 202，
        // 管理员在控制台通过后，调用方带 approvalId 重试。
        approval: 'defer',
        approvalId: typeof req.body?.approvalId === 'string' ? req.body.approvalId : undefined,
      })
      audit(deps, req, `tool.invoke.${tool.id}`, { toolId: tool.id, args: tool.id === 'admin.password.reset' ? { userId: args.userId } : args })
      return ok({ toolId: tool.id, result })
    },
  )
}

