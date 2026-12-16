/**
 * 插件能力声明到真实路径的映射，以及访问口径观测。
 *
 * 默认执行路径不做 OS 强制边界：插件工具继承服务账号的文件、网络和子进程权限。
 * 这一层只计算“按声明本应允许/本应拒绝”，用于控制台展示和审计，不拦截调用。
 * Windows AppContainer / Job 只保留为显式诊断开关，项目命令的 Docker/bwrap 才是
 * 真正的桌面端本机项目沙箱。
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import type { PluginFileScope, PluginNetworkMode } from './plugin-capabilities.js'

export interface PluginSandboxPolicyRoots {
  readonly plugin: string
  readonly data: string
  readonly temp: string
}

export interface PluginSandboxPolicy {
  readonly declared: true
  readonly network: PluginNetworkMode
  readonly childProcess: boolean
  readonly readScopes: readonly PluginFileScope[]
  readonly writeScopes: readonly PluginFileScope[]
  readonly roots: PluginSandboxPolicyRoots
  /** 已展开的真实允许根；文件检查直接按这组路径做前缀判断。 */
  readonly readRoots: readonly string[]
  readonly writeRoots: readonly string[]
}

export type PluginSandboxAccess = 'read' | 'write' | 'network' | 'child-process'

export interface PluginSandboxPolicyDecision {
  readonly allowed: boolean
  readonly reason: string | null
}

export interface PluginSandboxPolicyEvent {
  readonly access: PluginSandboxAccess
  readonly operation: string
  readonly target: string
  readonly at: number
}

export interface PluginSandboxPolicyObservation {
  /** 本次/累计观察到的工具调用次数。 */
  readonly calls: number
  /** 期间发生的文件/网络/子进程调用次数（同一路径重复访问也计数）。 */
  readonly checks: number
  /** 按声明本应拒绝的次数；只记录不拦截。 */
  readonly wouldDeny: number
  readonly lastAt: number
  /** 最近的本应拒绝事件，最多 12 条；allowed 事件不进入列表。 */
  readonly events: readonly PluginSandboxPolicyEvent[]
  readonly truncated: boolean
}

const MAX_OBSERVED_EVENTS = 12

/** 当前进程看到的系统临时目录。R3-6b 改成 worker 专属临时目录时只改这一处映射。 */
export function pluginSandboxTempRoot(): string {
  return resolve(process.env.TEMP || process.env.TMP || process.env.TMPDIR || tmpdir())
}

/** 无 capabilities 的旧插件不进入策略预检，保持“继承服务权限”的现状。 */
export function pluginSandboxPolicyForRecord(
  record: { readonly dir?: string | null; readonly capabilities?: { readonly declared: boolean; readonly network: PluginNetworkMode; readonly fileRead: readonly PluginFileScope[]; readonly fileWrite: readonly PluginFileScope[]; readonly childProcess: boolean } | null },
  dataRoot: string,
  tempRoot = pluginSandboxTempRoot(),
): PluginSandboxPolicy | null {
  const capabilities = record.capabilities
  if (!capabilities?.declared) return null
  const pluginRoot = record.dir ? resolve(record.dir) : ''
  const roots: PluginSandboxPolicyRoots = {
    plugin: pluginRoot,
    data: resolve(dataRoot),
    temp: resolve(tempRoot),
  }
  return {
    declared: true,
    network: capabilities.network,
    childProcess: capabilities.childProcess,
    readScopes: [...capabilities.fileRead],
    writeScopes: [...capabilities.fileWrite],
    roots,
    readRoots: capabilities.fileRead.map((scope) => roots[scope]).filter(Boolean),
    writeRoots: capabilities.fileWrite.map((scope) => roots[scope]).filter(Boolean),
  }
}

function normalizeTarget(raw: unknown): string | null {
  let value: string
  if (typeof raw === 'string') value = raw
  else if (Buffer.isBuffer(raw)) value = raw.toString()
  else if (raw instanceof URL) {
    try {
      value = fileURLToPath(raw)
    } catch {
      return null
    }
  } else return null
  if (!value || value.includes('\u0000')) return null
  return resolve(value)
}

