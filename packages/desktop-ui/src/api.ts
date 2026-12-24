export type ChatRole = 'user' | 'assistant' | 'system'

export type WorkTaskStatus =
  | 'draft'
  | 'planning'
  | 'waiting_plan_confirm'
  | 'running'
  | 'waiting_user'
  | 'waiting_approval'
  | 'paused'
  | 'partial'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface WorkTaskAcceptanceItem {
  key: string
  label: string
  status: 'passed' | 'unmet' | 'pending'
  evidence?: string[]
}

export interface WorkTask {
  id: string
  sessionId: string
  projectId?: string | null
  title: string
  goal: string
  status: WorkTaskStatus
  environment: 'cloud' | 'local' | 'none'
  permissionMode?: string
  acceptance?: WorkTaskAcceptanceItem[]
  acceptanceStatus?: 'pending' | 'passed' | 'unmet'
  resultSummary?: string
  stepDone?: number
  stepTotal?: number
  artifactCount?: number
  createdAt: number
  updatedAt: number
  completedAt?: number | null
}

export interface WorkTaskPlanStep {
  id: string
  seq: number
  title: string
  detail?: string
  owner?: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped' | string
  phase?: string
  note?: string
  acceptance?: string
  artifactIds?: string[]
  updatedAt?: number
}

export interface WorkTaskPlan {
  id: string
  title: string
  status: string
  version?: number
  steps: WorkTaskPlanStep[]
}

export interface WorkTaskRun {
  id: string
  attempt: number
  status: string
  modelId?: string | null
  startedAt: number
  finishedAt?: number | null
  stopReason?: string
}

export interface WorkTaskEvent {
  id?: string
  seq: number
  type: string
  runId?: string | null
  payload?: Record<string, unknown>
  createdAt: number
}

export interface WorkTaskArtifact {
  id: string
  taskId?: string
  stepSeq?: number | null
  name: string
  kind: string
  fileId?: string | null
  relPath: string
  mime?: string
  sizeBytes?: number
  sha256?: string
  preview?: Record<string, unknown>
  status: string
  sourceTool?: string
  createdAt?: number
  updatedAt?: number
}

export interface WorkTaskChangeDiffLine {
  type: 'add' | 'del'
  text: string
}

export interface WorkTaskChangeDiff {
  lines: WorkTaskChangeDiffLine[]
  added: number
  removed: number
  truncated: boolean
}

export interface WorkTaskChange {
  id: string
  /** 写入工具返回的撤销标识；任务改动只有带它才能在详情页撤回。 */
  opId?: string
  relPath?: string
  path?: string
  name?: string
  changeType?: string
  kind?: string
  status?: string
  summary?: string
  note?: string
  line?: number
  diff?: WorkTaskChangeDiff | null
  createdAt?: number
}

export interface WorkTaskFileEntry {
  path: string
  scope: 'project' | 'machine' | 'cloud'
  kind: 'file' | 'dir'
  access: 'read' | 'write' | 'delete'
  reads: number
  writes: number
  lastToolId: string
  lastAt: number
  opId: string | null
  undoOpId: string | null
  status: string
  note: string
}

export interface WorkTaskFilesResult {
  files: WorkTaskFileEntry[]
  total: number
  truncated: boolean
}

export interface WorkTaskDetail {
  task: WorkTask
  plan: WorkTaskPlan | null
  runs: WorkTaskRun[]
  events: WorkTaskEvent[]
  artifacts: WorkTaskArtifact[]
  changes: WorkTaskChange[]
  progress?: { stepDone: number; stepTotal: number; artifactCount: number }
}

export interface WorkTaskSessionSummary {
  id: string
  sessionId: string
  title: string
  status: WorkTaskStatus
  aggregateStatus: WorkTaskStatus
  acceptanceStatus: 'pending' | 'passed' | 'unmet'
  stepDone: number
  stepTotal: number
  artifactCount: number
  taskCount: number
  updatedAt: number
  latestUpdatedAt: number
}

export type ScheduleMode = 'once' | 'daily' | 'weekly' | 'interval'
export type ScheduleStatus = 'active' | 'paused' | 'running' | 'done' | 'error' | 'cancelled'

export type ScheduleIntervalUnit = 'second' | 'minute' | 'hour' | 'day'

export interface ScheduleDraft {
  title?: string
  prompt: string
  mode: ScheduleMode
  at?: string
  time?: string
  days?: number[]
  intervalValue?: number
  intervalUnit?: ScheduleIntervalUnit
  timezone?: string
  channel?: 'web' | 'dingtalk'
  sessionId?: string | null
  activate?: boolean
}

export interface ScheduleView {
  id: string
  title: string
  prompt: string
  mode: ScheduleMode
  rule: Record<string, unknown>
  timezone: string
  channel: 'dingtalk' | 'web'
  status: ScheduleStatus
  sessionId: string | null
  nextRunAt: string
  nextRunLocal: string
  lastRunAt: string | null
  lastError: string | null
  attempts: number
  createdAt: string
}

export interface PluginToolProperty {
  type?: string
  description?: string
  enum?: unknown[]
  default?: unknown
  items?: PluginToolProperty
  properties?: Record<string, PluginToolProperty>
}

export interface PluginTool {
  id: string
  name: string
  description: string
  available: boolean
  input?: {
    type?: string
    properties?: Record<string, PluginToolProperty>
    required?: string[]
  }
}

export interface MyPluginPage {
  id?: string
  title?: string
  /** 服务端声明的实际文件路径；旧字段 path 仍兼容。 */
  file?: string
  path?: string
  kind?: string
}

export interface MyPlugin {
  id: string
  name: string
  version: string
  description: string
  author?: string
  homepage?: string
  license?: string
  format?: 'eab' | 'dsh' | string
  checksum?: string | null
  enabled: boolean
  valid: boolean
  error?: string | null
  lifecycle: 'enabled' | 'disabled' | 'invalid' | string
  scopes?: string[]
  capabilities?: string[]
  keywords?: string[]
  pages?: MyPluginPage[]
  tools: PluginTool[]
  host: {
    loaded: boolean
    error?: string | null
    routes?: string[]
    startedAt?: string | null
    toolExecution?: string
    osSandbox?: string
    sandboxWorkers?: number
    sandboxCapacity?: number
    capabilities?: string[]
  } | null
  install: {
    version?: string
    source?: string
    checksum?: string | null
    installedAt?: string
    updatedAt?: string
  } | null
}

export interface SkillFinding {
  code?: string
  category?: string
  severity?: string
  message?: string
  file?: string
  line?: number
  excerpt?: string
}

/** 输入区技能选择用到的精简目录项（/api/skills）。 */
export interface SkillCatalogItem {
  id: string
  name: string
  description?: string
  enabled?: boolean
  valid?: boolean
}

export interface MySkill {
  id: string
  name: string
  version: string
  description: string
  author?: string
  level?: string
  scopes?: string[]
  triggers?: string[]
  tools?: string[]
  references?: string[]
  risk?: string
  findings?: SkillFinding[]
  checksum?: string | null
  valid: boolean
  error?: string | null
  enabled: boolean
  scope?: string
  instructionPreview?: string
  instructionChars?: number
  install?: {
    source?: string
    sourceRef?: string
    installedAt?: string
    updatedAt?: string
  } | null
}

export interface LibraryInstallInput {
  source: 'browser-dir' | 'npm' | 'github' | 'url' | 'archive'
  files?: Array<{ path: string; data: string }>
  packageName?: string
  package?: string
  version?: string
  registry?: string
  repo?: string
  ref?: string
  subdir?: string
  url?: string
  overwrite?: boolean
}

export interface MyExpert {
  agentKey?: string
  id?: string
  name: string
  description?: string
  skills: string[]
  health: string
  enabled?: boolean
}

export interface MyConnectorTool {
  toolId: string
  name: string
  description: string
}

export interface MyConnectorAccount {
  id: string
  externalAccountId: string
  externalAccountName: string
  status: string
  health: string
}

export interface MyConnector {
  id: string
  type: string
  name: string
  description?: string
  category?: string
  icon?: string
  provider?: string
  health: string
  connected: boolean
  installed: boolean
  transport: string
  connectionId?: string | null
  accounts: MyConnectorAccount[]
  tools: MyConnectorTool[]
  /** true 表示归属当前员工个人，仅本人可见、可解绑。 */
  personal?: boolean
}

export type MarketKind = 'plugin' | 'connector' | 'skill' | 'expert'

