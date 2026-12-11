/**
 * 员工密码哈希。
 *
 * 不引第三方依赖：Node 内置 scrypt 即足够（Argon2id 需要原生模块，Windows 部署成本高）。
 * 存储格式 `<scheme>$N$r$p$salt$hash`，参数随哈希一起存，后续调参不用迁移旧密码。
 * 校验时固定时间比较，避免按字节提前返回。
 *
 * 两种 scheme：
 * - `scrypt`：历史口径，直接对原始密码做 scrypt（仅保留给兼容/测试，新流程不再产生）。
 * - `cscrypt`：对「客户端派生材料 C」再做一次加盐 scrypt。原始密码 P 从不出浏览器，
 *   报文里只有 C，库里是对 C 的二次哈希（见 docs/account-password-email.md 3.4）。
 */
import { pbkdf2Sync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const N = 16384
const R = 8
const P = 1
const KEY_LEN = 32
/** 与前端 EabKdf 同口径的固定派生盐。 */
const CLIENT_KDF_SALT = 'eab-client-v1:v1'

function hashSecret(secret: string, scheme: 'scrypt' | 'cscrypt'): string {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(secret, salt, KEY_LEN, { N, r: R, p: P }).toString('hex')
  return `${scheme}$${N}$${R}$${P}$${salt}$${hash}`
}

function verifySecret(stored: string | null, secret: string): boolean {
  if (!stored || !secret) return false
  const parts = stored.split('$')
  if (parts.length !== 6 || (parts[0] !== 'scrypt' && parts[0] !== 'cscrypt')) return false
  const [, n, r, p, salt, expected] = parts
  const want = Buffer.from(expected!, 'hex')
  const got = scryptSync(secret, salt!, want.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  })
  return want.length === got.length && timingSafeEqual(want, got)
}

/** 历史口径：对原始密码直接哈希。新流程请用 hashClientVerifier。 */
export function hashPassword(password: string): string {
  if (password.length < 8) throw new Error('密码至少 8 位')
  if (password.length > 128) throw new Error('密码最多 128 位')
  return hashSecret(password, 'scrypt')
}

/** 历史口径校验。 */
export function verifyPassword(stored: string | null, password: string): boolean {
  return verifySecret(stored, password)
}

/**
 * 服务端侧按与前端一致的口径，把原始密码 P 派生为材料 C（hex 64）。
 * 仅用于管理员/工具代设密码对齐入库：这类入口服务端本就掌握明文，
 * 先派生 C 再二次哈希，使新存哈希与员工/后台新登录链路同口径。
 */
export function deriveClientVerifier(password: string): string {
  return pbkdf2Sync(password, CLIENT_KDF_SALT, 50000, 32, 'sha256').toString('hex')
}

/** 对客户端派生材料 C 做二次加盐 scrypt 入库。 */
export function hashClientVerifier(clientVerifier: string): string {
  if (!clientVerifier || clientVerifier.length < 32 || clientVerifier.length > 128) {
    throw new Error('客户端派生材料无效')
  }
  return hashSecret(clientVerifier, 'cscrypt')
}

/** 校验客户端派生材料 C 是否与库中哈希匹配。 */
export function verifyClientVerifier(stored: string | null, clientVerifier: string): boolean {
  return verifySecret(stored, clientVerifier)
}

/**
 * 兼容校验：新旧两种 scheme 任一通过即放行。
 * 旧 `scrypt$` 哈希（历史/管理员代设）与新 `cscrypt$` 派生材料哈希都能匹配，
 * 避免两类存储在登录、改密、绑资料环节出现交叉校验失败。
 */
export function verifyAny(stored: string | null, secret: string): boolean {
  return verifyPassword(stored, secret) || verifyClientVerifier(stored, secret)
}
