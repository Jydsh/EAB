/**
 * 插件能力声明。
 *
 * 这一层只做三件事：归一化清单里的 capabilities、给出安全的拒绝默认值、把非法声明变成
 * 可读的清单错误。它不限制执行，也不改变现有插件的运行路径；声明只用于控制台展示和
 * 访问审计。真正的文件/网络/子进程沙箱只用于桌面端本机项目命令，不用于插件工具。
 */
export const PLUGIN_FILE_SCOPES = ['plugin', 'data', 'temp'] as const
export type PluginFileScope = (typeof PLUGIN_FILE_SCOPES)[number]

/** 网络范围：outbound = 公网出站，private = 内网/局域网，any = 两者都允许。 */
export const PLUGIN_NETWORK_MODES = ['none', 'outbound', 'private', 'any'] as const
export type PluginNetworkMode = (typeof PLUGIN_NETWORK_MODES)[number]

export function pluginNetworkInternetAllowed(mode: PluginNetworkMode): boolean {
  return mode === 'outbound' || mode === 'any'
}

export function pluginNetworkPrivateAllowed(mode: PluginNetworkMode): boolean {
  return mode === 'private' || mode === 'any'
}

/** 插件可以声明的宿主读表；真实视图仍由沙箱按公司和用户裁剪。 */
export const PLUGIN_DATABASE_READ_TABLES = [
  'companies',
  'users',
  'chat_sessions',
  'chat_messages',
  'chat_session_summaries',
  'channel_configs',
  'channel_identities',
  'model_providers',
  'models',
  'plugin_user_installs',
  'plugin_company_installs',
  'plugin_states',
  'plugin_events',
] as const
export type PluginDatabaseReadTable = (typeof PLUGIN_DATABASE_READ_TABLES)[number]

export const PLUGIN_DATABASE_WRITE_TARGETS = ['companies.settings_json'] as const
export type PluginDatabaseWriteTarget = (typeof PLUGIN_DATABASE_WRITE_TARGETS)[number]

export interface PluginDatabaseCapability {
  /** 清单是否真的写了 database；false 时沿用旧的宿主读面。 */
  readonly declared: boolean
  readonly read: readonly PluginDatabaseReadTable[]
  readonly write: readonly PluginDatabaseWriteTarget[]
}

export interface PluginCapabilities {
  /** 清单里是否真的写了 capabilities；false 时所有字段都是拒绝默认值。 */
  readonly declared: boolean
  /** 网络范围：none = 禁止，outbound = 公网出站，private = 内网/局域网，any = 两者都允许。 */
  readonly network: PluginNetworkMode
  readonly fileRead: readonly PluginFileScope[]
  readonly fileWrite: readonly PluginFileScope[]
  readonly childProcess: boolean
  /** 数据库读表/写目标；未声明数据库时保持旧行为。 */
  readonly database: PluginDatabaseCapability
}


export interface PluginCapabilitiesParseResult {
  readonly capabilities: PluginCapabilities
  readonly error: string | null
}

const FILE_SCOPE_SET = new Set<string>(PLUGIN_FILE_SCOPES)
const DATABASE_READ_SET = new Set<string>(PLUGIN_DATABASE_READ_TABLES)
const DATABASE_WRITE_SET = new Set<string>(PLUGIN_DATABASE_WRITE_TARGETS)
const CAPABILITY_KEYS = new Set(['network', 'files', 'childProcess', 'database'])
const FILE_KEYS = new Set(['read', 'write'])
const DATABASE_KEYS = new Set(['read', 'write'])

