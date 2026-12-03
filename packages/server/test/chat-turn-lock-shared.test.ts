import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { setBackendRuntimeForTest } from '../src/backends/runtime.js'
import { resetCoordinationForTest } from '../src/backends/coordination.js'
import { installSharedCache } from './helpers/shared-cache.js'
import { acquireTurn, releaseTurn } from '../src/routes/chat.js'

afterEach(() => {
  setBackendRuntimeForTest(undefined)
  resetCoordinationForTest()
})

describe('共享协作层下的会话串行锁', () => {
  it('锁写入共享层，后一轮排队等待前一轮释放', async () => {
    const cache = installSharedCache()
    const sessionId = `shared-queue-${randomUUID()}`
    const loginKey = `lock:chat-turn:${sessionId}`
    const firstToken = await acquireTurn(sessionId)
    expect(await cache.get(loginKey)).toBe(firstToken)

    let secondToken: string | null = null
    const secondPromise = acquireTurn(sessionId).then((token) => {
      secondToken = token
      return token
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(secondToken).toBeNull()

    releaseTurn(sessionId, firstToken)
    const acquiredToken = await secondPromise
    expect(secondToken).toBe(acquiredToken)
    releaseTurn(sessionId, acquiredToken)
  })

  it('旧回合拿旧 token 释放时不会删掉新租约', async () => {
    const cache = installSharedCache()
    const sessionId = `shared-fencing-${randomUUID()}`
    const loginKey = `lock:chat-turn:${sessionId}`
    const firstToken = await acquireTurn(sessionId)
    releaseTurn(sessionId, firstToken)

    const secondToken = await acquireTurn(sessionId)
    releaseTurn(sessionId, firstToken)
    expect(await cache.get(loginKey)).toBe(secondToken)
    releaseTurn(sessionId, secondToken)
  })
})
