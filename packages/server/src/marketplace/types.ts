/**
 * 外部市场对接的统一模型与适配器接口。
 *
 * 边界（见总体架构方案 §9.13）：EAB 不自建收录型商店，市场层只做"搜索壳 + 来源适配器"，
 * 把现成外部 registry 的结果归一为 MarketItem；安装 / 卸载 / 审批 / 隔离复用既有链路。
 * 结果缓存与快照兜底见 cache.ts：外部源短暂不可用时用最近一次成功结果，不编造条目。
 */

/** 市场条目类别：插件 / 连接器（外部软件接入）/ 技能 / 专家（内部岗位卡与 A2A 远端）。 */
export type MarketKind = 'plugin' | 'connector' | 'skill' | 'expert'

/** 现成外部来源；internal 为基座自身已配置的条目（专家目录），expert-catalog 为部署侧配置的提示词索引。 */
export type MarketSource = 'npm' | 'github' | 'mcp-registry' | 'mcp-community' | 'internal' | 'expert-catalog'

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
  /** 安装所需定位信息：npm 包名 / GitHub owner/repo / MCP server name / 内部条目 key。 */
  readonly sourceRef: string
  /** 当前主体是否已安装；由路由叠既有安装记录得出，适配器不持有该状态。 */
  readonly installed: boolean
  /**
   * 已采用的外部索引候选：索引当前提示词与卡上记录的指纹不一致时为 true，
   * 前端据此提示"索引已更新"并给出刷新入口；未采用或指纹一致的条目不出现该字段。
   */
  readonly updateAvailable?: boolean
  /**
   * 来源侧排序权重（0~1，越大越靠前）：npm 取 popularity，GitHub 取 stars 归一，
   * MCP 目录缺则为空。仅供适配器 / 路由内部排序，前端不强制展示具体数字。
   */
  readonly score?: number
  /** GitHub 星标数；缺省为空，仅展示用，不据此背书。 */
  readonly stars?: number
  /** 远程 MCP 接入地址；仅带远程 remotes 的条目有值，供一键直装。 */
  readonly endpoint?: string
  /** 远程传输方式：http / sse；缺省为空。 */
  readonly transport?: string
  /** 鉴权方式：none / bearer / header；缺省为空。 */
  readonly authType?: string
  /** 个人级归属条目（仅本人可见）；缺省为公司级。 */
  readonly personal?: boolean
}

export interface MarketSearchInput {
  readonly q: string
  /** 指定来源；缺省时适配器按自身适用类别返回。 */
  readonly source?: string
  readonly limit?: number
  /** 从第几条开始取（0 基）。只有手里有完整候选列表的来源（专家索引）真正分页，其余来源忽略。 */
  readonly offset?: number
}

export interface MarketAdapter {
  readonly source: MarketSource
  readonly kinds: readonly MarketKind[]
  /**
   * 查询外部 registry，归一为 MarketItem。
   * 来源侧失败必须抛出：路由按来源隔离（部分失败仍返回其它来源结果，全部失败才回退最近快照），
   * 返回空数组表示"该来源确实没有匹配条目"，与"取不到"是两件事。
   */
  search(input: MarketSearchInput): Promise<MarketItem[]>
  /**
   * 命中总数（可选）：能给"共 N 条、还有更多"的来源才实现。
   * 分页接口据此回 `total` / `hasMore`；没实现的来源不返回这两个字段，前端就不会显示"加载更多"。
   */
  count?(input: MarketSearchInput): Promise<number>
}
