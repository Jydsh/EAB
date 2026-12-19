import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import type { FastifyRequest } from 'fastify'
import type { ServerDeps } from '../src/deps.js'
import { publicBaseUrl, reportedClientBase } from '../src/routes/auth.js'

/**
 * 登录回调基址推导：
 * - publicBaseUrl：EAB_PUBLIC_URL 优先，非法/缺省再按请求 Host 推导，并在反代吃掉端口时补回。
 * - reportedClientBase：只接受与自身同主机、同协议（或 http→https 升级）的上报 origin，防开放重定向。
 */
const deps = { config: { port: 8443 } } as unknown as ServerDeps

function makeReq(headers: Record<string, string>, protocol = 'http'): FastifyRequest {
  return { headers, protocol } as unknown as FastifyRequest
}

describe('publicBaseUrl 回调基址推导', () => {
  const saved = process.env.EAB_PUBLIC_URL

  beforeEach(() => {
    delete process.env.EAB_PUBLIC_URL
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.EAB_PUBLIC_URL
    else process.env.EAB_PUBLIC_URL = saved
  })

  it('配置了合法 EAB_PUBLIC_URL 时优先使用配置 origin，忽略请求 Host', () => {
    process.env.EAB_PUBLIC_URL = 'https://chat.example.com'
    const req = makeReq({ host: '127.0.0.1:8443' })
    expect(publicBaseUrl(req, deps)).toBe('https://chat.example.com')
  })

  it('配置非法时回落到请求 Host 推导', () => {
    process.env.EAB_PUBLIC_URL = 'not a url'
    const req = makeReq({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'chat.example.com' })
    expect(publicBaseUrl(req, deps)).toBe('https://chat.example.com')
  })

  it('无配置时按 x-forwarded-proto 与 x-forwarded-host 拼接', () => {
    const req = makeReq({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'chat.example.com' })
    expect(publicBaseUrl(req, deps)).toBe('https://chat.example.com')
  })

  it('Host 被反代吃掉端口时，从 x-forwarded-port 补回非默认端口', () => {
    const req = makeReq({ 'x-forwarded-host': 'chat.example.com', 'x-forwarded-port': '8443' })
    expect(publicBaseUrl(req, deps)).toBe('http://chat.example.com:8443')
  })

  it('无 x-forwarded-port 时从原始 Host 补回端口', () => {
    const req = makeReq({ host: 'chat.example.com:9000' })
    expect(publicBaseUrl(req, deps)).toBe('http://chat.example.com:9000')
  })

  it('补回的端口是 80/443 时不追加端口', () => {
    const req = makeReq({ 'x-forwarded-host': 'chat.example.com', 'x-forwarded-port': '443' })
    expect(publicBaseUrl(req, deps)).toBe('http://chat.example.com')
  })

  it('缺少任何 Host 头时兜底 127.0.0.1 与配置端口', () => {
    const req = makeReq({})
    expect(publicBaseUrl(req, deps)).toBe('http://127.0.0.1:8443')
  })
})

describe('reportedClientBase 上报 origin 校验', () => {
  const saved = process.env.EAB_PUBLIC_URL

  beforeEach(() => {
    delete process.env.EAB_PUBLIC_URL
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.EAB_PUBLIC_URL
    else process.env.EAB_PUBLIC_URL = saved
  })

  /** 自身基线：http://localhost:8443 */
  const ownReq = () => makeReq({ host: 'localhost:8443' })

  it('同主机同协议的根 origin 通过，返回 target.origin', () => {
    expect(reportedClientBase(ownReq(), deps, 'http://localhost:8443/')).toBe('http://localhost:8443')
  })

  it('空或空白值返回 undefined', () => {
    expect(reportedClientBase(ownReq(), deps, '')).toBeUndefined()
    expect(reportedClientBase(ownReq(), deps, '   ')).toBeUndefined()
    expect(reportedClientBase(ownReq(), deps, undefined)).toBeUndefined()
  })

  it('非法 URL 返回 undefined', () => {
    expect(reportedClientBase(ownReq(), deps, 'not a url')).toBeUndefined()
  })

  it('非 http(s) 协议返回 undefined', () => {
    expect(reportedClientBase(ownReq(), deps, 'ftp://localhost/')).toBeUndefined()
  })

  it('带凭证（用户名/密码）返回 undefined', () => {
    expect(reportedClientBase(ownReq(), deps, 'http://user:pass@localhost:8443/')).toBeUndefined()
  })

  it('非根路径返回 undefined', () => {
    expect(reportedClientBase(ownReq(), deps, 'http://localhost:8443/admin')).toBeUndefined()
  })

  it('带 query 或 hash 返回 undefined', () => {
    expect(reportedClientBase(ownReq(), deps, 'http://localhost:8443/?x=1')).toBeUndefined()
    expect(reportedClientBase(ownReq(), deps, 'http://localhost:8443/#section')).toBeUndefined()
  })

  it('跨主机返回 undefined', () => {
    expect(reportedClientBase(ownReq(), deps, 'http://other.example:8443/')).toBeUndefined()
  })

  it('自身为 https 时不接受降级到 http 的 origin', () => {
    const secure = makeReq({ host: 'localhost:8443' }, 'https')
    secure.headers['x-forwarded-proto'] = 'https'
    expect(reportedClientBase(secure, deps, 'http://localhost:8443/')).toBeUndefined()
  })

  it('自身为 http 时允许升级到同主机 https', () => {
    expect(reportedClientBase(ownReq(), deps, 'https://localhost:8443/')).toBe('https://localhost:8443')
  })
})