/** 市场取数元信息：stale 表示外部来源本轮全部失败、结果回退到最近一次成功快照。 */
export interface MarketMeta {
  /** 结果时间（毫秒）：实时抓取为本轮时间，命中缓存为写入时间，回退快照为快照时间。 */
  fetchedAt: number
  /** 本轮是否没有实时打外部源（命中进程缓存、冷却期或快照）。 */
  cached: boolean
  /** 结果是否来自最近快照。 */
  stale: boolean
  /** 命中总数：只有能给出总数的来源（专家索引）才有。 */
  total?: number
  /** 是否还有下一页：同样只在能给总数时出现。 */
  hasMore?: boolean
}

/** 外部市场条目：服务端代理现成 registry 检索结果；安装仍走既有安装链路。 */
export interface MarketItem {
  id: string
  kind: MarketKind
  name: string
  title: string
  description: string
  version: string
  author: string
  icon: string
  websiteUrl: string
  source: 'npm' | 'github' | 'mcp-registry' | 'mcp-community' | 'internal' | 'expert-catalog'
  sourceRef: string
  installed: boolean
  /** 已采用的外部索引候选：索引当前提示词与采用时不一致，可一键更新到当前版本。 */
  updateAvailable?: boolean
  /** true 表示归属当前员工个人，仅本人可见、可解除。 */
  personal?: boolean
  /** 来源侧排序权重（0~1），仅内部排序用，不强制展示。 */
  score?: number
  /** GitHub 星标数；缺省为空。 */
  stars?: number
  /** 可直连的远程端点（MCP 官方 Registry）；缺省只能走官网外链。 */
  endpoint?: string
  transport?: string
  authType?: string
}

export interface PermissionPolicyView {
  id: string | null
  isDefault: boolean
  maxLevels: number
  includeCompanyAdmin: boolean
  timeoutHours: number
  approverStrategy: string
}

export interface PermissionScopeView {
  code: string
  label: string
  group: string
  dangerous: boolean
  applicable: boolean
  policy: PermissionPolicyView | null
  reason: string
}

/** 记忆条目（GET /api/memories）：设置页「我的记忆」用得到的最小字段集合。 */
export interface MemoryItemView {
  id: string
  scopeType: string
  scopeId: string
  content: string
  memoryType: string
  memoryTypeLabel: string
  confirmed: boolean
  status: string
  createdAt: string
  recallCount?: number
}

export interface PermissionCurrentRoleView {  code: string
  name: string
  policy: PermissionPolicyView | null
}

export interface PermissionStepView {
  id: string
  stepNo: number
  approverUserId: string
  approverName: string
  status: 'pending' | 'active' | 'approved' | 'rejected' | 'skipped' | 'timeout' | string
  cardStatus: string
  cardError: string
  decidedAt: number | null
  decidedBy: string | null
  comment: string
  nodeId: string
  nodeTitle: string
  nodeMode: string
  approverRoleCode: string
  approverRoleName: string
  createdAt: number
  updatedAt: number
}

export interface PermissionRequestView {
  id: string
  requestType: 'role' | 'scope'
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | string
  requesterUserId: string
  requesterName: string
  roleCode: string
  roleName: string
  scopes: string[]
  reason: string
  currentStep: number
  totalSteps: number
  durationHours: number
  requestedExpiresAt: number
  requestDeadline: number
  decidedAt: number | null
  grantedRoleGrantId: string | null
  createdAt: number
  updatedAt: number
  steps: PermissionStepView[]
  urge: { count: number; lastAt: number | null; nextAt: number | null }
}

export interface PermissionConfigView {
  currentRoles: PermissionCurrentRoleView[]
  scopes: PermissionScopeView[]
  currentScopes: Array<{ code: string; label: string; group: string; dangerous: boolean }>
  defaultPolicy: PermissionPolicyView
  canDecide: boolean
  selfOnly: boolean
}

export type SessionEnvironment = 'none' | 'local' | 'cloud'
export type SessionProjectMode = 'chat' | 'task'
export type RuntimeTarget = 'chat' | 'local' | 'cloud'
export type TerminalApprovalMode = 'always' | 'smart' | 'allow'
export type SessionSpaceKind = 'none' | 'local' | 'cloud'

export interface LocalProjectView {
  id: string
  name: string
  origin: 'local' | 'cloud'
  projectPath?: string
  rootPath?: string
  mode?: 'read_write' | 'read_only'
  deviceId?: string | null
  deviceName?: string
  deviceOnline?: boolean
  fileCount?: number
  fileBytes?: number
  cloudRefs?: string[]
  instructions?: string | null
  createdAt?: string
  updatedAt?: string
  lastUsedAt?: string | null
}

export interface CreateProjectInput {
  origin: 'local' | 'cloud'
  name?: string
  /** 只有本地项目需要：那台电脑上的真实目录。 */
  path?: string
  mode?: 'read_write' | 'read_only'
  allowSensitive?: boolean
  deviceId?: string
  instructions?: string
  cloudRefs?: string[]
}

export interface UpdateProjectInput {
  name?: string
  mode?: 'read_write' | 'read_only'
  allowSensitive?: boolean
  instructions?: string
  cloudRefs?: string[]
}

export interface ProjectFileEntry {
  name: string
  path: string
  type: 'file' | 'dir'
  size?: number
  updatedAt?: number
}

export interface ProjectFileListing {
  project: { id: string; name: string; rootPath?: string; mode?: string }
  path: string
  entries: ProjectFileEntry[]
  truncated?: boolean
  total?: number
}

export interface DeleteProjectResult {
  deleted: true
  origin: 'local' | 'cloud'
  recycled?: boolean
  recycledFiles?: number
  skippedFiles?: number
}

export type SessionSummary = {
  id: string
  title: string
  unread: boolean
  environment: SessionEnvironment | null
  projectMode?: SessionProjectMode
  spaceKind?: SessionSpaceKind | null
  spaceId?: string | null
  deviceId?: string | null
  projectName?: string | null
  projectOrigin?: 'local' | 'cloud' | null
  updatedAt: string
  createdAt: string
  pinnedAt: string | null
  archivedAt?: string | null
  modelId?: string | null
  reasoningEffort?: string | null
  source?: string | null
  lastReadAt?: number | null
  projectDeviceOnline?: boolean | null
  workTask?: WorkTaskSessionSummary | null
}

export interface ChatSearchHit {
  sessionId: string
  title: string
  matchedIn: 'title' | 'message'
  snippet: string
  role: 'user' | 'assistant' | ''
  messageId: string
  at: number
}

export interface ChatSearchResult {
  query: string
  items: ChatSearchHit[]
  titleHits: number
  messageHits: number
  truncated: boolean
}

export interface ChatShareState {
  shared: boolean
  token?: string
  path?: string
  expiresAt?: string | null
  maxDays?: number
  revoked?: number
}

/** 消息接口顺带返回的会话快照：输入区芯片以它为权威，不从列表推断。 */
export interface ChatSessionView {
  id: string
  title: string
  spaceKind: SessionSpaceKind
  spaceId: string | null
  projectMode: SessionProjectMode
  environment: SessionEnvironment
  deviceId: string | null
  terminalApprovalMode: TerminalApprovalMode
  modelId?: string | null
  reasoningEffort?: string | null
  project?: {
    id: string
    name: string
    origin: 'local' | 'cloud'
    rootPath?: string
    mode?: 'read_write' | 'read_only'
    deviceId?: string | null
    deviceOnline?: boolean
  } | null
}

export interface SessionCreateOptions {
  environment?: SessionEnvironment
  deviceId?: string | null
  projectMode?: SessionProjectMode
  spaceKind?: SessionSpaceKind
  spaceId?: string | null
  terminalApprovalMode?: TerminalApprovalMode
}

export interface ChatMessage {
  id: string
  role: ChatRole
  text: string
  modelId?: string | null
  modelName?: string | null
  createdAt: string
  meta?: ChatMessageMeta | null
  feedback?: { rating?: 'up' | 'down' | null; reason?: string | null } | null
  reported?: boolean
}

export interface ChatModel {
  id: string
  name: string
  desc?: string | null
  tags?: string[]
  capabilities?: string[]
  provider?: string | null
  providerName?: string | null
  modelKey?: string | null
  thinking?: {
    enabled?: boolean
    options?: Array<{ id: string; label?: string; hint?: string }>
    defaultEffort?: string
    strategy?: string
    source?: string
  } | null
  speed?: { tokensPerSecond?: number | null } | null
}

export interface ModelCatalog {
  person: PersonView
  roles: string[]
  canChat: boolean
  canUseModel: boolean
  autoModelId: string | null
  models: ChatModel[]
  transcribe?: { available?: boolean }
  speech?: { available?: boolean }
}

export interface AgentPlanStep {
  id?: string
  seq?: number
  title: string
  detail?: string
  status?: 'pending' | 'running' | 'done' | 'failed' | 'skipped' | string
  note?: string
  acceptance?: string
}

export interface AgentPlanView {
  id?: string
  planKey?: string
  title: string
  status?: string
  version?: number
  steps: AgentPlanStep[]
}

