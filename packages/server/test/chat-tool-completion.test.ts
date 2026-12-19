import { describe, expect, it } from 'vitest'
import { describeCompletedToolCall } from '../src/routes/chat.js'

describe('工具完成后空正文的事实化回退', () => {
  it('把 office.replace 的结构化结果压成可读完成句', () => {
    const text = describeCompletedToolCall({
      name: '局部替换 Office 文档文本',
      toolId: 'office.replace',
      summary: JSON.stringify({
        elementId: 'p2',
        previousText: '第二段开头：真实 docx 对话第二轮验证，第一段和第三段不变。',
        nextText: '第二段开头：第三轮真实验收，第一段和第三段不变。',
        replacements: 1,
        wrote: true,
        saved: true,
      }),
    })
    expect(text).toContain('p2')
    expect(text).toContain('第三轮真实验收')
    expect(text).toContain('文件已保存')
    expect(text).not.toContain('请再发一次')
  })

  it('普通文本结果直接转成完成句', () => {
    expect(describeCompletedToolCall({
      name: '读取修订',
      summary: '共 2 条修订，1 条插入、1 条删除',
    })).toBe('已完成：共 2 条修订，1 条插入、1 条删除')
  })

  it('无法识别的结构化结果不编造完成结论', () => {
    expect(describeCompletedToolCall({
      name: '搜索工具',
      toolId: 'tool.search',
      summary: JSON.stringify({ items: [{ name: 'x' }] }),
    })).toBeNull()
  })

  it('summary 为空或纯空白时返回 null', () => {
    expect(describeCompletedToolCall({ name: 'x', summary: '' })).toBeNull()
    expect(describeCompletedToolCall({ name: 'x', summary: '   ' })).toBeNull()
  })

  it('office.replace 多替换处补「共替换 N 处」，未保存不带已保存', () => {
    const text = describeCompletedToolCall({
      name: '局部替换',
      toolId: 'office.replace',
      summary: JSON.stringify({ elementId: 'p1', previousText: '旧', nextText: '新', replacements: 3, saved: false }),
    })
    expect(text).toContain('共替换 3 处')
    expect(text).not.toContain('文件已保存')
  })

  it('office.replace 缺元素名时兜底「目标元素」', () => {
    const text = describeCompletedToolCall({
      name: '局部替换',
      toolId: 'office.replace',
      summary: JSON.stringify({ previousText: '旧', nextText: '新' }),
    })
    expect(text).toContain('目标元素')
  })

  it('wrote 为真的文件写入压成完成句并带目标路径', () => {
    const text = describeCompletedToolCall({
      name: '写入文档',
      toolId: 'workspace.write',
      summary: JSON.stringify({ wrote: true, relPath: 'a.md' }),
    })
    expect(text).toBe('已完成「写入文档」：a.md，文件已写入并保存。')
  })

  it('office.find 按匹配处计数并回首个位置', () => {
    const hit = describeCompletedToolCall({
      name: '查找文本',
      toolId: 'office.find',
      summary: JSON.stringify({ matches: [{ elementId: 'p2' }, { elementId: 'p5' }] }),
    })
    expect(hit).toBe('已找到 2 处，首个位置为 p2。')

    const empty = describeCompletedToolCall({
      name: '查找文本',
      toolId: 'office.find',
      summary: JSON.stringify({ matches: [] }),
    })
    expect(empty).toBe('已找到 0 处。')
  })

  it('形似 JSON 但解析失败时不编造结论', () => {
    expect(describeCompletedToolCall({
      name: 'x',
      toolId: 'office.replace',
      summary: '{ broken',
    })).toBeNull()
  })
})
