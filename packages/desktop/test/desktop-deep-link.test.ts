/**
 * 桌面 eab:// 深链解析：区分会话定位与连接器 OAuth 回跳，校验字段截断与非法链接兜底。
 */
import { describe, expect, it } from 'vitest'
// @ts-ignore -- 桌面端运行时是纯 .mjs，没有单独的类型声明
import { parseDesktopDeepLink } from '../desktop-deep-link.mjs'

describe('桌面深链解析', () => {
  it('解析旧版会话定位链接', () => {
    const target = parseDesktopDeepLink('eab://session?sessionId=s1&messageId=m1')
    expect(target?.kind).toBe('session')
    expect(target?.sessionId).toBe('s1')
    expect(target?.messageId).toBe('m1')
    expect(target?.oauth).toBeNull()
  })

  it('解析 OAuth connected 回跳且不带凭证', () => {
    const target = parseDesktopDeepLink('eab://oauth/connected?provider=dingtalk')
    expect(target?.kind).toBe('oauth')
    expect(target?.oauth?.status).toBe('connected')
    expect(target?.oauth?.provider).toBe('dingtalk')
    expect(target?.oauth?.code).toBe('')
    expect(target?.oauth?.state).toBe('')
  })

  it('解析 OAuth error 回跳并保留失败原因', () => {
    const target = parseDesktopDeepLink('eab://oauth/error?provider=feishu&msg=授权已取消')
    expect(target?.kind).toBe('oauth')
    expect(target?.oauth?.status).toBe('error')
    expect(target?.oauth?.provider).toBe('feishu')
    expect(target?.oauth?.msg).toBe('授权已取消')
  })

  it('解析 OAuth callback 回跳并保留 code/state', () => {
    const target = parseDesktopDeepLink('eab://oauth/callback?code=auth_code&state=abc123')
    expect(target?.kind).toBe('oauth')
    expect(target?.oauth?.status).toBe('callback')
    expect(target?.oauth?.code).toBe('auth_code')
    expect(target?.oauth?.state).toBe('abc123')
  })

  it('拒绝非 eab 协议与非法链接', () => {
    expect(parseDesktopDeepLink('https://example.com/callback?code=x')).toBeNull()
    expect(parseDesktopDeepLink('')).toBeNull()
  })

  it('oauth 段缺省状态按 callback 处理且不臆造凭证', () => {
    const target = parseDesktopDeepLink('eab://oauth/')
    expect(target?.kind).toBe('oauth')
    expect(target?.oauth?.status).toBe('callback')
    expect(target?.oauth?.code).toBe('')
    expect(target?.oauth?.state).toBe('')
  })
})
