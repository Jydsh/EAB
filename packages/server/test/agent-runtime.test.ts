import { describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import {
  activeAgentRunCount,
  beginAgentStep,
  cancelAgentRunTree,
  finishAgentStep,
  forceFailAgentRun,
  listAgentRuns,
  recordAgentStep,
  startAgentRun,
  sweepOrphanAgentRuns,
} from '../src/agent/agent-runtime.js'
import { isRunAlive } from '../src/backends/coordination.js'
import { listPendingToolApprovalsForSession } from '../src/tool/tool-approval.js'

function db() {
  const database = openDatabase({ path: ':memory:' })
  migrate(database)
  return database
}

const base = {
  companyId: 'c1',
  userId: 'u1',
  modelId: 'm1',
}

describe('Agent 运行树', () => {
  it('记录父子 run 和工具步骤，并按深度返回运行树', () => {
    const database = db()
    const parent = startAgentRun(database, { ...base, id: 'root', agentId: 'eab-main', title: '总任务' })
    recordAgentStep(database, {
      runId: parent.id,
      seq: 0,
      kind: 'tool',
      toolId: 'agent.spawn',
      name: '并行子 Agent',
      status: 'done',
      resultSummary: '派发两个子任务',
      durationMs: 12,
    })
    const childA = startAgentRun(database, {
      ...base,
      id: 'child-a',
      parentRunId: parent.id,
      agentId: 'sub-1',
      title: '子任务 A',
      sessionId: 'agent:child-a',
    })
    recordAgentStep(database, {
      runId: childA.id,
      seq: 0,
      kind: 'tool',
      toolId: 'kb.search',
      name: '知识库检索',
      status: 'done',
      durationMs: 30,
    })
    const childB = startAgentRun(database, {
      ...base,
      id: 'child-b',
      parentRunId: parent.id,
      agentId: 'sub-2',
      title: '子任务 B',
      sessionId: 'agent:child-b',
    })

    childA.finish('succeeded', null, 100)
    childB.finish('failed', '子任务 B 失败')
    parent.finish('succeeded', null, 200)

    const runs = listAgentRuns(database, 'c1')
    expect(runs).toHaveLength(3)
    const root = runs.find((run) => run.id === 'root')
    const a = runs.find((run) => run.id === 'child-a')
    const b = runs.find((run) => run.id === 'child-b')
    expect(root?.depth).toBe(0)
    expect(a?.parentRunId).toBe('root')
    expect(a?.depth).toBe(1)
    expect(a?.steps).toHaveLength(1)
    expect(a?.steps[0]?.toolId).toBe('kb.search')
    expect(b?.status).toBe('failed')
    expect(b?.error).toBe('子任务 B 失败')
  })

  it('步骤先落 running，收口后写结果指纹与完成时间', () => {
    const database = db()
    const run = startAgentRun(database, { ...base, id: 'steps', agentId: 'eab-main' })
    const stepId = beginAgentStep(database, {
      runId: run.id,
      seq: 0,
      kind: 'tool',
      toolId: 'workspace.write',
      name: '写入文件',
      status: 'running',
      args: { path: 'a.txt', content: 'hello' },
      effectScope: 'write',
    })

    const started = database
      .prepare(`SELECT status, input_hash, effect_scope, committed_at FROM agent_steps WHERE id = ?`)
      .get(stepId) as {
        status: string
        input_hash: string | null
        effect_scope: string | null
        committed_at: number | null
      }
    expect(started.status).toBe('running')
    expect(started.input_hash).toHaveLength(32)
    expect(started.effect_scope).toBe('write')
    expect(started.committed_at).toBeNull()

    finishAgentStep(database, stepId, {
      status: 'done',
      resultSummary: '已写入',
      outputRef: 'ref-1',
      durationMs: 12,
    })
    const done = database
      .prepare(`SELECT status, output_ref, committed_at FROM agent_steps WHERE id = ?`)
      .get(stepId) as { status: string; output_ref: string | null; committed_at: number | null }
    expect(done.status).toBe('done')
    expect(done.output_ref).toBe('ref-1')
    expect(done.committed_at).toBeGreaterThan(0)
    run.finish('succeeded')
  })

  it('取消父任务会级联取消子任务并中止子任务 signal', () => {
    const database = db()
    const parent = startAgentRun(database, { ...base, id: 'root-cancel', agentId: 'eab-main' })
    const child = startAgentRun(database, { ...base, id: 'child-cancel', parentRunId: parent.id })
    expect(activeAgentRunCount()).toBe(2)

    cancelAgentRunTree(database, parent.id, '用户取消了父任务')

    expect(child.signal.aborted).toBe(true)
    const runs = listAgentRuns(database, 'c1')
    expect(runs.find((run) => run.id === parent.id)?.status).toBe('cancelled')
    expect(runs.find((run) => run.id === child.id)?.status).toBe('cancelled')
  })

  it('强制失败会把 run 收成 failed，后续 finish 不能覆盖成 succeeded', () => {
    const database = db()
    const run = startAgentRun(database, { ...base, id: 'wake-timeout', agentId: 'eab-main' })
    expect(forceFailAgentRun(database, run.id, '模型上游超时（120 秒未返回）')).toBe(true)
    expect(run.signal.aborted).toBe(true)
    // 底层调用迟到返回时，runAgentTurn 仍会走 finally；这里确认不会再改写终态。
    run.finish('succeeded', null, 10)
    const row = database
      .prepare(`SELECT status, error FROM agent_runs WHERE id = ?`)
      .get(run.id) as { status: string; error: string | null } | undefined
    expect(row?.status).toBe('failed')
    expect(row?.error).toContain('超时')
  })

  it('启动清理只回收没有心跳的僵尸 run，活着的 run 不动', async () => {
    const database = db()
    // 模拟上次进程异常退出遗留：库里是 running，但没有心跳
    database
      .prepare(
        `INSERT INTO agent_runs
          (id, company_id, user_id, agent_id, status, spent_tokens, started_at, created_at)
         VALUES ('zombie-run', 'c1', 'u1', 'eab-main', 'running', 0, ?, ?)`,
      )
      .run(Date.now() - 3_600_000, Date.now() - 3_600_000)

    const live = startAgentRun(database, { ...base, id: 'live-run' })
    expect(await isRunAlive('live-run')).toBe(true)

    const swept = await sweepOrphanAgentRuns(database)
    expect(swept).toBe(1)

    const rows = database
      .prepare(`SELECT id, status FROM agent_runs ORDER BY id`)
      .all() as unknown as Array<{ id: string; status: string }>
    expect(rows.find((row) => row.id === 'zombie-run')?.status).toBe('interrupted')
    expect(rows.find((row) => row.id === 'live-run')?.status).toBe('running')
    live.finish('succeeded')
  })

  it('根网页回合中断会补一条可见提示，重复扫描不重复插入', async () => {
    const database = db()
    database.exec('PRAGMA foreign_keys = OFF')
    database
      .prepare(
        `INSERT INTO agent_runs
          (id, company_id, user_id, agent_id, session_id, status, budget, spent_tokens, started_at, created_at, checkpoint_seq)
         VALUES ('web-root', 'c1', 'u1', 'eab-main', 'session-web', 'running', NULL, 0, ?, ?, 2)`,
      )
      .run(Date.now() - 3_600_000, Date.now() - 3_600_000)

    expect(await sweepOrphanAgentRuns(database)).toBe(1)
    expect(await sweepOrphanAgentRuns(database)).toBe(0)

    const run = database
      .prepare(`SELECT status, stop_reason FROM agent_runs WHERE id = 'web-root'`)
      .get() as { status: string; stop_reason: string | null }
    expect(run.status).toBe('interrupted')
    expect(run.stop_reason).toBe('streaming')

    const messages = database
      .prepare(`SELECT text, meta_json FROM chat_messages WHERE session_id = 'session-web'`)
      .all() as unknown as Array<{ text: string; meta_json: string }>
    expect(messages).toHaveLength(1)
    expect(messages[0]?.text).toContain('尝试从检查点继续')
    expect(messages[0]?.meta_json).toContain('web-root')
  })

  it('重启扫描把待审批回合标为 awaiting_approval，审批单仍可被恢复', async () => {
    const database = db()
    database.exec('PRAGMA foreign_keys = OFF')
    database.prepare(
      `INSERT INTO agent_runs
        (id, company_id, user_id, agent_id, session_id, status, budget, spent_tokens, started_at, created_at, checkpoint_seq)
       VALUES ('web-approval', 'c1', 'u1', 'eab-main', 'session-approve', 'running', NULL, 0, ?, ?, 1)`,
    ).run(Date.now() - 3_600_000, Date.now() - 3_600_000)
    database.prepare(
      `INSERT INTO approvals
        (id, company_id, requester_user_id, action, resource_type, payload_json, status, expires_at, created_at)
       VALUES ('ap-1', 'c1', 'u1', 'tool.execute', 'tool', ?, 'pending', ?, ?)`,
    ).run(
      JSON.stringify({
        toolId: 'project.exec',
        toolName: '项目命令',
        risk: 'exec',
        argsSummary: 'npm test',
        sessionId: 'session-approve',
        runId: 'web-approval',
      }),
      Date.now() + 60_000,
      Date.now(),
    )

    expect(await sweepOrphanAgentRuns(database)).toBe(1)
    const run = database.prepare(
      `SELECT status, stop_reason FROM agent_runs WHERE id = 'web-approval'`,
    ).get() as { status: string; stop_reason: string }
    expect(run.status).toBe('interrupted')
    expect(run.stop_reason).toBe('awaiting_approval')

    const pending = listPendingToolApprovalsForSession(
      database,
      { companyId: 'c1', userId: 'u1' },
      'session-approve',
    )
    expect(pending).toHaveLength(1)
    expect(pending[0]?.toolId).toBe('project.exec')
    expect(pending[0]?.runId).toBe('web-approval')
  })

  it('重启扫描把只读工具没收口的回合标为 tool_running，同样不自动续跑', async () => {
    const database = db()
    database.exec('PRAGMA foreign_keys = OFF')
    database.prepare(
      `INSERT INTO agent_runs
        (id, company_id, user_id, agent_id, session_id, status, budget, spent_tokens, started_at, created_at, checkpoint_seq)
       VALUES ('web-read', 'c1', 'u1', 'eab-main', 'session-read', 'running', NULL, 0, ?, ?, 2)`,
    ).run(Date.now() - 3_600_000, Date.now() - 3_600_000)
    database.prepare(
      `INSERT INTO agent_steps
        (id, run_id, seq, kind, tool_id, name, status, effect_scope, created_at)
       VALUES ('step-read', 'web-read', 2, 'tool', 'workspace.read', '读取文件', 'running', 'read', ?)`,
    ).run(Date.now() - 3_600_000)

    expect(await sweepOrphanAgentRuns(database)).toBe(1)
    const run = database.prepare(
      `SELECT stop_reason FROM agent_runs WHERE id = 'web-read'`,
    ).get() as { stop_reason: string }
    expect(run.stop_reason).toBe('tool_running')
  })

  it('重启扫描把写工具没收口的回合标为 unknown_side_effect，不当作可续跑', async () => {
    const database = db()
    database.exec('PRAGMA foreign_keys = OFF')
    database.prepare(
      `INSERT INTO agent_runs
        (id, company_id, user_id, agent_id, session_id, status, budget, spent_tokens, started_at, created_at, checkpoint_seq)
       VALUES ('web-write', 'c1', 'u1', 'eab-main', 'session-write', 'running', NULL, 0, ?, ?, 3)`,
    ).run(Date.now() - 3_600_000, Date.now() - 3_600_000)
    database.prepare(
      `INSERT INTO agent_steps
        (id, run_id, seq, kind, tool_id, name, status, effect_scope, created_at)
       VALUES ('step-write', 'web-write', 3, 'tool', 'workspace.edit', '编辑文件', 'running', 'write', ?)`,
    ).run(Date.now() - 3_600_000)

    expect(await sweepOrphanAgentRuns(database)).toBe(1)
    const run = database.prepare(
      `SELECT status, stop_reason FROM agent_runs WHERE id = 'web-write'`,
    ).get() as { status: string; stop_reason: string }
    expect(run.status).toBe('interrupted')
    expect(run.stop_reason).toBe('unknown_side_effect')
    const notice = database.prepare(
      `SELECT text FROM chat_messages WHERE session_id = 'session-write'`,
    ).get() as { text: string }
    expect(notice.text).toContain('可能已经执行')
  })
})
