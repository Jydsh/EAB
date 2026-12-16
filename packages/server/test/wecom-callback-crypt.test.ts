import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  decodeEncodingAesKey,
  decryptWeComPayload,
  encryptWeComPayload,
  parseWeComXml,
  wecomSignature,
  wecomSignatureMatches,
} from '../src/wecom/wecom-crypt.js'
import { clearWeComTokenCache, getWeComAccessToken, splitWeComText } from '../src/wecom/wecom-bot.js'

/** 32 字节密钥的 Base64 恰好 44 位，去掉末尾 '=' 就是企微要的 43 位 EncodingAESKey。 */
const AES_KEY = Buffer.alloc(32, 7).toString('base64').slice(0, 43)
const TOKEN = 'eab-callback-token'
const CORP_ID = 'ww1234567890abcdef'

function sha1(...parts: string[]): string {
  return createHash('sha1').update(parts.join('')).digest('hex')
}

describe('企业微信签名', () => {
  it('按字典序拼接后 sha1，与官方示例同一口径', () => {
    const timestamp = '1735689600'
    const nonce = 'nonce-123'
    const encrypt = 'YWJjZGVm'
    const expected = sha1(...[TOKEN, timestamp, nonce, encrypt].sort())
    expect(wecomSignature({ token: TOKEN, timestamp, nonce, encrypt })).toBe(expected)
  })

  it('大小写与空白不影响匹配，错误签名一律拒绝', () => {
    const timestamp = '1735689600'
    const nonce = 'nonce-123'
    const encrypt = 'YWJjZGVm'
    const signature = wecomSignature({ token: TOKEN, timestamp, nonce, encrypt })
    expect(wecomSignatureMatches({ token: TOKEN, timestamp, nonce, encrypt, signature: ` ${signature.toUpperCase()} ` })).toBe(
      true,
    )
    expect(wecomSignatureMatches({ token: 'other-token', timestamp, nonce, encrypt, signature })).toBe(false)
    expect(wecomSignatureMatches({ token: TOKEN, timestamp, nonce, encrypt, signature: '' })).toBe(false)
  })
})

describe('企业微信 AES 解密', () => {
  it('EncodingAESKey 必须是 43 位且解出 32 字节密钥', () => {
    expect(decodeEncodingAesKey(AES_KEY).length).toBe(32)
    expect(() => decodeEncodingAesKey(AES_KEY.slice(0, 40))).toThrow(/43 位/)
    expect(() => decodeEncodingAesKey(`${AES_KEY}extra`)).toThrow(/43 位/)
  })

  it('encrypt → decrypt 回环保住中文正文与 CorpId', () => {
    const message = '<xml><Content><![CDATA[帮我总结一下昨天的会议]]></Content></xml>'
    const encrypt = encryptWeComPayload({ encodingAesKey: AES_KEY, message, receiveId: CORP_ID })
    const result = decryptWeComPayload({ encodingAesKey: AES_KEY, encrypt, corpId: CORP_ID })
    expect(result.message).toBe(message)
    expect(result.receiveId).toBe(CORP_ID)
  })

  it('CorpId 不一致时拒绝解密，防止别家租户的密文被重放', () => {
    const encrypt = encryptWeComPayload({ encodingAesKey: AES_KEY, message: '<xml/>', receiveId: 'ww-other' })
    expect(() =>
      decryptWeComPayload({ encodingAesKey: AES_KEY, encrypt, corpId: CORP_ID }),
    ).toThrow(/CorpId 不匹配/)
  })

  it('密文被篡改时报错而不是返回半截明文', () => {
    const encrypt = encryptWeComPayload({ encodingAesKey: AES_KEY, message: '<xml>ok</xml>', receiveId: CORP_ID })
    const broken = `${encrypt.slice(0, -8)}AAAAAAAA`
    expect(() => decryptWeComPayload({ encodingAesKey: AES_KEY, encrypt: broken, corpId: CORP_ID })).toThrow()
  })

  it('长度越界的伪密文被拒绝', () => {
    const encrypt = encryptWeComPayload({ encodingAesKey: AES_KEY, message: 'x', receiveId: CORP_ID })
    expect(() => decryptWeComPayload({ encodingAesKey: AES_KEY, encrypt: encrypt.slice(0, 8), corpId: CORP_ID })).toThrow()
  })
})

describe('企业微信 XML 解析', () => {
  it('取出发送者、正文、MsgId 与密文，并剥掉 CDATA', () => {
    const xml = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName>
<FromUserName><![CDATA[zhangsan]]></FromUserName>
<CreateTime>1735689600</CreateTime>
<MsgType><![CDATA[text]]></MsgType>
<Content><![CDATA[你好 EAB]]></Content>
<MsgId>7700001</MsgId>
<AgentID>1000002</AgentID>
<Encrypt><![CDATA[abc]]></Encrypt></xml>`
    const parsed = parseWeComXml(xml)
    expect(parsed.toUserName).toBe(CORP_ID)
    expect(parsed.fromUserName).toBe('zhangsan')
    expect(parsed.msgType).toBe('text')
    expect(parsed.content).toBe('你好 EAB')
    expect(parsed.msgId).toBe('7700001')
    expect(parsed.agentId).toBe('1000002')
    expect(parsed.encrypt).toBe('abc')
  })

  it('缺字段时给空串，不抛异常', () => {
    expect(parseWeComXml('<xml></xml>').fromUserName).toBe('')
  })
})

describe('企业微信出站', () => {
  it('access_token 命中缓存后不再重复请求', async () => {
    clearWeComTokenCache()
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ errcode: 0, access_token: 'tok-1', expires_in: 7200 }),
    })) as unknown as typeof fetch
    expect(await getWeComAccessToken(CORP_ID, 'secret', fetchImpl)).toBe('tok-1')
    expect(await getWeComAccessToken(CORP_ID, 'secret', fetchImpl)).toBe('tok-1')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('gettoken 报错时抛清楚的原因', async () => {
    clearWeComTokenCache()
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ errcode: 40001, errmsg: 'invalid credential' }),
    })) as unknown as typeof fetch
    await expect(getWeComAccessToken(CORP_ID, 'bad', fetchImpl)).rejects.toThrow(/40001.*invalid credential/)
  })

  it('长文本按 1800 字节切分，中英混排不超限', () => {
    const text = '这是一段很长的中文说明。'.repeat(200)
    const chunks = splitWeComText(text)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(1800)
    expect(chunks.join('')).toContain('这是一段很长的中文说明')
  })
})
