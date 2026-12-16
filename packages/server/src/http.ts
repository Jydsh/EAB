/** 路由层共用的小工具：成功信封、scope 前置校验、读版本号。 */
import { readFileSync } from 'node:fs'
import { EC, EabError, scopeAllows, SCOPE_REGISTRY, type Scope, type Subject } from '@eab/domain'

export interface OkEnvelope<T> {
  readonly ok: true
  readonly data: T
}

export function ok<T>(data: T): OkEnvelope<T> {
  return { ok: true, data }
}

/** 容错解析 JSON 字符串数组；空值 / 非法 JSON / 非数组一律返回空数组。 */
export function parseList(raw: string | null): string[] {
  if (!raw) return []
  try {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** 容错解析 JSON 字符串对象；空值 / 非法 JSON / 非对象一律返回空对象。 */
export function parseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** 功能权限前置校验：没有就直接 403，别让业务代码带着无权的主体往下跑 */
export function requireScope(subject: Subject, action: Scope): void {
  if (!scopeAllows(subject.scopes, action)) {
    throw new EabError(EC.FORBIDDEN, `当前身份缺少权限：${SCOPE_REGISTRY[action].label}（${action}）`, {
      hint: '换一个具备该权限的身份，或让管理员在「角色」里授权',
      details: { requiredScope: action },
    })
  }
}

export function capabilityList(subject: Subject): Array<{ scope: string; label: string; group: string }> {
  return [...subject.scopes]
    .sort()
    .map((scope) => ({
      scope,
      label: SCOPE_REGISTRY[scope].label,
      group: SCOPE_REGISTRY[scope].group,
    }))
}

let cachedVersion: string | undefined

/**
 * 客户端契约版本：桌面 / 手机安装包按这个值判断服务端是否还能配。
 * 只做加法时保持主版本不变；出现破坏性变更才升到新版本并保留旧路由。
 */
export const API_CONTRACT_VERSION = '2026.12'

/** 版本号从根 package.json 读，避免两处手写不一致；桌面端用 EAB_VERSION 注入。 */
export function readVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion
  const injected = (process.env.EAB_VERSION ?? '').trim()
  if (injected) {
    cachedVersion = injected
    return cachedVersion
  }
  try {
    const raw = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
    cachedVersion = (JSON.parse(raw) as { version: string }).version
  } catch {
    cachedVersion = '0.0.0'
  }
  return cachedVersion
}
