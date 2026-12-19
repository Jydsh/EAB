import type { Db } from '@eab/storage'
import type { ServerConfig } from './config.js'
import type { ChatCapacity } from './chat/chat-capacity.js'
import type { NetworkApplyResult, NetworkTarget } from './network-settings.js'
import type { StorageApplyPlan, StorageApplyResult } from './settings.js'
import type { BackendRuntime } from './backends/runtime.js'
import type { AttachmentObjectStore } from './backends/object-storage.js'
import type { DesktopBridgeHub } from './desktop/desktop-bridge.js'
import type { FetchFn } from './connector/oauth-flow.js'

export interface ServerDeps {
  readonly db: Db
  readonly config: ServerConfig
  readonly companyId: string
  readonly migrations: readonly string[]
  /** 桌面客户端文件桥；测试或纯网页部署也可缺省，缺省时本地项目只能使用服务端旧路径模式。 */
  readonly desktopBridge?: DesktopBridgeHub
  /** 可选后端插件状态（SQLite 内置 + Redis/PG 外部）；测试可不注入 */
  readonly backends?: BackendRuntime
  /** 解析后的控制台口令（环境变量优先；本机演示自动生成） */
  readonly consoleToken: string
  /** 网页对话全局并发/排队闸门；buildApp 时按配置创建，测试可注入替身 */
  readonly chatCapacity?: ChatCapacity
  /** 控制台确认更新后的优雅退出；由 main.ts 注入 */
  readonly shutdown?: () => void
  /** 控制台保存监听地址/端口后重建监听；由 main.ts 注入，测试环境没有时只写设置。 */
  readonly applyNetwork?: (next: NetworkTarget) => Promise<NetworkApplyResult> | NetworkApplyResult
  /** 控制台保存存储位置后立即复制/切换，不重启；由 main.ts 注入，测试环境没有时退回 pending+重启。 */
  readonly applyStorage?: (plan: StorageApplyPlan) => Promise<StorageApplyResult> | StorageApplyResult
  /**
   * 对话附件的可选对象存储；生产按 EAB_S3_* 配置懒创建，
   * 测试可注入内存替身，不依赖真实 MinIO。
   */
  readonly attachmentObjectStore?: AttachmentObjectStore | null
  /** OAuth 换令牌/拉资料的可选 HTTP 接缝；生产缺省时走全局 fetch，测试可注入替身。 */
  readonly oauthFetch?: FetchFn
}
