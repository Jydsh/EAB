/**
 * 任务「碰过的文件」清单（M4 第一步：全部文件视图）。
 *
 * 两个来源合并，各管一段，互不猜测：
 * - 读：`agent_steps` 里只读类工具调用的 `path` 参数（fs.read / fs.list / fs.stat /
 *   project.read / project.list / office.read_* 等），这些调用不写盘，台账里没有它们。
 * - 写：直接复用 `work_task_changes` 台账，路径与 opId 都以台账为准，不重新解析工具结果。
 *
 * 边界：只认带 `path` 的调用；fileId 类云空间操作、脚本（project.exec）和终端命令
 * 改出来的文件不在清单里——宁可不列，也不凭文件名猜。
 */
import type { RelationalStore } from '../backends/relational-store.js'

export type WorkTaskFileScope = 'project' | 'machine' | 'cloud'
export type WorkTaskFileAccess = 'read' | 'write' | 'delete'
export type WorkTaskFileKind = 'file' | 'dir'

export interface WorkTaskFileEntry {
  /** 展示用原始路径（项目内是相对路径，本机是绝对路径）。 */
  path: string
  scope: WorkTaskFileScope
  kind: WorkTaskFileKind
  /** 这一步任务对该文件做过的“最重”动作：删 > 写 > 读。 */
  access: WorkTaskFileAccess
  reads: number
  writes: number
  lastToolId: string
  lastAt: number
  /** 最新一条台账记录（状态展示用它，可能是已撤回）。 */
  opId: string | null
  /** 最新一条仍可撤回的记录；已全撤回时为空，供文件行直接给撤回按钮。 */
  undoOpId: string | null
  status: string
  note: string
}

export interface WorkTaskFilesResult {
  files: WorkTaskFileEntry[]
  total: number
  truncated: boolean
}

interface TaskRow {
  session_id: string
  project_id: string | null
  created_at: number
}

interface ChangeRow {
  path: string
  tool_id: string
  op_id: string
  status: string
  note: string
  created_at: number
}

interface StepRow {
  tool_id: string
  status: string
  args_json: string | null
  created_at: number
}

const READ_TOOLS = new Set([
  'fs.read',
  'fs.readBinary',
  'fs.stat',
  'fs.list',
  'project.read',
  'project.list',
  'office.read_outline',
  'office.read_range',
  'office.find',
  'office.revisions',
  'office.versions',
])

const DIR_TOOLS = new Set(['fs.list', 'project.list'])

const DELETE_TOOLS = new Set(['fs.trash', 'project.delete'])

function scopeOf(path: string): WorkTaskFileScope {
  if (/^[a-zA-Z]:[\\/]/.test(path) || /^\\\\/.test(path)) return 'machine'
  return 'project'
}

function pathKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function readPathArg(raw: string | null): string {
  if (!raw) return ''
  try {
    const args = JSON.parse(raw) as Record<string, unknown>
    const value = args.path ?? args.filePath ?? args.absPath
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

/**
 * 列出一个任务碰过的文件：读的来自工具步骤，写的来自台账，按路径合并。
 * 最新的排前面；超出 limit 时回 truncated，不静默截断。
 */
export async function listWorkTaskFiles(
  store: RelationalStore,
  taskId: string,
  options: { limit?: number } = {},
): Promise<WorkTaskFilesResult> {
  const limit = Math.max(1, Math.min(500, options.limit ?? 200))
  const [task] = await store.query<TaskRow>(
    'SELECT session_id, project_id, created_at FROM work_tasks WHERE id = ?',
    [taskId],
  )
  if (!task) return { files: [], total: 0, truncated: false }

  const changes = await store.query<ChangeRow>(
    `SELECT path, tool_id, op_id, status, note, created_at
       FROM work_task_changes
      WHERE task_id = ?
      ORDER BY created_at ASC`,
    [taskId],
  )

  const steps = await store.query<StepRow>(
    `SELECT s.tool_id, s.status, s.args_json, s.created_at
       FROM agent_steps s
       JOIN agent_runs r ON r.id = s.run_id
      WHERE r.session_id = ? AND s.kind = 'tool' AND s.created_at >= ?
      ORDER BY s.created_at ASC
      LIMIT 2000`,
    [task.session_id, Number(task.created_at) || 0],
  )

  const merged = new Map<string, WorkTaskFileEntry>()
  const touch = (path: string, at: number, toolId: string): WorkTaskFileEntry => {
    const key = pathKey(path)
    const current = merged.get(key)
    if (current) return current
    const entry: WorkTaskFileEntry = {
      path,
      scope: scopeOf(path),
      kind: 'file',
      access: 'read',
      reads: 0,
      writes: 0,
      lastToolId: toolId,
      lastAt: at,
      opId: null,
      undoOpId: null,
      status: '',
      note: '',
    }
    merged.set(key, entry)
    return entry
  }

  for (const step of steps) {
    if (!READ_TOOLS.has(step.tool_id)) continue
    const path = readPathArg(step.args_json)
    if (!path) continue
    const entry = touch(path, step.created_at, step.tool_id)
    entry.reads += 1
    if (DIR_TOOLS.has(step.tool_id)) entry.kind = 'dir'
    if (step.created_at >= entry.lastAt) {
      entry.lastAt = step.created_at
      entry.lastToolId = step.tool_id
    }
  }

  for (const change of changes) {
    const path = String(change.path || '').trim()
    if (!path) continue
    const entry = touch(path, change.created_at, change.tool_id)
    entry.writes += 1
    entry.kind = 'file'
    entry.access = DELETE_TOOLS.has(change.tool_id) ? 'delete' : 'write'
    entry.opId = change.op_id
    // 撤回按钮指向最新一条仍 active 的记录：最新那条撤回后，前一条还能继续撤回。
    if (change.status === 'active') entry.undoOpId = change.op_id
    entry.status = change.status
    entry.note = change.note || ''
    if (change.created_at >= entry.lastAt) {
      entry.lastAt = change.created_at
      entry.lastToolId = change.tool_id
    }
  }

  const files = [...merged.values()].sort((left, right) => right.lastAt - left.lastAt)
  return {
    files: files.slice(0, limit),
    total: files.length,
    truncated: files.length > limit,
  }
}
