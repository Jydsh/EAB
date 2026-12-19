/**
 * 组织目录变更失效出口。
 *
 * 部门树 / 成员目录 / 角色身份等组织域数据被版本化缓存后，任何写路径都应在
 * 事务提交后经这里统一失效，避免在各路由逐条挂失效导致漏挂脏数据。
 *
 * 读取方：`routes/org.ts` 的 `/api/org/tree`、`/api/org/members` 按公司走
 * `hotReadVersioned('org', …)`；任何组织域写操作提交后调 `orgCatalogChanged()`
 * 推进版本，整族目录缓存未命中。
 */
import { bumpHotVersion } from '../runtime/hot-cache.js'

/** 组织域任一写操作提交后调用：推进 org 域版本，整族目录缓存未命中。 */
export async function orgCatalogChanged(): Promise<void> {
  await bumpHotVersion('org')
}
