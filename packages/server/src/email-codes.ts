/**
 * 邮件验证码：绑定邮箱验证、忘记密码重置共用。
 *
 * 安全边界：
 * - 验证码只存 `sha256(salt:code)` 与随机盐，数据库/日志/回包都不出现明文码；
 * - 同一 user + purpose 只保留最近一条有效码，新发码把旧码作废；
 * - 校验最多 5 次，超过即失效；成功后置 consumed_at，不能重放；
 * - 发送冷却 60 秒，同一成员 1 小时最多 5 封，同一 IP 1 小时最多 10 封。
 */
import { createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto'
import { EC, EabError } from '@eab/domain'
import type { Db } from '@eab/storage'

export type EmailCodePurpose = 'verify_email' | 'reset_password'

const CODE_TTL_MS = 10 * 60 * 1000
const MAX_ATTEMPTS = 5
const RESEND_COOLDOWN_MS = 60 * 1000
const HOURLY_PER_USER = 5
const HOURLY_PER_IP = 10
const HOUR_MS = 60 * 60 * 1000

function hashCode(salt: string, code: string): string {
  return createHash('sha256').update(`${salt}:${code}`).digest('hex')
}

/** 生成验证码并落库；作废同 user+purpose 的旧码。返回明文验证码（仅用于发邮件/开发日志）。 */
export function issueEmailCode(
  db: Db,
  input: { companyId: string; userId: string; emailNorm: string; purpose: EmailCodePurpose; ip?: string; ua?: string },
): string {
  const now = Date.now()
  const code = String(randomBytes(3).readUIntBE(0, 3) % 1_000_000).padStart(6, '0')
  const salt = randomBytes(16).toString('hex')
  db.prepare(
    `UPDATE auth_email_codes SET consumed_at = created_at
       WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL`,
  ).run(input.userId, input.purpose)
  db.prepare(
    `INSERT INTO auth_email_codes
       (id, company_id, user_id, email_norm, purpose, code_hash, salt, expires_at, attempts, consumed_at, created_at, request_ip, request_ua)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.companyId,
    input.userId,
    input.emailNorm,
    input.purpose,
    hashCode(salt, code),
    salt,
    now + CODE_TTL_MS,
    now,
    input.ip ?? null,
    input.ua ?? null,
  )
  return code
}

/** 校验验证码：成功置 consumed_at 返回 true；失败累加 attempts，超限/过期/已消费返回 false。 */
export function verifyEmailCode(
  db: Db,
  input: { userId: string; purpose: EmailCodePurpose; code: string },
): boolean {
  const row = db
    .prepare(
      `SELECT id, salt, code_hash, expires_at, attempts, consumed_at
         FROM auth_email_codes
        WHERE user_id = ? AND purpose = ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(input.userId, input.purpose) as
    | { id: string; salt: string; code_hash: string; expires_at: number; attempts: number; consumed_at: number | null }
    | undefined
  if (!row) return false
  if (row.consumed_at !== null || row.expires_at < Date.now() || row.attempts >= MAX_ATTEMPTS) return false

  const expected = Buffer.from(row.code_hash, 'hex')
  const actual = Buffer.from(hashCode(row.salt, input.code), 'hex')
  const ok = expected.length === actual.length && timingSafeEqual(expected, actual)
  if (ok) {
    db.prepare('UPDATE auth_email_codes SET consumed_at = ? WHERE id = ?').run(Date.now(), row.id)
  } else {
    db.prepare('UPDATE auth_email_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id)
  }
  return ok
}

/** 发送限流：冷却 60 秒；成员/IP 小时配额。超限抛 429。 */
export function assertSendAllowed(db: Db, input: { userId: string; ip?: string }): void {
  const now = Date.now()
  const recent = db
    .prepare(
      `SELECT created_at FROM auth_email_codes
        WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(input.userId) as { created_at: number } | undefined
  if (recent && now - recent.created_at < RESEND_COOLDOWN_MS) {
    throw new EabError(EC.RATE_LIMITED, `验证码已发送，请 ${Math.ceil((RESEND_COOLDOWN_MS - (now - recent.created_at)) / 1000)} 秒后再试`)
  }
  const hourAgo = now - HOUR_MS
  const userCount = (
    db
      .prepare('SELECT COUNT(*) AS n FROM auth_email_codes WHERE user_id = ? AND created_at > ?')
      .get(input.userId, hourAgo) as { n: number }
  ).n
  if (userCount >= HOURLY_PER_USER) {
    throw new EabError(EC.RATE_LIMITED, '本小时验证码发送次数已达上限，请稍后再试')
  }
  if (input.ip) {
    const ipCount = (
      db
        .prepare('SELECT COUNT(*) AS n FROM auth_email_codes WHERE request_ip = ? AND created_at > ?')
        .get(input.ip, hourAgo) as { n: number }
    ).n
    if (ipCount >= HOURLY_PER_IP) {
      throw new EabError(EC.RATE_LIMITED, '当前网络验证码发送次数已达上限，请稍后再试')
    }
  }
}