export interface ChatToolCall {
  id: string
  name: string
  toolId?: string
  args?: Record<string, unknown>
  status?: 'running' | 'done' | 'error' | string
  summary?: string
  durationMs?: number
  round?: number
  /** 工具结果里的文件撤回信息；只有能撤回的写入、删除、重命名才带。 */
  undo?: { undoId?: string; undoable?: boolean; hint?: string }
}

export interface ChatTimelineItem {
  kind: 'reasoning' | 'progress' | 'tool' | string
  id: string
  text?: string
  toolId?: string
  name?: string
  /** 澄清节点：pending 表示 AI 在这里停下来等作答，answered 表示用户已答。 */
  state?: 'pending' | 'answered' | string
  answer?: string
  step?: number
  total?: number
  mode?: string
  label?: string
}

export interface ChatMessageAttachment {
  [key: string]: unknown
  name: string
  size?: number
  type?: string
  workspaceFileId?: string | null
  workspaceRelPath?: string | null
  workspaceMime?: string | null
  workspaceKind?: string | null
  workspaceStatus?: 'active' | 'pending' | 'unsaved' | string | null
  workspaceError?: string | null
  parseKind?: string | null
  parseWarning?: string | null
  /** 会话引用：把另一条会话作为常驻上下文带进本轮，服务端按需读取历史。 */
  conversationId?: string | null
  conversationTitle?: string | null
  conversationIsCurrent?: boolean | null
}

export interface ChatMessageMeta {
  reasoning?: string
  timeline?: ChatTimelineItem[]
  toolCalls?: ChatToolCall[]
  plan?: AgentPlanView | null
  clarify?: Record<string, unknown> | null
  attachments?: ChatMessageAttachment[]
  citations?: Array<Record<string, unknown>>
  tokens?: { prompt?: number; completion?: number }
  /** 整轮计时：服务端在 done 与消息 meta 上写 wallMs，桌面端消息头「已完成，用时 X」读它。 */
  timing?: { ttftMs?: number; genMs?: number; wallMs?: number; startedAt?: number; stages?: Record<string, number> }
  /** 本轮最终态：done / failed / waiting_children。回合头状态文案按它区分，失败轮不再写「已完成」。 */
  turnState?: 'done' | 'failed' | 'waiting_children' | string
  /** 本轮被步数/时长/预算等上限截断，文案按「未完成」处理。 */
  partial?: boolean
  stopReason?: string | null
  runStartedAt?: number
  runFinishedAt?: number
  /** 本轮召回的长程记忆轨迹：网页版据此渲染回答下的「参考的记忆」与右栏相关记忆。 */
  longTermMemoryRecall?: Array<{ id?: string; excerpt?: string; title?: string; score?: number; reason?: string; [key: string]: unknown }>
  memoryHits?: Array<Record<string, unknown>>
  memoryScope?: 'off' | 'session' | 'history'
  /** 后台子 Agent 的进度快照；服务端只把它并进所属回合，不单独成气泡。 */
  teamProgress?: Record<string, unknown> | null
  backgroundWake?: boolean
  progress?: boolean
  clarifyFlowId?: string | null
  clarifyRootMessageId?: string | null
  clarifyStep?: number | null
}

export interface ChatAttachmentInput {
  name: string
  size: number
  type: string
  text?: string
  dataUrl?: string
  workspaceFileId?: string
  workspaceRelPath?: string
  workspaceMime?: string
  workspaceKind?: string
  workspaceStatus?: string
  conversationId?: string
  conversationTitle?: string
  conversationIsCurrent?: boolean
}

export interface ChatAttachment {
  id?: string
  name: string
  size?: number
  type?: string
  text?: string
  dataUrl?: string
  workspaceFileId?: string
  workspaceRelPath?: string
  workspaceMime?: string
}

export interface UploadedWorkspaceFile {
  id: string
  name: string
  relPath: string
  size: number
  mime?: string | null
}

export interface WorkspaceFileBlob {
  blob: Blob
  filename: string
  mime: string
}

export interface WorkspaceFileEntry {
  id: string
  name: string
  relPath: string
  size: number
  mime?: string | null
  scopeType: string
  scopeId: string
  ownerUserId: string
  archived: boolean
  createdAt: string
  updatedAt: string
  shared: boolean
  exists: boolean
}

export interface WorkspaceQuotaView {
  user: {
    limit: number
    used: number
    limitBytes: number
    remainingBytes: number
    percent: number
    fileLimitBytes?: number
  }
  company: { limit: number; used: number }
  fileLimitBytes: number
  remainingBytes: number
  percent: number
  warning: { level: string; message: string }
  quotaSource: string
  roleCodes: string[]
}

export interface WorkspaceRecycleItem {
  id: string
  name: string
  relPath: string
  size: number
  mime?: string | null
  projectPath: string
  deletedAt: number
}

/** 服务端仍在跑的回合。换端打开同一会话时用它把正文续上。 */
export interface ActiveRun {
  runId: string
  sessionId: string
  messageId: string
  modelId: string
  modelName: string
  startedAt: number
  status: 'running' | 'stopped' | 'error'
  reasoning: string
  text: string
  error: string | null
}

export interface PersonView {
  id: string
  name: string
  avatar?: string | null
  deptName?: string | null
}

export interface ContactView {
  email?: string | null
  mobile?: string | null
  emailBound?: boolean
  mobileBound?: boolean
  loginContact?: string | null
  // 服务端 /api/me 的脱敏口径（网页、手机、桌面共用）
  bound?: boolean
  phoneMasked?: string | null
  emailMasked?: string | null
  nationalIdMasked?: string | null
}

export interface MeView {
  person: PersonView
  company: { id: string; name: string }
  /** 账号里配的助手形象与名字，语音唤醒跟着这个名字走。 */
  assistant?: { name?: string; avatarUrl?: string }
  roles: string[]
  dataScope?: string
  capabilities?: Array<{ id: string; label?: string; description?: string }>
  passwordConfigured: boolean
  chatSendMode?: 'queue' | 'interrupt'
  contact?: ContactView
}

export interface VoiceView {
  id: string
  name: string
  instructions: string
  builtin: boolean
  active: boolean
}

export interface VoiceSettings {
  enabled: boolean
  activeVoiceId: string
  instructions: string
  speechMode: 'stream' | 'whole'
  voices: VoiceView[]
  speechAvailable: boolean
  defaults?: { enabled: boolean; activeVoiceId: string }
}

export interface SpeechClip {
  mime: string
  audio: string
  modelId?: string
  modelName?: string
  /** 音色方案指纹（端点 + 声音 + 描述 + seed + 格式），用于本地音频缓存分桶。 */
  scheme?: string
}

export type SsoProvider = 'dingtalk' | 'feishu' | 'wecom'

export interface SsoMethod {
  provider: SsoProvider
  label: string
  configured: boolean
  tenantName: string | null
  appId: string | null
  callback: string
  mode: 'sdk' | 'qrcode'
}

export interface AuthMethods {
  companyId: string
  companyName: string | null
  providers: SsoMethod[]
  dingtalk?: SsoMethod
  feishu?: SsoMethod
  wecom?: SsoMethod
  defaultMethod?: SsoProvider | null
  mail?: { configured: boolean }
}

export interface SsoQrStart {
  ticket: string
  provider: SsoProvider
  label: string
  url: string
  callback: string
  /** 钉钉专用：内嵌扫码页地址，二维码在页面自己的 iframe 里渲染，不依赖手机回连 EAB。 */
  embedUrl?: string
  qrSvg: string
  expiresAt: number
  expiresIn: number
}

export interface SsoQrPoll {
  status: 'pending' | 'ready' | 'failed'
  provider: SsoProvider
  message?: string
  person?: PersonView | null
  expiresAt?: number
}

export interface SsoQrClaim {
  provider: SsoProvider
  person: PersonView | null
  token?: string
  expiresAt: number
  redirectPath: string
}

export interface LoginResult {
  person: PersonView
  roles: string[]
  token?: string
  expiresAt?: number
}

interface Envelope<T> {
  ok: boolean
  data: T
  error?: { code?: string; message?: string; hint?: string }
  /** 登录等少量接口直接返回顶层错误字段，不带 data/error 包层。 */
  code?: string
  message?: string
  hint?: string
}

export class ApiError extends Error {
  status: number
  code: string

  constructor(status: number, message: string, code = '') {
    super(message)
    this.status = status
    this.code = code
  }
}

const clientVersion = '2026.12.24'

/** 允许远程执行：服务端 assertDesktopOrigin 认 `x-eab-desktop`，设备 id 决定改的是哪台机器。 */
export interface RemoteExecState {
  enabled: boolean
  deviceId?: string
  updatedAt?: number
}

