import { mkdtempSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { encryptWeComPayload, wecomSignature } from '../src/wecom/wecom-crypt.js'

const dirs: string[] = []
const handles: Db[] = []

const CONSOLE_HEADERS = { 'x-eab-console': '1', 'x-eab-console-token': 'test-console-token' }
const AES_KEY = Buffer.alloc(32, 9).toString('base64').slice(0, 43)
const CORP_ID = 'wwfeedface12345678'
const AGENT_ID = '1000002'

afterEach(() => {
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-wecom-callback-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'c1',
    '测试公司',
    'wecom-callback',
    'active',
    now,
  )
  db.prepare(
    'INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare(
    'INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('u1', 'c1', 'd1', '/c1/d1/', '张三', 'active', now, now)
  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: join(dir, 'test.db'),
    companyId: 'c1',
    devAuth: true,
    consoleToken: 'test-console-token',
    adminUser: 'admin',
    adminPassword: 'test-admin-password',
    logLevel: 'silent',
    onlyOfficeUrl: '',
    onlyOfficeJwtSecret: '',
    onlyOfficeInternalUrl: '',
    dataDir: dir,
    tmpDir: join(dir, 'tmp'),
    agentWorkerIdleMs: 60_000,
    agentMaxWorkers: 10,
    agentMaxWorkersFromEnv: true,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const app = buildApp(deps, 'console')
  return { app, db }
}

/** 先在控制台把企微渠道存好，拿到服务端生成的 Token——真实部署时管理员要把它填回企微后台。 */
async function bindWeCom(app: ReturnType<typeof buildApp>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/console/channels/wecom',
    headers: CONSOLE_HEADERS,
    payload: { corpId: CORP_ID, agentId: AGENT_ID, appSecret: 'ww-app-secret', encodingAesKey: AES_KEY, enabled: true },
  })
  expect(response.statusCode).toBe(200)
  const body = response.json() as { data: { channel: { callbackToken: string; encodingAesKeyConfigured: boolean } } }
  expect(body.data.channel.encodingAesKeyConfigured).toBe(true)
  return body.data.channel.callbackToken
}

