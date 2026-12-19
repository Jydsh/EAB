import { describe, expect, it } from 'vitest'
import { modelSupportsVision } from '../src/chat/chat-model-vision.js'

/**
 * 模型多模态能力判断：纯标签 / 能力数组匹配，不碰 DB 与全局状态。
 * 标签经「别名映射 + 小写 + 连字符/空白归一为下划线」后命中视觉标签集。
 */

describe('modelSupportsVision', () => {
  it('tags 显式声明视觉能力时命中', () => {
    expect(modelSupportsVision(['vision'])).toBe(true)
    expect(modelSupportsVision(['multimodal'])).toBe(true)
  })

  it('capabilities 声明视觉能力时命中，tags 为空也能识别', () => {
    expect(modelSupportsVision([], ['multimodal'])).toBe(true)
    expect(modelSupportsVision([], ['vision'])).toBe(true)
  })

  it('别名标签经归一化命中：image/visual 归到 vision', () => {
    expect(modelSupportsVision(['image'])).toBe(true)
    expect(modelSupportsVision(['visual'])).toBe(true)
    expect(modelSupportsVision(['images'])).toBe(true)
  })

  it('连字符/空白标签归一为下划线后命中', () => {
    expect(modelSupportsVision(['multi-modal'])).toBe(true)
    expect(modelSupportsVision(['  multi  modal '])).toBe(true)
    expect(modelSupportsVision(['multi_modal'])).toBe(true)
  })

  it('中文视觉标签命中', () => {
    expect(modelSupportsVision(['图片'])).toBe(true)
    expect(modelSupportsVision(['视觉'])).toBe(true)
    expect(modelSupportsVision(['多模态'])).toBe(true)
  })

  it('大小写与前后空白不影响命中', () => {
    expect(modelSupportsVision(['  Vision '])).toBe(true)
    expect(modelSupportsVision(['IMAGE'])).toBe(true)
  })

  it('非视觉标签不命中', () => {
    expect(modelSupportsVision(['code', 'chat'])).toBe(false)
    expect(modelSupportsVision(['tool', 'embedding'])).toBe(false)
  })

  it('空数组或缺省能力时不命中且不抛错', () => {
    expect(modelSupportsVision([])).toBe(false)
    expect(modelSupportsVision([], [])).toBe(false)
  })

  it('非视觉 tags 与视觉 capabilities 混用时命中', () => {
    expect(modelSupportsVision(['code'], ['vision'])).toBe(true)
  })
})
