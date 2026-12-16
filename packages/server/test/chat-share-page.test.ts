import { describe, expect, it } from 'vitest'
import { shareDeadPageHtml, sharePageHtml } from '../src/chat/chat-share-page.js'
import { clampShareDays, SHARE_MAX_DAYS, SHARE_DEFAULT_DAYS } from '../src/chat/chat-share.js'

/**
 * 分享落地页是给无账号访客读的只读 HTML：只摆 user/assistant 正文，所有文本走转义；
 * 空对话与失效链接各自有兜底文案。这里只验纯函数输出，不接路由与数据库。
 */
describe('分享落地页 sharePageHtml', () => {
  it('标题为空回落「未命名对话」', () => {
    const html = sharePageHtml({ title: '', createdAt: 1000, expiresAt: null, messages: [] })
    expect(html).toContain('未命名对话')
  })

  it('只保留 user/assistant 且非空的消息，system/tool 与纯空白被过滤', () => {
    const html = sharePageHtml({
      title: '边界会话',
      createdAt: 1000,
      expiresAt: null,
      messages: [
        { role: 'system', text: '系统提示不应出现', created_at: 1 },
        { role: 'tool', text: '工具结果不应出现', created_at: 2 },
        { role: 'user', text: '   ', created_at: 3 },
        { role: 'assistant', text: '', created_at: 4 },
        { role: 'user', text: '用户问题', created_at: 5 },
        { role: 'assistant', text: '助手回答', created_at: 6 },
      ],
    })
    expect(html).toContain('用户问题')
    expect(html).toContain('助手回答')
    expect(html).not.toContain('系统提示不应出现')
    expect(html).not.toContain('工具结果不应出现')
  })

  it('user 标「提问」、assistant 标「EAB」', () => {
    const html = sharePageHtml({
      title: '标签',
      createdAt: 1000,
      expiresAt: null,
      messages: [
        { role: 'user', text: '问', created_at: 1 },
        { role: 'assistant', text: '答', created_at: 2 },
      ],
    })
    expect(html).toContain('提问')
    expect(html).toContain('EAB')
  })

  it('正文与标题里的 HTML/引号一律转义，不保留可执行标签', () => {
    const malicious = '<img src=x alt="x" name=\'z\' onerror=alert(1)>'
    const html = sharePageHtml({
      title: malicious,
      createdAt: 1000,
      expiresAt: null,
      messages: [{ role: 'user', text: malicious, created_at: 1 }],
    })
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img')
    expect(html).toContain('&quot;')
    expect(html).toContain('&#39;')
  })

  it('没有正文时显示空态提示', () => {
    const html = sharePageHtml({ title: '空', createdAt: 1000, expiresAt: null, messages: [] })
    expect(html).toContain('这条对话还没有正文')
  })

  it('有过期时间脚注写有效期限；无过期时间不写失效脚注', () => {
    const withExpiry = sharePageHtml({ title: 't', createdAt: 1000, expiresAt: 2_000_000_000_000, messages: [] })
    expect(withExpiry).toContain('前有效')
    const noExpiry = sharePageHtml({ title: 't', createdAt: 1000, expiresAt: null, messages: [] })
    expect(noExpiry).not.toContain('前有效')
  })

  it('非法时间戳回落空字符串，不抛错', () => {
    const html = sharePageHtml({ title: '', createdAt: 'not-a-date', expiresAt: null, messages: [] })
    expect(typeof html).toBe('string')
    expect(html).toContain('未命名对话')
  })
})

describe('失效页 shareDeadPageHtml', () => {
  it('expired 说到期，missing 说已失效，两者都提示最长天数', () => {
    const expired = shareDeadPageHtml('expired')
    expect(expired).toContain('已经到期')
    expect(expired).toContain(`${SHARE_MAX_DAYS} 天`)

    const missing = shareDeadPageHtml('missing')
    expect(missing).toContain('已失效')
    expect(missing).toContain(`${SHARE_MAX_DAYS} 天`)
  })
})

describe('clampShareDays 天数裁剪', () => {
  it('非数、零或负数回落到默认天数', () => {
    expect(clampShareDays(undefined)).toBe(SHARE_DEFAULT_DAYS)
    expect(clampShareDays('abc')).toBe(SHARE_DEFAULT_DAYS)
    expect(clampShareDays(0)).toBe(SHARE_DEFAULT_DAYS)
    expect(clampShareDays(-3)).toBe(SHARE_DEFAULT_DAYS)
  })

  it('超出上限截到最大值，区间内四舍五入取整', () => {
    expect(clampShareDays(99)).toBe(SHARE_MAX_DAYS)
    expect(clampShareDays(3.4)).toBe(3)
    expect(clampShareDays(3.6)).toBe(4)
    expect(clampShareDays(1)).toBe(1)
  })
})
