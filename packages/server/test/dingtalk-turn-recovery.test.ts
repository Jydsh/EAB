import { describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import type { ServerDeps } from '../src/deps.js'
import {
  adoptLegacyInterruptedTurns,
  beginChannelTurn,
  finishChannelTurn,
  getChannelTurn,
  listRecoverableChannelTurns,
} from '../src/channel/channel-turns.js'
import { recoverInterruptedDingTalkTurns, mergeResumeAnswer } from '../src/dingtalk/dingtalk-bot.js'

function seedDb() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  const now = Date.now()
  db.prepare(
    `INSERT INTO companies (id, name, slug, status, created_at) VALUES ('c1', '测试公司', 'test', 'active', ?)`,
  ).run(now)
  db.prepare(
    `INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at)
     VALUES ('d1', 'c1', '经营中心', '/经营中心', 1, 0, ?)`,
  ).run(now)
  db.prepare(
    `INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at)
     VALUES ('u1', 'c1', 'd1', '/经营中心', '测试员工', 'active', ?, ?)`,
  ).run(now, now)
  db.prepare(
    `INSERT INTO chat_sessions (id, company_id, user_id, title, source, external_id, created_at, updated_at)
     VALUES ('s1', 'c1', 'u1', '钉钉会话', 'dingtalk', 'staff-1', ?, ?)`,
  ).run(now, now)
  db.prepare(
    `INSERT INTO user_identities (id, user_id, provider, external_user_id, bound_at, status)
     VALUES ('id1', 'u1', 'dingtalk', 'staff-1', ?, 'active')`,
  ).run(now)
  return db
}

function depsOf(db: ReturnType<typeof seedDb>): ServerDeps {
  return {
    db,
    companyId: 'c1',
    config: { dbPath: ':memory:' },
  } as unknown as ServerDeps
}

function addTurn(db: ReturnType<typeof seedDb>) {
  beginChannelTurn(db, {
    id: 'turn-1',
    companyId: 'c1',
    provider: 'dingtalk',
    externalId: 'staff-1',
    userId: 'u1',
    sessionId: 's1',
    eventKey: 'msg-1',
    payload: {
      msgId: 'msg-1',
      senderStaffId: 'staff-1',
      conversationType: '1',
      text: { content: '经营中心有哪些人' },
    },
    userMessageId: 'user-1',
    assistantMessageId: 'turn-1',
    agentTurnId: 'agent-1',
    startedAt: Date.now(),
  })
}