function defaults(declared = false): PluginCapabilities {
  return {
    declared,
    network: 'none',
    fileRead: [],
    fileWrite: [],
    childProcess: false,
    database: { declared: false, read: [], write: [] },
  }
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function scopesOf(value: unknown, field: string): { scopes: PluginFileScope[]; error: string | null } {
  if (value === undefined) return { scopes: [], error: null }
  if (!Array.isArray(value)) return { scopes: [], error: `${field} 必须是数组` }
  const scopes: PluginFileScope[] = []
  for (const item of value) {
    const scope = typeof item === 'string' ? item.trim() : ''
    if (!FILE_SCOPE_SET.has(scope)) {
      return { scopes: [], error: `${field} 含未知范围：${String(item)}（只允许 ${PLUGIN_FILE_SCOPES.join(' / ')}）` }
    }
    if (!scopes.includes(scope as PluginFileScope)) scopes.push(scope as PluginFileScope)
  }
  return { scopes, error: null }
}

function tablesOf(value: unknown, field: string): { tables: PluginDatabaseReadTable[]; error: string | null } {
  if (value === undefined) return { tables: [], error: null }
  if (!Array.isArray(value)) return { tables: [], error: `${field} 必须是数组` }
  const tables: PluginDatabaseReadTable[] = []
  for (const item of value) {
    const name = typeof item === 'string' ? item.trim() : ''
    if (!DATABASE_READ_SET.has(name)) {
      return { tables: [], error: `${field} 含未知表：${String(item)}（只允许 ${PLUGIN_DATABASE_READ_TABLES.join(' / ')}）` }
    }
    if (!tables.includes(name as PluginDatabaseReadTable)) tables.push(name as PluginDatabaseReadTable)
  }
  return { tables, error: null }
}

function writeTargetsOf(value: unknown, field: string): { targets: PluginDatabaseWriteTarget[]; error: string | null } {
  if (value === undefined) return { targets: [], error: null }
  if (!Array.isArray(value)) return { targets: [], error: `${field} 必须是数组` }
  const targets: PluginDatabaseWriteTarget[] = []
  for (const item of value) {
    const name = typeof item === 'string' ? item.trim() : ''
    if (!DATABASE_WRITE_SET.has(name)) {
      return { targets: [], error: `${field} 含未知写入目标：${String(item)}（只允许 ${PLUGIN_DATABASE_WRITE_TARGETS.join(' / ')}）` }
    }
    if (!targets.includes(name as PluginDatabaseWriteTarget)) targets.push(name as PluginDatabaseWriteTarget)
  }
  return { targets, error: null }
}

/**
 * `undefined` / `null` 表示清单完全没有声明，保持旧插件兼容；
 * 只要写了一个 capabilities 对象，缺省字段就按最严格的拒绝处理。
 */
export function parsePluginCapabilities(raw: unknown): PluginCapabilitiesParseResult {
  if (raw === undefined || raw === null) return { capabilities: defaults(false), error: null }
  const value = recordOf(raw)
  if (!value) return { capabilities: defaults(true), error: 'capabilities 必须是对象' }

  for (const key of Object.keys(value)) {
    if (!CAPABILITY_KEYS.has(key)) {
      return { capabilities: defaults(true), error: `capabilities 含未知能力字段：${key}` }
    }
  }

  let network: PluginCapabilities['network'] = 'none'
  if (value.network !== undefined) {
    if (!PLUGIN_NETWORK_MODES.includes(value.network as PluginNetworkMode)) {
      return { capabilities: defaults(true), error: 'capabilities.network 只允许 none / outbound / private / any' }
    }
    network = value.network as PluginNetworkMode
  }

  let fileRead: PluginFileScope[] = []
  let fileWrite: PluginFileScope[] = []
  if (value.files !== undefined) {
    const files = recordOf(value.files)
    if (!files) return { capabilities: defaults(true), error: 'capabilities.files 必须是对象' }
    for (const key of Object.keys(files)) {
      if (!FILE_KEYS.has(key)) {
        return { capabilities: defaults(true), error: `capabilities.files 含未知字段：${key}` }
      }
    }
    const read = scopesOf(files.read, 'capabilities.files.read')
    if (read.error) return { capabilities: defaults(true), error: read.error }
    const write = scopesOf(files.write, 'capabilities.files.write')
    if (write.error) return { capabilities: defaults(true), error: write.error }
    fileRead = read.scopes
    fileWrite = write.scopes
    const missingRead = fileWrite.filter((scope) => !fileRead.includes(scope))
    if (missingRead.length) {
      return {
        capabilities: defaults(true),
        error: `capabilities.files.write 的写入范围必须同时出现在 read 里：${missingRead.join(' / ')}`,
      }
    }
  }

  let childProcess = false
  if (value.childProcess !== undefined) {
    if (typeof value.childProcess !== 'boolean') {
      return { capabilities: defaults(true), error: 'capabilities.childProcess 必须是布尔值' }
    }
    childProcess = value.childProcess
  }

  let database: PluginDatabaseCapability = { declared: false, read: [], write: [] }
  if (value.database !== undefined) {
    const rawDatabase = recordOf(value.database)
    if (!rawDatabase) return { capabilities: defaults(true), error: 'capabilities.database 必须是对象' }
    for (const key of Object.keys(rawDatabase)) {
      if (!DATABASE_KEYS.has(key)) {
        return { capabilities: defaults(true), error: `capabilities.database 含未知字段：${key}` }
      }
    }
    const read = tablesOf(rawDatabase.read, 'capabilities.database.read')
    if (read.error) return { capabilities: defaults(true), error: read.error }
    const write = writeTargetsOf(rawDatabase.write, 'capabilities.database.write')
    if (write.error) return { capabilities: defaults(true), error: write.error }
    database = { declared: true, read: read.tables, write: write.targets }
  }

  return {
    capabilities: { declared: true, network, fileRead, fileWrite, childProcess, database },
    error: null,
  }
}
