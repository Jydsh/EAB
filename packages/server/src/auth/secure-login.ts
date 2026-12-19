/**
 * 登录/敏感资料的端到端信封加密。
 *
 * 浏览器用服务端 RSA 公钥（RSA-OAEP-256）包裹一次性 AES-256-GCM 密钥，
 * 请求体只出现密文；服务端解封后校验时间戳与一次性 nonce。
 * 这样即使部署在 HTTP / 反向代理配置失误，抓包也读不到密码和绑定资料。
 *
 * 说明：这不是 HTTPS 的替代品——会话 Cookie 仍应靠 TLS 保护；
 * 本层解决的是“密码、手机号、邮箱、身份证号不得以明文出现在请求体里”。
 */
import {
  constants,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  privateDecrypt,
} from 'node:crypto'
import { EC, EabError } from '@eab/domain'
import type { FastifyRequest } from 'fastify'
import { isDirectLoopback } from '../console/console-auth.js'
import { claimOnce } from '../backends/coordination.js'

const KEY_TTL_MS = 10 * 60 * 1000
const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const KEY_ID = createHash('sha256').update(publicKey).digest('hex').slice(0, 16)
const seenNonces = new Map<string, number>()

function pruneNonces(now: number): void {
  for (const [nonce, expiresAt] of seenNonces) {
    if (expiresAt <= now) seenNonces.delete(nonce)
  }
}

export function secureLoginPublicKey(): {
  version: 1
  algorithm: string
  keyId: string
  publicKey: string
  ttlMs: number
} {
  return {
    version: 1,
    algorithm: 'RSA-OAEP-256 + AES-256-GCM',
    keyId: KEY_ID,
    publicKey,
    ttlMs: KEY_TTL_MS,
  }
}

function decodeBase64(value: unknown, field: string): Buffer {
  if (typeof value !== 'string' || !value) {
    throw new EabError(EC.AUTH_REQUIRED, `登录请求缺少 ${field}，请刷新后重试`)
  }
  const buffer = Buffer.from(value, 'base64')
  if (!buffer.length) throw new EabError(EC.AUTH_REQUIRED, `登录请求的 ${field} 无效`)
  return buffer
}

interface EncryptedEnvelope {
  __enc?: unknown
  keyId?: unknown
  key?: unknown
  iv?: unknown
  data?: unknown
}

export interface SecurePayloadOptions {
  /**
   * 允许非回环地址以明文进入。仅用于「已登录后修改自己密码」这类场景：
   * 会话 Cookie 已完成身份校验，即便降级明文也不再是未登录口令裸奔；
   * 登录、绑定手机号/邮箱/身份证等入口不得打开这个开关。
   */
  allowPlaintext?: boolean
}

/**
 * 只允许两类请求进入：
 * - `__enc=v1` 的密文信封；
 * - 本机直连的明文（给 CLI、脚本和服务器本机运维保留的兼容入口）；
 * - 显式声明 `allowPlaintext` 的已登录改密请求（见上）。
 * 其余非本机直连发明文会直接拒绝，避免“前端忘改一处就裸奔”。
 *
 * 注意判断的是「本机直连」而不是 `req.ip`：反代后面的外部请求 IP 也是 127.0.0.1，
 * 只看 IP 会让这道闸门对外网失效（详见 isDirectLoopback）。
 */
export async function readSecurePayload<T extends Record<string, unknown>>(
  req: FastifyRequest,
  options?: SecurePayloadOptions,
): Promise<T> {
  const body = (req.body ?? {}) as EncryptedEnvelope
  if (body.__enc !== 'v1') {
    if (!isDirectLoopback(req) && !options?.allowPlaintext) {
      throw new EabError(EC.AUTH_REQUIRED, '登录请求必须使用加密传输，请刷新页面后重试', {
        hint: '当前客户端版本过旧或页面被缓存；刷新页面即可获取新的加密公钥。',
      })
    }
    return (req.body ?? {}) as T
  }
  if (body.keyId !== KEY_ID) {
    throw new EabError(EC.AUTH_REQUIRED, '登录加密密钥已过期，请刷新页面后重试')
  }

  const wrappedKey = decodeBase64(body.key, 'key')
  const iv = decodeBase64(body.iv, 'iv')
  const data = decodeBase64(body.data, 'data')
  if (iv.length !== 12 || data.length <= 16) {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求密文格式不正确')
  }

  let aesKey: Buffer
  let plaintext: Buffer
  try {
    aesKey = privateDecrypt(
      {
        key: privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      wrappedKey,
    )
    if (aesKey.length !== 32) throw new Error('unexpected key length')
    const ciphertext = data.subarray(0, data.length - 16)
    const tag = data.subarray(data.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv)
    decipher.setAuthTag(tag)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求校验失败，请刷新页面后重试')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext.toString('utf8'))
  } catch {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求内容不完整，请重试')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求内容格式不正确')
  }

  const payload = parsed as Record<string, unknown>
  const now = Date.now()
  const timestamp = Number(payload.__ts)
  const nonce = String(payload.__nonce ?? '')
  if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > MAX_CLOCK_SKEW_MS) {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求已过期，请重试')
  }
  if (nonce.length < 16 || nonce.length > 128) {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求缺少一次性标识，请重试')
  }
  pruneNonces(now)
  if (seenNonces.has(nonce)) {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求已经被使用过，请重试')
  }
  seenNonces.set(nonce, now + MAX_CLOCK_SKEW_MS)
  // 进程内表只能挡住同一节点：多实例部署时同一份密文可以被重放到另一个节点。
  // 接了 Redis 的话这里用 SET NX 做跨实例一次性声明；缓存不可用时返回 true 放行，
  // 此时仍有进程内表兜底，宁可让人重试一次，也不要因为缓存抖动把人挡在门外。
  const firstUse = await claimOnce(`login-nonce:${nonce}`, Math.ceil(MAX_CLOCK_SKEW_MS / 1000) + 60)
  if (!firstUse) {
    throw new EabError(EC.AUTH_REQUIRED, '登录请求已经被使用过，请重试')
  }
  delete payload.__ts
  delete payload.__nonce
  return payload as T
}

/**
 * 客户端实现参考（WebCrypto）：
 * 1. importKey('spki', publicKey, {name:'RSA-OAEP', hash:'SHA-256'})
 * 2. generateKey({name:'AES-GCM', length:256})
 * 3. encrypt({name:'AES-GCM', iv}, aesKey, UTF8(JSON.stringify({...data,__ts,__nonce})))
 * 4. encrypt({name:'RSA-OAEP'}, rsaKey, rawAesKey)
 * 5. POST {__enc:'v1', keyId, key, iv, data}
 *
 * 服务端回包不再包含明文手机号/邮箱/身份证号；设置页只显示掩码。
 */
