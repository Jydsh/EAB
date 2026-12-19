/**
 * 桌面端能力租约（D10）。
 *
 * 设计边界：
 * 1. 租约只做"这一轮对话允许桌面端动什么"的上限，不替代组织权限（组织权限在 requireScope 里已经校验过一层）；
 * 2. 租约是有签名、有有效期的短票据，服务端无状态校验（HMAC + 过期时间），多实例部署共用同一把
 *    EAB_DESKTOP_LEASE_KEY 即可互认，不需要 Redis；
 * 3. 七类能力固定，桌面端的 lease-guard.mjs 里有一份同名常量表，两侧靠 `capability` 字符串对齐；
 * 4. 过期时间上限 1 小时、下限 5 秒；`requested` 只做收窄，永远不会放大到用户权限之外。
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { SC, scopeAllows, type Scope, type Subject } from '@eab/domain'
import { ensureSecret } from '../auth/secrets.js'

/** 桌面端可被租约约束的七类本地能力 */
export const DESKTOP_CAPABILITIES = [
  'fs',
  'app',
  'browser',
  'shell',
  'net',
  'screen',
  'clipboard',
] as const

export type DesktopCapability = (typeof DESKTOP_CAPABILITIES)[number]

export interface CapabilityLease {
  readonly leaseId: string
  readonly companyId: string
  readonly userId: string
  readonly sessionId: string
  readonly scopes: readonly DesktopCapability[]
  readonly issuedAt: number
  readonly expiresAt: number
  readonly signature: string
}

export interface LeaseVerifyResult {
  readonly ok: boolean
  readonly reason?: 'malformed' | 'signature' | 'expired' | 'scope'
  readonly message?: string
  readonly lease?: CapabilityLease
  readonly missing?: DesktopCapability
}

export const LEASE_TTL_DEFAULT_MS = 15 * 60 * 1000
export const LEASE_TTL_MIN_MS = 5 * 1000
export const LEASE_TTL_MAX_MS = 60 * 60 * 1000

/**
 * 组织权限 → 桌面能力的映射。
 *
 * 这里的口径是"有这个权限，才允许把对应能力放进租约"，最终还会被 requested 收窄：
 * - fs：读取/写入本地目录
 * - shell：在本机起终端、跑命令
 * - app / screen：接管鼠标键盘、截屏
 * - browser：在桌面端开标签页、代用户访问网页
 * - net：代用户打开外链、下载
 * - clipboard：读写系统剪贴板
 */
const CAPABILITY_SCOPE_RULES: Readonly<Record<DesktopCapability, readonly Scope[]>> = {
  fs: [SC.LOCAL_SPACE_READ],
  shell: [SC.AGENT_TOOL_INVOKE],
  app: [SC.AGENT_TOOL_INVOKE],
  screen: [SC.AGENT_TOOL_INVOKE],
  browser: [SC.AGENT_TOOL_INVOKE],
  net: [SC.AGENT_TOOL_INVOKE],
  clipboard: [SC.CHAT_USE],
}

function hasScope(subject: Subject, scope: Scope): boolean {
  // 走 domain 的隐含关系：持有跨域写权限的人显然也覆盖对应的读权限。
  return scopeAllows(subject.scopes, scope)
}

/** 主体在当前身份下最多能拿到哪些桌面能力 */
export function effectiveCapabilities(subject: Subject): DesktopCapability[] {
  const out: DesktopCapability[] = []
  for (const capability of DESKTOP_CAPABILITIES) {
    const rules = CAPABILITY_SCOPE_RULES[capability]
    if (rules.some((scope) => hasScope(subject, scope))) out.push(capability)
  }
  return out
}

/** 桌面桥任务类型 → 该任务需要的最小能力集合 */
export function capabilitiesForJobKind(
  kind: 'file' | 'browser' | 'terminal' | 'computer' | 'capability',
): DesktopCapability[] {
  if (kind === 'terminal') return ['shell']
  // 能力包是桌面端沙箱里起的子进程，和终端同属“执行”这一类；不额外放大到 fs/app/screen。
  if (kind === 'capability') return ['shell']
  if (kind === 'browser') return ['browser']
  if (kind === 'computer') return ['app', 'screen']
  return ['fs']
}

