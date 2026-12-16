/**
 * 企业微信应用回调的加密层（WXBizMsgCrypt 等价实现）。
 *
 * 企微「接收消息」有两种模式，这里都支持：
 * - 明文模式：URL 上只有 msg_signature / timestamp / nonce，body 是明文 XML；
 * - 加密模式（默认、推荐）：body 是 `<xml><Encrypt>…</Encrypt></xml>`，
 *   要用 EncodingAESKey 解出真实 XML，并校验 msg_signature 才可信。
 *
 * 协议要点（与官方示例一致，别自行“优化”）：
 * 1. 签名 = sha1(字典序排列 [token, timestamp, nonce, 密文] 后直接拼接)；
 * 2. AESKey = Base64Decode(EncodingAESKey + '=')，Base64Decode 后 32 字节，IV 取前 16 字节；
 * 3. 明文 = 16 字节随机串 + 4 字节大端消息长度 + 消息体 + receiveid（CorpId）；
 * 4. 补齐用 PKCS#7 变体，**块长 32 而不是 16**，所以不能交给 Node 的自动补位，
 *    必须 setAutoPadding(false) 后自己按 32 计长。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

export interface WeComSignatureInput {
  token: string
  timestamp: string
  nonce: string
  /** 加密模式下是密文，明文模式下是空串 */
  encrypt?: string
}

/** 字典序排序后直接拼接再 sha1，这是企微签名的唯一正确姿势。 */
export function wecomSignature({ token, timestamp, nonce, encrypt = '' }: WeComSignatureInput): string {
  return createHash('sha1').update([token, timestamp, nonce, encrypt].sort().join('')).digest('hex')
}

export function wecomSignatureMatches(input: WeComSignatureInput & { signature: string }): boolean {
  const expected = wecomSignature(input)
  const actual = String(input.signature ?? '').toLowerCase().trim()
  if (!expected || !actual || expected.length !== actual.length) return false
  // 定长比较，避免按字符提前返回。
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i)
  return diff === 0
}

/** EncodingAESKey 是 43 位，补齐成 44 位才能 Base64 解出 32 字节。 */
export function decodeEncodingAesKey(encodingAesKey: string): Buffer {
  const key = String(encodingAesKey ?? '').trim()
  if (key.length !== 43) {
    throw new Error(`EncodingAESKey 必须是 43 位，当前 ${key.length} 位`)
  }
  const buf = Buffer.from(`${key}=`, 'base64')
  if (buf.length !== 32) throw new Error(`EncodingAESKey 解出的密钥必须是 32 字节，当前 ${buf.length} 字节`)
  return buf
}

/** 长度补齐到 32 的整数倍：补几字节就填几，块长 32（不是 16）。 */
function pad32(buf: Buffer): Buffer {
  const pad = 32 - (buf.length % 32)
  return Buffer.concat([buf, Buffer.alloc(pad, pad)])
}

export interface WeComDecryptResult {
  /** 解出来的业务 XML */
  message: string
  /** XML 里带的 receiveid，即 CorpId */
  receiveId: string
}

/**
 * 解密回调密文。corpId 传了就校验 receiveid，防止别家企业的密文被拿来重放。
 */
export function decryptWeComPayload(input: {
  encodingAesKey: string
  encrypt: string
  corpId?: string
}): WeComDecryptResult {
  const key = decodeEncodingAesKey(input.encodingAesKey)
  const iv = key.subarray(0, 16)
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  decipher.setAutoPadding(false)
  const raw = Buffer.concat([
    decipher.update(Buffer.from(String(input.encrypt ?? '').trim(), 'base64')),
    decipher.final(),
  ])
  if (raw.length < 20) throw new Error('企微密文长度异常，无法解出消息')

  const messageLength = raw.readUInt32BE(16)
  if (messageLength <= 0 || 20 + messageLength > raw.length) {
    throw new Error('企微密文里声明的消息长度越界')
  }
  const pad = raw[raw.length - 1]
  const receiveIdStart = 20 + messageLength
  const receiveIdEnd = raw.length - (pad > 0 ? pad : 0)
  if (receiveIdEnd < receiveIdStart) throw new Error('企微密文补齐字段异常')

  const message = raw.subarray(20, receiveIdStart).toString('utf8')
  const receiveId = raw.subarray(receiveIdStart, receiveIdEnd).toString('utf8')
  const expected = String(input.corpId ?? '').trim()
  if (expected && receiveId && receiveId !== expected) {
    throw new Error(`企微回调 CorpId 不匹配：密文所属 ${receiveId}，当前配置 ${expected}`)
  }
  return { message, receiveId }
}

