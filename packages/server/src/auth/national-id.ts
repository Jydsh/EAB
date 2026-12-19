/**
 * 身份证号只做两件事：
 * 1. 校验格式（18 位、出生日期合法、校验位正确）；
 * 2. 用服务端持久密钥做 HMAC-SHA256，得到可检索但不可逆的盲索引。
 *
 * 数据库不存明文身份证号；登录时同样先 HMAC 再匹配。
 */
import { createHmac } from 'node:crypto'
import { ensureSecret } from './secrets.js'

const WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2']
const PEPPER_REF = 'EAB_LOGIN_ID_PEPPER'

export function normalizeNationalId(value: unknown): string {
  return String(value ?? '')
    .replace(/[\s-]/g, '')
    .toUpperCase()
}

export function isValidNationalId(value: unknown): boolean {
  const id = normalizeNationalId(value)
  if (!/^\d{17}[\dX]$/.test(id)) return false
  const year = Number(id.slice(6, 10))
  const month = Number(id.slice(10, 12))
  const day = Number(id.slice(12, 14))
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day ||
    year < 1900 ||
    year > new Date().getUTCFullYear()
  ) {
    return false
  }
  let sum = 0
  for (let i = 0; i < 17; i += 1) sum += Number(id[i]) * WEIGHTS[i]!
  return CHECK[sum % 11] === id[17]
}

/** 登录检索用的盲索引；密钥首次使用时自动生成并落 secrets.json。 */
export function nationalIdDigest(dbPath: string, value: unknown): string {
  const id = normalizeNationalId(value)
  const pepper = ensureSecret(dbPath, PEPPER_REF, 32)
  return createHmac('sha256', pepper).update(`national-id:${id}`).digest('hex')
}

export function nationalIdLast4(value: unknown): string {
  const id = normalizeNationalId(value)
  return id.length >= 4 ? id.slice(-4) : ''
}

export function maskPhone(value: unknown): string {
  const phone = String(value ?? '').replace(/[\s-]/g, '')
  if (!phone) return ''
  if (phone.length < 7) return `${phone.slice(0, 1)}***`
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`
}

export function maskEmail(value: unknown): string {
  const email = String(value ?? '').trim()
  if (!email) return ''
  const at = email.lastIndexOf('@')
  if (at <= 0) return `${email.slice(0, 2)}***`
  const name = email.slice(0, at)
  const domain = email.slice(at + 1)
  const head = name.length <= 2 ? name.slice(0, 1) : name.slice(0, 2)
  return `${head}***@${domain}`
}

export function maskNationalId(last4: unknown): string {
  const tail = String(last4 ?? '').slice(-4)
  return tail ? `**************${tail}` : ''
}

/** 审计里也只留脱敏账号，避免手机号/邮箱/身份证号进日志。 */
export function maskAccount(value: unknown): string {
  const account = String(value ?? '').trim()
  if (!account) return ''
  const normalizedId = normalizeNationalId(account)
  if (isValidNationalId(normalizedId)) return maskNationalId(nationalIdLast4(normalizedId))
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) return maskEmail(account)
  if (/^\+?\d[\d -]{5,}$/.test(account)) return maskPhone(account)
  return account.slice(0, 2) + (account.length > 2 ? '***' : '')
}
