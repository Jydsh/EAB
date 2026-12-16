import { describe, expect, it } from 'vitest'
import { buildSessionJson, buildSessionMarkdown, type ExportMessageRow, type ExportSessionRow } from '../src/chat/chat-export.js'

/**
 * 导出件会被转发、存档，正文里的 `<tool_call>` 比界面上露出来更糟。
 * 这里只验「导出这一层有没有清」，规则本身由 @eab/domain 的单测保证。
 */
const session: ExportSessionRow = {
  id: 'chat_export_1',
  title: '导出泄漏回归',
  created_at: 1765488000000,
  last_message_at: 1765488060000,
}

const LEAK = '全部子 Agent 已完成，最终汇总已生成。\n\n<tool_call>\n<function=browser>\n\n</tool_call>'

function rows(): ExportMessageRow[] {
  return [
    { id: 'm1', role: 'user', text: '你好', created_at: 1765488000000 },
    { id: 'm2', role: 'assistant', text: LEAK, created_at: 1765488060000 },
    {
      id: 'm3',
      role: 'assistant',
      text: '示例：\n```\n<tool_call>\n<function=browser>\n</tool_call>\n```\n以上是协议原文。',
      created_at: 1765488120000,
    },
  ]
}

describe('会话导出：工具调用泄漏清洗', () => {
  it('Markdown 里不留泄漏协议，保留前面的可读结论', () => {
    const md = buildSessionMarkdown(session, rows())
    expect(md).toContain('全部子 Agent 已完成，最终汇总已生成。')
    // 只剩围栏示例里那一处；泄漏消息那段被清掉了
    expect(md.split('<tool_call>').length - 1).toBe(1)
  })

  it('JSON 里同样清掉，用户原话不动', () => {
    const json = buildSessionJson(session, rows())
    const [user, assistant] = json.messages
    expect(user.text).toBe('你好')
    expect(assistant.text).toBe('全部子 Agent 已完成，最终汇总已生成。')
  })

  it('围栏代码块里的协议示例原样保留', () => {
    const json = buildSessionJson(session, rows())
    const fenced = json.messages[2].text
    expect(fenced).toContain('```')
    expect(fenced).toContain('<tool_call>')
    expect(fenced).toContain('以上是协议原文。')
  })

  it('整条消息都是泄漏时导出为空，不留协议残渣', () => {
    const json = buildSessionJson(session, [
      { id: 'm9', role: 'assistant', text: '<tool_call>\n<function=browser>\n</tool_call>', created_at: 1765488180000 },
    ])
    expect(json.messages[0].text).toBe('')
  })
})