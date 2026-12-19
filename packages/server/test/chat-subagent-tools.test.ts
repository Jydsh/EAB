import { describe, expect, it } from 'vitest'
import { toolSearchLoadedNames } from '../src/chat/chat-subagent-tools.js'

describe('toolSearchLoadedNames', () => {
  it('从 tools 数组提取合法工具名并去首尾空白', () => {
    expect(toolSearchLoadedNames({ tools: [{ functionName: 'workspace.read' }, { functionName: '  kb.search  ' }] })).toEqual([
      'workspace.read',
      'kb.search',
    ])
  })

  it('payload 非对象时返回空数组', () => {
    expect(toolSearchLoadedNames(null)).toEqual([])
    expect(toolSearchLoadedNames(undefined)).toEqual([])
    expect(toolSearchLoadedNames('x')).toEqual([])
    expect(toolSearchLoadedNames(42)).toEqual([])
  })

  it('tools 不是数组时返回空数组', () => {
    expect(toolSearchLoadedNames({ tools: {} })).toEqual([])
    expect(toolSearchLoadedNames({})).toEqual([])
  })

  it('跳过非对象条目与空串、纯空白 functionName', () => {
    expect(toolSearchLoadedNames({
      tools: [null, 123, 'x', { functionName: '' }, { functionName: '   ' }, { functionName: 'workspace.write' }],
    })).toEqual(['workspace.write'])
  })

  it('functionName 非字符串时跳过', () => {
    expect(toolSearchLoadedNames({ tools: [{ functionName: 123 }, { functionName: null }, {}] })).toEqual([])
  })
})
