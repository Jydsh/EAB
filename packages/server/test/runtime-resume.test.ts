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
})
