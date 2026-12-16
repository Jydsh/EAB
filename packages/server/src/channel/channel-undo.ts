/**
 * IM 里的「撤回」：把这条对话最近一次还能撤的改动退回去。
 *
 * 改动台账（`work_task_changes`）里记着 op_id、路径和执行它的那台电脑，
 * 真正的旧内容只有桌面端本地的备份文件，所以撤回必须回到同一台机器上执行。
 * 这里只做三件事：找最新一条 active、调桌面撤回、把台账和审计收口。
 */
import { appendAudit, type Db } from '@eab/storage'
import type { ServerDeps } from '../deps.js'
import { undoDesktopChange } from '../project/project-files.js'

export interface UndoableChange {
  opId: string
  deviceId: string
  path: string
  kind: string
  toolId: string
  taskId: string
  sessionId: string | null
  createdAt: number
}

/**
 * 找这位员工最近一次可撤回的改动。
 * 优先本对话（同一线程）里发生的改动，没有才看他其它对话——
 * 否则用户在钉钉里说「撤回」会把另一条对话的东西退掉。
 */
export function findLatestUndoableChange(
  db: Db,
  input: { companyId: string; userId: string; sessionId?: string | null },
): UndoableChange | null {
  const pick = (sessionId: string | null): UndoableChange | null => {
    const row = db
      .prepare(
        `SELECT c.op_id, c.device_id, c.path, c.kind, c.tool_id, c.task_id, c.session_id, c.created_at
           FROM work_task_changes c
           JOIN work_tasks t ON t.id = c.task_id
          WHERE c.status = 'active'
            AND c.op_id IS NOT NULL AND c.op_id <> ''
            AND t.company_id = ? AND t.user_id = ? AND t.deleted_at IS NULL
            ${sessionId ? 'AND c.session_id = ?' : ''}
          ORDER BY c.created_at DESC
          LIMIT 1`,
      )
      .get(
        ...(sessionId
          ? [input.companyId, input.userId, sessionId]
          : [input.companyId, input.userId]),
      ) as
      | {
          op_id: string
          device_id: string
          path: string
          kind: string
          tool_id: string
          task_id: string
          session_id: string | null
          created_at: number
        }
      | undefined
    if (!row) return null
    return {
      opId: String(row.op_id),
      deviceId: String(row.device_id ?? ''),
      path: String(row.path ?? ''),
      kind: String(row.kind ?? ''),
      toolId: String(row.tool_id ?? ''),
      taskId: String(row.task_id ?? ''),
      sessionId: row.session_id ? String(row.session_id) : null,
      createdAt: Number(row.created_at ?? 0),
    }
  }
  const inThread = input.sessionId ? pick(input.sessionId) : null
  return inThread ?? pick(null)
}

function markChangeUndone(db: Db, change: UndoableChange, note: string): void {
  db.prepare(
    `UPDATE work_task_changes
        SET status = 'undone', undone_at = ?, note = ?
      WHERE task_id = ? AND op_id = ? AND status = 'active'`,
  ).run(Date.now(), note, change.taskId, change.opId)
}

export interface UndoChannelChangeResult {
  ok: boolean
  text: string
  change?: UndoableChange
  restored?: number
  failed?: number
}

export const CHANNEL_UNDO_NOTHING_TEXT = '这条对话里没有可以撤回的改动。'

export async function undoLatestChannelChange(
  deps: ServerDeps,
  input: {
    companyId: string
    userId: string
    sessionId?: string | null
    provider: 'dingtalk' | 'feishu' | 'wecom'
  },
): Promise<UndoChannelChangeResult> {
  const change = findLatestUndoableChange(deps.db, input)
  if (!change) return { ok: false, text: CHANNEL_UNDO_NOTHING_TEXT }
  if (!change.deviceId) {
    return {
      ok: false,
      change,
      text: `这条改动没有记下执行它的电脑，撤不回来。可以到桌面端「改动」里手动撤回。`,
    }
  }

  let restored = 0
  let failed = 0
  let reason = ''
  try {
    const result = await undoDesktopChange(deps, input.companyId, input.userId, change.deviceId, change.opId)
    restored = result.restored.length
    failed = result.failed.length
    if (failed > 0) reason = result.failed[0]?.reason ?? ''
  } catch (error) {
    failed = 1
    reason = (error as Error)?.message ?? '撤回失败'
  }

  const ok = failed === 0
  if (ok) markChangeUndone(deps.db, change, restored > 0 ? `恢复 ${restored} 项` : '已撤回')

  appendAudit(deps.db, {
    companyId: input.companyId,
    actorUserId: input.userId,
    action: 'channel.change.undo',
    resourceType: 'chat_session',
    resourceId: input.sessionId ?? change.sessionId ?? 'channel',
    result: ok ? 'success' : 'failure',
    detail: {
      provider: input.provider,
      opId: change.opId,
      deviceId: change.deviceId,
      path: change.path,
      restored,
      failed,
      ...(reason ? { reason } : {}),
    },
    channel: input.provider,
    ip: null,
  })

  if (!ok) {
    return {
      ok: false,
      change,
      restored,
      failed,
      text: `撤回没有成功：${reason || '桌面端没有回应'}。改动要在当时那台电脑上撤；确认 EAB 桌面端在线后，再发一次「撤回」。`,
    }
  }
  const where = change.path || change.toolId || '上一处改动'
  return {
    ok: true,
    change,
    restored,
    failed,
    text: `已撤回：${where}${restored > 0 ? `（恢复 ${restored} 项）` : ''}。再发一次「撤回」可以继续退到上一版。`,
  }
}

const UNDO_WORDS = ['撤回', '撤销', '回退', '撤回改动', '撤回上一次', '撤回最近一次改动', '撤销上一次', 'undo']

/** 只认“整条消息就是撤回词”，和停止口令同一套口径，避免把正常提问当成操作。 */
export function isChannelUndoCommand(text: string): boolean {
  const cleaned = text
    .replace(/[\s\u3000]/g, '')
    .replace(/[。，,！!？?、；;：:（）()"'“”‘’]/g, '')
    .toLowerCase()
  if (!cleaned || cleaned.length > 10) return false
  return UNDO_WORDS.includes(cleaned)
}
