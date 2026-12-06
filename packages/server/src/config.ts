/**
 * 服务端配置（T-05）。
 *
 * 规则：
 * 1. 只从环境变量读，不从请求读——租户/路径/端口这类东西绝不允许客户端决定。
 * 2. 非法值直接启动失败（带人话原因），不做"猜一个默认值"。
 * 3. 开发预览开关（devAuth）默认关；只有本机自动化测试显式设 EAB_DEV_AUTH=1 才允许 ?as= 冒充。
 */
import { join } from 'node:path'
import { EC, EabError } from '@eab/domain'
import { defaultHomeDir, readConsoleSettings } from './settings.js'

/** 默认部署目录；桌面端用 EAB_HOME 指到用户数据目录。 */
export const DEFAULT_DATA_DIR = defaultHomeDir()
/** 默认库位置锚定部署目录，而不是进程 cwd——`pnpm --filter` 会把 cwd 切到包目录 */
export const DEFAULT_DB_PATH = join(DEFAULT_DATA_DIR, 'eab.db')

export interface ObjectStorageConfig {
  readonly driver: 's3'
  readonly endpoint: string
  /**
   * OnlyOffice / 浏览器直接访问对象存储的外部地址。
   * EAB 服务端仍用 endpoint 发请求；presign 用这个地址生成 URL。
   * 未配置时沿用 endpoint。
   */
  readonly publicEndpoint?: string
  readonly bucket: string
  readonly region: string
  readonly accessKey: string
  readonly secretKey: string
  readonly prefix: string
  readonly forcePathStyle: boolean
  /** true 时对象存储写失败会回滚本次上传；false 保留本地副本并返回 failed。 */
  readonly required: boolean
}

/** AGT-17 多实例角色：all=单机全量，api=只接 HTTP，worker=只跑单例后台任务。 */
export type ServerRole = 'all' | 'api' | 'worker'

/**
 * 运行时形态：
 * - local：SQLite + 本地磁盘 + 进程内协调，单机默认；
 * - hybrid：SQLite 主库 + Redis/对象存储等外部增强，单 API；
 * - distributed：PostgreSQL 主库 + Redis + 统一存储池 + 多 API，P4 后才可用。
 */
export type RuntimeProfile = 'local' | 'hybrid' | 'distributed'

