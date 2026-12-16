import { describe, expect, it } from 'vitest'
import { buildAgentTimeline } from '../src/chat/chat-timeline.js'

describe('统一任务时间线', () => {
  it('按发生时刻把思考段和工具调用排成一条链', () => {
    const timeline = buildAgentTimeline(
      [
        { round: 1, atMs: 0, answerOffset: 0, text: '先确认任务边界。' },
        { round: 2, atMs: 9_000, answerOffset: 0, text: '读取结果后决定下一步。' },
      ],
      [
        { id: 'call-1', name: '读取文件', toolId: 'workspace.read', round: 1, atMs: 4_000, answerOffset: 0 },
        { id: 'call-2', name: '本机终端', toolId: 'terminal', round: 2, atMs: 15_000, answerOffset: 20 },
      ],
    )
    expect(timeline.map((item) => [item.seq, item.kind, item.atMs])).toEqual([
      [1, 'reasoning', 0],
      [2, 'tool', 4_000],
      [3, 'reasoning', 9_000],
      [4, 'tool', 15_000],
    ])
    expect(timeline[3]).toMatchObject({ id: 'call-2', round: 2, answerOffset: 20 })
  })

  it('同一毫秒内思考先于工具，工具的原始顺序不丢', () => {
    const timeline = buildAgentTimeline(
      [{ round: 1, atMs: 1_000, answerOffset: 0, text: '先读目录。' }],
      [
        { id: 'call-a', name: 'A', atMs: 1_000 },
        { id: 'call-b', name: 'B', atMs: 1_000 },
      ],
    )
    expect(timeline.map((item) => (item.kind === 'tool' ? item.id : 'reasoning'))).toEqual([
      'reasoning',
      'call-a',
      'call-b',
    ])
    expect(timeline.map((item) => item.seq)).toEqual([1, 2, 3])
  })

  it('工具前过程说明落成 progress，和思考、工具保持真实顺序', () => {
    const timeline = buildAgentTimeline(
      [
        { kind: 'reasoning', round: 1, atMs: 0, answerOffset: 0, text: '先查资料。' },
        { kind: 'progress', round: 1, atMs: 1_200, answerOffset: 40, text: '我换一个更精确的关键词重试。' },
      ],
      [{ id: 'call-1', name: '搜索互联网', toolId: 'web.search', round: 1, atMs: 2_000, answerOffset: 80 }],
    )
    expect(timeline.map((item) => [item.kind, item.round, item.atMs])).toEqual([
      ['reasoning', 1, 0],
      ['progress', 1, 1_200],
      ['tool', 1, 2_000],
    ])
    expect(timeline[1]).toMatchObject({ id: 'progress-2', text: '我换一个更精确的关键词重试。' })
  })

  it('空思考、空工具 id 不进入时间线，思考总量受上限约束', () => {
    const timeline = buildAgentTimeline(
      [
        { round: 1, atMs: 0, answerOffset: 0, text: '   ' },
        { round: 2, atMs: 10, answerOffset: 0, text: '一'.repeat(1_500) },
        { round: 3, atMs: 20, answerOffset: 0, text: '后一段思考' },
      ],
      [{ id: '  ', name: '空 id', atMs: 30 }],
      { maxReasoningChars: 1_200 },
    )
    expect(timeline).toHaveLength(1)
    expect(timeline[0]?.kind).toBe('reasoning')
    if (timeline[0]?.kind === 'reasoning') {
      expect(timeline[0].text.endsWith('…')).toBe(true)
      expect(timeline[0].text.length).toBeLessThanOrEqual(1_200)
    }
  })
})
