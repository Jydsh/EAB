/**
 * 连接器类型抽象与统一目录投影模型。
 *
 * 边界：
 * - 连接器目录是现有 MCP / 远程 Bot / IM 渠道等接入记录的只读投影，不重复注册工具；
 * - 类型枚举是穷尽的常量集合，新增类型必须在这里登记；
 * - 工具可见性仍由各来源注册表的角色白名单与 scope 过滤，目录层不放开额外权限。
 */

export const CONNECTOR_TYPES = ['mcp', 'bot', 'im', 'rest', 'oauth', 'context'] as const

export type ConnectorType = (typeof CONNECTOR_TYPES)[number]

export const CONNECTOR_HEALTH = ['healthy', 'degraded', 'offline', 'unknown'] as const

export type ConnectorHealth = (typeof CONNECTOR_HEALTH)[number]

/** 工具摘要：目录层只给模型/前端看名称与说明，完整 schema 由 tool_search 命中后加载。 */
export interface ConnectorTool {
  readonly toolId: string
  readonly name: string
  readonly description: string
}

/** 同一家提供方下绑定的一个外部账号；用于多账号并列展示与按账号切换/解绑。 */
export interface ConnectorAccountView {
  /** 连接记录 id。 */
  readonly id: string
  readonly externalAccountId: string
  readonly externalAccountName: string
  /** active / expired / revoked。 */
  readonly status: string
  readonly health: ConnectorHealth
}

/** 统一连接器目录投影。 */
export interface ConnectorView {
  readonly id: string
  readonly type: ConnectorType
  readonly name: string
  readonly description: string
  /** 场景分类，如 沟通协作 / 物流行业 / 办公协作。 */
  readonly category: string
  /** 图标标识，不内嵌 emoji。 */
  readonly icon: string
  /** 传输/接入方式：http / sse / http-bot / im-oauth … */
  readonly transport: string
  readonly health: ConnectorHealth
  /** 已连接 / 已安装。 */
  readonly connected: boolean
  /** 对当前员工可见且已登记启用。 */
  readonly installed: boolean
  /** 指回原表记录 id（mcp_servers.id / remote_bots.id / 渠道绑定）。 */
  readonly sourceRef: string
  readonly secretConfigured: boolean
  /** 当前员工名下与该条目对应的活跃连接记录 id；无连接或非账号型为 null。 */
  readonly connectionId: string | null
  /** 同提供方下绑定的全部外部账号（非账号型为空数组）。 */
  readonly accounts: readonly ConnectorAccountView[]
  readonly tools: readonly ConnectorTool[]
  /** true 表示该条目归属当前员工个人（仅本人可见、可解绑）；false 为公司级登记。 */
  readonly personal?: boolean
}

const HEALTH_VALUES = new Set<string>(CONNECTOR_HEALTH)

/** 归一化健康状态；未知值回退 unknown。 */
export function healthOf(raw: string | null | undefined): ConnectorHealth {
  return HEALTH_VALUES.has(String(raw ?? '')) ? (raw as ConnectorHealth) : 'unknown'
}

/** 类型是否合法（登记入参校验用）。 */
export function isConnectorType(value: string): value is ConnectorType {
  return (CONNECTOR_TYPES as readonly string[]).includes(value)
}