/** 反向加密，用于被动回包与自测回环；主动 API 回复不需要它。 */
export function encryptWeComPayload(input: {
  encodingAesKey: string
  message: string
  receiveId: string
}): string {
  const key = decodeEncodingAesKey(input.encodingAesKey)
  const iv = key.subarray(0, 16)
  const messageBuf = Buffer.from(String(input.message ?? ''), 'utf8')
  const lengthBuf = Buffer.alloc(4)
  lengthBuf.writeUInt32BE(messageBuf.length, 0)
  const plain = pad32(
    Buffer.concat([
      randomBytes(16),
      lengthBuf,
      messageBuf,
      Buffer.from(String(input.receiveId ?? ''), 'utf8'),
    ]),
  )
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64')
}

/** 只取回调里我们真正会用的字段；企微的 XML 没有命名空间，正则足够且不引入新依赖。 */
export interface WeComInboundXml {
  toUserName: string
  fromUserName: string
  createTime: string
  msgType: string
  content: string
  msgId: string
  agentId: string
  event: string
  eventKey: string
  encrypt: string
}

function pick(xml: string, tag: string): string {
  const simple = new RegExp(`<${tag}(?:[^>]*)>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)
  if (!simple) return ''
  let value = simple[1].trim()
  // 兼容 <![CDATA[ ... ]]> 外层（企微的正文、Encrypt 都套了这一层）
  const cdataOpen = '<![CDATA['
  const cdataClose = ']]>'
  if (value.startsWith(cdataOpen) && value.endsWith(cdataClose)) {
    value = value.slice(cdataOpen.length, value.length - cdataClose.length)
  }
  return value.trim()
}

export function parseWeComXml(xml: string): WeComInboundXml {
  const text = String(xml ?? '')
  return {
    toUserName: pick(text, 'ToUserName'),
    fromUserName: pick(text, 'FromUserName'),
    createTime: pick(text, 'CreateTime'),
    msgType: pick(text, 'MsgType'),
    content: pick(text, 'Content'),
    msgId: pick(text, 'MsgId'),
    agentId: pick(text, 'AgentID') || pick(text, 'AgentId'),
    event: pick(text, 'Event'),
    eventKey: pick(text, 'EventKey'),
    encrypt: pick(text, 'Encrypt'),
  }
}

/** 被动回复的加密外壳；企微要求回 <Encrypt> 再配 msg_signature。 */
export function buildWeComEncryptedReply(input: {
  token: string
  encodingAesKey: string
  corpId: string
  messageXml: string
  nonce?: string
  timestamp?: string
}): string {
  const timestamp = input.timestamp || String(Date.now())
  const nonce = input.nonce || randomBytes(6).toString('hex')
  const encrypt = encryptWeComPayload({
    encodingAesKey: input.encodingAesKey,
    message: input.messageXml,
    receiveId: input.corpId,
  })
  const signature = wecomSignature({ token: input.token, timestamp, nonce, encrypt })
  return `<xml><Encrypt><![CDATA[${encrypt}]]></Encrypt><MsgSignature><![CDATA[${signature}]]></MsgSignature><TimeStamp>${timestamp}</TimeStamp><Nonce><![CDATA[${nonce}]]></Nonce></xml>`
}
