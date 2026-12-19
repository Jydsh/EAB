import { describe, expect, it } from 'vitest'
import { resumeMessagesFromCheckpoint } from '../src/routes/chat.js'

describe('检查点续跑消息整理', () => {
  it('保留已有工具结果，并把被截断的工具参数降级为空对象', () => {
    const messages = resumeMessagesFromCheckpoint({
      messages: [
        { role: 'system', content: '系统提示' },
        { role: 'user', content: '读取文件并追加一行' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'workspace.read', arguments: '{"path":"r2-ledger-check.txt"' },
          }],
        },
        { role: 'tool', tool_call_id: 'call-1', content: '{"text":"r2-ok-v2"}' },
      ],
    })

    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    const toolCall = messages[2]?.tool_calls?.[0]
    expect(toolCall?.function.name).toBe('workspace.read')
    expect(toolCall?.function.arguments).toBe('{}')
    expect(messages[3]?.tool_call_id).toBe('call-1')
    expect(messages[4]?.content).toContain('从检查点继续')
  })

  it('丢掉只有 tool_calls、没有结果的最后一条 assistant，避免回放悬空调用', () => {
    const messages = resumeMessagesFromCheckpoint({
      messages: [
        { role: 'user', content: '写文件' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call-2',
            type: 'function',
            function: { name: 'workspace.write', arguments: '{"path":"a.txt","text":"x"}' },
          }],
        },
      ],
    })

    expect(messages.map((message) => message.role)).toEqual(['user', 'user'])
    expect(messages.some((message) => message.tool_calls?.length)).toBe(false)
  })

  it('空检查点只返回一条继续指令，由调用方判断跳过', () => {
    const messages = resumeMessagesFromCheckpoint({ messages: [] })
    expect(messages).toHaveLength(1)
    expect(messages[0]?.role).toBe('user')
  })

  it('messages 不是数组时只返回继续指令', () => {
    for (const state of [{ messages: 'x' }, {}, { messages: null }, { messages: {} }]) {
      const messages = resumeMessagesFromCheckpoint(state)
      expect(messages).toHaveLength(1)
      expect(messages[0]?.role).toBe('user')
    }
  })

  it('非法 role 的整条消息被跳过', () => {
    const messages = resumeMessagesFromCheckpoint({
      messages: [
        { role: 'function', content: '不该出现' },
        { role: 'admin', content: '不该出现' },
        { role: '', content: '不该出现' },
        { role: 'user', content: '合法提问' },
      ],
    })
    expect(messages.map((m) => m.role)).toEqual(['user', 'user'])
    expect(messages[0]?.content).toBe('合法提问')
  })

  it('tool_calls 缺 id 或缺 function.name 的条目被跳过', () => {
    const messages = resumeMessagesFromCheckpoint({
      messages: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { function: { name: 'workspace.read', arguments: '{}' } },
            { id: 'call-x', function: { arguments: '{}' } },
            { id: 'call-ok', function: { name: 'workspace.write', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call-ok', content: 'ok' },
      ],
    })
    const assistant = messages.find((m) => m.role === 'assistant')
    expect(assistant?.tool_calls?.length).toBe(1)
    expect(assistant?.tool_calls?.[0]?.id).toBe('call-ok')
  })

  it('合法 JSON 参数被规范化为紧凑序列化，非法参数降级空对象', () => {
    const messages = resumeMessagesFromCheckpoint({
      messages: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call-1', function: { name: 'kb.search', arguments: '{ "q": "折旧", "n": 3 }' } },
            { id: 'call-2', function: { name: 'kb.search', arguments: '{ broken' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call-1', content: 'r1' },
        { role: 'tool', tool_call_id: 'call-2', content: 'r2' },
      ],
    })
    const calls = messages.find((m) => m.role === 'assistant')?.tool_calls ?? []
    expect(calls[0]?.function.arguments).toBe('{"q":"折旧","n":3}')
    expect(calls[1]?.function.arguments).toBe('{}')
  })

  it('tool_call_id 与 content 原样投影', () => {
    const messages = resumeMessagesFromCheckpoint({
      messages: [{ role: 'tool', tool_call_id: 'call-1', content: '读到 3 行' }],
    })
    const tool = messages.find((m) => m.role === 'tool')
    expect(tool?.tool_call_id).toBe('call-1')
    expect(tool?.content).toBe('读到 3 行')
  })
})
