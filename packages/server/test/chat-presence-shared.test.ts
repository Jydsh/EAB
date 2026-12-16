import { afterEach, describe, expect, it } from 'vitest'
import { setBackendRuntimeForTest } from '../src/backends/runtime.js'
import { resetCoordinationForTest } from '../src/backends/coordination.js'
import { installSharedCache } from './helpers/shared-cache.js'
import {
  isChatUserOnlineAsync,
  registerChatPresence,
  resetChatPresenceForTest,
} from '../src/chat/chat-events.js'

afterEach(() => {
  setBackendRuntimeForTest(undefined)
  resetCoordinationForTest()
  resetChatPresenceForTest()
})

describe('SSE 在线状态跨实例共享', () => {
  it('本机计数清零后，仍能从共享层读回在线状态', async () => {
    installSharedCache()
    const release = registerChatPresence('c1', 'u1')
    await new Promise((resolve) => setTimeout(resolve, 20))

    resetChatPresenceForTest()
    expect(await isChatUserOnlineAsync('c1', 'u1')).toBe(true)

    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await isChatUserOnlineAsync('c1', 'u1')).toBe(false)
  })
})
