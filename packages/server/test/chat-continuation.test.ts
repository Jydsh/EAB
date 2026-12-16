import { describe, expect, it } from 'vitest'
import { mergeContinuationRun } from '../src/chat/chat-continuation.js'

describe('引导续跑 meta 合并', () => {
  it('把上一轮的思考、工具和时序链接在本轮后面，不覆盖', () => {
    const previous = {
      reasoning: '先算第一题。',
      timeline: [
        { id: 'think-1', kind: 'reasoning', atMs: 0, seq: 1, text: '先算第一题。' },
        { id: 'clarify-1', kind: 'clarify', atMs: 800, seq: 2, text: '第一题选项' },
      ],
      toolCalls: [{ id: 'tool-1', name: 'math.eval', status: 'done', durationMs: 11 }],
      timing: { ttftMs: 900, genMs: 600, wallMs: 1500 },
      rounds: 1,
      runStartedAt: 1000,
    }
    const merged = mergeContinuationRun(previous, {
      reasoning: '现在判分。',
      timeline: [
        { id: 'think-1', kind: 'reasoning', atMs: 0, seq: 1, text: '现在判分。' },
        { id: 'tool-2', kind: 'tool', atMs: 300, seq: 2, name: 'math.eval' },
      ],
      toolCalls: [{ id: 'tool-2', name: 'math.eval', status: 'done', durationMs: 12 }],
      timing: { ttftMs: 700, genMs: 400, wallMs: 1100 },
      rounds: 1,
    })

    // 题目答题的等待时间不在 wallMs 里：1.5s + 1.1s，而不是真实间隔。
    expect(merged.timing.wallMs).toBe(2600)
    expect(merged.rounds).toBe(2)
    expect(merged.reasoning).toBe('先算第一题。\n\n现在判分。')
    expect(merged.runStartedAt).toBe(1000)
    expect(merged.runFinishedAt).toBe(3600)

    expect(merged.timeline.map((item) => item.id)).toEqual([
      'think-1',
      'clarify-1',
      'r2-think-1',
      'r2-tool-2',
    ])
    // 新一轮的时间点接在上一轮耗时之后，刷新后排序不会把判分插到提问前面。
    expect(merged.timeline.map((item) => item.atMs)).toEqual([0, 800, 1500, 1800])
    expect(merged.timeline.map((item) => item.seq)).toEqual([1, 2, 3, 4])
    // 上一轮的提问节点被标成已答复，历史不能再显示“正在询问用户”。
    expect(merged.timeline[1]?.state).toBe('answered')
    expect(merged.toolCalls.map((item) => item.id)).toEqual(['tool-1', 'r2-tool-2'])
  })

  it('新回合没有思考时保留上一轮内容，不写成空', () => {
    const merged = mergeContinuationRun(
      { reasoning: '旧思考', timeline: [{ id: 'a', kind: 'reasoning', atMs: 0, seq: 1 }], rounds: 2 },
      { reasoning: '', timeline: [], toolCalls: [], timing: { wallMs: 500 }, rounds: 1 },
    )
    expect(merged.reasoning).toBe('旧思考')
    expect(merged.timeline).toHaveLength(1)
    expect(merged.rounds).toBe(3)
    expect(merged.timing.wallMs).toBe(500)
  })
})
