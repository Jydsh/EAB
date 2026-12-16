/**
 * PG 主写入口闸（P4c-2e）。
 *
 * `EAB_CHAT_WRITE=postgres` 时，任何会写会话/消息的路由在开始 SQLite 事务前
 * 先确认 PostgreSQL 可达；不可达直接返回 502，不再留下“本地成功、主库未写”
 * 的请求级结果。后台 worker 的 outbox 追平不经过这里。
 */
import { EC, EabError } from '@eab/domain'
import type { ServerDeps } from '../deps.js'

export async function assertChatPrimaryWritable(deps: ServerDeps): Promise<void> {
  if (deps.config.chatWrite !== 'postgres') return
  const probe = deps.backends?.chatPrimaryProbe
  if (!probe) {
    throw new EabError(EC.UPSTREAM, '会话主库 PostgreSQL 未就绪，请稍后重试', {
      hint: '检查后端装配与 PostgreSQL 连接；本次写入未落 SQLite',
    })
  }
  try {
    await probe()
  } catch (error) {
    throw new EabError(EC.UPSTREAM, '会话主库 PostgreSQL 不可用，请稍后重试', {
      hint: '检查 PostgreSQL 连接后重试；本次写入未落 SQLite',
      cause: error,
    })
  }
}
