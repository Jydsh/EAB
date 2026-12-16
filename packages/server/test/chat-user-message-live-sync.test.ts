import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { publishChatEvent, subscribeChatEvents } from '../src/chat/chat-events.js'

const routeSource = readFileSync(new URL('../src/routes/chat.ts', import.meta.url), 'utf8')
const clientSource = readFileSync(new URL('../public/chat.js', import.meta.url), 'utf8')

describe('用户消息双端实时同步', () => {
  it('网页落库用户消息后广播完整 message 事件', () => {
    const start = routeSource.indexOf('const requestedUserMessageId')
    expect(start).toBeGreaterThan(-1)
    const block = routeSource.slice(start, start + 2200)
    expect(block).toContain('clientMessageId')
    expect(block).toContain('publishChatEvent({')
    expect(block).toContain("role: 'user'")
    expect(block).toContain('id: userMessageId')
  })

  it('发送端乐观气泡先挂服务端可复用的消息 id', () => {
    expect(clientSource).toContain('clientMessageId: newClientMessageId()')
    expect(clientSource).toContain('messageId: item.clientMessageId')
  })

  it('重连后按最新历史补拉断线期间缺失的消息', () => {
    const start = clientSource.indexOf('async function catchUpCurrentSessionAfterReconnect()')
    expect(start).toBeGreaterThan(-1)
    const block = clientSource.slice(start, start + 1600)
    expect(block).toContain('messages?limit=100')
    expect(block).toContain('state.historyMessageIds.has(id)')
    expect(block).toContain('appendLiveMessage(message, sessionId, { catchUp: true })')
    expect(clientSource).toContain('void catchUpCurrentSessionAfterReconnect()')
  })

  it('事件总线把用户消息原样投递给同一员工的在线页面', () => {
    const seen: unknown[] = []
    const off = subscribeChatEvents((event) => seen.push(event))
    try {
      publishChatEvent({
        type: 'message',
        companyId: 'c-live-sync',
        userId: 'u-live-sync',
        sessionId: 's-live-sync',
        message: {
          id: 'msg_live_sync_test',
          role: 'user',
          text: '实时同步验收',
          createdAt: '2026-11-28T13:12:00.000Z',
        },
      })
    } finally {
      off()
    }
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      type: 'message',
      sessionId: 's-live-sync',
      message: { id: 'msg_live_sync_test', role: 'user', text: '实时同步验收' },
    })
  })
})
