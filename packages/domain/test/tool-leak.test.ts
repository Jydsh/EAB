import { describe, expect, it } from 'vitest'
import { hasToolLeak, sanitizeToolLeak } from '../src/tool-leak.js'

describe('sanitizeToolLeak', () => {
  it('整块协议连内容一起丢掉，前后正文保住', () => {
    const raw = '我先核实一下。\n<tool_call>\n<function=browser>\n\n</tool_call>\n两个都在，可以交卷。'
    const out = sanitizeToolLeak(raw)
    expect(out).toBe('我先核实一下。\n\n两个都在，可以交卷。')
    expect(out).not.toMatch(/tool_call|function=/)
  })

  it('只有开标签时从开标签起到结尾都不算正文', () => {
    expect(sanitizeToolLeak('先说一句\n<tool_call>\n<function=browser>')).toBe('先说一句')
  })

  it('裸标签只去标志，留下中间的文字', () => {
    expect(sanitizeToolLeak('结果是 <function=browser>浏览器拿到了')).toBe('结果是 浏览器拿到了')
  })

  it('流式半截标签先扣住', () => {
    expect(sanitizeToolLeak('正在核实<tool_c')).toBe('正在核实')
    expect(sanitizeToolLeak('正在核实<fun')).toBe('正在核实')
  })

  it('普通小于号与 Markdown 不受影响', () => {
    expect(sanitizeToolLeak('a < b 且 c > d')).toBe('a < b 且 c > d')
    expect(sanitizeToolLeak('## 标题\n\n- 一\n- 二')).toBe('## 标题\n\n- 一\n- 二')
  })

  it('围栏代码块里的示例原样保留', () => {
    const raw = ['说明：', '```ts', 'const x = "<tool_call>"', 'await call("<function=browser>")', '```', '以上就是例子。'].join('\n')
    const out = sanitizeToolLeak(raw)
    expect(out).toContain('<tool_call>')
    expect(out).toContain('<function=browser>')
    expect(out).toContain('以上就是例子。')
  })

  it('围栏外的泄漏照删，围栏内的不动', () => {
    const raw = ['<tool_call><function=search></tool_call>', '```', '<tool_call> 示例 </tool_call>', '```'].join('\n')
    const out = sanitizeToolLeak(raw)
    expect(out.startsWith('```')).toBe(true)
    expect(out).toContain('<tool_call> 示例 </tool_call>')
  })

  it('空输入不炸', () => {
    expect(sanitizeToolLeak('')).toBe('')
    expect(sanitizeToolLeak(null)).toBe('')
    expect(sanitizeToolLeak(undefined)).toBe('')
  })

  it('hasToolLeak 只认围栏外的协议', () => {
    expect(hasToolLeak('普通回答')).toBe(false)
    expect(hasToolLeak('<tool_call>x</tool_call>')).toBe(true)
    expect(hasToolLeak('```\n<tool_call>x</tool_call>\n```')).toBe(false)
  })
})