function encryptedBody(messageXml: string): { raw: string; encrypt: string } {
  const encrypt = encryptWeComPayload({ encodingAesKey: AES_KEY, message: messageXml, receiveId: CORP_ID })
  const raw = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><Encrypt><![CDATA[${encrypt}]]></Encrypt><AgentID>${AGENT_ID}</AgentID></xml>`
  return { raw, encrypt }
}

describe('企业微信回调：URL 验证', () => {
  it('echostr 解密后原样返回明文', async () => {
    const { app } = makeApp()
    const token = await bindWeCom(app)
    const timestamp = '1735689600'
    const nonce = 'nonce-get'
    const echostr = encryptWeComPayload({ encodingAesKey: AES_KEY, message: 'verify-abc-123', receiveId: CORP_ID })
    const signature = wecomSignature({ token, timestamp, nonce, encrypt: echostr })
    const response = await app.inject({
      method: 'GET',
      url: `/api/channel/webhooks/wecom?msg_signature=${signature}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(echostr)}`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.body).toBe('verify-abc-123')
    await app.close()
  })

  it('签名不对时 403，不把明文吐出去', async () => {
    const { app } = makeApp()
    const token = await bindWeCom(app)
    const echostr = encryptWeComPayload({ encodingAesKey: AES_KEY, message: 'verify-abc-123', receiveId: CORP_ID })
    const response = await app.inject({
      method: 'GET',
      url: `/api/channel/webhooks/wecom?msg_signature=${createHash('sha1').update(`${token}wrong`).digest('hex')}&timestamp=1&nonce=n&echostr=${encodeURIComponent(echostr)}`,
    })
    expect(response.statusCode).toBe(403)
    await app.close()
  })

  it('缺 echostr 时给校验错误，而不是 500', async () => {
    const { app } = makeApp()
    await bindWeCom(app)
    const response = await app.inject({ method: 'GET', url: '/api/channel/webhooks/wecom?msg_signature=x&timestamp=1&nonce=n' })
    expect(response.statusCode).toBe(400)
    await app.close()
  })
})

describe('企业微信回调：消息推送', () => {
  it('加密文本事件解密、去重后返回空串 ack', async () => {
    const { app, db } = makeApp()
    const token = await bindWeCom(app)
    const timestamp = '1735689601'
    const nonce = 'nonce-post'
    const messageXml = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName>
<FromUserName><![CDATA[zhangsan]]></FromUserName>
<CreateTime>1735689601</CreateTime>
<MsgType><![CDATA[event]]></MsgType>
<Event><![CDATA[enter_agent]]></Event>
<MsgId>7700001</MsgId></xml>`
    const body = encryptedBody(messageXml)
    const rawBody = body.raw
    const outerEncrypt = body.encrypt
    const signature = wecomSignature({ token, timestamp, nonce, encrypt: outerEncrypt })

    const first = await app.inject({
      method: 'POST',
      url: `/api/channel/webhooks/wecom?msg_signature=${signature}&timestamp=${timestamp}&nonce=${nonce}`,
      headers: { 'content-type': 'text/xml' },
      payload: rawBody,
    })
    expect(first.statusCode).toBe(200)
    expect(first.body).toBe('')
    const rows = db.prepare("SELECT event_key, sender_id FROM channel_events WHERE provider = 'wecom'").all() as Array<{
      event_key: string
      sender_id: string
    }>
    expect(rows).toHaveLength(1)
    expect(rows[0]?.event_key).toBe('7700001')
    expect(rows[0]?.sender_id).toBe('zhangsan')

    // 企微超时会重推同一条，第二次必须幂等。
    const second = await app.inject({
      method: 'POST',
      url: `/api/channel/webhooks/wecom?msg_signature=${signature}&timestamp=${timestamp}&nonce=${nonce}`,
      headers: { 'content-type': 'text/xml' },
      payload: rawBody,
    })
    expect(second.statusCode).toBe(200)
    const after = db.prepare("SELECT COUNT(*) AS count FROM channel_events WHERE provider = 'wecom'").get() as {
      count: number
    }
    expect(Number(after.count)).toBe(1)
    await app.close()
  })

  it('签名错或 CorpId 对不上时拒绝，不落任何事件', async () => {
    const { app, db } = makeApp()
    const token = await bindWeCom(app)
    const messageXml = `<xml><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hi]]></Content><MsgId>9</MsgId></xml>`
    const body = encryptedBody(messageXml)
    const rawBody = body.raw

    const badSignature = await app.inject({
      method: 'POST',
      url: '/api/channel/webhooks/wecom?msg_signature=deadbeef&timestamp=1&nonce=n',
      headers: { 'content-type': 'text/xml' },
      payload: rawBody,
    })
    expect(badSignature.statusCode).toBe(403)

    // 签名对但密文属于别的企业（encrypt 里的 receiveid 不是本企业 CorpId）：必须拒绝，
    // 否则别家租户可以拿自己的合法密文重放到我们这儿。
    const foreignEncrypt = encryptWeComPayload({ encodingAesKey: AES_KEY, message: messageXml, receiveId: 'ww-other-corp' })
    const foreignBody = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><Encrypt><![CDATA[${foreignEncrypt}]]></Encrypt><AgentID>${AGENT_ID}</AgentID></xml>`
    const goodSignature = wecomSignature({ token, timestamp: '1', nonce: 'n', encrypt: foreignEncrypt })
    const foreign = await app.inject({
      method: 'POST',
      url: `/api/channel/webhooks/wecom?msg_signature=${goodSignature}&timestamp=1&nonce=n`,
      headers: { 'content-type': 'text/xml' },
      payload: foreignBody,
    })
    expect(foreign.statusCode).toBe(403)
    const count = db.prepare("SELECT COUNT(*) AS count FROM channel_events WHERE provider = 'wecom'").get() as {
      count: number
    }
    expect(Number(count.count)).toBe(0)
    await app.close()
  })
})
