/**
 * R3-6a：插件工具执行期间的策略预检观测器。
 *
 * 只包一层 Node 内置模块，调用原函数照常发生，不改变结果、不拦截访问；每次
 * `tool.execute()` 前后由 runner 打开/关闭。它挡不住原生绑定、直接 syscall 或
 * 其他运行时绕过，因此这里的结果只能用于 verify dry-run，不能当安全边界。
 */
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  pluginSandboxAccessDecision,
  type PluginSandboxAccess,
  type PluginSandboxPolicy,
  type PluginSandboxPolicyEvent,
  type PluginSandboxPolicyObservation,
} from './plugin-sandbox-policy.js'

const nodeRequire = createRequire(import.meta.url)
const fsModule = nodeRequire('node:fs') as Record<string, any>
const fsPromises = nodeRequire('node:fs/promises') as Record<string, any>
const netModule = nodeRequire('node:net') as Record<string, any>
const dnsModule = nodeRequire('node:dns') as Record<string, any>
const dnsPromises = nodeRequire('node:dns/promises') as Record<string, any>
const childProcessModule = nodeRequire('node:child_process') as Record<string, any>

let installed = false
let activePolicy: PluginSandboxPolicy | null = null
let active = false
let observing = false
let checks = 0
let wouldDeny = 0
let lastAt = 0
const events: PluginSandboxPolicyEvent[] = []

function normalizedTarget(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString()
  if (raw instanceof URL) {
    try {
      return fileURLToPath(raw)
    } catch {
      return raw.href
    }
  }
  return String(raw ?? '')
}

function eventTarget(raw: unknown): string {
  const value = normalizedTarget(raw)
  return value.length > 220 ? `${value.slice(0, 217)}...` : value
}

function record(access: PluginSandboxAccess, raw: unknown, operation: string): void {
  if (!active || !activePolicy) return
  const policy = activePolicy
  try {
    checks += 1
    const target = eventTarget(raw)
    const decision = pluginSandboxAccessDecision(policy, access, normalizedTarget(raw))
    if (decision.allowed) return
    wouldDeny += 1
    lastAt = Date.now()
    events.push({ access, operation, target, at: lastAt })
    if (events.length > 40) events.splice(0, events.length - 40)
  } catch {
    // 观测器本身绝不能影响插件调用。
  }
}

type PathPicker = (args: any[]) => unknown

function wrap(
  target: Record<string, any>,
  name: string,
  access: PluginSandboxAccess,
  picker: PathPicker,
): void {
  const original = target[name]
  if (typeof original !== 'function') return
  target[name] = function wrapped(this: unknown, ...args: any[]): unknown {
    try {
      const raw = picker(args)
      if (raw !== null && raw !== undefined) record(access, raw, name)
    } catch {
      // 观测失败不改变原调用
    }
    return original.apply(this, args)
  }
}

function wrapPair(
  target: Record<string, any>,
  name: string,
  accessA: PluginSandboxAccess,
  pickerA: PathPicker,
  accessB: PluginSandboxAccess,
  pickerB: PathPicker,
): void {
  const original = target[name]
  if (typeof original !== 'function') return
  target[name] = function wrapped(this: unknown, ...args: any[]): unknown {
    try {
      const rawA = pickerA(args)
      if (rawA !== null && rawA !== undefined) record(accessA, rawA, `${name}[0]`)
      const rawB = pickerB(args)
      if (rawB !== null && rawB !== undefined) record(accessB, rawB, `${name}[1]`)
    } catch {
      // 观测失败不改变原调用
    }
    return original.apply(this, args)
  }
}

const first: PathPicker = (args) => args[0]
const second: PathPicker = (args) => args[1]

function openAccess(flags: unknown): PluginSandboxAccess {
  if (typeof flags === 'number') {
    const constants = fsModule.constants ?? {}
    const writeBits = (constants.O_WRONLY ?? 1) | (constants.O_RDWR ?? 2) | (constants.O_APPEND ?? 1024) | (constants.O_CREAT ?? 64) | (constants.O_TRUNC ?? 512)
    return (flags & writeBits) !== 0 ? 'write' : 'read'
  }
  const text = String(flags ?? '').toLowerCase()
  return text && /[wa+]/.test(text) ? 'write' : 'read'
}

