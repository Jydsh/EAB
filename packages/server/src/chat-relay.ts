/**
 * 手机接力（D16）：把电脑上正在聊的会话，用二维码交接给同一局域网里的手机。
 *
 * 为什么需要这套东西：员工 Cookie 只存在电脑浏览器里，手机是另一台设备、另一个浏览器，
 * 拿不到那份登录态。直接把 cookie 复制过去既做不到（HttpOnly）也不安全，
 * 所以这里用「短时一次性交接码」代替：电脑侧由会话主人主动签发（本人 + chat:use），
 * 手机侧凭码换取一条属于自己设备的员工会话。交接码等价于一次性的入场券：
 * - 只对「签发它的那一个会话」和「签发它的那一个人」有效；
 * - 3 分钟后作废，用过即焚（claimed）；
 * - 内存态、不落库，进程重启即全部失效（接力本来就是临场动作，不需要持久）。
 *
 * 与 DSH 的 LAN HTTPS 网关刻意不同：这里只开一个扫码页 + 换 cookie 接口，
 * 不做证书、不做反向代理，因此手机必须和电脑在同一 Wi-Fi 直连 `http://<局域网IP>:8787`。
 */
import { randomInt } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import type { FastifyRequest } from 'fastify'
import { EC, EabError } from '@eab/domain'

/** 去掉了容易看错的 I / O / 0 / 1，手机键盘输入不歧义 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8
/** 交接码存活时间：够慢手扫码，又不会长期挂在屏幕上 */
export const RELAY_TICKET_TTL_MS = 3 * 60 * 1000
const MAX_TICKETS = 200
/** 换 cookie 的失败配额：同一个 IP 5 分钟内错 8 次就暂时锁死，防暴力猜码 */
const CLAIM_FAIL_WINDOW_MS = 5 * 60 * 1000
const CLAIM_FAIL_LIMIT = 8
/** 已用掉的票在内存里再留 45 秒，供电脑端弹窗把状态刷成「已接上手机」 */
const CLAIMED_KEEP_MS = 45 * 1000
/** 过期票再留 10 分钟：手机扫到一张已经过期的码，要能听出「过期」而不是「码不存在」 */
const EXPIRED_KEEP_MS = 10 * 60 * 1000

export interface RelayTicket {
  readonly code: string
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string
  readonly sessionTitle: string
  readonly createdAt: number
  readonly expiresAt: number
  claimedAt: number | null
  claimedIp: string | null
}

export type RelayTicketState = 'live' | 'expired' | 'used' | 'unknown'

const tickets = new Map<string, RelayTicket>()
const claimFailures = new Map<string, { count: number; resetAt: number }>()

/** `ABCDEFGH` → `ABCD-EFGH`，只影响展示和人工输入 */
export function formatRelayCode(code: string): string {
  const raw = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  if (raw.length <= 4) return raw
  return `${raw.slice(0, 4)}-${raw.slice(4, CODE_LENGTH)}`
}

/** 用户手输/扫码进来的 code，统一成内部键；不合法直接返回空串 */
export function normalizeRelayCode(raw: unknown): string {
  const clean = String(raw ?? '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
  if (clean.length !== CODE_LENGTH) return ''
  for (const char of clean) {
    if (!CODE_ALPHABET.includes(char)) return ''
  }
  return clean
}

function generateCode(): string {
  let out = ''
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    out += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)]
  }
  return out
}

function pruneTickets(now = Date.now()): void {
  for (const [key, ticket] of tickets) {
    // 过期后先留一段：晚到的手机要能分清「过期」和「码不存在」，用过的再留 45 秒供电脑端翻「已接上」。
    if (ticket.expiresAt + EXPIRED_KEEP_MS <= now) {
      tickets.delete(key)
      continue
    }
    if (ticket.claimedAt !== null && ticket.claimedAt + CLAIMED_KEEP_MS <= now) tickets.delete(key)
  }
  if (tickets.size <= MAX_TICKETS) return
  const overflow = tickets.size - MAX_TICKETS
  const oldest = [...tickets.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt).slice(0, overflow)
  for (const [key] of oldest) tickets.delete(key)
}

