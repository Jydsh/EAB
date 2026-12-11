/**
 * 登录账号的唯一入口：网页、控制台统一登录、成员后台登录都从这里查人，
 * 避免三个路由各写一份 SQL 后漏掉“身份证号”或“用户自绑手机号/邮箱”。
 */
import { normalizeMobile } from '@eab/domain'
import type { Db } from '@eab/storage'
import { isValidNationalId, maskEmail, maskNationalId, maskPhone, nationalIdDigest } from './national-id.js'

export interface LoginUserRow {
  id: string
  company_id: string
  name: string
  employee_no: string | null
  email: string | null
  mobile: string | null
  login_phone: string | null
  login_email: string | null
  national_id_hash: string | null
  national_id_last4: string | null
  password_hash: string | null
  password_set_at: number | null
  email_verified_at: number | null
  status: string
  disabled_at: number | null
  deleted_at: number | null
}

export interface LoginContactView {
  bound: boolean
  phoneMasked: string
  emailMasked: string
  nationalIdMasked: string
}

const LOGIN_SELECT = `
  SELECT id, company_id, name, employee_no, email, mobile,
         login_phone, login_email, national_id_hash, national_id_last4,
         password_hash, password_set_at, email_verified_at, status, disabled_at, deleted_at,
         CASE
           WHEN lower(employee_no) = lower(?) THEN 0
           WHEN lower(login_email) = lower(?) THEN 1
           WHEN login_phone = ? THEN 2
           WHEN national_id_hash = ? THEN 3
           WHEN lower(email) = lower(?) THEN 4
           WHEN mobile = ? THEN 5
           ELSE 9
         END AS match_rank
    FROM users`

/** 账号可以是工号、目录邮箱/手机号、本人绑定邮箱/手机号，或身份证号。 */
export function findUserByLoginAccount(
  db: Db,
  account: string,
  dbPath: string,
): LoginUserRow | undefined {
  const raw = String(account ?? '').trim()
  if (!raw) return undefined
  const mobile = normalizeMobile(raw)
  const idHash = isValidNationalId(raw) ? nationalIdDigest(dbPath, raw) : ''
  return db
    .prepare(
      `${LOGIN_SELECT}
        WHERE lower(employee_no) = lower(?)
           OR lower(email) = lower(?)
           OR lower(login_email) = lower(?)
           OR (mobile IS NOT NULL AND mobile <> '' AND (mobile = ? OR mobile = ?))
           OR (login_phone IS NOT NULL AND login_phone <> '' AND login_phone = ?)
           OR (national_id_hash IS NOT NULL AND national_id_hash <> '' AND national_id_hash = ?)
        ORDER BY match_rank, created_at LIMIT 1`,
    )
    .get(raw, raw, raw, idHash, raw, mobile, raw, raw, raw, mobile, mobile, raw, idHash) as unknown as
    | LoginUserRow
    | undefined
}

/** 设置页只拿掩码；完整手机号/邮箱/身份证明文从不回传浏览器。 */
export function contactViewOf(db: Db, userId: string): LoginContactView {
  const row = db
    .prepare(
      `SELECT login_phone, login_email, national_id_last4
         FROM users WHERE id = ?`,
    )
    .get(userId) as
    | { login_phone: string | null; login_email: string | null; national_id_last4: string | null }
    | undefined
  if (!row) {
    return { bound: false, phoneMasked: '', emailMasked: '', nationalIdMasked: '' }
  }
  const phoneMasked = maskPhone(row.login_phone)
  const emailMasked = maskEmail(row.login_email)
  const nationalIdMasked = maskNationalId(row.national_id_last4)
  return {
    bound: Boolean(phoneMasked || emailMasked || nationalIdMasked),
    phoneMasked,
    emailMasked,
    nationalIdMasked,
  }
}