function comparablePath(value: string): string {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 严格前缀判断：`C:\data` 不能放行 `C:\data-other`。 */
export function pluginSandboxPathWithin(root: string, target: string): boolean {
  if (!root) return false
  const from = comparablePath(root)
  const to = comparablePath(target)
  if (from === to) return true
  const rel = relative(from, to)
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)
}

function fileDecision(roots: readonly string[], target: string): PluginSandboxPolicyDecision {
  for (const root of roots) {
    if (pluginSandboxPathWithin(root, target)) {
      return { allowed: true, reason: null }
    }
  }
  return { allowed: false, reason: '路径不在声明的允许范围内' }
}

/**
 * 对一个已经发生的访问做策略判断。file 访问会先把路径解析成绝对路径；网络和
 * 子进程只判断能力开关，不在这一层解析主机白名单。
 */
export function pluginSandboxAccessDecision(
  policy: PluginSandboxPolicy,
  access: PluginSandboxAccess,
  rawTarget: unknown,
): PluginSandboxPolicyDecision {
  if (access === 'network') {
    return policy.network !== 'none'
      ? { allowed: true, reason: null }
      : { allowed: false, reason: '清单未声明网络能力' }
  }
  if (access === 'child-process') {
    return policy.childProcess
      ? { allowed: true, reason: null }
      : { allowed: false, reason: '清单未声明 childProcess:true' }
  }
  const target = normalizeTarget(rawTarget)
  if (!target) return { allowed: false, reason: '无法解析访问路径' }
  return fileDecision(access === 'read' ? policy.readRoots : policy.writeRoots, target)
}

const observations = new Map<string, PluginSandboxPolicyObservation>()

function mergeEvents(
  previous: readonly PluginSandboxPolicyEvent[],
  incoming: readonly PluginSandboxPolicyEvent[],
): { events: PluginSandboxPolicyEvent[]; truncated: boolean } {
  const merged: PluginSandboxPolicyEvent[] = []
  let truncated = false
  for (const event of [...previous, ...incoming]) {
    const index = merged.findIndex(
      (item) => item.access === event.access && item.operation === event.operation && item.target === event.target,
    )
    if (index >= 0) merged.splice(index, 1)
    merged.push(event)
  }
  while (merged.length > MAX_OBSERVED_EVENTS) {
    merged.shift()
    truncated = true
  }
  return { events: merged, truncated }
}

/** 父进程按实例累计 worker 回包里的预检摘要；重启 worker 不清空历史。 */
export function recordPluginSandboxPolicyObservation(
  instanceKey: string,
  observation: PluginSandboxPolicyObservation,
): void {
  if (!instanceKey || !observation || !Array.isArray(observation.events)) return
  const previous = observations.get(instanceKey)
  const merged = mergeEvents(previous?.events ?? [], observation.events)
  observations.set(instanceKey, {
    calls: (previous?.calls ?? 0) + (Number.isFinite(observation.calls) ? Math.max(0, observation.calls) : 0),
    checks: (previous?.checks ?? 0) + (Number.isFinite(observation.checks) ? Math.max(0, observation.checks) : 0),
    wouldDeny: (previous?.wouldDeny ?? 0) + (Number.isFinite(observation.wouldDeny) ? Math.max(0, observation.wouldDeny) : 0),
    lastAt: Math.max(previous?.lastAt ?? 0, Number.isFinite(observation.lastAt) ? observation.lastAt : 0),
    events: merged.events,
    truncated: Boolean(previous?.truncated) || observation.truncated === true || merged.truncated,
  })
}

export function pluginSandboxPolicyObservation(instanceKey: string): PluginSandboxPolicyObservation | null {
  return observations.get(instanceKey) ?? null
}

export function clearPluginSandboxPolicyObservation(instanceKey: string): void {
  observations.delete(instanceKey)
}
