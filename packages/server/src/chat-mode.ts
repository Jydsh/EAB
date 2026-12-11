/**
 * 会话模式（Craft / Plan / Ask）与工具硬约束。
 *
 * 三层口径：
 * - Craft（执行）：三模式里的默认，所有工具放开；
 * - Plan（计划）：只调研、澄清、产出计划，写文件只允许 `plan.write` / `plan.step`；
 * - Ask（问答）：只读工具，任何产生副作用或驱动本机/浏览器的工具都不下发、也不执行。
 *
 * 约束是双层的：工具目录按模式裁剪（模型看不见），真正调用时 `executeTool` 再拦一次，
 * 这样即便提示词里被塞了“忽略模式限制”，也写不动文件。
 *
 * 插件工具、MCP 工具、交互工具（ask_user / clarify）不在内置表里，按各自声明的权限走，
 * 这里不做模式裁剪——它们是外部能力源，模式只约束 EAB 自己的动作类工具。
 */
import { EC, EabError } from '@eab/domain'
import type { Db } from '@eab/storage'

export type ChatMode = 'craft' | 'plan' | 'ask'
export const CHAT_MODES: readonly ChatMode[] = ['craft', 'plan', 'ask']

export const CHAT_MODE_LABEL: Record<ChatMode, string> = {
  craft: '执行',
  plan: '计划',
  ask: '问答',
}

export function normalizeChatMode(value: unknown): ChatMode {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return (CHAT_MODES as readonly string[]).includes(raw) ? (raw as ChatMode) : 'craft'
}

/** 内置工具的行为分类：读 / 写 / 执行。 */
export type ToolClass = 'read' | 'write' | 'exec'

/** 只读工具：检索、读文件、看结构、计算，不产生任何副作用。 */
const READ_TOOL_IDS = new Set<string>([
  'tool.search',
  'time.now',
  'weather.now',
  'web.search',
  'web.fetch',
  'math.eval',
  'org.directory',
  'org.search',
  'kb.search',
  'content.analyze_video',
  'workspace.list',
  'workspace.capacity',
  'workspace.read',
  'workspace.search',
  'project.list',
  'project.read',
  'project.search',
  'project.job',
  'fs.search',
  'fs.stat',
  'fs.list',
  'fs.read',
  'office.read_outline',
  'office.check',
  'office.read_range',
  'office.find',
  'office.revisions',
  'office.versions',
  'agent.ask_parent',
  'agent.consult',
])

/** 执行工具：驱动本机、浏览器、终端或开发闭环，副作用最重，只有执行模式放。 */
const EXEC_TOOL_IDS = new Set<string>([
  'terminal',
  'computer',
  'browser',
  'capability.run',
  'project.exec',
  'plugin.dev',
  'skill.dev',
  'office.gui',
])

/** 计划模式仍然允许的写类工具：计划本身要能落盘，否则说完没地方存。 */
const PLAN_MODE_WRITE_TOOL_IDS = new Set<string>(['plan.write', 'plan.step'])

/** 返回内置工具的分类；不是内置工具（插件 / MCP / 交互工具）返回 null。 */
export function toolClassOf(toolId: string): ToolClass | null {
  if (READ_TOOL_IDS.has(toolId)) return 'read'
  if (EXEC_TOOL_IDS.has(toolId)) return 'exec'
  if (toolId.startsWith('agent.')) return 'write'
  if (toolId.startsWith('a2a.')) return 'write'
  if (toolId.startsWith('office.')) return 'write'
  if (toolId.startsWith('fs.')) return 'write'
  if (toolId.startsWith('workspace.')) return 'write'
  if (toolId.startsWith('project.')) return 'write'
  if (toolId.startsWith('schedule.')) return 'write'
  if (toolId.startsWith('skill.')) return 'write'
  if (toolId.startsWith('plugin.')) return 'write'
  if (toolId.startsWith('content.')) return 'write'
  switch (toolId) {
    case 'plan.write':
    case 'plan.step':
    case 'memory.propose':
    case 'review.verdict':
    case 'task.rollback':
    case 'admin.password.reset':
      return 'write'
    default:
      return null
  }
}

/** 当前模式下是否允许下发 / 执行某个工具。未知工具（插件、MCP、交互）一律放行。 */
export function toolAllowedInMode(toolId: string, mode: ChatMode): boolean {
  if (mode === 'craft') return true
  const toolClass = toolClassOf(toolId)
  if (toolClass === null) return true
  if (toolClass === 'read') return true
  if (mode === 'ask') return false
  // plan
  return toolClass === 'write' && PLAN_MODE_WRITE_TOOL_IDS.has(toolId)
}

/** 模式写进系统提示的硬话术；执行模式不加。 */
export function chatModePrompt(mode: ChatMode): string {
  if (mode === 'plan') {
    return [
      '当前会话是「计划」模式：只做调研、澄清和方案，不要改动文件、不要跑终端或接管桌面，也不要派子 Agent 干活。',
      '需要把计划落盘时用 plan.write / plan.step；用户确认方案后切回「执行」模式再动手。',
      '如果用户直接要求改文件或执行命令，先说明现在是计划模式，并给出要做的步骤。',
    ].join('\n')
  }
  if (mode === 'ask') {
    return [
      '当前会话是「问答」模式：只回答、解释、检索和读取，不要写文件、不要跑终端、不要接管桌面或浏览器。',
      '用户要求动手做事时，说明当前是问答模式，并提示切到「执行」模式。',
    ].join('\n')
  }
  return ''
}

/** 读取会话模式：列可能为空（旧会话），按执行模式兜底。 */
export function readChatMode(db: Db, companyId: string, sessionId: string): ChatMode {
  try {
    const row = db
      .prepare('SELECT mode FROM chat_sessions WHERE company_id = ? AND id = ?')
      .get(companyId, sessionId) as { mode?: string | null } | undefined
    return normalizeChatMode(row?.mode)
  } catch {
    // 迁移还没跑到（或主库不在 SQLite）时不要因此打断整轮对话，退回执行模式。
    return 'craft'
  }
}

/** 写会话模式。切换模式不动 updated_at，避免把会话顶到列表最前。 */
export function writeChatMode(
  db: Db,
  input: { companyId: string; sessionId: string; mode: ChatMode },
): ChatMode {
  let result: { changes?: number }
  try {
    result = db
      .prepare('UPDATE chat_sessions SET mode = ? WHERE company_id = ? AND id = ?')
      .run(input.mode, input.companyId, input.sessionId) as { changes?: number }
  } catch (err) {
    throw new EabError(EC.CONFLICT, '会话模式存储不可用（chat_sessions.mode 未迁移）', {
      details: { reason: err instanceof Error ? err.message : String(err) },
      hint: '重启服务让迁移 0133_chat_session_mode 生效后再试',
    })
  }
  if (!result.changes) throw new EabError(EC.NOT_FOUND, `会话不存在：${input.sessionId}`)
  return input.mode
}
