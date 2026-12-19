/**
 * 验证码钉钉降级通知：邮件服务未配置时，用企业自建机器人给本人钉钉单发验证码文本。
 *
 * 边界：
 * - 只做身份兜底通知，不签会话、不落明文验证码（明文仅在内存用于本次发送）；
 * - 渠道未绑定、成员无钉钉身份、接口发送失败都返回 false，由调用方记审计/决定回包；
 * - 复用 dingtalk-card 的 access_token 缓存与机器人单聊消息接口。
 */
import type { Db } from '@eab/storage'
import { resolveSecret } from '../auth/secrets.js'
import { dingTalkAccessToken } from './dingtalk-card.js'

interface DingTalkConfigRow {
  app_id: string | null
  secret_ref: string | null
  robot_code: string | null
  status: string | null
  enabled: number | null
}

/** 取成员绑定的钉钉外部 userid：优先新 channel_identities，回退老 user_identities。 */
export function dingTalkExternalId(db: Db, userId: string): string | null {
  const legacy = db
    .prepare(
      `SELECT external_user_id FROM user_identities
         WHERE user_id = ? AND provider = 'dingtalk' AND status <> 'revoked'
         ORDER BY id LIMIT 1`,
    )
    .get(userId) as { external_user_id: string } | undefined
  if (legacy?.external_user_id) return legacy.external_user_id

  const bound = db
    .prepare(
      `SELECT external_id FROM channel_identities
         WHERE user_id = ? AND provider = 'dingtalk' AND revoked_at IS NULL
         LIMIT 1`,
    )
    .get(userId) as { external_id: string } | undefined
  return bound?.external_id ?? null
}

/**
 * 给成员钉钉单发一条文本消息。
 * @returns true 表示消息已被钉钉接受；false 表示渠道不可用或发送失败。
 */
export async function sendDingTalkText(
  db: Db,
  dbPath: string,
  companyId: string,
  userId: string,
  text: string,
): Promise<boolean> {
  const cfg = db
    .prepare(
      `SELECT app_id, secret_ref, robot_code, status, enabled FROM channel_configs
         WHERE company_id = ? AND provider = 'dingtalk' LIMIT 1`,
    )
    .get(companyId) as DingTalkConfigRow | undefined
  if (!cfg?.app_id || !cfg.secret_ref || cfg.status !== 'bound') return false

  const secret = resolveSecret(dbPath, cfg.secret_ref)
  if (!secret) return false

  const externalId = dingTalkExternalId(db, userId)
  if (!externalId) return false

  let token = ''
  try {
    token = await dingTalkAccessToken(cfg.app_id, secret)
  } catch {
    return false
  }

  const robotCode = cfg.robot_code || cfg.app_id
  const response = await fetch('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-acs-dingtalk-access-token': token,
    },
    body: JSON.stringify({
      robotCode,
      userIds: [externalId],
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: text }),
    }),
    signal: AbortSignal.timeout(15_000),
  })
  return response.ok
}
