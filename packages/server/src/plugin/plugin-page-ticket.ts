/**
 * 插件页面票据。
 *
 * 手机端的页面是打包在 APK 里的（源是 `https://localhost`），接口和插件页在用户自己的
 * 服务器上，两边不同源。于是：
 * - iframe 里 `<script src>` / 内核页取数据都带不上 Bearer；
 * - 跨站 iframe 的响应也种不下 SameSite=Lax 的 staff cookie；
 * 所以手机端没法像桌面端那样直接拷一个 iframe 链接。
 *
 * 做法是「顶层层纳」：App 先用自己的 Bearer 换一张 10 分钟票据，再让 WebView 顶层打开
 * 服务器上的兑换入口。顶层导航属于浏览器自己发起的跳转，那一跳可以把员工会话正常种进
 * 服务器域；之后内核页、`/plugins/assets/*`、rpc / gateway 全部按桌面端同一条路走。
 *
 * 票据绑公司 + 绑人 + 绑插件 + 绑入口文件，HMAC 防篡改，拿到也只能开自己那份。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

import { ensureSecret } from '../auth/secrets.js'

const TICKET_TTL_MS = 10 * 60 * 1000

export interface PluginPageTicketPayload {
  readonly companyId: string
  readonly userId: string
  readonly pluginId: string
  /** 入口文件（页面 id 或相对路径） */
  readonly entry: string
  readonly title: string
  /** 打开后落在哪个视图：空 = 插件的默认视图，'settings' = 内核页的「设置」页签。 */
  readonly view?: string
  /**
   * 页面主题：空 = 跟系统，'light' / 'dark' = 按用户在 App 里选的来。
   * 插件页是 WebView 里的一张白纸，不能让它按系统设置自己变——App 是深色、插件页是白的，
   * 中间那一下跳转就像闪了一盏灯。
   */
  readonly theme?: string
  /** 过期时间（毫秒时间戳）。 */
  readonly exp: number
}

function sign(secret: string, payload: PluginPageTicketPayload): string {
  return createHmac('sha256', secret)
    .update(
      `plugin-page|${payload.companyId}|${payload.userId}|${payload.pluginId}|${payload.entry}|${payload.title}|${payload.view || ''}|${payload.theme || ''}|${payload.exp}`,
    )
    .digest('base64url')
}

function ticketSecret(dbPath: string): string {
  return ensureSecret(dbPath, 'EAB_PLUGIN_PAGE_TICKET_KEY')
}

export function issuePluginPageTicket(
  dbPath: string,
  input: {
    companyId: string
    userId: string
    pluginId: string
    entry: string
    title: string
    view?: string
    theme?: string
    now?: number
  },
): { ticket: string; expiresAt: number } {
  const payload: PluginPageTicketPayload = {
    companyId: input.companyId,
    userId: input.userId,
    pluginId: input.pluginId,
    entry: input.entry,
    title: input.title,
    view: input.view === 'settings' ? 'settings' : '',
    theme: input.theme === 'dark' ? 'dark' : input.theme === 'light' ? 'light' : '',
    exp: (input.now ?? Date.now()) + TICKET_TTL_MS,
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return { ticket: `${body}.${sign(ticketSecret(dbPath), payload)}`, expiresAt: payload.exp }
}

export function verifyPluginPageTicket(
  dbPath: string,
  token: unknown,
  now = Date.now(),
): PluginPageTicketPayload | null {
  const raw = String(token ?? '').trim()
  if (!raw || !raw.includes('.')) return null
  const index = raw.lastIndexOf('.')
  const body = raw.slice(0, index)
  const mac = raw.slice(index + 1)
  let payload: PluginPageTicketPayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PluginPageTicketPayload
  } catch {
    return null
  }
  if (!payload || typeof payload.companyId !== 'string' || typeof payload.userId !== 'string') return null
  if (typeof payload.pluginId !== 'string' || typeof payload.exp !== 'number') return null
  if (typeof payload.entry !== 'string' || typeof payload.title !== 'string') return null
  if (payload.view !== undefined && payload.view !== '' && payload.view !== 'settings') return null
  if (payload.theme !== undefined && payload.theme !== '' && payload.theme !== 'dark' && payload.theme !== 'light') return null
  const expected = sign(ticketSecret(dbPath), payload)
  const left = Buffer.from(mac)
  const right = Buffer.from(expected)
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null
  if (payload.exp <= now) return null
  return payload
}