describe('钉钉中断回合启动恢复', () => {
  it('恢复时把中断前的正文快照一起交给同一轮', async () => {
    const db = seedDb()
    addTurn(db)
    db.prepare('UPDATE channel_turns SET progress_json = ? WHERE id = ?').run(
      JSON.stringify({ tools: [], draft: '## 结论\n\n第一段已经写出来了。' }),
      'turn-1',
    )
    const calls: Array<Record<string, unknown>> = []
    await recoverInterruptedDingTalkTurns(depsOf(db), async (_deps, _payload, options) => {
      calls.push(options?.resume as Record<string, unknown>)
      finishChannelTurn(db, 'turn-1', 'completed')
      return { handled: true, text: null, sessionId: 's1', reason: 'ok' }
    })
    expect(calls[0]?.priorAnswer).toBe('## 结论\n\n第一段已经写出来了。')
  })

  it('续写命中前缀时增量渲染，整段重写时等成型再替换', () => {
    const draft = '## 结论\n\n第一段已经写出来了。'
    // 接着往下写：新正文以旧正文开头，直接显示新正文。
    expect(mergeResumeAnswer(draft, `${draft}\n\n第二段。`)).toBe(`${draft}\n\n第二段。`)
    // 模型还在很短的重写阶段：先把旧正文留在卡上，不清空。
    expect(mergeResumeAnswer(draft, '这是重写')).toBe(draft)
    // 重写内容已经成型：整段换成新内容。
    const rewritten = `重写后的正文${'补'.repeat(300)}`
    expect(mergeResumeAnswer(draft, rewritten)).toBe(rewritten)
    // 没有快照时保持原样。
    expect(mergeResumeAnswer('', '新内容')).toBe('新内容')
  })

  it('复用原消息 id、卡片和工具幂等键重新跑同一轮', async () => {
    const db = seedDb()
    addTurn(db)
    const calls: Array<Record<string, unknown>> = []
    const result = await recoverInterruptedDingTalkTurns(depsOf(db), async (_deps, _payload, options) => {
      calls.push(options?.resume as Record<string, unknown>)
      finishChannelTurn(db, 'turn-1', 'completed')
      return { handled: true, text: null, sessionId: 's1', reason: 'ok' }
    })

    expect(result.resumed).toBe(1)
    expect(calls[0]).toMatchObject({
      turnId: 'turn-1',
      userMessageId: 'user-1',
      assistantMessageId: 'turn-1',
      agentTurnId: 'agent-1',
      priorTools: [],
    })
    expect(getChannelTurn(db, 'turn-1')?.status).toBe('completed')
  })

  it('卡片隐藏续跑恢复时还原真实消息和 clarifyFlow', async () => {
    const db = seedDb()
    beginChannelTurn(db, {
      id: 'turn-clarify',
      companyId: 'c1',
      provider: 'dingtalk',
      externalId: 'staff-1',
      userId: 'u1',
      sessionId: 's1',
      eventKey: 'card:evt-clarify',
      payload: {
        kind: 'dingtalk_clarify',
        message: {
          msgId: 'card:evt-clarify',
          senderStaffId: 'staff-1',
          conversationType: '1',
          text: { content: '我选择了「等它跑完自动汇报」' },
        },
        clarifyFlow: { flowId: 'cf_1', step: 2, suppressNewCard: true },
      },
      userMessageId: 'user-clarify',
      assistantMessageId: 'assistant-old',
      agentTurnId: 'agent-clarify',
      startedAt: Date.now(),
    })

    let seenPayload: unknown
    let seenOptions: Record<string, unknown> | undefined
    const result = await recoverInterruptedDingTalkTurns(depsOf(db), async (_deps, payload, options) => {
      seenPayload = payload
      seenOptions = options as Record<string, unknown>
      finishChannelTurn(db, 'turn-clarify', 'completed')
      return { handled: true, text: null, sessionId: 's1', reason: 'ok' }
    })

    expect(result.resumed).toBe(1)
    expect((seenPayload as { text?: { content?: string } }).text?.content)
      .toBe('我选择了「等它跑完自动汇报」')
    expect(seenOptions?.resume).toMatchObject({
      turnId: 'turn-clarify',
      userMessageId: 'user-clarify',
      assistantMessageId: 'assistant-old',
    })
    expect(seenOptions?.clarifyFlow).toMatchObject({
      flowId: 'cf_1',
      step: 2,
      assistantMessageId: 'assistant-old',
      suppressNewCard: false,
    })
  })

  it('恢复失败时标记 failed，不会无限重复重跑', async () => {
    const db = seedDb()
    addTurn(db)
    const result = await recoverInterruptedDingTalkTurns(depsOf(db), async () => {
      throw new Error('模型调用失败')
    })

    expect(result.failed).toBe(1)
    expect(getChannelTurn(db, 'turn-1')?.status).toBe('failed')
    expect(getChannelTurn(db, 'turn-1')?.error).toContain('模型调用失败')
  })

  it('升级前只留下 channel_events 的旧中断可以用邻近用户消息补登', () => {
    const db = seedDb()
    const now = Date.now()
    db.prepare(
      `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, created_at)
       VALUES ('legacy-user-1', 'c1', 's1', 'u1', 'user', '你自己选择出题', ?)`,
    ).run(now)
    db.prepare(
      `INSERT INTO channel_events (id, company_id, provider, event_key, sender_id, received_at)
       VALUES ('evt-legacy-1', 'c1', 'dingtalk', 'legacy-msg-1', 'staff-1', ?)`,
    ).run(now - 300)
    db.prepare(
      `INSERT INTO channel_events (id, company_id, provider, event_key, sender_id, received_at)
       VALUES ('evt-card-1', 'c1', 'dingtalk', 'card:eab_a2ui_test:staff-1', 'staff-1', ?)`,
    ).run(now - 200)

    expect(adoptLegacyInterruptedTurns(db, 'c1')).toBe(1)
    const turns = listRecoverableChannelTurns(db, 'dingtalk', { sinceMs: 7 * 24 * 3600_000 })
    expect(turns).toHaveLength(1)
    expect(turns[0].eventKey).toBe('legacy-msg-1')
    expect(turns[0].userMessageId).toBe('legacy-user-1')
    expect((turns[0].payload as { text?: { content?: string } }).text?.content).toBe(
      '你自己选择出题',
    )
  })

  it('旧事件后面已经有 assistant 回复时不再补登，避免重复回答', () => {
    const db = seedDb()
    const now = Date.now()
    db.prepare(
      `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, created_at)
       VALUES ('legacy-user-1', 'c1', 's1', 'u1', 'user', '你自己选择出题', ?)`,
    ).run(now)
    db.prepare(
      `INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text, created_at)
       VALUES ('legacy-assistant-1', 'c1', 's1', 'u1', 'assistant', '已经回答过了', ?)`,
    ).run(now + 2000)
    db.prepare(
      `INSERT INTO channel_events (id, company_id, provider, event_key, sender_id, received_at)
       VALUES ('evt-legacy-1', 'c1', 'dingtalk', 'legacy-msg-1', 'staff-1', ?)`,
    ).run(now - 300)

    expect(adoptLegacyInterruptedTurns(db, 'c1')).toBe(0)
  })
})
