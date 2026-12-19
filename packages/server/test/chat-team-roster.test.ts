import { describe, expect, it } from 'vitest'
import { teamProgressCounters, teamProgressMessageId } from '../src/chat/chat-team-roster.js'

describe('teamProgressCounters', () => {
  it('全部成功：completed 与 total 一致，无剩余', () => {
    const counters = teamProgressCounters([
      { status: 'succeeded', workerKey: 'w1' },
      { status: 'succeeded', workerKey: 'w2' },
    ])
    expect(counters).toMatchObject({ total: 2, completed: 2, failed: 0, active: 0, done: 2, remaining: 0 })
  })

  it('成功/失败/活跃混合：分别计数，剩余为未完成量', () => {
    const counters = teamProgressCounters([
      { status: 'succeeded', workerKey: 'w1' },
      { status: 'failed', workerKey: 'w2' },
      { status: 'queued', workerKey: 'w3' },
    ])
    expect(counters).toMatchObject({ total: 3, completed: 1, failed: 1, active: 1, done: 2, remaining: 1 })
  })

  it('cancelled 计入失败', () => {
    const counters = teamProgressCounters([{ status: 'cancelled', workerKey: 'w1' }])
    expect(counters.failed).toBe(1)
    expect(counters.completed).toBe(0)
  })

  it('同岗位重复状态取首次出现', () => {
    const counters = teamProgressCounters([
      { status: 'succeeded', workerKey: 'w1' },
      { status: 'running', workerKey: 'w1' },
    ])
    expect(counters.completed).toBe(1)
    expect(counters.active).toBe(0)
  })

  it('final 为真时剩余量归零', () => {
    const counters = teamProgressCounters(
      [{ status: 'running', workerKey: 'w1' }],
      true,
    )
    expect(counters.active).toBe(1)
    expect(counters.remaining).toBe(0)
  })

  it('空任务列表计数全零', () => {
    expect(teamProgressCounters([])).toMatchObject({ total: 0, completed: 0, failed: 0, active: 0, remaining: 0 })
  })

  it('缺 workerKey 时用 id 区分岗位', () => {
    const counters = teamProgressCounters([
      { status: 'succeeded', id: 't1' },
      { status: 'failed', id: 't2' },
    ])
    expect(counters.total).toBe(2)
    expect(counters.completed).toBe(1)
    expect(counters.failed).toBe(1)
  })
})

describe('teamProgressMessageId', () => {
  it('同一会话同一父 run 复用同一张卡', () => {
    expect(teamProgressMessageId('s1', 'r1')).toBe(teamProgressMessageId('s1', 'r1'))
  })

  it('不同父 run 生成不同卡 ID', () => {
    expect(teamProgressMessageId('s1', 'r1')).not.toBe(teamProgressMessageId('s1', 'r2'))
  })

  it('空父 run 兜底为 team 且有固定前缀', () => {
    const id = teamProgressMessageId('s1', '')
    expect(id).toMatch(/^msg_team_progress_/)
    expect(teamProgressMessageId('s1', '')).toBe(teamProgressMessageId('s1', 'team'))
  })
})
