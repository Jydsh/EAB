/**
 * 任务改动台账（M3）。
 *
 * 一次任务往往改很多文件，桌面端的变更集只按「一次工具调用一个 opId」保存；
 * 任务维度要回答的是「这个任务到底动过什么、能不能按任务退回去」。所以这里
 * 只记索引：哪次运行、哪个工具、哪个设备、哪个路径、opId 是什么、撤没撤。
 *
 * 边界：文件备份仍在桌面端 changeDir，服务端不复制内容；opId 过期就如实标
 * expired，不假装还能撤。
 */
import { randomUUID } from 'node:crypto'
import type { RelationalStore } from './backends/relational-store.js'

export type WorkTaskChangeOrigin = 'project' | 'machine' | 'cloud'
export type WorkTaskChangeStatus = 'active' | 'undone' | 'expired' | 'failed'

export interface WorkTaskChange {
  readonly id: string
  readonly taskId: string
  readonly runId: string | null
  readonly sessionId: string
  readonly deviceId: string
  readonly toolId: string
  readonly opId: string
  readonly origin: WorkTaskChangeOrigin
  readonly kind: string
  readonly path: string
  readonly summary: string
  readonly status: WorkTaskChangeStatus
  readonly undoneAt: number | null
  readonly note: string
  readonly createdAt: number
}

export interface RecordWorkTaskChangeInput {
  taskId: string
  runId?: string | null
  sessionId?: string
  deviceId?: string
  toolId?: string
  opId: string
  origin?: WorkTaskChangeOrigin
  kind?: string
  path?: string
  summary?: string
  now?: number
}

interface ChangeRow {
  id: string
  task_id: string
  run_id: string | null
  session_id: string
  device_id: string
  tool_id: string
  op_id: string
  origin: string
  kind: string
  path: string
  summary: string
  status: string
  undone_at: number | null
  note: string
  created_at: number
}

function toChange(row: ChangeRow): WorkTaskChange {
  return {
    id: row.id,
    taskId: row.task_id,
    runId: row.run_id ?? null,
    sessionId: row.session_id,
    deviceId: row.device_id,
    toolId: row.tool_id,
    opId: row.op_id,
    origin: (row.origin as WorkTaskChangeOrigin) ?? 'project',
    kind: row.kind,
    path: row.path,
    summary: row.summary,
    status: (row.status as WorkTaskChangeStatus) ?? 'active',
    undoneAt: row.undone_at ?? null,
    note: row.note,
    createdAt: row.created_at,
  }
}

/** 同一个 opId 在一个任务里只登记一次；重复登记直接忽略，不覆盖首次的时间。 */
export async function recordWorkTaskChange(
  store: RelationalStore,
  input: RecordWorkTaskChangeInput,
): Promise<WorkTaskChange> {
  const now = input.now ?? Date.now()
  const id = `wtc_${randomUUID().replace(/-/g, '').slice(0, 24)}`
  await store.execute(
    `INSERT INTO work_task_changes
       (id, task_id, run_id, session_id, device_id, tool_id, op_id, origin, kind, path, summary, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
     ON CONFLICT (task_id, op_id) DO NOTHING`,
    [
      id,
      input.taskId,
      input.runId ?? null,
      input.sessionId ?? '',
      input.deviceId ?? '',
      input.toolId ?? '',
      input.opId,
      input.origin ?? 'project',
      input.kind ?? 'write',
      input.path ?? '',
      input.summary ?? '',
      now,
    ],
  )
  const existing = await getWorkTaskChangeByOp(store, input.taskId, input.opId)
  if (!existing) throw new Error('任务改动台账写入失败')
  return existing
}

export async function getWorkTaskChangeByOp(
  store: RelationalStore,
  taskId: string,
  opId: string,
): Promise<WorkTaskChange | null> {
  const rows = await store.query<ChangeRow>(
    'SELECT * FROM work_task_changes WHERE task_id = ? AND op_id = ?',
    [taskId, opId],
  )
  return rows[0] ? toChange(rows[0]) : null
}

export async function listWorkTaskChanges(
  store: RelationalStore,
  taskId: string,
  options: { status?: WorkTaskChangeStatus | 'all'; limit?: number } = {},
): Promise<WorkTaskChange[]> {
  const status = options.status ?? 'active'
  const limit = Math.min(500, Math.max(1, options.limit ?? 200))
  const rows = status === 'all'
    ? await store.query<ChangeRow>(
        'SELECT * FROM work_task_changes WHERE task_id = ? ORDER BY created_at ASC, id ASC LIMIT ?',
        [taskId, limit],
      )
    : await store.query<ChangeRow>(
        'SELECT * FROM work_task_changes WHERE task_id = ? AND status = ? ORDER BY created_at ASC, id ASC LIMIT ?',
        [taskId, status, limit],
      )
  return rows.map(toChange)
}

/** 撤回结果回写：只有明确失败才记 failed，其余按 done / expired 归档。 */
export async function markWorkTaskChange(
  store: RelationalStore,
  id: string,
  status: WorkTaskChangeStatus,
  note = '',
  undoneAt: number | null = Date.now(),
): Promise<void> {
  await store.execute(
    'UPDATE work_task_changes SET status = ?, note = ?, undone_at = ? WHERE id = ?',
    [status, note.slice(0, 500), undoneAt, id],
  )
}
