import { describe, expect, it } from 'vitest'
import { renderUiSnapshotText } from '../src/desktop/desktop-observe.js'

describe('renderUiSnapshotText', () => {
  it('把可交互控件压成 ref + 类型 + 名称 + 中心坐标', () => {
    const rendered = renderUiSnapshotText({
      title: '记事本',
      count: 2,
      truncated: false,
      elements: [
        {
          ref: 'e3',
          type: 'Button',
          name: '确定',
          focusable: true,
          patterns: 'Invoke',
          bounds: { x: 400, y: 380, width: 24, height: 16 },
        },
        {
          ref: 'e7',
          type: 'Edit',
          name: '地址',
          value: '192.168.1.4',
          focusable: true,
          patterns: 'Value',
          bounds: { x: 100, y: 60, width: 200, height: 20 },
        },
      ],
    })
    expect(rendered.interactive).toBe(2)
    expect(rendered.text).toContain('界面：记事本')
    expect(rendered.text).toContain('e3 [Button] “确定” @ (412,388)')
    expect(rendered.text).toContain('e7 [Edit] “地址” = 192.168.1.4 @ (200,70)')
    expect(rendered.text).toContain('axInvoke')
  })

  it('非交互文本单独成段，不给坐标干扰点击', () => {
    const rendered = renderUiSnapshotText({
      title: '对话框',
      elements: [
        { ref: 'e1', type: 'Text', name: '请输入密码' },
        { ref: 'e2', type: 'Button', name: '取消', focusable: true, bounds: { x: 10, y: 10, width: 20, height: 10 } },
      ],
    })
    expect(rendered.labels).toBe(1)
    expect(rendered.text).toContain('界面上的文字/内容：')
    expect(rendered.text).toContain('e1 [Text] “请输入密码”')
    expect(rendered.text).not.toContain('e1 [Text] “请输入密码” @')
  })

  it('没有可读控件时给出下一步建议而不是空串', () => {
    const rendered = renderUiSnapshotText({ title: '', elements: [] })
    expect(rendered.text).toContain('界面：当前前台窗口')
    expect(rendered.text).toContain('没有暴露可读的控件')
  })

  it('超出上限时截断并说明', () => {
    const elements = Array.from({ length: 200 }, (_, index) => ({
      ref: `e${index + 1}`,
      type: 'Button',
      name: `按钮${index + 1}`,
      focusable: true,
      bounds: { x: index, y: index, width: 10, height: 10 },
    }))
    const rendered = renderUiSnapshotText({ title: '很多按钮', count: 200, truncated: true, elements }, 30)
    expect(rendered.text).toContain('已截断')
    expect(rendered.text.split('\n').filter((line) => line.startsWith('- e')).length).toBe(30)
  })
})
