import { describe, expect, it } from 'vitest'
import {
  applySubflowEvent,
  serializeSubflows,
  settleSubflows,
  type ChatSubflowBranch,
} from '../src/chat/chat-subflows.js'

function makeMap(): Map<string, ChatSubflowBranch> {
  return new Map()
}

describe('chat subflows', () => {
  it('按到达顺序合并子 Agent 思考与工具，并保留工具结果', () => {
    const branches = makeMap()
    applySubflowEvent(branches, {
      action: 'reasoning',
      key: 'build-1',
      childId: 'child-build-1',
      title: '子鼠（接口实现）',
      text: '先读现有接口',
    }, 1000)
    applySubflowEvent(branches, {
      action: 'reasoning',
      key: 'build-1',
      childId: 'child-build-1',
      text: '，再补测试。',
    }, 1200)
    applySubflowEvent(branches, {
      action: 'tool',
      key: 'build-1',
      childId: 'child-build-1',
      tool: { id: 'step-1', name: '读取文件', toolId: 'workspace.read', args: { path: 'a.ts' } },
    }, 1600)
    applySubflowEvent(branches, {
      action: 'tool_result',
      key: 'build-1',
      childId: 'child-build-1',
      tool: { id: 'step-1', name: '读取文件', toolId: 'workspace.read' },
      status: 'succeeded',
      summary: '读取 120 行',
      durationMs: 800,
    }, 2400)
    applySubflowEvent(branches, {
      action: 'done',
      key: 'build-1',
      childId: 'child-build-1',
      status: 'succeeded',
    }, 3000)

    const branch = branches.get('build-1')
    expect(branch?.status).toBe('succeeded')
    expect(branch?.timeline.map((item) => item.kind)).toEqual(['status', 'reasoning', 'status', 'tool', 'status'])
    expect(branch?.timeline[0]).toMatchObject({ text: '继续处理任务中', state: 'running', atMs: 0 })
    const first = branch?.timeline[1]
    expect(first?.kind).toBe('reasoning')
    if (first?.kind === 'reasoning') expect(first.text).toBe('先读现有接口，再补测试。')
    expect(branch?.timeline[2]).toMatchObject({ text: '继续处理任务中', state: 'running', atMs: 600 })
    expect(branch?.timeline[3]).toMatchObject({ id: 'step-1', toolId: 'workspace.read', atMs: 600 })
    expect(branch?.timeline[4]).toMatchObject({ text: '已完成', state: 'done' })
    expect(branch?.tools[0]).toMatchObject({ status: 'done', summary: '读取 120 行', durationMs: 800 })
  })

  it('同一工具只记一次，结果晚到也能回填', () => {
    const branches = makeMap()
    applySubflowEvent(branches, {
      action: 'tool',
      key: 'test-1',
      childId: 'child-test-1',
      tool: { id: 'step-2', name: '运行命令', toolId: 'terminal', args: { command: 'pnpm test' } },
    }, 500)
    applySubflowEvent(branches, {
      action: 'tool',
      key: 'test-1',
      childId: 'child-test-1',
      tool: { id: 'step-2', name: '运行命令', toolId: 'terminal', args: { command: 'pnpm test' } },
    }, 700)
    applySubflowEvent(branches, {
      action: 'tool_result',
      key: 'test-1',
      childId: 'child-test-1',
      tool: { id: 'step-2', name: '运行命令', toolId: 'terminal' },
      status: 'failed',
      summary: '有 1 条失败',
      durationMs: 1200,
    }, 1800)
    expect(branches.get('test-1')?.tools).toHaveLength(1)
    expect(branches.get('test-1')?.tools[0]).toMatchObject({ status: 'error', summary: '有 1 条失败' })
  })

  it('序列化为稳定顺序并保留等待/失败状态', () => {
    const branches = makeMap()
    applySubflowEvent(branches, {
      action: 'assign',
      key: 'b',
      childId: 'b',
      title: '丑牛（资料检索）',
    }, 2000)
    applySubflowEvent(branches, {
      action: 'assign',
      key: 'a',
      childId: 'a',
      title: '子鼠（接口实现）',
    }, 1000)
    applySubflowEvent(branches, {
      action: 'question',
      key: 'a',
      childId: 'a',
      text: '需要确认接口版本',
    }, 1600)
    applySubflowEvent(branches, {
      action: 'done',
      key: 'b',
      childId: 'b',
      status: 'failed',
    }, 2600)

    const serialized = serializeSubflows(branches)
    expect(serialized.map((branch) => branch.key)).toEqual(['a', 'b'])
    expect(serialized[0]?.status).toBe('waiting')
    expect(serialized[1]?.status).toBe('failed')
  })

  it('子 Agent 正文与父子问答进入同一侧枝，正文碎片按到达顺序合并', () => {
    const branches = makeMap()
    applySubflowEvent(branches, {
      action: 'content',
      key: 'chat-1',
      childId: 'child-chat-1',
      title: '寅虎（回环检查）',
      text: '我先确认',
    }, 1000)
    applySubflowEvent(branches, {
      action: 'content',
      key: 'chat-1',
      childId: 'child-chat-1',
      text: '本机环境。',
    }, 1100)
    applySubflowEvent(branches, {
      action: 'question',
      key: 'chat-1',
      childId: 'child-chat-1',
      text: '当前环境没有终端工具，是否改用只读检查？',
    }, 1400)
    applySubflowEvent(branches, {
      action: 'guidance',
      key: 'chat-1',
      childId: 'child-chat-1',
      text: '不用改，先汇报缺少终端。',
    }, 1600)
    applySubflowEvent(branches, {
      action: 'report',
      key: 'chat-1',
      childId: 'child-chat-1',
      text: '已确认缺少终端工具。',
    }, 1800)
    applySubflowEvent(branches, {
      action: 'done',
      key: 'chat-1',
      childId: 'child-chat-1',
      status: 'failed',
    }, 2000)

    const branch = branches.get('chat-1')
    expect(branch?.timeline.map((item) => item.kind)).toEqual([
      'status',
      'progress',
      'answer',
      'status',
      'answer',
      'status',
      'answer',
      'status',
    ])
    expect(branch?.timeline.filter((item) => item.kind === 'progress').map((item) => item.label)).toEqual([
      '说明',
    ])
    expect(branch?.timeline.filter((item) => item.kind === 'answer').map((item) => item.label)).toEqual([
      '提问',
      '回应',
      '汇报',
    ])
    expect(branch?.timeline.filter((item) => item.kind === 'status').map((item) => item.text)).toEqual([
      '继续处理任务中',
      '等待任务答复',
      '继续处理任务中',
      '执行失败',
    ])
    const first = branch?.timeline[1]
    if (first?.kind === 'progress') expect(first.text).toBe('我先确认本机环境。')
    expect(branch?.status).toBe('failed')
  })

  it('父回合结束时把未完成的子分支收口为失败，不丢过程记录', () => {
    const branches = makeMap()
    applySubflowEvent(branches, {
      action: 'reasoning',
      key: 'pending-1',
      childId: 'pending-1',
      text: '准备执行',
    }, 1000)
    applySubflowEvent(branches, {
      action: 'question',
      key: 'pending-1',
      childId: 'pending-1',
      text: '需要确认权限',
    }, 1200)
    const snapshot = serializeSubflows(branches)
    settleSubflows(snapshot, 5000)
    expect(snapshot[0]?.status).toBe('failed')
    expect(snapshot[0]?.timeline).toHaveLength(5)
    expect(snapshot[0]?.timeline.filter((item) => item.kind !== 'status')).toHaveLength(2)
    expect(snapshot[0]?.timeline.at(-1)).toMatchObject({ kind: 'status', text: '未完成', state: 'stale', atMs: 4000 })
    expect(snapshot[0]?.updatedAt).toBe(5000)
  })

  it('父子对话把父 Agent 的思考与答复留在同一子分支', () => {
    const branches = makeMap()
    applySubflowEvent(branches, {
      action: 'question',
      key: 'parent-chat-1',
      childId: 'child-parent-chat-1',
      title: '卯兔（执行员）',
      text: '接口无权限，是否换数据源？',
    }, 1000)
    applySubflowEvent(branches, {
      action: 'parent_reasoning',
      key: 'parent-chat-1',
      childId: 'child-parent-chat-1',
      text: '先确认这是权限问题，',
    }, 1200)
    applySubflowEvent(branches, {
      action: 'parent_reasoning',
      key: 'parent-chat-1',
      childId: 'child-parent-chat-1',
      text: '不是参数问题。',
    }, 1300)
    applySubflowEvent(branches, {
      action: 'parent_reply',
      key: 'parent-chat-1',
      childId: 'child-parent-chat-1',
      text: '先申请权限，不要换源。',
    }, 1500)

    const branch = branches.get('parent-chat-1')
    expect(branch?.status).toBe('waiting')
    expect(branch?.timeline.filter((item) => item.kind === 'answer').map((item) => item.label)).toEqual([
      '提问',
      '父思考',
      '父回答',
    ])
    const thought = branch?.timeline.find((item) => item.kind === 'answer' && item.label === '父思考')
    if (thought?.kind === 'answer') expect(thought.text).toBe('先确认这是权限问题，不是参数问题。')
  })

  it('同一个 key 的多次 attempt 拆成独立分支，排序稳定', () => {
    const branches = makeMap()
    applySubflowEvent(branches, {
      action: 'assign',
      key: 'retry-1',
      childId: 'retry-1',
      attempt: 0,
      title: '子鼠（重试任务）',
    }, 1000)
    applySubflowEvent(branches, {
      action: 'done',
      key: 'retry-1',
      childId: 'retry-1',
      attempt: 0,
      status: 'failed',
    }, 1500)
    applySubflowEvent(branches, {
      action: 'assign',
      key: 'retry-1',
      childId: 'retry-1',
      attempt: 1,
      title: '子鼠（重试任务）',
    }, 2000)
    applySubflowEvent(branches, {
      action: 'done',
      key: 'retry-1',
      childId: 'retry-1',
      attempt: 1,
      status: 'succeeded',
    }, 2600)

    expect(branches.size).toBe(2)
    const serialized = serializeSubflows(branches)
    expect(serialized.map((branch) => branch.attempt)).toEqual([0, 1])
    expect(serialized.map((branch) => branch.status)).toEqual(['failed', 'succeeded'])
  })
})