function desktopDeviceHeaders(deviceId: string): Record<string, string> {
  const headers: Record<string, string> = { 'x-eab-desktop': '1' }
  const id = String(deviceId || '').trim()
  if (id) headers['x-eab-desktop-device'] = id
  return headers
}

/**
 * 桌面端唯一的服务端入口。
 * 页面不再依赖远端 Cookie，所有请求都带 Bearer；网页端继续走原 Cookie 链路。
 */
export function createClient(baseUrl: string, token: string, options: { onUnauthorized?: () => void } = {}) {
  const origin = new URL(baseUrl).origin
  let currentToken = token
  let unauthorizedNotified = false

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('accept', 'application/json')
    headers.set('x-eab-client', 'desktop')
    headers.set('x-eab-client-version', clientVersion)
    if (currentToken) headers.set('authorization', `Bearer ${currentToken}`)
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')

    let response: Response
    try {
      response = await fetch(new URL(path, origin), { ...init, headers })
    } catch (error) {
      throw new ApiError(0, `无法连接到 EAB 服务：${(error as Error).message}`, 'NETWORK')
    }
    const text = await response.text()
    let body: Envelope<T> | null = null
    try {
      body = text ? JSON.parse(text) as Envelope<T> : null
    } catch {
      // 非 JSON 响应交给下面的状态码分支统一报错，避免把 HTML 错误页抛给界面。
    }
    if (!response.ok || !body || body.ok !== true) {
      const message = body?.error?.message || body?.message || `请求失败（HTTP ${response.status}）`
      const code = body?.error?.code || body?.code || ''
      // 登录接口自己的 401 是“账号密码不对”，不能当成会话失效踢回登录页。
      if (response.status === 401 && !path.startsWith('/api/auth/') && !unauthorizedNotified) {
        unauthorizedNotified = true
        options.onUnauthorized?.()
      }
      throw new ApiError(response.status, message, code)
    }
    return body.data
  }

  async function blobRequest(path: string): Promise<WorkspaceFileBlob> {
    const headers = new Headers({ accept: '*/*', 'x-eab-client': 'desktop', 'x-eab-client-version': clientVersion })
    if (currentToken) headers.set('authorization', `Bearer ${currentToken}`)
    let response: Response
    try {
      response = await fetch(new URL(path, origin), { headers, cache: 'no-store' })
    } catch (error) {
      throw new ApiError(0, `无法连接到 EAB 服务：${(error as Error).message}`, 'NETWORK')
    }
    if (!response.ok) {
      let message = `文件读取失败（HTTP ${response.status}）`
      try {
        const body = await response.clone().json() as Envelope<unknown>
        if (body?.error?.message) message = body.error.message
      } catch {
        // 非 JSON 错误页保留状态码文案。
      }
      throw new ApiError(response.status, message)
    }
    const disposition = response.headers.get('content-disposition') || ''
    const match = disposition.match(/filename\*=UTF-8''([^;]+)|filename="([^"]+)"/i)
    return {
      blob: await response.blob(),
      filename: decodeURIComponent(match?.[1] || match?.[2] || ''),
      mime: response.headers.get('content-type') || '',
    }
  }

  return {
    getToken: () => currentToken,
    /** 插件页面 / 内核页的 iframe 基地址；会话 Cookie 由桌面浏览器会话统一携带。 */
    serverOrigin: () => origin,
    setToken(value: string) {
      currentToken = value
    },
    async login(account: string, verifier: string): Promise<LoginResult> {
      const data = await request<LoginResult>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ account, verifier }),
      })
      if (data.token) currentToken = data.token
      return data
    },
    authMethods(): Promise<AuthMethods> {
      return request<AuthMethods>('/api/auth/methods')
    },
    async startSsoQr(provider: SsoProvider): Promise<SsoQrStart> {
      return request<SsoQrStart>('/api/auth/sso/qr/start', {
        method: 'POST',
        body: JSON.stringify({ provider }),
      })
    },
    ssoQrPoll(ticket: string): Promise<SsoQrPoll> {
      return request<SsoQrPoll>('/api/auth/sso/qr/poll', {
        method: 'POST',
        body: JSON.stringify({ ticket }),
      })
    },
    async claimSsoQr(ticket: string): Promise<SsoQrClaim> {
      const data = await request<SsoQrClaim>('/api/auth/sso/qr/claim', {
        method: 'POST',
        body: JSON.stringify({ ticket }),
      })
      if (data.token) currentToken = data.token
      return data
    },
    async logout(): Promise<void> {
      try {
        await request('/api/auth/logout', { method: 'POST' })
      } finally {
        currentToken = ''
      }
    },
    me(): Promise<MeView> {
      // /api/me 与网页、手机共用同一份个人设置（数据范围、能力项、回复中再发消息的排队/打断）。
      return request('/api/me')
    },
    setChatSendMode(mode: 'queue' | 'interrupt'): Promise<{ chatSendMode: 'queue' | 'interrupt' }> {
      return request('/api/me/chat-send-mode', {
        method: 'PATCH',
        body: JSON.stringify({ chatSendMode: mode }),
      })
    },
    voiceSettings(): Promise<VoiceSettings> {
      return request('/api/me/voice')
    },
    /**
     * 语音对话的转写入口：与网页端 `POST /api/chat/transcribe { dataUrl }` 同一条服务端接口。
     * 传 data URL（base64）而不是二进制，是为了和网页端共用同一套 MIME 收敛逻辑。
     */
    transcribeVoice(dataUrl: string): Promise<{ text?: string }> {
      return request('/api/chat/transcribe', {
        method: 'POST',
        body: JSON.stringify({ dataUrl }),
      })
    },
    updateVoice(patch: { enabled?: boolean; activeVoiceId?: string; speechMode?: 'stream' | 'whole' }): Promise<VoiceSettings> {
      return request('/api/me/voice', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      })
    },
    createVoicePreset(input: { name?: string; instructions: string }): Promise<VoiceSettings> {
      return request('/api/me/voice/presets', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    updateVoicePreset(id: string, input: { name?: string; instructions?: string }): Promise<VoiceSettings> {
      return request(`/api/me/voice/presets/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },
    deleteVoicePreset(id: string): Promise<VoiceSettings> {
      return request(`/api/me/voice/presets/${encodeURIComponent(id)}`, { method: 'DELETE' })
    },
    previewVoice(input: { voiceId?: string; instructions?: string } = {}): Promise<SpeechClip> {
      return request('/api/me/voice/preview', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    /**
     * 流式合成：一句一次请求，服务端回裸 PCM（s16le / 单声道 / 24kHz），首块音频几百毫秒就回来。
     * 桌面端边收边播，不用等整句合成完；配置的 TTS 不支持裸 PCM 时服务端会报错，上层退回整段 mp3。
     */
    async streamSpeech(text: string, opts: { signal?: AbortSignal } = {}): Promise<{ sampleRate: number; scheme: string; body: ReadableStream<Uint8Array> }> {
      const headers = new Headers({ accept: 'audio/pcm', 'x-eab-client': 'desktop', 'x-eab-client-version': clientVersion })
      headers.set('content-type', 'application/json')
      if (currentToken) headers.set('authorization', `Bearer ${currentToken}`)
      let response: Response
      try {
        response = await fetch(new URL('/api/chat/speech/stream', origin), {
          method: 'POST',
          headers,
          body: JSON.stringify({ text }),
          signal: opts.signal,
          cache: 'no-store',
        })
      } catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error
        throw new ApiError(0, `无法连接到 EAB 服务：${(error as Error).message}`, 'NETWORK')
      }
      if (!response.ok || !response.body) {
        let message = `语音合成失败（HTTP ${response.status}）`
        try {
          const body = await response.json() as Envelope<unknown>
          message = body?.error?.message || body?.message || message
        } catch {
          // 非 JSON 错误页保留状态码文案。
        }
        if (response.status === 401 && !unauthorizedNotified) {
          unauthorizedNotified = true
          options.onUnauthorized?.()
        }
        throw new ApiError(response.status, message, 'SPEECH_STREAM')
      }
      const sampleRate = Number(response.headers.get('x-audio-sample-rate') || '') || 24000
      // 服务端给这一轮合成算的音色方案指纹；拿不到（旧服务端）就留空，缓存只能按声音 id 分桶。
      const scheme = (response.headers.get('x-tts-scheme') || '').trim()
      return { sampleRate, scheme, body: response.body }
    },
    /**
     * 语音合成预热：进语音对话时先热一句最短的话。
     * 第一次合成常要 3–7 秒（上游模型冷 / 连接重建），之后只要 300ms 上下；
     * 让这次冷启落在“用户还在说话”的空档里，第一句回答就不用等。
     */
    warmSpeech(): Promise<{
      warmed: boolean
      reason?: string
      firstChunkMs?: number | null
      scheme?: string
      stageMs?: { actor: number; profile: number; anchor?: number; tts?: number; read?: number }
    }> {
      return request('/api/chat/speech/warm', { method: 'POST', body: JSON.stringify({}) })
    },
    async speak(text: string): Promise<SpeechClip> {
      // 上游 TTS 引擎同一时刻只合成一路，忙时会回 409/429。服务端已做排队与退避重试，
      // 这里再兜一层：跨进程/跨设备仍撞上的时候不该让用户看到一条红色「朗读失败」。
      let lastError: unknown = null
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await request<SpeechClip>('/api/chat/speech', {
            method: 'POST',
            body: JSON.stringify({ text }),
          })
        } catch (error) {
          lastError = error
          const message = String((error as Error)?.message || '')
          if (attempt >= 2 || !/被占用|冲突|409|429|限流|busy/i.test(message)) throw error
          await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)))
        }
      }
      throw lastError
    },
    async changePassword(oldVerifier: string, newVerifier: string): Promise<{ changed: boolean; firstSet: boolean }> {
      const data = await request<{ changed: boolean; firstSet: boolean; token?: string }>('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ oldVerifier, newVerifier }),
      })
      // 改密会吊销全部会话；桌面端是 Bearer，服务端回传的新 token 必须立即换上。
      if (data.token) currentToken = data.token
      return { changed: data.changed, firstSet: data.firstSet }
    },
    /** 登录账号绑定：手机号 / 邮箱 / 身份证号，改任何一项都要当前密码确认。 */
    saveContact(input: {
      verifier: string
      phone?: string
      email?: string
      nationalId?: string
      clearPhone?: boolean
      clearEmail?: boolean
      clearNationalId?: boolean
    }): Promise<{ contact: ContactView }> {
      return request('/api/me/contact', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    /** 绑定邮箱前先发验证码，服务端只认最近一次发到该邮箱的码。 */
    sendEmailCode(email: string): Promise<{ sent?: boolean }> {
      return request('/api/auth/email/code', {
        method: 'POST',
        body: JSON.stringify({ email }),
      })
    },
    verifyEmailCode(email: string, code: string): Promise<{ verified?: boolean }> {
      return request('/api/auth/email/verify', {
        method: 'POST',
        body: JSON.stringify({ email, code }),
      })
    },
    /** 允许远程执行：设备侧授权，只有桌面客户端能读改自己这台设备（服务端要 x-eab-desktop 标记 + 设备 id）。 */
    getRemoteExec(deviceId: string): Promise<{ state: RemoteExecState }> {
      return request('/api/desktop/remote-exec', { headers: desktopDeviceHeaders(deviceId) })
    },
    setRemoteExec(deviceId: string, enabled: boolean): Promise<{ state: RemoteExecState }> {
      return request('/api/desktop/remote-exec', {
        method: 'POST',
        headers: desktopDeviceHeaders(deviceId),
        body: JSON.stringify({ enabled }),
      })
    },
    models(): Promise<ModelCatalog> {
      return request('/api/chat/models')
    },
    listSessions(): Promise<{ sessions: SessionSummary[] }> {
      return request('/api/chat/sessions')
    },
    searchChat(query: string, limit = 20): Promise<ChatSearchResult> {
      const params = new URLSearchParams()
      params.set('q', query)
      params.set('limit', String(limit))
      return request(`/api/chat/search?${params.toString()}`)
    },
    getSessionShare(sessionId: string): Promise<ChatShareState> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/share`)
    },
    createSessionShare(sessionId: string, days = 7): Promise<ChatShareState> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/share`, {
        method: 'POST',
        body: JSON.stringify({ days }),
      })
    },
    revokeSessionShare(sessionId: string): Promise<ChatShareState> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/share`, { method: 'DELETE' })
    },
    listWorkTasks(options: { status?: string | null; statusGroup?: string; projectId?: string; q?: string; limit?: number; offset?: number } = {}): Promise<{
      tasks: WorkTask[]
      total?: number
      statusCounts?: Record<string, number>
      hasMore?: boolean
      statusGroup?: string
    }> {
      const params = new URLSearchParams()
      if (options.status && options.status !== 'all') params.set('status', options.status)
      if (options.statusGroup) params.set('statusGroup', options.statusGroup)
      if (options.projectId) params.set('projectId', options.projectId)
      if (options.q) params.set('q', options.q)
      params.set('limit', String(options.limit || 50))
      if (options.offset) params.set('offset', String(options.offset))
      return request(`/api/work-tasks?${params.toString()}`)
    },
    getWorkTask(taskId: string, options: { events?: boolean; runs?: boolean; eventsLimit?: number } = {}): Promise<WorkTaskDetail> {
      const params = new URLSearchParams()
      if (options.events === false) params.set('events', '0')
      if (options.runs === false) params.set('runs', '0')
      if (options.events !== false && options.eventsLimit) params.set('events', String(options.eventsLimit))
      const query = params.toString()
      return request(`/api/work-tasks/${encodeURIComponent(taskId)}${query ? `?${query}` : ''}`)
    },
    getWorkTaskFiles(taskId: string, limit = 200): Promise<WorkTaskFilesResult> {
      const params = new URLSearchParams()
      params.set('limit', String(limit))
      return request(`/api/work-tasks/${encodeURIComponent(taskId)}/files?${params.toString()}`)
    },
    /** 对话页「管理后台」入口的可见性：网页版靠同一个接口决定菜单项是否露出。 */
    getConsoleEntry(): Promise<{ visible: boolean; href?: string }> {
      return request('/api/me/console-entry')
    },
    /** 撤回本轮文件写入；服务端会按 opIds 逆序执行，部分失败也如实返回。 */
    undoChatFiles(sessionId: string, opIds: string[]): Promise<{
      undone: Array<{ opId: string; restored: number; failed: number; alreadyUndone: boolean; reason?: string }>
      restored: number
      failed: number
      allDone: boolean
    }> {
      return request('/api/chat/files/undo', {
        method: 'POST',
        body: JSON.stringify({ sessionId, opIds }),
      })
    },
    /** 按任务台账撤回一条改动；服务端会把它交回执行它的那台桌面还原。 */
    rollbackWorkTaskChange(taskId: string, opId: string): Promise<{
      taskId: string
      total: number
      undone: number
      failed: number
      items: Array<{ opId: string; path?: string; status: string; reason?: string }>
      summary?: string
    }> {
      return request<{
        toolId: string
        result: {
          taskId: string
          total: number
          undone: number
          failed: number
          items: Array<{ opId: string; path?: string; status: string; reason?: string }>
          summary?: string
        }
      }>('/api/tools/task.rollback/invoke', {
        method: 'POST',
        body: JSON.stringify({ args: { taskId, opId } }),
      }).then((response) => response.result)
    },
    pauseWorkTask(taskId: string, reason = '用户暂停了任务'): Promise<{ task: WorkTask; changed: boolean }> {
      return request(`/api/work-tasks/${encodeURIComponent(taskId)}/pause`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      })
    },
    resumeWorkTask(taskId: string): Promise<{ task: WorkTask; prompt?: string }> {
      return request(`/api/work-tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST' })
    },
    cancelWorkTask(taskId: string, reason = '用户取消了任务'): Promise<{ task: WorkTask; changed: boolean }> {
      return request(`/api/work-tasks/${encodeURIComponent(taskId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      })
    },
    renameWorkTask(taskId: string, title: string): Promise<{ task: WorkTask }> {
      return request(`/api/work-tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title }),
      })
    },
    deleteWorkTask(taskId: string): Promise<{ task: WorkTask | null; tasks: WorkTask[]; activeTaskId: string | null }> {
      return request(`/api/work-tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' })
    },
    reorderWorkTasks(orderedIds: string[]): Promise<{ tasks: WorkTask[] }> {
      return request('/api/work-tasks/board-reorder', {
        method: 'POST',
        body: JSON.stringify({ orderedIds }),
      })
    },
    listSchedules(status?: string): Promise<{ schedules: ScheduleView[] }> {
      const params = new URLSearchParams()
      if (status && status !== 'all') params.set('status', status)
      const query = params.toString()
      return request(`/api/schedules${query ? `?${query}` : ''}`)
    },
    createSchedule(draft: ScheduleDraft): Promise<{ schedule: ScheduleView }> {
      return request('/api/schedules', {
        method: 'POST',
        body: JSON.stringify(draft),
      })
    },
    updateSchedule(scheduleId: string, draft: ScheduleDraft): Promise<{ schedule: ScheduleView }> {
      return request(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
        method: 'PATCH',
        body: JSON.stringify(draft),
      })
    },
    pauseSchedule(scheduleId: string): Promise<{ schedule: ScheduleView }> {
      return request(`/api/schedules/${encodeURIComponent(scheduleId)}/pause`, { method: 'POST' })
    },
    resumeSchedule(scheduleId: string): Promise<{ schedule: ScheduleView }> {
      return request(`/api/schedules/${encodeURIComponent(scheduleId)}/resume`, { method: 'POST' })
    },
    deleteSchedule(scheduleId: string): Promise<{ id: string; deleted: true }> {
      return request(`/api/schedules/${encodeURIComponent(scheduleId)}`, { method: 'DELETE' })
    },
    listMyPlugins(): Promise<{
      companyId?: string
      plugins: MyPlugin[]
      stats: { installed: number; enabled: number; tools: number }
      permissions: { install: boolean; uninstall: boolean; configure: boolean; invokeTools: boolean }
    }> {
      return request('/api/my/plugins')
    },
    setPluginEnabled(pluginId: string, enabled: boolean): Promise<{ id: string; enabled: boolean }> {
      return request(`/api/my/plugins/${encodeURIComponent(pluginId)}/state`, {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      })
    },
    installPluginFromGithub(input: { repo: string; ref?: string; subdir?: string; overwrite?: boolean }): Promise<{ plugin: MyPlugin; replaced: boolean }> {
      return request('/api/my/plugins/install', {
        method: 'POST',
        body: JSON.stringify({ source: 'github', ...input }),
      })
    },
    /** 服务端统一安装协议：本机文件夹 / npm / GitHub 三种来源，桌面端一次封装。 */
    installPlugin(input: LibraryInstallInput): Promise<{ plugin: MyPlugin; replaced: boolean; sourcePath?: string }> {
      return request('/api/my/plugins/install', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    refreshPluginHost(pluginId: string): Promise<{ status: MyPlugin['host'] }> {
      return request(`/api/my/plugins/${encodeURIComponent(pluginId)}/host`)
    },
    uninstallPlugin(pluginId: string): Promise<{ id: string; uninstalled: boolean }> {
      return request(`/api/my/plugins/${encodeURIComponent(pluginId)}/uninstall`, { method: 'POST' })
    },
    invokePluginTool(toolId: string, args: Record<string, unknown>): Promise<{ toolId: string; result: unknown }> {
      return request(`/api/tools/${encodeURIComponent(toolId)}/invoke`, {
        method: 'POST',
        body: JSON.stringify({ args }),
      })
    },
    listMySkills(): Promise<{
      skills: MySkill[]
      stats: { installed: number; enabled: number; valid: number; blocked: number }
      permissions: { install: boolean; uninstall: boolean; configure: boolean; approve: boolean }
    }> {
      return request('/api/my/skills')
    },
    /** 输入区「＋ → 技能」用的技能目录，和网页版同一个接口。 */
    async listSkillCatalog(): Promise<SkillCatalogItem[]> {
      const data = await request<{ skills?: SkillCatalogItem[] }>('/api/skills')
      return Array.isArray(data?.skills) ? data.skills : []
    },
    setSkillEnabled(skillId: string, enabled: boolean): Promise<{ id: string; enabled: boolean; skill: MySkill | null }> {
      return request(`/api/my/skills/${encodeURIComponent(skillId)}/state`, {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      })
    },
    installSkillFromGithub(input: { repo: string; ref?: string; subdir?: string; overwrite?: boolean }): Promise<{ skill: MySkill; replaced: boolean; approvalId: string | null }> {
      return request('/api/my/skills/install', {
        method: 'POST',
        body: JSON.stringify({ source: 'github', ...input }),
      })
    },
    installSkill(input: LibraryInstallInput): Promise<{ skill: MySkill; replaced: boolean; approvalId: string | null }> {
      return request('/api/my/skills/install', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    uninstallSkill(skillId: string): Promise<{ id: string; uninstalled: boolean }> {
      return request(`/api/my/skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' })
    },
    listExperts(): Promise<{ experts: { internal: MyExpert[]; remote: MyExpert[] } }> {
      return request('/api/experts')
    },
    /** 员工个人采用内置专家模板；个人模板仅本人可见、可解除。 */
    adoptExpertTemplate(templateKey: string): Promise<{ card: unknown }> {
      return request('/api/my/experts/templates/adopt', {
        method: 'POST',
        body: JSON.stringify({ templateKey }),
      })
    },
    removeExpertTemplate(templateKey: string): Promise<{ removed: boolean }> {
      return request(`/api/my/experts/templates/${encodeURIComponent(templateKey)}`, { method: 'DELETE' })
    },
    /** 采用外部提示词索引里的候选专家：只传条目 id，提示词由服务端回索引取。 */
    adoptCatalogExpert(id: string): Promise<{ card: unknown }> {
      return request('/api/my/experts/catalog/adopt', {
        method: 'POST',
        body: JSON.stringify({ id }),
      })
    },
    /** 批量收录外部索引候选（一次最多 50 位）：已采用或同名由服务端跳过，不覆盖。 */
    adoptCatalogBatch(ids: string[]): Promise<{
      cards: unknown[]
      count: number
      adopted: string[]
      skipped: Array<{ id: string; reason: 'already' | 'missing' }>
    }> {
      return request('/api/my/experts/catalog/adopt-batch', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      })
    },
    /** 已采用的索引候选跟随远端更新：只更新真正采用过的条目。 */
    refreshCatalogExperts(ids: string[]): Promise<{
      cards: unknown[]
      count: number
      updated: string[]
      skipped: Array<{ id: string; reason: 'missing' | 'not-adopted' | 'up-to-date' }>
    }> {
      return request('/api/my/experts/catalog/refresh', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      })
    },
    /** 员工个人导入专家模板（JSON / Markdown / CSV / 纯文本）；个人模板仅本人可见、可解除。 */
    importExpertTemplate(payload: Record<string, unknown>): Promise<{ card: unknown; cards?: unknown[]; count?: number }> {
      return request('/api/my/experts/templates/import', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
    },
    listConnectors(): Promise<{ connectors: MyConnector[] }> {
      return request('/api/connectors')
    },
    /** 员工个人接入远程 MCP；个人接入仅本人可见。 */
    installPersonalMcp(input: { name: string; transport: string; endpoint: string; authType: string }): Promise<{ server: MyConnector }> {
      return request('/api/my/mcp', { method: 'POST', body: JSON.stringify({ ...input, enabled: true }) })
    },
    removePersonalMcp(serverId: string): Promise<unknown> {
      return request(`/api/my/mcp/${encodeURIComponent(serverId)}`, { method: 'DELETE' })
    },
    /** 外部市场检索：按类别查现成 registry，返回条目与当前主体安装态。 */
    listMarket(
      kind: MarketKind,
      q?: string,
      page?: { limit?: number; offset?: number },
    ): Promise<{ items: MarketItem[]; meta?: MarketMeta }> {
      const query = new URLSearchParams({ kind })
      const keyword = (q ?? '').trim()
      if (keyword) query.set('q', keyword)
      if (page?.limit !== undefined) query.set('limit', String(page.limit))
      if (page?.offset !== undefined) query.set('offset', String(page.offset))
      return request(`/api/my/market?${query.toString()}`)
    },
    revokeConnectorConnection(connectionId: string): Promise<unknown> {
      return request(`/api/connector-connections/${encodeURIComponent(connectionId)}`, { method: 'DELETE' })
    },
    authorizeConnector(connectorId: string): Promise<{ authorizeUrl: string; state?: string; provider?: string }> {
      return request(`/api/connector-connections/oauth/authorize?connectorId=${encodeURIComponent(connectorId)}`)
    },
    permissionConfig(): Promise<PermissionConfigView> {
      return request('/api/permissions/config')
    },
    memories(status: 'active' | 'pending' | 'conflict' | 'all' = 'active'): Promise<{ memories: MemoryItemView[] }> {
      return request(`/api/memories?status=${status}`)
    },
    listPermissionRequests(mode: 'mine' | 'todo'): Promise<{ mode: string; requests: PermissionRequestView[] }> {
      return request(`/api/permissions/requests?mode=${mode}`)
    },
    createPermissionRequest(input: { scopeCodes: string[]; roleCode?: string; reason?: string; durationHours?: number }): Promise<{ request: PermissionRequestView; cardPending: boolean }> {
      return request('/api/permissions/requests', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    cancelPermissionRequest(requestId: string): Promise<{ request: PermissionRequestView }> {
      return request(`/api/permissions/requests/${encodeURIComponent(requestId)}/cancel`, { method: 'POST' })
    },
    decidePermissionRequest(requestId: string, input: { stepNo?: number; decision: 'approve' | 'reject'; comment?: string }): Promise<{ request: PermissionRequestView }> {
      return request(`/api/permissions/requests/${encodeURIComponent(requestId)}/decide`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    urgePermissionRequest(requestId: string): Promise<{ request: PermissionRequestView; sent: number }> {
      return request(`/api/permissions/requests/${encodeURIComponent(requestId)}/urge`, { method: 'POST' })
    },
    resendPermissionCard(requestId: string, stepNo?: number): Promise<{ sent: boolean; request: PermissionRequestView }> {
      return request(`/api/permissions/requests/${encodeURIComponent(requestId)}/resend-card`, {
        method: 'POST',
        body: JSON.stringify({ stepNo }),
      })
    },
    /** 附件先落到个人云空间，消息里只带文件 ID，与网页端和手机端共用同一套文件。 */
    async uploadWorkspaceFile(file: File, targetPath?: string): Promise<UploadedWorkspaceFile> {
      const dataUrl = await readFileAsDataUrl(file)
      const contentBase64 = String(dataUrl).split(',')[1] || ''
      const relPath = targetPath?.trim() || chatUploadPath(file.name)
      return request<UploadedWorkspaceFile>('/api/workspace/files', {
        method: 'POST',
        body: JSON.stringify({
          path: relPath,
          name: file.name,
          mime: file.type || 'application/octet-stream',
          contentBase64,
        }),
      })
    },
    listWorkspaceFiles(): Promise<{ items: WorkspaceFileEntry[]; root: string }> {
      return request('/api/workspace/files')
    },
    workspaceQuota(): Promise<WorkspaceQuotaView> {
      return request('/api/workspace/quota')
    },
    createWorkspaceFolder(path: string): Promise<{ folderPath: string; fileId: string }> {
      return request('/api/workspace/folders', {
        method: 'POST',
        body: JSON.stringify({ path }),
      })
    },
    renameWorkspaceFolder(path: string, newName: string): Promise<{ folderPath: string; from: string; to: string; fileCount: number }> {
      return request('/api/workspace/folders', {
        method: 'PATCH',
        body: JSON.stringify({ path, newName }),
      })
    },
    deleteWorkspaceFolder(path: string): Promise<{ deleted: boolean; folderPath: string; fileCount: number }> {
      return request('/api/workspace/folders', {
        method: 'DELETE',
        body: JSON.stringify({ path }),
      })
    },
    renameWorkspaceFile(fileId: string, relPath: string): Promise<WorkspaceFileEntry> {
      return request(`/api/workspace/files/${encodeURIComponent(fileId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ relPath }),
      })
    },
    deleteWorkspaceFile(fileId: string): Promise<{ deleted: boolean; recycled: boolean }> {
      return request(`/api/workspace/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' })
    },
    listWorkspaceRecycle(): Promise<{ items: WorkspaceRecycleItem[]; fileCount: number; totalBytes: number }> {
      return request('/api/workspace/recycle')
    },
    restoreWorkspaceFile(fileId: string): Promise<WorkspaceFileEntry & { restored: boolean }> {
      return request(`/api/workspace/recycle/${encodeURIComponent(fileId)}/restore`, { method: 'POST' })
    },
    purgeWorkspaceRecycle(): Promise<{ purged: boolean; fileCount: number }> {
      return request('/api/workspace/recycle', { method: 'DELETE' })
    },
    sendWorkspaceFileToDingTalk(fileId: string): Promise<Record<string, unknown>> {
      return request(`/api/workspace/files/${encodeURIComponent(fileId)}/send-dingtalk`, { method: 'POST' })
    },
    /** 复制到我的云空间：服务端按 parentPath 决定落点，不传则与原文件同目录。 */
    copyWorkspaceFile(fileId: string, parentPath?: string): Promise<{ id: string; name: string; relPath: string }> {
      return request(`/api/workspace/files/${encodeURIComponent(fileId)}/copy`, {
        method: 'POST',
        body: JSON.stringify({ parentPath: parentPath || '' }),
      })
    },
    /** 新建文本文件：网页端「新建文件」走的同一条 POST /api/workspace/files（path + text）。 */
    createWorkspaceTextFile(path: string, text = ''): Promise<{ id: string; name: string; relPath: string }> {
      return request('/api/workspace/files', {
        method: 'POST',
        body: JSON.stringify({ path, text }),
      })
    },
    /** 覆盖保存文本内容：网页端内联编辑走同一条 POST（path + text + mime + baseVersion）。 */
  saveWorkspaceText(path: string, text: string, mime?: string, baseVersion?: string): Promise<{ id: string; name: string; relPath: string }> {
    return request('/api/workspace/files', {
      method: 'POST',
      body: JSON.stringify({ path, text, mime: mime || 'text/plain; charset=utf-8', baseVersion }),
    })
  },
  /** 带 Bearer 取云端文件：图片缩略图走 preview，其它文件走 download。 */
    workspaceFileBlob(fileId: string, mode: 'preview' | 'download'): Promise<WorkspaceFileBlob> {
      return blobRequest(`/api/workspace/files/${encodeURIComponent(fileId)}/${mode}`)
    },
    /** 正文里的 /api 图片（知识库资产等）必须带 Bearer，否则渲染层直接 <img> 会被 401 拒掉。 */
    assetBlob(path: string): Promise<WorkspaceFileBlob> {
      if (!path.startsWith('/api/')) return Promise.reject(new ApiError(400, '只允许读取 EAB 接口资源', 'VALIDATION'))
      return blobRequest(path)
    },
    async createSession(options: SessionCreateOptions = {}): Promise<{ session: SessionSummary }> {
      const environment = options.environment || 'none'
      const projectMode = options.projectMode || 'chat'
      const spaceKind = options.spaceKind || 'cloud'
      const data = await request<{ session: SessionSummary }>('/api/chat/sessions', {
        method: 'POST',
        body: JSON.stringify({
          spaceKind,
          spaceId: spaceKind === 'local' ? (options.spaceId || null) : null,
          projectMode,
          environment,
          deviceId: environment === 'local' ? (options.deviceId || null) : null,
          terminalApprovalMode: options.terminalApprovalMode || 'smart',
        }),
      })
      return {
        session: {
          ...data.session,
          unread: false,
          pinnedAt: null,
          environment: data.session.environment ?? environment,
          projectMode: data.session.projectMode ?? projectMode,
          deviceId: data.session.deviceId ?? (environment === 'local' ? options.deviceId || null : null),
        },
      }
    },
    setSessionRuntime(sessionId: string, input: { target: RuntimeTarget; deviceId?: string | null; projectId?: string | null; projectMode?: SessionProjectMode }): Promise<{ moved: boolean; session: ChatSessionView }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/runtime`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },
    /** 项目列表按项目文件所在地分源：local=这台电脑的目录，cloud=个人云空间 projects/。 */
    listLocalProjects(origin: 'local' | 'cloud'): Promise<{ projects: LocalProjectView[] }> {
      return request(`/api/local-projects?origin=${encodeURIComponent(origin)}`)
    },
    /**
     * 新建项目。云项目只给名字，由服务端在个人云空间 projects/<名>/ 下建；
     * 本地项目必须带桌面来源标记和本机目录，服务端会让桌面桥校验目录后登记真实路径。
     */
    createProject(input: CreateProjectInput): Promise<{ project: LocalProjectView; created: boolean }> {
      return request('/api/local-projects', {
        method: 'POST',
        headers: input.origin === 'local' ? { 'x-eab-desktop': '1' } : undefined,
        body: JSON.stringify(input),
      })
    },
    /** 改名只动项目登记，不移动本机目录，也不改已经有会话的消息。 */
    updateProject(projectId: string, input: UpdateProjectInput): Promise<{ project: LocalProjectView }> {
      return request(`/api/local-projects/${encodeURIComponent(projectId)}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },
    /** 项目主页的文件页签：只读当前一层，目录点进去再看下一层。 */
    listProjectFiles(projectId: string, options: { path?: string; depth?: number; limit?: number } = {}): Promise<ProjectFileListing> {
      const query = new URLSearchParams()
      query.set('path', options.path || '')
      query.set('depth', String(options.depth ?? 1))
      query.set('limit', String(options.limit ?? 200))
      return request(`/api/local-projects/${encodeURIComponent(projectId)}/files?${query.toString()}`)
    },
    /** 云项目文件移到回收区；本地项目只解除登记，不碰磁盘。 */
    deleteProject(projectId: string): Promise<DeleteProjectResult> {
      return request(`/api/local-projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
    },
    /** 只改项目归属；服务端会按项目来源把执行位置和会话类型一起校准。 */
    setSessionSpace(sessionId: string, input: { spaceKind: SessionSpaceKind; spaceId?: string | null }): Promise<{ moved: boolean; session: ChatSessionView }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/space`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      })
    },
    setSessionTerminalApproval(sessionId: string, mode: TerminalApprovalMode): Promise<{ terminalApprovalMode: TerminalApprovalMode }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/terminal-approval`, {
        method: 'PATCH',
        body: JSON.stringify({ mode }),
      })
    },
    activeRuns(): Promise<{ runs: ActiveRun[] }> {
      return request('/api/chat/runs/active')
    },
    markRead(sessionId: string): Promise<{ read: boolean }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/read`, { method: 'POST' })
    },
    setPinned(sessionId: string, pinned: boolean): Promise<{ pinned: boolean; pinnedAt: string | null }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/pin`, {
        method: 'PATCH',
        body: JSON.stringify({ pinned }),
      })
    },
    setArchived(sessionId: string, archived: boolean): Promise<{ archived: boolean; archivedAt: string | null }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/archive`, {
        method: 'POST',
        body: JSON.stringify({ archived }),
      })
    },
    renameSession(sessionId: string, title: string): Promise<{ renamed: boolean; taskId?: string | null }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title }),
      })
    },
    deleteSession(sessionId: string): Promise<{ deleted: boolean; messagesPurged: number }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
    },
    setSessionModel(sessionId: string, modelId: string | null, reasoningEffort?: string | null): Promise<{ modelId: string | null; modelName: string | null; reasoningEffort: string | null }> {
      return request(`/api/chat/sessions/${encodeURIComponent(sessionId)}/model`, {
        method: 'POST',
        body: JSON.stringify({ modelId, reasoningEffort }),
      })
    },
    async exportSession(sessionId: string, format: 'md' | 'json' = 'md'): Promise<{ filename: string; text: string; contentType: string }> {
      const headers = new Headers({ accept: 'text/markdown, application/json;q=0.8' })
      if (currentToken) headers.set('authorization', `Bearer ${currentToken}`)
      const response = await fetch(new URL(`/api/chat/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`, origin), { headers })
      if (!response.ok) throw new ApiError(response.status, `导出失败（HTTP ${response.status}）`)
      const text = await response.text()
      const disposition = response.headers.get('content-disposition') || ''
      const match = disposition.match(/filename\*=UTF-8''([^;]+)|filename="([^"]+)"/i)
      return {
        filename: decodeURIComponent(match?.[1] || match?.[2] || `EAB-${sessionId}.md`),
        text,
        contentType: response.headers.get('content-type') || 'text/markdown',
      }
    },
    cancelRun(runId: string): Promise<{ cancelled: boolean; forwarded: boolean }> {
      return request(`/api/chat/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' })
    },
    async listMessages(sessionId: string): Promise<{ session: ChatSessionView; messages: ChatMessage[]; hasMore: boolean; nextBefore: string | null }> {
      const data = await request<{ session: ChatSessionView; messages: Array<ChatMessage & { createdAt?: number | string }>; hasMore: boolean; nextBefore: string | null }>(
        `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages?limit=50`,
      )
      return {
        ...data,
        messages: data.messages.map((message) => ({
          ...message,
          createdAt: typeof message.createdAt === 'number'
            ? new Date(message.createdAt).toISOString()
            : String(message.createdAt ?? new Date().toISOString()),
        })),
      }
    },
    /**
     * 全局事件流：同一员工的会话列表、新消息、进行中回合变化。
     * 不能只用当前会话的 POST 流，否则手机或网页在另一端产生的内容不会进来。
     */
    async openEvents(
      onEvent: (event: string, data: Record<string, unknown>) => void,
      signal?: AbortSignal,
    ): Promise<void> {
      const headers = new Headers({
        accept: 'text/event-stream',
        'x-eab-client': 'desktop',
        'x-eab-client-version': clientVersion,
      })
      if (currentToken) headers.set('authorization', `Bearer ${currentToken}`)
      const response = await fetch(new URL('/api/chat/events', origin), {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal,
      })
      if (!response.ok) throw new ApiError(response.status, `事件流连接失败（HTTP ${response.status}）`)
      if (!response.body) throw new ApiError(response.status, '服务端没有返回事件流')
      await readSse(response, onEvent)
    },
    deleteMessage(
      messageId: string,
      mode: 'message' | 'turn' | 'after' = 'message',
    ): Promise<{ deleted: boolean; sessionId: string; mode: string; deletedIds: string[] }> {
      return request(`/api/chat/messages/${encodeURIComponent(messageId)}?mode=${encodeURIComponent(mode)}`, {
        method: 'DELETE',
        body: '{}',
      })
    },
    saveMessageFeedback(
      messageId: string,
      input: { rating: 'up' | 'down' | null; reason?: string; detail?: string },
    ): Promise<{ feedback: { rating: 'up' | 'down'; reason?: string | null; detail?: string | null; updatedAt?: number } | null }> {
      return request(`/api/chat/messages/${encodeURIComponent(messageId)}/feedback`, {
        method: 'PUT',
        body: JSON.stringify(input),
      })
    },
    reportMessage(
      messageId: string,
      input: { reason: string; detail?: string },
    ): Promise<{ report: { reason: string; updatedAt?: number } }> {
      return request(`/api/chat/messages/${encodeURIComponent(messageId)}/report`, {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
    /**
     * 发送一轮消息并按 SSE 读取。
     * 不用 EventSource：它不能带 Authorization 头。
     */
    async sendMessage(
      sessionId: string,
      text: string,
      attachments: ChatAttachmentInput[],
      onEvent: (event: string, data: Record<string, unknown>) => void,
      signal?: AbortSignal,
      clientMessageId?: string,
      reasoningEffort?: string,
      skillIds?: string[],
      clarify?: { flowId?: string; step?: number; rootMessageId?: string },
    ): Promise<void> {
      const headers = new Headers({
        accept: 'text/event-stream',
        'content-type': 'application/json',
        'x-eab-client': 'desktop',
        'x-eab-client-version': clientVersion,
      })
      if (currentToken) headers.set('authorization', `Bearer ${currentToken}`)
      const response = await fetch(new URL('/api/chat/messages', origin), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId,
          text,
          stream: true,
          attachments,
          clientMessageId,
          reasoningEffort: reasoningEffort || null,
          ...(skillIds && skillIds.length > 0 ? { skillIds } : {}),
          // 澄清作答要和网页端带同一组字段，服务端据此把 pending 的 clarify 节点
          // 标成 answered、复用根 assistant 消息，并广播给其他端。
          ...(clarify?.flowId ? { clarifyFlowId: clarify.flowId } : {}),
          ...(clarify?.step ? { clarifyStep: clarify.step } : {}),
          ...(clarify?.rootMessageId ? { clarifyRootMessageId: clarify.rootMessageId } : {}),
        }),
        signal,
      })
      if (!response.ok) {
        const raw = await response.text()
        let message = `发送失败（HTTP ${response.status}）`
        try {
          const parsed = JSON.parse(raw) as { error?: { message?: string } }
          if (parsed?.error?.message) message = parsed.error.message
        } catch {
          // 保留状态码文案
        }
        throw new ApiError(response.status, message)
      }
      const contentType = response.headers.get('content-type') || ''
      if (!contentType.includes('text/event-stream') || !response.body) {
        throw new ApiError(response.status, '服务端没有返回流式响应')
      }
      await readSse(response, onEvent)
    },
    /** 把服务端返回的相对地址补成绝对地址（登录页内嵌扫码如果要用绝对 src）。 */
    resolveUrl(path: string): string {
      return new URL(path, origin).href
    },
    /** 管理后台一次性入口：服务端按权限签发短时票据，票据只能换一次后台会话。 */
    consoleEntryTicket(): Promise<{ url: string }> {
      return request('/api/me/console-entry/ticket', { method: 'POST' })
    },
  }
}