function canonical(lease: Omit<CapabilityLease, 'signature'>): string {
  return [
    lease.leaseId,
    lease.companyId,
    lease.userId,
    lease.sessionId,
    lease.scopes.join(','),
    String(lease.issuedAt),
    String(lease.expiresAt),
  ].join('|')
}

export class CapabilityLeaseIssuer {
  private readonly secret: string
  private readonly now: () => number

  constructor(secret: string, now: () => number = () => Date.now()) {
    if (!secret) throw new Error('能力租约密钥为空')
    this.secret = secret
    this.now = now
  }

  private sign(payload: Omit<CapabilityLease, 'signature'>): string {
    return createHmac('sha256', this.secret).update(canonical(payload)).digest('base64url')
  }

  /**
   * 签发租约。
   * @param requested 只在需要收窄时传（例如某个会话只允许读文件）；不传就是该主体的全部能力。
   */
  issue(input: {
    companyId: string
    userId: string
    sessionId?: string
    subject?: Subject
    requested?: readonly string[]
    ttlMs?: number
  }): CapabilityLease {
    const allowed = input.subject ? effectiveCapabilities(input.subject) : [...DESKTOP_CAPABILITIES]
    const requested = Array.isArray(input.requested) && input.requested.length > 0
      ? input.requested.filter((item): item is DesktopCapability =>
          (DESKTOP_CAPABILITIES as readonly string[]).includes(item),
        )
      : allowed
    const scopes = allowed.filter((capability) => requested.includes(capability))
    const issuedAt = this.now()
    const ttl = Math.min(
      LEASE_TTL_MAX_MS,
      Math.max(LEASE_TTL_MIN_MS, Number(input.ttlMs) || LEASE_TTL_DEFAULT_MS),
    )
    const payload = {
      leaseId: `ls_${randomUUID().replace(/-/g, '')}`,
      companyId: input.companyId,
      userId: input.userId,
      sessionId: String(input.sessionId || ''),
      scopes,
      issuedAt,
      expiresAt: issuedAt + ttl,
    }
    return { ...payload, signature: this.sign(payload) }
  }

  /** 校验签名 + 有效期；scope 传了就连带校验是否覆盖 */
  verify(raw: unknown, scope?: string): LeaseVerifyResult {
    const lease = raw as CapabilityLease | undefined
    if (
      !lease ||
      typeof lease !== 'object' ||
      typeof lease.leaseId !== 'string' ||
      !Array.isArray(lease.scopes) ||
      typeof lease.signature !== 'string' ||
      typeof lease.expiresAt !== 'number'
    ) {
      return { ok: false, reason: 'malformed', message: '租约格式不正确' }
    }
    const payload = {
      leaseId: lease.leaseId,
      companyId: String(lease.companyId || ''),
      userId: String(lease.userId || ''),
      sessionId: String(lease.sessionId || ''),
      scopes: lease.scopes.filter((item): item is DesktopCapability =>
        (DESKTOP_CAPABILITIES as readonly string[]).includes(item),
      ),
      issuedAt: Number(lease.issuedAt) || 0,
      expiresAt: Number(lease.expiresAt) || 0,
    }
    const expected = Buffer.from(this.sign(payload))
    const actual = Buffer.from(lease.signature)
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return { ok: false, reason: 'signature', message: '租约签名不匹配' }
    }
    if (payload.expiresAt <= this.now()) {
      return { ok: false, reason: 'expired', message: '租约已过期', lease: { ...payload, signature: lease.signature } }
    }
    if (scope) {
      if (!payload.scopes.includes(scope as DesktopCapability)) {
        return {
          ok: false,
          reason: 'scope',
          message: `租约不包含 ${scope} 能力`,
          missing: scope as DesktopCapability,
          lease: { ...payload, signature: lease.signature },
        }
      }
    }
    return { ok: true, lease: { ...payload, signature: lease.signature } }
  }
}

/** 同一进程只建一次；密钥落在 secrets.json（重启后旧租约仍可校验） */
const sharedIssuers = new Map<string, CapabilityLeaseIssuer>()

export function leaseIssuerFor(dbPath: string): CapabilityLeaseIssuer {
  const cached = sharedIssuers.get(dbPath)
  if (cached) return cached
  const issuer = new CapabilityLeaseIssuer(ensureSecret(dbPath, 'EAB_DESKTOP_LEASE_KEY'))
  sharedIssuers.set(dbPath, issuer)
  return issuer
}
