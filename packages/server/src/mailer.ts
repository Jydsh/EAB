/**
 * 邮件发送（验证码用）。
 *
 * 不引第三方 SMTP 库：用 Node 内置 net/tls 实现最小客户端，覆盖 465 隐式 TLS 与
 * 587/25 STARTTLS、AUTH LOGIN。配置来自控制台 settings.mail，口令从 secrets.json /
 * 环境变量解析，控制台接口与回包都不回显口令。
 *
 * 未配置 SMTP 时抛 MAIL_NOT_CONFIGURED；EAB_MAIL_DEV_LOG=1 时把验证码写进服务端日志，
 * 仅限本地调试，正式环境不要打开。
 */
import net from 'node:net'
import tls from 'node:tls'
import { EC, EabError } from '@eab/domain'
import type { MailSettings } from './settings.js'
import { resolveSecret } from './auth/secrets.js'

export interface MailMessage {
  to: string
  subject: string
  text?: string
  html?: string
}

export function isMailConfigured(mail: MailSettings | null | undefined): boolean {
  return Boolean(mail?.enabled && mail.host && mail.port && mail.fromAddress)
}

function encodeHeader(value: string): string {
  // 非 ASCII 头部按 RFC 2047 编码，避免中文主题/发件人名被 7-bit 邮件网关损坏。
  if (/^[\x20-\x7E]*$/.test(value)) return value
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

class SmtpClient {
  private socket: net.Socket | tls.TLSSocket
  private readonly host: string
  private buffer = ''

  private constructor(socket: net.Socket | tls.TLSSocket, host: string) {
    this.socket = socket
    this.host = host
  }

  static connect(host: string, port: number, secure: boolean): Promise<SmtpClient> {
    return new Promise((resolve, reject) => {
      const socket = secure
        ? tls.connect({ host, port, servername: host }, () => resolve(new SmtpClient(socket, host)))
        : net.connect({ host, port }, () => resolve(new SmtpClient(socket, host)))
      socket.once('error', reject)
      socket.setTimeout(15_000)
      socket.on('timeout', () => reject(new EabError(EC.UPSTREAM, 'SMTP 连接超时')))
    })
  }

  private readReply(): Promise<{ code: number; text: string }> {
    return new Promise((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        this.buffer += chunk.toString('utf8')
        const lines = this.buffer.split('\r\n')
        this.buffer = lines.pop() ?? ''
        const last = lines[lines.length - 1]
        if (last && /^\d{3}( |-)/.test(last)) {
          const code = Number(last.slice(0, 3))
          resolve({ code, text: lines.join(' ') })
        }
      }
      this.socket.once('data', onData)
      this.socket.once('error', reject)
    })
  }

  private async command(cmd: string, expect: number[]): Promise<void> {
    this.socket.write(`${cmd}\r\n`)
    const reply = await this.readReply()
    if (!expect.includes(reply.code)) {
      throw new EabError(EC.UPSTREAM, `SMTP 命令失败: ${cmd} → ${reply.code} ${reply.text}`)
    }
  }

  async greet(): Promise<void> {
    await this.readReply() // 220 横幅
    await this.ehlo()
  }

  private async ehlo(): Promise<void> {
    await this.command(`EHLO ${this.host}`, [250])
  }

  /** 明文端口（587/25）按 STARTTLS 把连接升级为 TLS；升级后重新 EHLO。 */
  async startTLS(): Promise<void> {
    await this.command('STARTTLS', [220])
    const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const sock = tls.connect({ socket: this.socket as net.Socket, servername: this.host }, () => resolve(sock))
      sock.once('error', reject)
    })
    this.socket = upgraded
    this.buffer = ''
    await this.ehlo()
  }

  async auth(username: string, password: string): Promise<void> {
    await this.command('AUTH LOGIN', [334])
    await this.command(Buffer.from(username, 'utf8').toString('base64'), [334])
    await this.command(Buffer.from(password, 'utf8').toString('base64'), [235])
  }

  async mailFrom(from: string, to: string): Promise<void> {
    await this.command(`MAIL FROM:<${from}>`, [250])
    await this.command(`RCPT TO:<${to}>`, [250])
  }

  async data(message: string): Promise<void> {
    await this.command('DATA', [354])
    this.socket.write(`${message}\r\n.\r\n`)
    const reply = await this.readReply()
    if (reply.code !== 250) throw new EabError(EC.UPSTREAM, `邮件被拒绝: ${reply.code} ${reply.text}`)
  }

  async quit(): Promise<void> {
    try {
      await this.command('QUIT', [221])
    } catch {
      /* 退出应答不阻断主流程 */
    }
    this.socket.destroy()
  }
}

/** 发送一封邮件；未配置抛 MAIL_NOT_CONFIGURED，发送失败分类为上游错误。 */
export async function sendMail(
  dbPath: string,
  mail: MailSettings | null | undefined,
  message: MailMessage,
): Promise<void> {
  if (!isMailConfigured(mail)) {
    throw new EabError(EC.VALIDATION, '邮件服务未配置，请联系管理员', { details: { code: 'MAIL_NOT_CONFIGURED' } })
  }
  const settings = mail!
  const devLog = process.env.EAB_MAIL_DEV_LOG === '1'
  if (devLog) {
    // 仅限本地调试：验证码进服务端日志，不真发。
    console.warn(`[mailer:dev-log] to=${message.to} subject=${message.subject}\n${message.text ?? message.html ?? ''}`)
    return
  }

  const password = resolveSecret(dbPath, settings.secretRef)
  const port = settings.port ?? 587
  const client = await SmtpClient.connect(settings.host!, port, settings.secure)
  try {
    await client.greet()
    if (!settings.secure) await client.startTLS()
    if (settings.username) await client.auth(settings.username, password)
    await client.mailFrom(settings.fromAddress!, message.to)
    const headers = [
      `From: ${encodeHeader(settings.fromName ?? 'EAB')} <${settings.fromAddress}>`,
      `To: ${message.to}`,
      `Subject: ${encodeHeader(message.subject)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
    ].join('\r\n')
    const body = message.html ?? message.text ?? ''
    await client.data(`${headers}\r\n\r\n${body}`)
  } finally {
    await client.quit()
  }
}