function installFs(target: Record<string, any>): void {
  for (const name of [
    'access', 'accessSync', 'exists', 'existsSync',
    'stat', 'statSync', 'lstat', 'lstatSync',
    'readFile', 'readFileSync', 'readdir', 'readdirSync',
    'readlink', 'readlinkSync', 'realpath', 'realpathSync',
    'opendir', 'opendirSync', 'statfs', 'statfsSync',
    'watch', 'watchFile', 'createReadStream',
  ]) wrap(target, name, 'read', first)

  for (const name of [
    'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync',
    'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync',
    'rm', 'rmSync', 'rmdir', 'rmdirSync', 'unlink', 'unlinkSync',
    'truncate', 'truncateSync', 'chmod', 'chmodSync', 'lchmod', 'lchmodSync',
    'chown', 'chownSync', 'lchown', 'lchownSync',
    'utimes', 'utimesSync', 'lutimes', 'lutimesSync', 'createWriteStream',
  ]) wrap(target, name, 'write', first)

  // open 的读写取决于 flags；不能在调用前假设是读。
  for (const name of ['open', 'openSync']) {
    const original = target[name]
    if (typeof original !== 'function') continue
    target[name] = function wrappedOpen(this: unknown, ...args: any[]): unknown {
      try {
        record(openAccess(args[1]), args[0], name)
      } catch {
        // 观测失败不改变原调用
      }
      return original.apply(this, args)
    }
  }

  wrapPair(target, 'rename', 'write', first, 'write', second)
  wrapPair(target, 'renameSync', 'write', first, 'write', second)
  wrapPair(target, 'cp', 'read', first, 'write', second)
  wrapPair(target, 'cpSync', 'read', first, 'write', second)
  wrapPair(target, 'copyFile', 'read', first, 'write', second)
  wrapPair(target, 'copyFileSync', 'read', first, 'write', second)
  wrapPair(target, 'link', 'read', first, 'write', second)
  wrapPair(target, 'linkSync', 'read', first, 'write', second)
  wrap(target, 'symlink', 'write', second)
  wrap(target, 'symlinkSync', 'write', second)
}

function networkTarget(args: any[]): string | null {
  const value = args[0]
  if (typeof value === 'number') {
    const host = typeof args[1] === 'string' ? args[1] : 'localhost'
    return `${host}:${value}`
  }
  if (!value || typeof value !== 'object') return null
  if (typeof (value as any).path === 'string') return null
  const host = String((value as any).host ?? (value as any).hostname ?? 'localhost')
  const port = (value as any).port
  return port === undefined ? host : `${host}:${port}`
}

function dnsTarget(args: any[]): string | null {
  const value = args[0]
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return null
  return String((value as any).hostname ?? (value as any).host ?? '')
}

function installNetwork(): void {
  const socketProto = netModule.Socket?.prototype
  const originalConnect = socketProto?.connect
  if (socketProto && typeof originalConnect === 'function') {
    socketProto.connect = function wrappedConnect(this: unknown, ...args: any[]): unknown {
      try {
        const target = networkTarget(args)
        if (target) record('network', target, 'net.connect')
      } catch {
        // 观测失败不改变原调用
      }
      return originalConnect.apply(this, args)
    }
  }
  for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolveSoa', 'resolveSrv', 'resolveTxt']) {
    const original = dnsModule[name]
    if (typeof original !== 'function') continue
    dnsModule[name] = function wrappedDns(this: unknown, ...args: any[]): unknown {
      try {
        const target = dnsTarget(args)
        if (target) record('network', target, `dns.${name}`)
      } catch {
        // 观测失败不改变原调用
      }
      return original.apply(this, args)
    }
    if (dnsPromises[name] && typeof dnsPromises[name] === 'function') {
      const originalPromise = dnsPromises[name]
      dnsPromises[name] = function wrappedDnsPromise(this: unknown, ...args: any[]): unknown {
        try {
          const target = dnsTarget(args)
          if (target) record('network', target, `dns.promises.${name}`)
        } catch {
          // 观测失败不改变原调用
        }
        return originalPromise.apply(this, args)
      }
    }
  }
}

function installChildProcess(): void {
  for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
    wrap(childProcessModule, name, 'child-process', first)
  }
}

function installOnce(): void {
  if (installed) return
  installed = true
  installFs(fsModule)
  if (fsModule.promises && fsModule.promises !== fsPromises) installFs(fsModule.promises)
  installFs(fsPromises)
  installNetwork()
  installChildProcess()
  // 让已经/即将通过 ESM named export 取函数的插件模块指向包装后的版本。
  syncBuiltinESMExports()
}

/** runner 在 host apply 之前安装；此后插件 import 的内置模块会拿到包装后的函数。 */
export function installPluginSandboxPolicyObserver(policy: PluginSandboxPolicy): void {
  activePolicy = policy
  installOnce()
}

export function beginPluginSandboxPolicyObservation(): void {
  if (!activePolicy) return
  checks = 0
  wouldDeny = 0
  lastAt = 0
  events.length = 0
  active = true
  observing = true
}

export function endPluginSandboxPolicyObservation(): PluginSandboxPolicyObservation | null {
  if (!activePolicy || !observing) return null
  active = false
  observing = false
  const summary: PluginSandboxPolicyObservation = {
    calls: 1,
    checks,
    wouldDeny,
    lastAt: lastAt || Date.now(),
    events: [...events].slice(-12),
    truncated: events.length > 12,
  }
  return summary
}

/** 测试/诊断用：确认包装是否生效，不暴露原始函数。 */
export function pluginSandboxPolicyObserverInstalled(): boolean {
  return installed
}
