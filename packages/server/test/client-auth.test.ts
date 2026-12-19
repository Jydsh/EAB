import { describe, expect, it } from 'vitest'
import type { FastifyRequest } from 'fastify'
import { clientKindOf, wantsSessionToken, type ClientKind } from '../src/auth/client-auth.js'

/**
 * 客户端识别：只看 `x-eab-client` 请求头，不参与身份校验。
 * 网页继续只走 HttpOnly Cookie；只有显式声明桌面/手机的请求才把会话 token 回给客户端。
 */
function req(kind?: string | string[]): FastifyRequest {
  const headers: Record<string, unknown> = {}
  if (kind !== undefined) headers['x-eab-client'] = kind
  return { headers } as unknown as FastifyRequest
}

describe('client-auth 客户端识别', () => {
  it('缺省或非法头归为 web，不回会话 token', () => {
    expect(clientKindOf(req())).toBe<ClientKind>('web')
    expect(clientKindOf(req(''))).toBe('web')
    expect(clientKindOf(req('   '))).toBe('web')
    expect(clientKindOf(req('api'))).toBe('web')
    expect(wantsSessionToken(req())).toBe(false)
    expect(wantsSessionToken(req('api'))).toBe(false)
  })

  it('desktop 与 mobile 显式识别，并要求回会话 token', () => {
    expect(clientKindOf(req('desktop'))).toBe('desktop')
    expect(clientKindOf(req('mobile'))).toBe('mobile')
    expect(wantsSessionToken(req('desktop'))).toBe(true)
    expect(wantsSessionToken(req('mobile'))).toBe(true)
  })

  it('大小写与空白归一，数组取首元素', () => {
    expect(clientKindOf(req('Desktop'))).toBe('desktop')
    expect(clientKindOf(req('MOBILE'))).toBe('mobile')
    expect(clientKindOf(req(['Desktop', 'mobile']))).toBe('desktop')
    expect(wantsSessionToken(req(['mobile']))).toBe(true)
  })
})