export interface IssueRelayInput {
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string
  readonly sessionTitle: string
}

export function issueRelayTicket(input: IssueRelayInput): RelayTicket {
  const now = Date.now()
  pruneTickets(now)
  // 同一个会话只保留最新一张票：屏幕上换了一次码，旧码立即失效。
  for (const [key, ticket] of tickets) {
    if (ticket.sessionId === input.sessionId && ticket.companyId === input.companyId) tickets.delete(key)
  }
  let code = generateCode()
  while (tickets.has(code)) code = generateCode()
  const ticket: RelayTicket = {
    code,
    companyId: input.companyId,
    userId: input.userId,
    sessionId: input.sessionId,
    sessionTitle: input.sessionTitle,
    createdAt: now,
    expiresAt: now + RELAY_TICKET_TTL_MS,
    claimedAt: null,
    claimedIp: null,
  }
  tickets.set(code, ticket)
  return ticket
}

export function inspectRelayTicket(rawCode: unknown): { state: RelayTicketState; ticket: RelayTicket | null } {
  const code = normalizeRelayCode(rawCode)
  if (!code) return { state: 'unknown', ticket: null }
  const ticket = tickets.get(code)
  if (!ticket) return { state: 'unknown', ticket: null }
  if (ticket.claimedAt !== null) return { state: 'used', ticket }
  if (ticket.expiresAt <= Date.now()) return { state: 'expired', ticket }
  return { state: 'live', ticket }
}

function failMessage(state: RelayTicketState): string {
  if (state === 'used') return '这串接力码已经被用掉了，请在电脑上重新生成'
  if (state === 'expired') return '接力码已过期（3 分钟内有效），请在电脑上重新生成'
  return '接力码不存在，请检查手机上的链接或输入码'
}

function checkClaimQuota(ip: string): void {
  const now = Date.now()
  const hit = claimFailures.get(ip)
  if (!hit || hit.resetAt <= now) return
  if (hit.count < CLAIM_FAIL_LIMIT) return
  throw new EabError(EC.RATE_LIMITED, '接力码试错次数过多，请等 5 分钟后再试', {
    hint: '回到电脑上重新生成一张二维码最快',
  })
}

function recordClaimFailure(ip: string): void {
  const now = Date.now()
  const hit = claimFailures.get(ip)
  if (!hit || hit.resetAt <= now) {
    claimFailures.set(ip, { count: 1, resetAt: now + CLAIM_FAIL_WINDOW_MS })
  } else {
    hit.count += 1
  }
  if (claimFailures.size > 500) {
    for (const [key, value] of claimFailures) if (value.resetAt <= now) claimFailures.delete(key)
  }
}

/**
 * 用接力码换票；成功即「一次用掉」。
 * 这里只负责票的状态，真正的员工会话（写 sessions 表 + Set-Cookie）由调用方完成。
 */
export function claimRelayTicket(rawCode: unknown, ip: string): RelayTicket {
  checkClaimQuota(ip)
  const { state, ticket } = inspectRelayTicket(rawCode)
  if (state !== 'live' || !ticket) {
    recordClaimFailure(ip)
    throw new EabError(EC.NOT_FOUND, failMessage(state), {
      details: { relayState: state },
    })
  }
  ticket.claimedAt = Date.now()
  ticket.claimedIp = ip
  claimFailures.delete(ip)
  return ticket
}

/** 仅供测试与排查：当前存活票数 */
export function relayTicketCount(): number {
  pruneTickets()
  return tickets.size
}

/* ---------------- 局域网地址推导 ---------------- */

const VIRTUAL_ADAPTER_RE =
  /(vethernet|wsl|vmware|virtualbox|hyper-?v|docker|tailscale|zerotier|bluetooth|loopback|tap|tun|vpn|teredo|isatap)/i