export type EabClient = ReturnType<typeof createClient>

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

function chatUploadPath(name: string): string {
  const now = new Date()
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const uploadId = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, '')
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  return `对话附件/${day}/${uploadId}/${safeUploadName(name)}`
}

function safeUploadName(name: string): string {
  let clean = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
  if (!clean) clean = '附件'
  if (clean.length <= 120) return clean
  const dot = clean.lastIndexOf('.')
  const ext = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : ''
  return `${clean.slice(0, 120 - ext.length).trim()}${ext}`
}

async function readSse(
  response: Response,
  onEvent: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const chunk = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      parseSseChunk(chunk, onEvent)
      boundary = buffer.indexOf('\n\n')
    }
  }
  buffer += decoder.decode()
  if (buffer.trim()) parseSseChunk(buffer, onEvent)
}

function parseSseChunk(chunk: string, onEvent: (event: string, data: Record<string, unknown>) => void) {
  let event = 'message'
  const dataLines: string[] = []
  for (const rawLine of chunk.split(/\r?\n/)) {
    if (rawLine.startsWith('event:')) event = rawLine.slice(6).trim()
    else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart())
  }
  if (dataLines.length === 0) return
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
    onEvent(event, parsed)
  } catch {
    // 半包或心跳数据不交给界面。
  }
}
