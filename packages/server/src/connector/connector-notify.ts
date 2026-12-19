/**
 * 连接器事件站外通知编排。
 *
 * 边界：
 * - 仅在 OAuth 连接连续失败达上限被解绑时主动外发；连续失败降级仍只记审计，避免刷屏；
 * - 渠道优先级：已配置 SMTP 且本人有邮箱时走邮件，不可用/无邮箱回退钉钉单聊；两渠道都不可达静默返回 none，不阻断刷新调度；
 * - 通知接缝可注入，便于单测不打真实渠道；
 * - 通知内容不回显令牌明文。
 */
import type { Db } from '@eab/storage'
import { isMailConfigured, sendMail } from '../mailer.js'
import { sendDingTalkText } from '../dingtalk/dingtalk-code-notify.js'
import { readConsoleSettings, type MailSettings } from '../settings.js'

export type NotifyChannel = 'dingtalk' | 'mail' | 'none'

export interface ConnectorNotifyInput {
  readonly userId: string
  readonly provider: string
  readonly account: string
  readonly failures: number
  readonly error: string
}

export interface ConnectorNotifySeams {
  readonly mail?: typeof sendMail
  readonly dingTalk?: typeof sendDingTalkText
  readonly readMailSettings?: () => MailSettings | null
}

interface RecipientRow {
  login_email: string | null
  email: string | null
  email_verified_at: number | null
}

/** 取本人邮箱：优先 login_email，回退 email；无则 null。 */
function recipientEmail(db: Db, userId: string): string | null {
  const row = db
    .prepare('SELECT login_email, email, email_verified_at FROM users WHERE id = ? AND deleted_at IS NULL')
    .get(userId) as RecipientRow | undefined
  const email = String(row?.login_email || row?.email || '').trim().toLowerCase()
  return email || null
}

/**
 * 连接器被自动解绑后通知本人。
 * @returns 实际送达渠道；none 表示邮件与钉钉均不可达，调用方按既有审计记录即可。
 */
export async function notifyConnectorUnbind(
  db: Db,
  dbPath: string,
  companyId: string,
  input: ConnectorNotifyInput,
  seams: ConnectorNotifySeams = {},
): Promise<NotifyChannel> {
  const mailSend = seams.mail ?? sendMail
  const dingSend = seams.dingTalk ?? sendDingTalkText
  const readMail = seams.readMailSettings ?? (() => readConsoleSettings().mail)

  const subject = '【EAB】连接器已自动解绑'
  const text = [
    `连接器「${input.provider}」（账号 ${input.account}）已连续失败 ${input.failures} 次，系统已自动解绑。`,
    `错误：${input.error}`,
    '如需继续使用，请在连接器页面重新连接。',
  ].join('\n')

  const mailSettings = readMail()
  const email = recipientEmail(db, input.userId)
  if (isMailConfigured(mailSettings) && email) {
    try {
      await mailSend(dbPath, mailSettings, { to: email, subject, text })
      return 'mail'
    } catch {
      // 邮件失败回退钉钉，不向上抛出阻断调度。
    }
  }

  const delivered = await dingSend(db, dbPath, companyId, input.userId, text)
  return delivered ? 'dingtalk' : 'none'
}
