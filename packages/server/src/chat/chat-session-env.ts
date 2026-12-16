/**
 * 会话环境 / 桌面模式归一化纯函数簇。
 *
 * 从 routes/chat.ts 外迁：纯字符串与结构映射，不碰 DB、模块级 Map 或全局状态。
 */
export type SessionEnvironment = 'none' | 'local' | 'cloud'

export type SessionDesktopMode = 'current' | 'virtual'

export function normalizeSessionEnvironment(value: unknown): SessionEnvironment | null {
  const text = String(value ?? '').trim()
  return text === 'none' || text === 'local' || text === 'cloud' ? text : null
}

/** 桌面模式只对本地电脑有意义；旧会话/云端会话一律按用户当前桌面处理。 */
export function normalizeSessionDesktopMode(value: unknown): SessionDesktopMode | null {
  const text = String(value ?? '').trim()
  return text === 'current' || text === 'virtual' ? text : null
}

/** 旧会话没有 environment 列时，按原有字段推导；新会话以库内值为准。 */
export function sessionEnvironmentOf(row: {
  project_mode?: string | null
  space_kind?: string | null
  environment?: string | null
}): SessionEnvironment {
  const stored = normalizeSessionEnvironment(row.environment)
  if (stored) return stored
  if (row.project_mode === 'task') return row.space_kind === 'local' ? 'local' : 'cloud'
  return row.space_kind === 'local' ? 'local' : 'none'
}