export interface ServerConfig {
  readonly host: string
  /** 员工对话端口（默认 8787） */
  readonly port: number
  /** 管理控制台端口（默认 8788）；必须与员工端口不同 */
  readonly adminPort: number
  /**
   * 管理后台对外入口；配了反向代理的同源 /admin 时填完整地址，
   * 例如 https://jy.eab/admin。未配置时仍按 host + adminPort 推导。
   */
  readonly adminPublicUrl?: string
  readonly dbPath: string
  /** 运行时形态；默认 local，保持单机零运维。 */
  readonly runtimeProfile: RuntimeProfile
  /**
   * 进程角色（默认 all，保持旧部署行为）。
   * - api：不跑调度、组织同步、渠道长连接、任务图等待恢复等单例后台循环；
   * - worker：照常跑这些单例循环，但仍监听端口以便容器健康检查。
   */
  readonly serverRole?: ServerRole
  /**
   * 是否显式允许多个 EAB 进程共享同一数据目录（默认 false）。
   * 开启后跳过单写进程锁，改用数据库租约协调单例任务；只应配合同一台主机/共享卷使用。
   */
  readonly multiInstance?: boolean
  /** 单公司模式：整个实例只服务这一家公司、一个组织架构（默认 c1） */
  readonly companyId: string
  /** 开发预览：允许用 ?as=<userId> 冒充身份。生产必须关。 */
  readonly devAuth: boolean
  /**
   * 控制台服务令牌（可选，给脚本/自动化用）。
   * 浏览器不用它，浏览器走"超级管理员账号 + 密码"登录。
   */
  readonly consoleToken: string
  /** 控制台超级管理员账号：默认 admin，可用 EAB_ADMIN_USER 覆盖 */
  readonly adminUser: string
  /** 控制台超级管理员密码：未配置时启动自动生成并写 .eab-dev/admin-credentials.txt */
  readonly adminPassword: string
  /** 密码来源：环境变量（改了要重启）还是自动生成并落盘（可在账号中心直接改） */
  readonly adminPasswordSource?: 'env' | 'auto'
  /** 总存储位置（所有未独立配置的分类都以它为根）；启动时由 settings 解析后填入 */
  readonly dataDir?: string
  /** 数据目录是否由 EAB_DB 环境变量锁定（锁定时控制台不能改数据库位置） */
  readonly dataDirEnvLocked?: boolean
  /** 数据库目录（eab.db、secrets.json、管理员凭据所在目录） */
  readonly dbDir?: string
  /** 个人 / 部门 / 公司云空间根目录 */
  readonly workspacesDir?: string
  /** 公司 bucket 工作区硬上限（字节）；默认 20 GiB，可用 EAB_WORKSPACE_COMPANY_QUOTA_BYTES 覆盖。 */
  readonly workspaceCompanyQuotaBytes?: number
  /** 工作区对象/配额后台对账间隔毫秒；0 表示关闭。默认 6 小时。 */
  readonly workspaceReconcileIntervalMs?: number
  /** OnlyOffice DocumentServer 的浏览器访问地址；为空表示未启用在线文档编辑 */
  readonly onlyOfficeUrl: string
  /** OnlyOffice JWT 密钥，必须与容器里的 JWT_SECRET 一致 */
  readonly onlyOfficeJwtSecret: string
  /** OnlyOffice 容器回访 EAB 的内部地址；默认按 Docker Desktop 的 host.docker.internal 推导 */
  readonly onlyOfficeInternalUrl: string
  /** 临时文件目录 */
  readonly tmpDir?: string
  /** 数据库备份目录 */
  readonly backupsDir?: string
  /** 插件安装目录 */
  readonly pluginsDir?: string
  /** 插件运行数据目录（DSH_HOME 隔离树） */
  readonly dshHomeDir?: string
  /** 插件目录是否由 EAB_PLUGINS_DIR 环境变量锁定 */
  readonly pluginsEnvLocked?: boolean
  /** 是否允许非本机地址登录控制台。默认否——控制台只在服务器本机/内网跳板用。 */
  readonly allowRemoteConsole: boolean
  /** 网络项由环境变量固定时，控制台不能改；未固定的项可在控制台保存。 */
  readonly networkEnvLocked?: {
    readonly host: boolean
    readonly chatPort: boolean
    readonly adminPort: boolean
    readonly allowRemoteConsole: boolean
  }
  /**
   * 可选 HTTPS：同时配置证书与私钥时，两个端口都以 TLS 启动。
   * 没有证书时仍能用登录信封加密，但生产必须再套可信反向代理或证书。
   */
  readonly tls?: {
    readonly certPath: string
    readonly keyPath: string
    readonly caPath?: string
  }
  readonly logLevel: string
  /** JSONL 日志目录；默认 <dataDir>/logs，独立于工作区对象桶，不占云空间配额 */
  readonly logDir?: string
  /** 轮转分片归档目录；默认 <logDir>/archive */
  readonly logArchiveDir?: string
  /** 单个日志分片上限字节；默认 50MiB，0 表示只按天分片 */
  readonly logMaxFileBytes?: number
  /** 日志文件保留天数；默认 14 天，0 表示不自动删除 */
  readonly logRetentionDays?: number
  /** 是否同时输出到 stdout；默认 true，容器部署可关掉只留文件 */
  readonly logMirrorStdout?: boolean
  /**
   * 终端镜像的最低级别：默认 warn，只把警告和错误打到终端；
   * info/debug 仍完整落盘。排查时设 EAB_LOG_MIRROR_LEVEL=info 恢复全量，off 完全不镜像。
   */
  readonly logMirrorLevel?: string
  /** 每条日志同步落盘；默认 true，保证进程被强杀时已写入的行不丢 */
  readonly logSync?: boolean
  /** Loki 查询地址；配置后控制台 /api/console/logs 可跨节点查询 */
  readonly logLokiUrl?: string
  /** 独立日志桶；不填则归档只留本地目录 */
  readonly logS3Bucket?: string
  /** 日志桶前缀；默认 logs */
  readonly logS3Prefix?: string
  /** 独立日志桶 endpoint/凭证；不填复用工作区 S3 */
  readonly logS3Endpoint?: string
  readonly logS3Region?: string
  readonly logS3AccessKey?: string
  readonly logS3SecretKey?: string
  /** 独立日志桶服务端加密：AES256 或 aws:kms；不填不主动设置 */
  readonly logS3Sse?: string
  readonly logS3KmsKeyId?: string
  /** 是否把启动期 console.* 也写入 JSONL；默认 true */
  readonly logConsoleBridge?: boolean
  /** 网页对话全局同时生成上限；超出排队 */
  readonly chatMaxConcurrent?: number
  /** 全局排队上限；满了直接 429 */
  readonly chatQueueLimit?: number
  /** 排队最长等待毫秒数；超时 429 */
  readonly chatQueueTimeoutMs?: number
  /** 同一个人同时最多几条在途消息 */
  readonly chatUserMaxInFlight?: number
  /** 同一个人每分钟最多发起几条消息 */
  readonly chatUserMessagesPerMinute?: number
  /** 单轮普通问答的总墙钟预算；默认 180 秒 */
  readonly chatTurnTimeoutMs?: number
  /** 工程/项目意图的单轮总墙钟预算；默认 30 分钟 */
  readonly chatProjectTurnTimeoutMs?: number
  /** 单轮最多几次工具调用；默认 48 */
  readonly chatTurnMaxToolCalls?: number
  /** 工程/项目意图单轮最多几次工具调用；默认 160 */
  readonly chatProjectTurnMaxToolCalls?: number
  /** 单轮最多多少字思考；默认 8000（与时间线上限对齐，超出部分不再进入上下文和前端） */
  readonly chatTurnMaxReasoningChars?: number
  /** 普通回合累计 token 预算；默认 400000，0 表示不设 */
  readonly chatTurnMaxTokens?: number
  /** 工程/项目回合累计 token 预算；默认 1500000，0 表示不设 */
  readonly chatProjectTurnMaxTokens?: number
  /** 普通回合累计成本预算（元）；默认 0，表示不设 */
  readonly chatTurnMaxCost?: number
  /** 工程/项目回合累计成本预算（元）；默认 0，表示不设 */
  readonly chatProjectTurnMaxCost?: number
  /** 普通回合首 Token 提示阈值；默认 60000 毫秒 */
  readonly chatFirstTokenMs?: number
  /** 普通回合无进展提示阈值；默认 90000 毫秒 */
  readonly chatNoProgressMs?: number
  /** 工程/项目回合无进展提示阈值；默认 300000 毫秒 */
  readonly chatProjectNoProgressMs?: number
  /** 同一个模型同时生成上限；默认 4 */
  readonly chatModelMaxConcurrent?: number
  /** 同一个公司同时生成上限；默认等于全局上限 */
  readonly chatCompanyMaxConcurrent?: number
  /** 同一内置工具同时执行上限；默认 8 */
  readonly toolMaxConcurrent?: number
  /** 工具级排队上限；默认 200 */
  readonly toolQueueLimit?: number
  /** 工具级等待名额超时毫秒；默认 30 秒 */
  readonly toolTimeoutMs?: number
  /** 同一插件工具同时执行上限；默认 4 */
  readonly pluginToolMaxConcurrent?: number
  /** 插件工具执行超时毫秒；默认 60 秒 */
  readonly pluginToolTimeoutMs?: number
  /** MCP 工具执行超时毫秒；默认 30 秒 */
  readonly mcpToolTimeoutMs?: number
  /** 一次 agent.spawn 最多并行几个子 Agent；默认 4 */
  readonly agentMaxParallel?: number
  /** 子 Agent 最大嵌套深度（根为 0）；默认 2 */
  readonly agentMaxDepth?: number
  /** 单个子 Agent 最多重试几次；默认 1 */
  readonly agentMaxRetries?: number
  /** 模型显式给子任务设置预算时的最低 token 安全线；默认 8000，避免 50/200 tokens 首轮即停 */
  readonly agentMinTaskTokens?: number
  /** 模型显式给子任务设置预算时的最低时长安全线；默认 120 秒 */
  readonly agentMinTaskDurationMs?: number
  /** 模型显式给子任务设置预算时的最低轮次安全线；默认 4 轮 */
  readonly agentMinTaskRounds?: number
  /** 是否按岗位卡/任务预算硬停 token；默认 false，只统计用量不因 token 中断 */
  readonly agentTokenBudgetEnforced?: boolean
  /** 子 Agent 空闲多久没有新任务就自动注销；默认 120 秒 */
  readonly agentWorkerIdleMs?: number
  /** 每个会话团队最多几个活跃子 Agent；默认 8 */
  readonly agentMaxWorkers?: number
  /** 每会话活跃岗位上限是否来自环境变量；控制台显式值始终优先于它 */
  readonly agentMaxWorkersFromEnv?: boolean
  /** 子 Agent 等待父 Agent 回答超过多久转为注销；默认 30 分钟 */
  readonly agentWaitingTtlMs?: number
  /** 软注销后保留 worker 与消息多久；默认 24 小时，0 表示不保留 */
  readonly agentWorkerRetentionMs?: number
  /** 子 Agent 单次任务最多几个模型→工具循环；默认 12（父 Agent 仍为 4） */
  readonly agentChildMaxRounds?: number
  /** 独立验收员最多几个模型→工具循环；默认 10 */
  readonly agentCriticMaxRounds?: number
  /** 独立验收员整轮最长等待；默认 5 分钟，超时按验收失败处理 */
  readonly agentCriticTimeoutMs?: number
  /** 父 Agent 等待子 Agent 事件的最长时间；默认 30 秒 */
  readonly agentWaitTimeoutMs?: number
  /**
   * 后台子 Agent 结束时唤醒父 Agent 的内部调度轮最长等待；默认 120 秒。
   * 超时后不能再让等待中的子 Agent 一直停在「等待主 Agent 回答」，
   * 服务端会中止本轮并给子 Agent 一条可执行的兜底指令。
   */
  readonly agentWakeTimeoutMs?: number
  /**
   * 父回合仍在运行时唤醒重试的次数与间隔；默认 60 次、每 5 秒一次。
   * 超过后不再无限重试，而是让等待中的子 Agent 收口并给用户说明。
   */
  readonly agentWakeRetryLimit?: number
  readonly agentWakeRetryIntervalMs?: number
  /**
   * 子 Agent 启动后第一次安排父 Agent 唤醒的延迟；默认 400ms。
   * 单测可调大，避免后台定时器在测试拆机后触发。
   */
  readonly agentWakeInitialDelayMs?: number
  /** 所有请求体同时在内存中的粗略预算（MB）；超过时新的大请求直接 429 */
  readonly maxInflightBodyMb?: number
  /** 缓存后端：auto（数据连接里有 Redis 才接入）、memory、redis、off（仍用内存，只是不尝试外部） */
  readonly cacheBackend: 'auto' | 'memory' | 'redis' | 'off'
  /** Redis 连接串；仅作 EAB_BACKENDS_FROM_ENV=1 时的兼容回退，默认不使用 */
  readonly redisUrl: string
  /** Redis key 前缀，避免与服务器上其它应用冲突 */
  readonly redisPrefix: string
  /** PostgreSQL 后端：auto（数据连接里有 PG 才接入）、off、mirror（审计镜像） */
  readonly postgresBackend: 'auto' | 'off' | 'mirror'
  /** PostgreSQL 连接串；仅作 EAB_BACKENDS_FROM_ENV=1 时的兼容回退，默认不使用 */
  readonly postgresUrl: string
  /**
   * 审计读取数据源：
   * - sqlite（默认）：始终读 SQLite 权威链；
   * - postgres：PG 审计镜像可用时读 PG，失败回退 SQLite；
   * - auto：PG 审计镜像可用时读 PG，否则读 SQLite。
   */
  readonly auditRead: 'sqlite' | 'postgres' | 'auto'
  /**
   * 审计写入数据源：
   * - auto（默认）：PG 可用时由 PG 链分配 seq/hash，SQLite 异步投影；
   * - postgres：同上，但 PG 不可用时回退 SQLite；
   * - sqlite：保持原有同步 SQLite 写。
   */
  readonly auditWrite: 'sqlite' | 'postgres' | 'auto'
  /**
   * 会话列表读取数据源：
   * 会话与消息读取数据源：
   * - sqlite（默认）：始终读 SQLite 权威会话；
   * - postgres：PG 正式表追平后读正式表，未追平/失败回退 SQLite；
   * - auto：PG 正式表可用时读 PG，否则读 SQLite。
   */
  readonly chatRead: 'sqlite' | 'postgres' | 'auto'
  /**
   * 会话与消息写入数据源：
   * - sqlite（默认）：保持现有 SQLite 主写，不写 PG 正式表；
   * - shadow：SQLite 主写，outbox 异步追平 PG 镜像与正式表；
   * - postgres：PG 正式表主写；当前尚未启用，网页核心已走仓储，但渠道/任务/删除等写点仍为 SQLite，配置后仍安全回退 SQLite。
   */
  readonly chatWrite: 'sqlite' | 'shadow' | 'postgres'
  /**
   * 目标 PostgreSQL schema；默认 public。
   * 多套 EAB 共用一个数据库时，用独立 schema 做隔离，首次空 schema 会自动建表。
   */
  readonly pgSchema: string
  /**
   * P4g-2 统一关系仓储：
   * - sqlite（默认）：已迁移域继续包 SQLite，未迁移域完全不变；
   * - postgres：已迁移域使用 PG；PG 不可用时启动仍按 strict 策略，域内不静默回退。
   */
  readonly relationalStore: 'sqlite' | 'postgres'
  /**
   * 允许在聊天主库仍为 SQLite 时打开 EAB_RELATIONAL_STORE=postgres。
   * 工作任务会写 chat_sessions.active_task_id 与会话标题；聊天不同为 PG 时会出现
   * 任务当前指针、会话标题与聊天主库不一致；默认 false，只有明确做单域验证时才临时打开。
   */
  readonly relationalStoreAllowPartial: boolean
  /** 连接空 PG 时是否自动执行 pending 迁移，默认 true。 */
  readonly pgAutoMigrate: boolean
  /** 是否允许用环境变量作为平台后端来源；默认关闭，平台后端以控制台“数据连接”为准。 */
  readonly backendsFromEnv: boolean
  /** 显式要求的外部后端连不上时是否启动失败；默认 false，降级继续跑 */
  readonly backendsStrict: boolean
  /**
   * 可选的对象存储：对话附件先落本地缓存，再镜像到 S3/MinIO。
   * 未配置时完全走本地磁盘，不改变现有部署。
   */
  readonly objectStorage?: ObjectStorageConfig
}

