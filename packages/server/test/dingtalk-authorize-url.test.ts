import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  DINGTALK_AUTH_ENDPOINT,
  DINGTALK_ORG_TYPE,
  dingtalkAuthorizeScope,
  dingtalkAuthorizeUrl,
} from '../src/routes/auth.js'

/**
 * 钉钉授权地址口径（§266）：
 * 网页扫码、管理台跳转、手机 App 深链共用一份参数。配了企业 corpId 就一并要组织
 * （`openid corpid` + corpId + org_type），没配就只取用户身份（`openid`）。
 * 之前手机端只发 `openid`，导致同一家公司在两端授权页不一样、组织信息也拿不到。
 */
const CALLBACK = 'https://chat.example.com:8443/api/auth/dingtalk/callback'

function params(url: string): URLSearchParams {
  return new URL(url).searchParams
}

describe('dingtalkAuthorizeScope', () => {
  it('配了 corpId 时一并要组织', () => {
    expect(dingtalkAuthorizeScope('ding-corp-1')).toBe('openid corpid')
  })

  it('corpId 为空、空白、undefined 时只要用户身份', () => {
    expect(dingtalkAuthorizeScope('')).toBe('openid')
    expect(dingtalkAuthorizeScope('   ')).toBe('openid')
    expect(dingtalkAuthorizeScope(null)).toBe('openid')
    expect(dingtalkAuthorizeScope(undefined)).toBe('openid')
  })
})

describe('dingtalkAuthorizeUrl 有 corpId', () => {
  const url = dingtalkAuthorizeUrl({ appId: 'ding-app-1', corpId: 'ding-corp-1', callback: CALLBACK, state: 'dts_abc' })

  it('指向钉钉授权页，基础参数齐全', () => {
    expect(url.startsWith(DINGTALK_AUTH_ENDPOINT)).toBe(true)
    const q = params(url)
    expect(q.get('response_type')).toBe('code')
    expect(q.get('client_id')).toBe('ding-app-1')
    expect(q.get('prompt')).toBe('consent')
    expect(q.get('state')).toBe('dts_abc')
    expect(q.get('redirect_uri')).toBe(CALLBACK)
  })

  it('scope 是 openid corpid，且按 %20 编码（不用 +）', () => {
    expect(params(url).get('scope')).toBe('openid corpid')
    expect(url).toContain('scope=openid%20corpid')
    expect(url).not.toContain('scope=openid+corpid')
  })

  it('同时带 corpId 与 org_type，把授权锁到这家企业', () => {
    const q = params(url)
    expect(q.get('corpId')).toBe('ding-corp-1')
    expect(q.get('org_type')).toBe(DINGTALK_ORG_TYPE)
  })
})

describe('dingtalkAuthorizeUrl 没有 corpId', () => {
  const url = dingtalkAuthorizeUrl({ appId: 'ding-app-1', corpId: '', callback: CALLBACK, state: 'dts_abc' })

  it('只要 openid，不带组织参数', () => {
    const q = params(url)
    expect(q.get('scope')).toBe('openid')
    expect(q.get('corpId')).toBeNull()
    expect(q.get('org_type')).toBeNull()
  })

  it('钉钉要求必填的参数一个不少', () => {
    const q = params(url)
    for (const key of ['redirect_uri', 'response_type', 'client_id', 'scope', 'prompt']) {
      expect(q.get(key)).toBeTruthy()
    }
  })
})

describe('dingtalkAuthorizeUrl 与两端一致性', () => {
  it('同一个 app / corpId 生成的地址完全一样（网页与手机端同口径）', () => {
    const a = dingtalkAuthorizeUrl({ appId: 'x', corpId: 'c', callback: CALLBACK, state: 's1' })
    const b = dingtalkAuthorizeUrl({ appId: 'x', corpId: 'c', callback: CALLBACK, state: 's1' })
    expect(a).toBe(b)
  })

  it('手机端带端口的上报 origin 也能成为合法回调', () => {
    const mobile = 'http://192.168.1.4:8443/api/auth/dingtalk/callback'
    const url = dingtalkAuthorizeUrl({ appId: 'x', corpId: 'c', callback: mobile, state: 's2' })
    expect(params(url).get('redirect_uri')).toBe(mobile)
  })
})

/**
 * 内嵌扫码页（`/auth/dingtalk-embed`）是另一条渲染路径：参数在页面里的 JS 里拼。
 * 它必须读服务端下发的 config，而不是自己再写一遍 `corpId ? 'openid corpid' : 'openid'`，
 * 否则哪天口径改了，手机端与网页端又分叉。
 */
describe('内嵌扫码页与授权地址同源同口径', () => {
  const src = readFileSync(new URL('../src/routes/auth.ts', import.meta.url), 'utf8')

  it('扫码页的 scope / org_type 来自 config', () => {
    expect(src).toContain('scope:config.scope')
    expect(src).toContain('params.org_type=config.orgType')
    expect(src).toContain("scope: dingtalkAuthorizeScope(payload.corpId)")
  })

  it('不再有第二处硬编码的 openid corpid 判断', () => {
    expect(src).not.toContain("config.corpId?'openid corpid':'openid'")
  })
})