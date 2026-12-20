/**
 * 外部市场对接的统一模型与适配器接口。
 *
 * 边界（见总体架构方案 §9.13）：EAB 不自建收录型商店，市场层只做"搜索壳 + 来源适配器"，
 * 把现成外部 registry 的结果归一为 MarketItem；安装 / 卸载 / 审批 / 隔离复用既有链路。
 */

/** 市场条目类别：插件 / 连接器（外部软件接入）/ 技能。 */
export type MarketKind = 'plugin' | 'connector' | 'skill'

/** 现成外部来源。社区 MCP 目录等为后补适配器位。 */
export type MarketSource = 'npm' | 'github' | 'mcp-registry'

export interface MarketItem {
  /** 来源内稳定标识。 */
  readonly id: string
  readonly kind: MarketKind
  readonly name: string
  /** 可选展示名（MCP 条目的 title）。 */
  readonly title: string
  readonly description: string
  readonly version: string
  readonly author: string
  /** 图标 URL 或来源标识；缺字段时为空串。 */
  readonly icon: string
  /** 官网 / 源码仓库链接。 */
  readonly websiteUrl: string
  readonly source: MarketSource
  /** 安装所需定位信息：npm 包名 / GitHub owner/repo / MCP server name。 */
  readonly sourceRef: string
  /** 当前主体是否已安装；由路由叠既有安装记录得出，适配器不持有该状态。 */
  readonly installed: boolean
}

export interface MarketSearchInput {
  readonly q: string
  /** 指定来源；缺省时适配器按自身适用类别返回。 */
  readonly source?: string
  readonly limit?: number
}

export interface MarketAdapter {
  readonly source: MarketSource
  readonly kinds: readonly MarketKind[]
  /** 查询外部 registry，归一为 MarketItem；来源侧错误由适配器兜底为空，不抛出阻断聚合。 */
  search(input: MarketSearchInput): Promise<MarketItem[]>
}
