import { describe, expect, it } from 'vitest'
import { sanitizeModelAnswerText } from '../src/routes/chat.js'

/**
 * 服务端这一层原本有一份「只认整段以 <tool_call> 开头」的窄实现，
 * 带前缀的泄漏照样进气泡；现在统一走 @eab/domain 的围栏感知正本。
 */
describe('sanitizeModelAnswerText（服务端出站口径）', () => {
  it('带前缀的泄漏：留结论，去掉协议', () => {
    const out = sanitizeModelAnswerText(
      '全部子 Agent 已完成，最终汇总已生成。\n\n<tool_call>\n<function=browser>\n\n</tool_call>',
    )
    expect(out).toBe('全部子 Agent 已完成，最终汇总已生成。')
  })

  it('围栏代码块里的协议示例要保留', () => {
    const raw = '示例：\n```\n<tool_call>\n<function=browser>\n</tool_call>\n```\n以上是协议原文。'
    expect(sanitizeModelAnswerText(raw)).toBe(raw)
  })

  it('整段都是泄漏时给兜底话术，而不是空串', () => {
    const out = sanitizeModelAnswerText('<tool_call>\n<function=browser>\n</tool_call>')
    expect(out).toContain('模型没有生成可读的最终汇总')
    expect(out).not.toContain('<tool_call>')
  })

  it('没泄漏的正文一个字符都不动', () => {
    const raw = '  结论：a < b 时走分支二。  '
    expect(sanitizeModelAnswerText(raw)).toBe('结论：a < b 时走分支二。')
  })

  it('流式半截标签也不漏字', () => {
    expect(sanitizeModelAnswerText('正在核实的结论 <tool_c')).toBe('正在核实的结论')
  })
})