function readPgSchema(raw: string | undefined): string {
  const value = (raw ?? 'public').trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)) {
    throw new EabError(EC.VALIDATION, `环境变量 EAB_PG_SCHEMA 非法：${value}`, {
      hint: 'schema 只允许字母、数字和下划线，且必须以字母或下划线开头',
    })
  }
  return value
}

function readInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new EabError(EC.VALIDATION, `环境变量 ${name} 必须是正整数，当前是 ${raw}`)
  }
  return value
}

/** 0 表示不限制；用于“每用户同时在途”这类可关闭的闸门。 */
function readNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new EabError(EC.VALIDATION, `环境变量 ${name} 必须是非负整数，当前是 ${raw}`)
  }
  return value
}

/** 允许小数的非负配置；用于成本（元）这类需要两位小数的预算。 */
function readNonNegativeNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new EabError(EC.VALIDATION, `环境变量 ${name} 必须是非负数，当前是 ${raw}`)
  }
  return value
}

function readEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
  name: string,
): T {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return fallback
  if (!allowed.includes(value as T)) {
    throw new EabError(EC.VALIDATION, `环境变量 ${name} 只能是 ${allowed.join(' / ')}，当前是 ${raw}`)
  }
  return value as T
}

function normalizeBaseUrl(raw: string | undefined, name: string): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new EabError(EC.VALIDATION, `环境变量 ${name} 不是合法地址：${value}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EabError(EC.VALIDATION, `环境变量 ${name} 只支持 http/https：${value}`)
  }
  if (url.search || url.hash) {
    throw new EabError(EC.VALIDATION, `环境变量 ${name} 不能带查询参数或锚点：${value}`)
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

/** 管理后台对外入口只接受站点根或 /admin，避免把任意路径带进登录跳转。 */
function normalizeAdminPublicUrl(raw: string | undefined): string {
  const base = normalizeBaseUrl(raw, 'EAB_ADMIN_PUBLIC_URL')
  if (!base) return ''
  const url = new URL(base)
  if (url.pathname !== '/' && url.pathname !== '/admin') {
    throw new EabError(EC.VALIDATION, 'EAB_ADMIN_PUBLIC_URL 只能填站点根或 /admin', {
      hint: '例如 https://jy.eab 或 https://jy.eab/admin',
    })
  }
  return `${url.origin}/admin`
}

function readObjectStorageConfig(env: NodeJS.ProcessEnv): ObjectStorageConfig | undefined {
  const endpoint = normalizeBaseUrl(env.EAB_S3_ENDPOINT, 'EAB_S3_ENDPOINT')
  if (!endpoint) return undefined
  const publicEndpoint = env.EAB_S3_PUBLIC_ENDPOINT
    ? normalizeBaseUrl(env.EAB_S3_PUBLIC_ENDPOINT, 'EAB_S3_PUBLIC_ENDPOINT')
    : undefined
  const bucket = (env.EAB_S3_BUCKET ?? '').trim()
  const accessKey = (env.EAB_S3_ACCESS_KEY ?? '').trim()
  const secretKey = (env.EAB_S3_SECRET_KEY ?? '').trim()
  if (!bucket || !accessKey || !secretKey) {
    throw new EabError(
      EC.VALIDATION,
      '已配置 EAB_S3_ENDPOINT，但缺少 S3 桶名或访问密钥',
      { hint: '请同时配置 EAB_S3_BUCKET、EAB_S3_ACCESS_KEY、EAB_S3_SECRET_KEY，或删除 EAB_S3_ENDPOINT 以继续只用本地磁盘。' },
    )
  }
  return {
    driver: 's3',
    endpoint,
    ...(publicEndpoint ? { publicEndpoint } : {}),
    bucket,
    region: (env.EAB_S3_REGION ?? 'us-east-1').trim() || 'us-east-1',
    accessKey,
    secretKey,
    prefix: (env.EAB_S3_PREFIX ?? 'eab').trim().replace(/^\/+|\/+$/g, '') || 'eab',
    forcePathStyle: (env.EAB_S3_FORCE_PATH_STYLE ?? '1') === '1',
    required: (env.EAB_S3_REQUIRED ?? '0') === '1',
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const settings = readConsoleSettings()
  const port = readInt(
    env.EAB_PORT ?? (settings.chatPort === null ? undefined : String(settings.chatPort)),
    8787,
    'EAB_PORT',
  )
  if (port > 65535) {
    throw new EabError(EC.VALIDATION, `环境变量 EAB_PORT 超出范围：${port}`)
  }
  const adminPort = readInt(
    env.EAB_ADMIN_PORT ?? (settings.adminPort === null ? undefined : String(settings.adminPort)),
    8788,
    'EAB_ADMIN_PORT',
  )
  if (adminPort > 65535) {
    throw new EabError(EC.VALIDATION, `环境变量 EAB_ADMIN_PORT 超出范围：${adminPort}`)
  }
  if (adminPort === port) {
    throw new EabError(EC.VALIDATION, 'EAB_ADMIN_PORT 不能与 EAB_PORT 相同：两个入口必须分端口', {
      hint: '例如员工 8787、管理 8788',
    })
  }
  const adminPublicUrl = normalizeAdminPublicUrl(env.EAB_ADMIN_PUBLIC_URL)

  const host = (env.EAB_HOST ?? settings.host ?? '127.0.0.1').trim()
  if (!host || /\s/.test(host)) {
    throw new EabError(EC.VALIDATION, `监听地址不合法：${host}`, { hint: '本机用 127.0.0.1，局域网用 0.0.0.0' })
  }

  const onlyOfficeUrl = normalizeBaseUrl(env.EAB_ONLYOFFICE_URL, 'EAB_ONLYOFFICE_URL')
  const onlyOfficeJwtSecret = (env.EAB_ONLYOFFICE_JWT_SECRET ?? '').trim()
  if (onlyOfficeUrl && !onlyOfficeJwtSecret) {
    throw new EabError(EC.VALIDATION, '启用了 OnlyOffice 但缺少 JWT 密钥', {
      hint: 'EAB_ONLYOFFICE_JWT_SECRET 必须与 OnlyOffice 容器的 JWT_SECRET 一致',
    })
  }
  const onlyOfficeInternalUrl = normalizeBaseUrl(
    env.EAB_ONLYOFFICE_INTERNAL_URL ?? `http://host.docker.internal:${port}`,
    'EAB_ONLYOFFICE_INTERNAL_URL',
  )

  const roleRaw = (env.EAB_SERVER_ROLE ?? 'all').trim().toLowerCase()
  if (roleRaw !== 'all' && roleRaw !== 'api' && roleRaw !== 'worker') {
    throw new EabError(EC.VALIDATION, `EAB_SERVER_ROLE 只能是 all、api 或 worker，当前是 ${roleRaw}`, {
      hint: '单机保持 all；Compose 部署用 api 接流量、worker 跑后台单例任务',
    })
  }
  const multiInstance = (env.EAB_MULTI_INSTANCE ?? '0') === '1'
  if (multiInstance && roleRaw === 'all') {
    throw new EabError(EC.VALIDATION, 'EAB_MULTI_INSTANCE=1 时必须显式指定 EAB_SERVER_ROLE=api 或 worker', {
      hint: 'all 角色会同时跑 HTTP 与单例后台任务，多实例下容易重复执行',
    })
  }

  const runtimeProfile = readEnum(
    env.EAB_RUNTIME_PROFILE,
    ['local', 'hybrid', 'distributed'] as const,
    'local',
    'EAB_RUNTIME_PROFILE',
  )
  if (runtimeProfile === 'distributed' && !multiInstance) {
    throw new EabError(
      EC.VALIDATION,
      'EAB_RUNTIME_PROFILE=distributed 需要同时设置 EAB_MULTI_INSTANCE=1 与 EAB_SERVER_ROLE=api/worker',
      {
        hint: 'distributed 是声明式运行形态；单机仍用 local/hybrid。能力矩阵会独立显示未收口的 relational/audit/storage-pool。',
      },
    )
  }

  const tlsCertPath = env.EAB_TLS_CERT?.trim() ?? ''
  const tlsKeyPath = env.EAB_TLS_KEY?.trim() ?? ''
  if ((tlsCertPath && !tlsKeyPath) || (!tlsCertPath && tlsKeyPath)) {
    throw new EabError(EC.VALIDATION, 'EAB_TLS_CERT 与 EAB_TLS_KEY 必须同时配置', {
      hint: '只配一个无法启动 HTTPS；不配则继续用 HTTP + 登录信封加密。',
    })
  }
  const tls = tlsCertPath && tlsKeyPath
    ? { certPath: tlsCertPath, keyPath: tlsKeyPath, caPath: env.EAB_TLS_CA?.trim() || undefined }
    : undefined

  return {
    host,
    port,
    adminPort,
    ...(adminPublicUrl ? { adminPublicUrl } : {}),
    dbPath: env.EAB_DB ?? DEFAULT_DB_PATH,
    runtimeProfile,
    serverRole: roleRaw,
    multiInstance,
    tls,
    companyId: env.EAB_COMPANY_ID ?? 'c1',
    devAuth: (env.EAB_DEV_AUTH ?? '0') === '1',
    onlyOfficeUrl,
    onlyOfficeJwtSecret,
    onlyOfficeInternalUrl,
    /** 新名字优先；`EAB_PLATFORM_TOKEN` 只为兼容旧部署保留 */
    consoleToken: env.EAB_CONSOLE_TOKEN ?? env.EAB_PLATFORM_TOKEN ?? '',
    adminUser: env.EAB_ADMIN_USER ?? 'admin',
    adminPassword: env.EAB_ADMIN_PASSWORD ?? '',
    allowRemoteConsole:
      env.EAB_CONSOLE_ALLOW_REMOTE === undefined
        ? settings.allowRemoteConsole
        : env.EAB_CONSOLE_ALLOW_REMOTE === '1',
    networkEnvLocked: {
      host: env.EAB_HOST !== undefined,
      chatPort: env.EAB_PORT !== undefined,
      adminPort: env.EAB_ADMIN_PORT !== undefined,
      allowRemoteConsole: env.EAB_CONSOLE_ALLOW_REMOTE !== undefined,
    },
    // 默认只留警告和错误：不输出逐请求 2xx 日志，避免常驻进程刷屏和日志文件无限增长。
    // 排查问题时可临时用 EAB_LOG_LEVEL=info 恢复请求日志。
    logLevel: env.EAB_LOG_LEVEL ?? 'warn',
    logDir: env.EAB_LOG_DIR?.trim() || undefined,
    logArchiveDir: env.EAB_LOG_ARCHIVE_DIR?.trim() || undefined,
    logMaxFileBytes: readNonNegativeInt(
      env.EAB_LOG_MAX_FILE_BYTES,
      50 * 1024 * 1024,
      'EAB_LOG_MAX_FILE_BYTES',
    ),
    logRetentionDays: readNonNegativeInt(env.EAB_LOG_RETENTION_DAYS, 14, 'EAB_LOG_RETENTION_DAYS'),
    logMirrorStdout: env.EAB_LOG_MIRROR_STDOUT !== '0',
    // 终端只显示警告和错误，info/debug 只进日志文件；排障用 EAB_LOG_MIRROR_LEVEL=info 临时放开。
    logMirrorLevel: env.EAB_LOG_MIRROR_LEVEL?.trim() || 'warn',
    logSync: env.EAB_LOG_SYNC !== '0',
    logLokiUrl: env.EAB_LOG_LOKI_URL?.trim() || undefined,
    logS3Bucket: env.EAB_LOG_S3_BUCKET?.trim() || undefined,
    logS3Prefix: env.EAB_LOG_S3_PREFIX?.trim() || 'logs',
    logS3Endpoint: env.EAB_LOG_S3_ENDPOINT?.trim() || undefined,
    logS3Region: env.EAB_LOG_S3_REGION?.trim() || undefined,
    logS3AccessKey: env.EAB_LOG_S3_ACCESS_KEY?.trim() || undefined,
    logS3SecretKey: env.EAB_LOG_S3_SECRET_KEY?.trim() || undefined,
    logS3Sse: env.EAB_LOG_S3_SSE?.trim() || undefined,
    logS3KmsKeyId: env.EAB_LOG_S3_KMS_KEY_ID?.trim() || undefined,
    logConsoleBridge: env.EAB_LOG_CONSOLE !== '0',
    chatMaxConcurrent: readInt(env.EAB_CHAT_MAX_CONCURRENT, 8, 'EAB_CHAT_MAX_CONCURRENT'),
    chatQueueLimit: readInt(env.EAB_CHAT_QUEUE_LIMIT, 100, 'EAB_CHAT_QUEUE_LIMIT'),
    chatQueueTimeoutMs: readInt(env.EAB_CHAT_QUEUE_TIMEOUT_MS, 240_000, 'EAB_CHAT_QUEUE_TIMEOUT_MS'),
    // 0 = 不限制；每个会话独立回复，用户开多个对话时不应该被“同时最多 2 条”挡住。
    chatUserMaxInFlight: readNonNegativeInt(
      env.EAB_CHAT_USER_MAX_IN_FLIGHT,
      0,
      'EAB_CHAT_USER_MAX_IN_FLIGHT',
    ),
    chatUserMessagesPerMinute: readInt(env.EAB_CHAT_USER_MESSAGES_PER_MINUTE, 20, 'EAB_CHAT_USER_MESSAGES_PER_MINUTE'),
    chatTurnTimeoutMs: readInt(env.EAB_CHAT_TURN_TIMEOUT_MS, 180_000, 'EAB_CHAT_TURN_TIMEOUT_MS'),
    chatProjectTurnTimeoutMs: readInt(
      env.EAB_CHAT_PROJECT_TURN_TIMEOUT_MS,
      1_800_000,
      'EAB_CHAT_PROJECT_TURN_TIMEOUT_MS',
    ),
    chatTurnMaxToolCalls: readInt(env.EAB_CHAT_TURN_MAX_TOOL_CALLS, 48, 'EAB_CHAT_TURN_MAX_TOOL_CALLS'),
    chatProjectTurnMaxToolCalls: readInt(
      env.EAB_CHAT_PROJECT_TURN_MAX_TOOL_CALLS,
      160,
      'EAB_CHAT_PROJECT_TURN_MAX_TOOL_CALLS',
    ),
    /**
     * 单轮思考字数预算。思考会完整进时序思维链给用户看，上限低于时间线的
     * 8000 字就会在「思考正写到关键处」被切断，看起来像卡死。两者对齐，
     * 只有真的异常啰嗦（超过 8000 字）才截。
     */
    chatTurnMaxReasoningChars: readInt(
      env.EAB_CHAT_TURN_MAX_REASONING_CHARS,
      8_000,
      'EAB_CHAT_TURN_MAX_REASONING_CHARS',
    ),
    chatTurnMaxTokens: readNonNegativeInt(
      env.EAB_CHAT_TURN_MAX_TOKENS,
      400_000,
      'EAB_CHAT_TURN_MAX_TOKENS',
    ),
    chatProjectTurnMaxTokens: readNonNegativeInt(
      env.EAB_CHAT_PROJECT_TURN_MAX_TOKENS,
      1_500_000,
      'EAB_CHAT_PROJECT_TURN_MAX_TOKENS',
    ),
    chatTurnMaxCost: readNonNegativeNumber(env.EAB_CHAT_TURN_MAX_COST, 0, 'EAB_CHAT_TURN_MAX_COST'),
    chatProjectTurnMaxCost: readNonNegativeNumber(
      env.EAB_CHAT_PROJECT_TURN_MAX_COST,
      0,
      'EAB_CHAT_PROJECT_TURN_MAX_COST',
    ),
    chatFirstTokenMs: readInt(env.EAB_CHAT_FIRST_TOKEN_MS, 60_000, 'EAB_CHAT_FIRST_TOKEN_MS'),
    chatNoProgressMs: readInt(env.EAB_CHAT_NO_PROGRESS_MS, 90_000, 'EAB_CHAT_NO_PROGRESS_MS'),
    chatProjectNoProgressMs: readInt(
      env.EAB_CHAT_PROJECT_NO_PROGRESS_MS,
      300_000,
      'EAB_CHAT_PROJECT_NO_PROGRESS_MS',
    ),
    chatModelMaxConcurrent: readInt(env.EAB_CHAT_MODEL_MAX_CONCURRENT, 4, 'EAB_CHAT_MODEL_MAX_CONCURRENT'),
    chatCompanyMaxConcurrent: readInt(env.EAB_CHAT_COMPANY_MAX_CONCURRENT, 8, 'EAB_CHAT_COMPANY_MAX_CONCURRENT'),
    toolMaxConcurrent: readInt(env.EAB_TOOL_MAX_CONCURRENT, 8, 'EAB_TOOL_MAX_CONCURRENT'),
    toolQueueLimit: readInt(env.EAB_TOOL_QUEUE_LIMIT, 200, 'EAB_TOOL_QUEUE_LIMIT'),
    toolTimeoutMs: readInt(env.EAB_TOOL_TIMEOUT_MS, 30_000, 'EAB_TOOL_TIMEOUT_MS'),
    pluginToolMaxConcurrent: readInt(env.EAB_PLUGIN_TOOL_MAX_CONCURRENT, 4, 'EAB_PLUGIN_TOOL_MAX_CONCURRENT'),
    pluginToolTimeoutMs: readInt(env.EAB_PLUGIN_TOOL_TIMEOUT_MS, 60_000, 'EAB_PLUGIN_TOOL_TIMEOUT_MS'),
    mcpToolTimeoutMs: readInt(env.EAB_MCP_TOOL_TIMEOUT_MS, 30_000, 'EAB_MCP_TOOL_TIMEOUT_MS'),
    agentMaxParallel: readInt(env.EAB_AGENT_MAX_PARALLEL, 4, 'EAB_AGENT_MAX_PARALLEL'),
    agentMaxDepth: readInt(env.EAB_AGENT_MAX_DEPTH, 2, 'EAB_AGENT_MAX_DEPTH'),
    agentMaxRetries: readInt(env.EAB_AGENT_MAX_RETRIES, 3, 'EAB_AGENT_MAX_RETRIES'),
    agentMinTaskTokens: readInt(env.EAB_AGENT_MIN_TASK_TOKENS, 8_000, 'EAB_AGENT_MIN_TASK_TOKENS'),
    agentMinTaskDurationMs: readInt(env.EAB_AGENT_MIN_TASK_DURATION_MS, 120_000, 'EAB_AGENT_MIN_TASK_DURATION_MS'),
    agentMinTaskRounds: readInt(env.EAB_AGENT_MIN_TASK_ROUNDS, 4, 'EAB_AGENT_MIN_TASK_ROUNDS'),
    agentTokenBudgetEnforced: (env.EAB_AGENT_TOKEN_BUDGET ?? '0') === '1',
    agentWorkerIdleMs: readInt(env.EAB_AGENT_WORKER_IDLE_MS, 120_000, 'EAB_AGENT_WORKER_IDLE_MS'),
    agentMaxWorkers: readInt(env.EAB_AGENT_MAX_WORKERS, 8, 'EAB_AGENT_MAX_WORKERS'),
    agentMaxWorkersFromEnv: env.EAB_AGENT_MAX_WORKERS !== undefined && env.EAB_AGENT_MAX_WORKERS !== '',
    agentWaitingTtlMs: readInt(env.EAB_AGENT_WAITING_TTL_MS, 30 * 60_000, 'EAB_AGENT_WAITING_TTL_MS'),
    agentWorkerRetentionMs: readNonNegativeInt(
      env.EAB_AGENT_WORKER_RETENTION_MS,
      24 * 60 * 60_000,
      'EAB_AGENT_WORKER_RETENTION_MS',
    ),
    agentChildMaxRounds: readInt(env.EAB_AGENT_CHILD_MAX_ROUNDS, 64, 'EAB_AGENT_CHILD_MAX_ROUNDS'),
    agentCriticMaxRounds: readInt(env.EAB_AGENT_CRITIC_MAX_ROUNDS, 10, 'EAB_AGENT_CRITIC_MAX_ROUNDS'),
    agentCriticTimeoutMs: readInt(env.EAB_AGENT_CRITIC_TIMEOUT_MS, 300_000, 'EAB_AGENT_CRITIC_TIMEOUT_MS'),
    agentWaitTimeoutMs: readInt(env.EAB_AGENT_WAIT_TIMEOUT_MS, 30_000, 'EAB_AGENT_WAIT_TIMEOUT_MS'),
    // 本地大模型一轮长上下文推理可能超过 2 分钟；默认放宽到 5 分钟，避免把慢当故障转移。
    agentWakeTimeoutMs: readInt(env.EAB_AGENT_WAKE_TIMEOUT_MS, 300_000, 'EAB_AGENT_WAKE_TIMEOUT_MS'),
    agentWakeRetryLimit: readInt(env.EAB_AGENT_WAKE_RETRY_LIMIT, 60, 'EAB_AGENT_WAKE_RETRY_LIMIT'),
    agentWakeRetryIntervalMs: readInt(
      env.EAB_AGENT_WAKE_RETRY_INTERVAL_MS,
      5000,
      'EAB_AGENT_WAKE_RETRY_INTERVAL_MS',
    ),
    agentWakeInitialDelayMs: readInt(
      env.EAB_AGENT_WAKE_INITIAL_DELAY_MS,
      400,
      'EAB_AGENT_WAKE_INITIAL_DELAY_MS',
    ),
    maxInflightBodyMb: readInt(env.EAB_MAX_INFLIGHT_BODY_MB, 256, 'EAB_MAX_INFLIGHT_BODY_MB'),
    cacheBackend: readEnum(env.EAB_CACHE, ['auto', 'memory', 'redis', 'off'] as const, 'auto', 'EAB_CACHE'),
    redisUrl: (env.EAB_REDIS_URL ?? '').trim(),
    redisPrefix: (env.EAB_REDIS_PREFIX ?? 'eab:').trim() || 'eab:',
    postgresBackend: readEnum(
      env.EAB_POSTGRES,
      ['auto', 'off', 'mirror'] as const,
      'auto',
      'EAB_POSTGRES',
    ),
    postgresUrl: (env.EAB_POSTGRES_URL ?? '').trim(),
    auditRead: readEnum(
      env.EAB_AUDIT_READ,
      ['sqlite', 'postgres', 'auto'] as const,
      'sqlite',
      'EAB_AUDIT_READ',
    ),
    auditWrite: readEnum(
      env.EAB_AUDIT_WRITE,
      ['sqlite', 'postgres', 'auto'] as const,
      'auto',
      'EAB_AUDIT_WRITE',
    ),
    chatRead: readEnum(
      env.EAB_CHAT_READ,
      ['sqlite', 'postgres', 'auto'] as const,
      'sqlite',
      'EAB_CHAT_READ',
    ),
    chatWrite: readEnum(
      env.EAB_CHAT_WRITE,
      ['sqlite', 'shadow', 'postgres'] as const,
      'sqlite',
      'EAB_CHAT_WRITE',
    ),
    pgSchema: readPgSchema(env.EAB_PG_SCHEMA),
    relationalStore: readEnum(
      env.EAB_RELATIONAL_STORE,
      ['sqlite', 'postgres'] as const,
      'sqlite',
      'EAB_RELATIONAL_STORE',
    ),
    relationalStoreAllowPartial: (env.EAB_RELATIONAL_STORE_ALLOW_PARTIAL ?? '0') === '1',
    pgAutoMigrate: (env.EAB_PG_AUTO_MIGRATE ?? '1') === '1',
    backendsFromEnv: (env.EAB_BACKENDS_FROM_ENV ?? '0') === '1',
    backendsStrict: (env.EAB_BACKENDS_STRICT ?? '0') === '1',
    workspaceCompanyQuotaBytes: readInt(
      env.EAB_WORKSPACE_COMPANY_QUOTA_BYTES,
      20 * 1024 * 1024 * 1024,
      'EAB_WORKSPACE_COMPANY_QUOTA_BYTES',
    ),
    workspaceReconcileIntervalMs: readNonNegativeInt(
      env.EAB_WORKSPACE_RECONCILE_INTERVAL_MS,
      6 * 60 * 60 * 1000,
      'EAB_WORKSPACE_RECONCILE_INTERVAL_MS',
    ),
    objectStorage: readObjectStorageConfig(env),
  }
}