function interfaceRank(name: string): number {
  if (VIRTUAL_ADAPTER_RE.test(name)) return 3
  if (/wi-?fi|wlan|wireless|以太网|ethernet|eth/i.test(name)) return 0
  return 1
}

function ipRank(address: string): number {
  if (address.startsWith('192.168.')) return 0
  const tenMatch = /^10\.(\d{1,3})\./.exec(address)
  if (tenMatch) return 1
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2
  return 3
}

/** 挑一个最像「家里/办公室 Wi-Fi」的 IPv4，跳过虚拟网卡和 169.254 那种自分配地址 */
export function pickLanIPv4(): string | null {
  const candidates: { address: string; rank: number }[] = []
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const item of list ?? []) {
      if (!item.address || item.internal || item.family !== 'IPv4') continue
      if (item.address.startsWith('169.254.')) continue
      candidates.push({ address: item.address, rank: interfaceRank(name) * 4 + ipRank(item.address) })
    }
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => a.rank - b.rank || a.address.localeCompare(b.address))
  return candidates[0]!.address
}

function splitHostPort(hostHeader: string): { host: string; port: string } {
  const value = String(hostHeader || '').trim()
  const lastColon = value.lastIndexOf(':')
  if (lastColon > 0 && /^\d+$/.test(value.slice(lastColon + 1))) {
    return { host: value.slice(0, lastColon), port: value.slice(lastColon + 1) }
  }
  return { host: value, port: '' }
}

function isLoopbackHost(host: string): boolean {
  return (
    host === '' ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '[::]' ||
    host === '::1' ||
    host === '[::1]' ||
    host === '127.0.0.1' ||
    /^127\./.test(host)
  )
}

export interface RelayEndpoint {
  /** 手机要访问的根地址，例如 http://192.168.1.5:8787 */
  readonly base: string
  /** 二维码里那台机器的地址（不含协议），便于设置页/弹窗直接显示 */
  readonly host: string
  /** lan=自动换成了局域网地址；local=请求本身就是局域网/公网地址，照抄 */
  readonly reach: 'lan' | 'local'
}

/**
 * 电脑端几乎总是从 `127.0.0.1:8787` 打开页面，直接把这个地址编码进二维码手机是打不开的，
 * 所以要换成这台机器真实的局域网 IP；反向代理（https://jy.eab）时则原样保留域名。
 */
export function relayEndpoint(req: FastifyRequest, fallbackPort: number): RelayEndpoint {
  const protocol = req.protocol === 'https' ? 'https' : 'http'
  const { host: rawHost, port: rawPort } = splitHostPort(String(req.headers.host ?? ''))
  const port = rawPort || String(fallbackPort)
  let host = rawHost
  let reach: RelayEndpoint['reach'] = 'local'
  if (isLoopbackHost(rawHost)) {
    const lan = pickLanIPv4()
    if (lan) {
      host = lan
      reach = 'lan'
    } else if (isLoopbackHost(rawHost)) {
      host = rawHost || 'localhost'
    }
  }
  const defaultPort = protocol === 'https' ? '443' : '80'
  const base = port === defaultPort ? `${protocol}://${host}` : `${protocol}://${host}:${port}`
  return { base, host: port === defaultPort ? host : `${host}:${port}`, reach }
}

/** 接力链接：手机扫码直接落到 m-relay.html，带上前端可读的码 */
export function relayEntryUrl(endpoint: RelayEndpoint, code: string): string {
  return `${endpoint.base}/m/relay?code=${encodeURIComponent(formatRelayCode(code))}`
}

/** 二维码直接给 data URL（PNG），前端 <img src> 即可，手机端与离线环境都不依赖外网 CDN */
export async function relayQrDataUrl(text: string): Promise<string> {
  const qrcode = (await import('qrcode')).default
  return qrcode.toDataURL(text, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 360,
    color: { dark: '#1b1d21ff', light: '#ffffffff' },
  })
}
