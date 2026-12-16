/**
 * 插件工具的子进程执行通道。
 *
 * 这是「插件进程隔离」的第一阶段：插件 host 仍留在主进程负责路由、模型适配和
 * 页面贡献，但工具的 `execute()` 放到独立 Node 子进程里跑。子进程崩溃、死循环
 * 或退出不会拖垮主服务；父进程按超时或取消信号直接 kill 整个子进程。
 *
 * 常驻 worker：同一插件实例默认复用一个已 apply 的子进程，避免每次工具调用都
 * 重新加载 host；空闲超时或进程异常时回收。并发的多个调用会各拿一个 worker，
 * 单 worker 同一时刻只处理一条请求。
 *
 * 边界：
 * - 常驻 worker 只复用同一个插件实例的 host；插件模块级状态在同一 worker 内保留，
 *   但跨 worker / 跨进程不共享。
 * - 这是运行隔离，不是权限沙箱：默认不走 Windows AppContainer / Job Object，
 *   插件工具继承当前服务账号的文件、网络和子进程权限，只保留崩溃、死循环、
 *   超时和并发回收。真正的文件/网络 OS 沙箱只用于 `project.exec` 的桌面端
 *   本机项目命令。
 * - 插件工具的路由、模型 adapter、页面仍由主进程 host 提供；本通道只隔离工具调用。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EC, EabError } from '@eab/domain'
import { openDatabase, type Db } from '@eab/storage'
import type { PluginScope } from './plugin-scope.js'
import type { PluginDatabaseReadTable, PluginDatabaseWriteTarget } from './plugin-capabilities.js'
import { pluginSandboxCapacity } from './plugin-sandbox-capacity.js'
import { createPluginDbBroker, type PluginDbBroker } from './plugin-sandbox-db-broker.js'
import {
  appContainerEsmLoaderUrl,
  cleanupWindowsAppContainerState,
  pluginSandboxOsModeFor,
  pluginSandboxRunnerBundlePath,
  prepareWindowsAppContainerSpec,
  windowsAppContainerRun,
  type PluginSandboxOsMode,
} from './plugin-sandbox-appcontainer.js'
import { windowsJobWrapperPath, windowsPowerShellPath } from './plugin-sandbox-job.js'
import type { PluginSandboxPolicy } from './plugin-sandbox-policy.js'
import {
  clearPluginSandboxPolicyObservation,
  recordPluginSandboxPolicyObservation,
  type PluginSandboxPolicyObservation,
} from './plugin-sandbox-policy.js'

export interface PluginToolSandboxSpec {
  readonly dbPath: string
  readonly dataRoot: string
  readonly instanceKey: string
  readonly companyId: string
  readonly scope: PluginScope
  /** 插件记录已经是纯数据，父进程直接序列化给子进程。 */
  readonly record: Record<string, unknown>
  readonly hostEntry: string
  /** 清单能力映射后的真实文件/网络边界；未声明时为 null。 */
  readonly policy?: PluginSandboxPolicy | null
  /** 走父进程数据库代理：worker 不直接拿 eab.db 文件，也不需要 SQLite sidecar 权限。 */
  readonly dbProxy?: boolean
  /** 清单声明的数据库读表；null 表示未声明 database，沿用旧读面。 */
  readonly databaseRead?: readonly PluginDatabaseReadTable[] | null
  /** 清单声明的数据库写目标；null 表示未声明 database，沿用旧写权限。 */
  readonly databaseWrite?: readonly PluginDatabaseWriteTarget[] | null
}

export interface SandboxRun {
  readonly promise: Promise<unknown>
  /** 幂等终止；超时、取消、调用完成都安全。 */
  readonly cancel: () => void
}

interface SandboxEnvelope {
  readonly eabSandbox: true
  readonly id?: unknown
  readonly ok: boolean
  readonly fatal?: boolean
  readonly result?: unknown
  readonly policy?: PluginSandboxPolicyObservation
  readonly error?: { message?: string; stack?: string; code?: string }
}

interface PendingRequest {
  readonly id: string
  readonly toolName: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  readonly timer: ReturnType<typeof setTimeout> | null
}

interface WorkerHandle {
  readonly key: string
  readonly spec: PluginToolSandboxSpec
  readonly child: ChildProcessWithoutNullStreams
  readonly startedAt: number
  readonly generation: number
  readonly db: Db | null
  readonly dbBroker: PluginDbBroker | null
  resourcesClosed: boolean
  lastUsedAt: number
  stderr: string
  stdout: string
  busy: boolean
  dead: boolean
  idleTimer: ReturnType<typeof setTimeout> | null
  pending: PendingRequest | null
}

interface QueuedRun {
  readonly spec: PluginToolSandboxSpec
  readonly toolName: string
  readonly args: Record<string, unknown>
  readonly exec: Record<string, unknown>
  readonly start: () => void
  readonly reject: (error: unknown) => void
}

const RUNNER_PATH = fileURLToPath(new URL('./plugin-sandbox-runner.ts', import.meta.url))
const TSX_CLI_PATH = fileURLToPath(new URL('../../../../node_modules/tsx/dist/cli.mjs', import.meta.url))
const MAX_IDLE_WORKERS = 4
const DEFAULT_IDLE_MS = 30_000
/**
 * 子进程只继承运行所需的系统环境，不继承服务端的密钥变量。
 * 插件需要的业务配置从自己的 DSH_HOME 读取，不应依赖主进程环境变量。
 */
const WORKER_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR',
  'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
  'OS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'NUMBER_OF_PROCESSORS',
  'USERNAME', 'USERDOMAIN', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'PSModulePath', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
] as const
let requestSeq = 0

/** 插件工具 worker 的 OS 限额模式；声明能力的实例在 Windows 上进 AppContainer。 */
export function pluginSandboxOsMode(policy: PluginSandboxPolicy | null = null): PluginSandboxOsMode {
  return pluginSandboxOsModeFor(policy)
}

export function pluginSandboxMemoryMb(): number {
  return pluginSandboxCapacity().workerMemoryMb
}

/** 单个 worker 进程树的用户态 CPU 时间上限；自适应后由 vCPU 推导，仍可显式覆盖。 */
export function pluginSandboxCpuSeconds(): number {
  return pluginSandboxCapacity().cpuSeconds
}

/** 单个 worker 进程树内允许的活动进程数（含 worker 自己）。 */
export function pluginSandboxProcessLimit(): number {
  return pluginSandboxCapacity().processLimit
}

/** 全局同时在世（含空闲）的插件 worker 上限。 */
export function pluginSandboxMaxWorkers(): number {
  return pluginSandboxCapacity().maxWorkers
}

/** 单个插件实例同时在世（含空闲）的 worker 上限，不能超过全局上限。 */
export function pluginSandboxMaxInstanceWorkers(): number {
  return pluginSandboxCapacity().maxInstanceWorkers
}

function pluginWorkerEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of WORKER_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  Object.assign(env, extra)
  return env
}

const workers = new Set<WorkerHandle>()
const idleByKey = new Map<string, WorkerHandle[]>()
/** 超过实例/全局 worker 上限的调用在这里排队，等有 worker 释放或被回收后再启动。 */
const runQueue: QueuedRun[] = []
let pumping = false
/** 插件实例的代码代际：热重载后递增，旧 worker 执行完当前请求即退休。 */
const generations = new Map<string, number>()

function specKey(spec: PluginToolSandboxSpec): string {
  return `${spec.instanceKey}\u0000${spec.dbPath}`
}

function instanceWorkerCount(instanceKey: string): number {
  let count = 0
  for (const worker of workers) {
    if (worker.spec.instanceKey === instanceKey) count += 1
  }
  return count
}

function hasUsableIdle(spec: PluginToolSandboxSpec): boolean {
  const list = idleByKey.get(specKey(spec))
  if (!list) return false
  return list.some((worker) => !worker.dead && workerIsCurrent(worker))
}

function canStartRun(spec: PluginToolSandboxSpec): boolean {
  const idle = hasUsableIdle(spec)
  if (!idle && workers.size >= pluginSandboxMaxWorkers()) return false
  if (!idle && instanceWorkerCount(spec.instanceKey) >= pluginSandboxMaxInstanceWorkers()) return false
  return true
}

function pumpQueue(): void {
  if (pumping) return
  pumping = true
  try {
    while (runQueue.length > 0) {
      // 队首可能只是某个实例到达上限；不能让它挡住其他实例已经可启动的调用。
      const index = runQueue.findIndex((entry) => canStartRun(entry.spec))
      if (index < 0) break
      const entry = runQueue.splice(index, 1)[0]!
      entry.start()
    }
  } finally {
    pumping = false
  }
}

function idleTtlMs(): number {
  const raw = Number(process.env.EAB_PLUGIN_TOOL_WORKER_IDLE_MS ?? DEFAULT_IDLE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

function instanceGeneration(instanceKey: string): number {
  return generations.get(instanceKey) ?? 0
}

function workerIsCurrent(worker: WorkerHandle): boolean {
  return worker.generation === instanceGeneration(worker.spec.instanceKey)
}

function parseEnvelope(line: string): SandboxEnvelope | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const envelope = value as Record<string, unknown>
  if (envelope.eabSandbox !== true || typeof envelope.ok !== 'boolean') return null
  return envelope as unknown as SandboxEnvelope
}

function removeFromIdle(worker: WorkerHandle): void {
  const list = idleByKey.get(worker.key)
  if (!list) return
  const index = list.indexOf(worker)
  if (index >= 0) list.splice(index, 1)
  if (list.length === 0) idleByKey.delete(worker.key)
}

function markDead(worker: WorkerHandle): void {
  if (worker.dead) return
  worker.dead = true
  workers.delete(worker)
  removeFromIdle(worker)
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer)
    worker.idleTimer = null
  }
  if (!worker.resourcesClosed) {
    worker.resourcesClosed = true
    try { worker.dbBroker?.close() } catch { /* 目录可能已被清理 */ }
    try { worker.db?.close() } catch { /* 连接可能已随进程关闭 */ }
  }
}

function rejectPending(worker: WorkerHandle, error: unknown): void {
  const pending = worker.pending
  if (!pending) return
  worker.pending = null
  worker.busy = false
  if (pending.timer) clearTimeout(pending.timer)
  pending.reject(error)
}

function killWorker(worker: WorkerHandle): void {
  if (worker.dead) return
  markDead(worker)
  try {
    worker.child.kill('SIGKILL')
  } catch {
    // 进程已经退出
  }
  rejectPending(
    worker,
    new EabError(EC.CANCELLED, '插件工具子进程已终止', {
      details: { pluginId: worker.spec.instanceKey, pid: worker.child.pid ?? null },
    }),
  )
  pumpQueue()
}

function handleEnvelope(worker: WorkerHandle, line: string): void {
  const envelope = parseEnvelope(line)
  const pending = worker.pending
  if (!envelope || !pending) return
  if (envelope.id === undefined || String(envelope.id) !== pending.id) return
  worker.pending = null
  worker.busy = false
  if (pending.timer) clearTimeout(pending.timer)
  if (envelope.policy) recordPluginSandboxPolicyObservation(worker.spec.instanceKey, envelope.policy)
  if (envelope.ok) {
    pending.resolve(envelope.result)
    return
  }
  pending.reject(
    new EabError(EC.UPSTREAM, envelope.error?.message || '插件工具子进程执行失败', {
      details: {
        pluginId: worker.spec.instanceKey,
        tool: pending.toolName,
        sandbox: true,
        code: envelope.error?.code ?? 'EAB_PLUGIN_SANDBOX',
        stderr: worker.stderr.slice(-2_000),
      },
    }),
  )
  // host 启动失败等进程级错误：直接收掉，避免下一条请求继续撞同一个坏 worker。
  if (envelope.fatal) killWorker(worker)
}

function createWorker(spec: PluginToolSandboxSpec): WorkerHandle {
  const proxySpec: PluginToolSandboxSpec = { ...spec, dbProxy: true }
  const appContainer = pluginSandboxOsMode(spec.policy) === 'windows-appcontainer'
  const prepared = appContainer && spec.policy ? prepareWindowsAppContainerSpec(proxySpec, spec.policy) : null
  const runSpec = prepared ? prepared.spec : proxySpec
  const runPolicy = prepared ? prepared.policy : spec.policy
  const runnerBundle = appContainer ? pluginSandboxRunnerBundlePath() : null
  if (appContainer && !runnerBundle) {
    throw new EabError(EC.UPSTREAM, '插件工具子进程 AppContainer runner 尚未打包', {
      details: { pluginId: spec.instanceKey, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_RUNNER' },
    })
  }
  if (!appContainer && (!existsSync(RUNNER_PATH) || !existsSync(TSX_CLI_PATH))) {
    throw new EabError(EC.UPSTREAM, '插件工具 worker runner 不存在，无法启动独立执行', {
      details: { pluginId: spec.instanceKey, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_RUNNER' },
    })
  }
  if (appContainer && !spec.policy) {
    throw new EabError(EC.UPSTREAM, '插件工具子进程缺少能力声明，不能进入强制边界', {
      details: { pluginId: spec.instanceKey, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_POLICY' },
    })
  }
  // AppContainer 用单文件 runner；Node 必须跳过 realpath，否则会去读盘符根和
  // `.eab-dev` 这类没有授予 AppContainer SID 的祖先目录。
  const childArgs = appContainer
    ? ['--import', appContainerEsmLoaderUrl(), '--preserve-symlinks', '--preserve-symlinks-main', runnerBundle!]
    : [TSX_CLI_PATH, RUNNER_PATH]
  // 每个 worker 独立 RPC 目录；worker 不再直接打开 eab.db，SQLite 写/边车都只发生在父进程。
  const db = openDatabase({ path: runSpec.dbPath })
  const dbRpcDir = join(runSpec.dataRoot, '.eab-db-rpc', randomUUID())
  const dbBroker = createPluginDbBroker(db, dbRpcDir, {
    companyId: runSpec.companyId,
    userId: runSpec.scope.kind === 'user' ? runSpec.scope.userId : null,
    scope: runSpec.scope.kind,
    databaseRead: runSpec.databaseRead,
    databaseWrite: runSpec.databaseWrite,
  })
  const baseEnv = {
    EAB_PLUGIN_SANDBOX_CHILD: '1',
    EAB_PLUGIN_SANDBOX_DB: runSpec.dbPath,
    EAB_PLUGIN_DB_RPC_DIR: dbRpcDir,
    EAB_PLUGIN_DB_RPC_TIMEOUT_MS: '15000',
  }
  const appRun = appContainer ? windowsAppContainerRun(runSpec, runPolicy!, runPolicy!.childProcess) : null
  const child = appContainer
    ? spawn(windowsPowerShellPath()!, [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        appRun!.wrapperPath,
      ], {
        cwd: runSpec.record.dir ? String(runSpec.record.dir) : runSpec.dataRoot,
        env: pluginWorkerEnv({
          ...baseEnv,
          ...appRun!.env,
          EAB_JOB_CHILD_EXE: appRun!.env.EAB_JOB_CHILD_EXE || process.execPath,
          EAB_JOB_CHILD_ARGS: childArgs.join('\u001f'),
          EAB_JOB_MEMORY_MB: String(pluginSandboxMemoryMb()),
          EAB_JOB_CPU_SECONDS: String(pluginSandboxCpuSeconds()),
          EAB_JOB_PROCESS_LIMIT: String(pluginSandboxProcessLimit()),
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    : pluginSandboxOsMode(spec.policy) === 'windows-job'
      ? spawn(windowsPowerShellPath()!, [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          windowsJobWrapperPath(),
        ], {
          cwd: process.cwd(),
          env: pluginWorkerEnv({
            ...baseEnv,
            EAB_JOB_CHILD_EXE: process.execPath,
            EAB_JOB_CHILD_ARGS: childArgs.join('\u001f'),
            EAB_JOB_MEMORY_MB: String(pluginSandboxMemoryMb()),
            EAB_JOB_CPU_SECONDS: String(pluginSandboxCpuSeconds()),
            EAB_JOB_PROCESS_LIMIT: String(pluginSandboxProcessLimit()),
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn(process.execPath, childArgs, {
          cwd: process.cwd(),
          env: pluginWorkerEnv(baseEnv),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
  const worker: WorkerHandle = {
    key: specKey(runSpec),
    spec: runSpec,
    child,
    startedAt: Date.now(),
    generation: instanceGeneration(runSpec.instanceKey),
    db,
    dbBroker,
    resourcesClosed: false,
    lastUsedAt: Date.now(),
    stderr: '',
    stdout: '',
    busy: false,
    dead: false,
    idleTimer: null,
    pending: null,
  }
  workers.add(worker)
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    worker.stderr = `${worker.stderr}${chunk}`.slice(-8_000)
  })
  child.stdout.on('data', (chunk: string) => {
    worker.stdout = `${worker.stdout}${chunk}`
    // 插件可能绕过 console 直接写 stdout；协议行之外的内容直接丢弃，不让缓冲区无限增长。
    if (worker.stdout.length > 1_000_000 && worker.stdout.indexOf('\n') < 0) {
      worker.stdout = worker.stdout.slice(-64_000)
    }
    let newline = worker.stdout.indexOf('\n')
    while (newline >= 0) {
      const line = worker.stdout.slice(0, newline).trim()
      worker.stdout = worker.stdout.slice(newline + 1)
      newline = worker.stdout.indexOf('\n')
      if (!line) continue
      if (worker.dbBroker?.handle(line)) continue
      handleEnvelope(worker, line)
    }
  })
  child.on('error', (error) => {
    const current = worker.pending
    rejectPending(
      worker,
      new EabError(EC.UPSTREAM, `插件工具子进程启动失败：${error.message}`, {
        details: { pluginId: runSpec.instanceKey, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_SPAWN' },
      }),
    )
    if (current) killWorker(worker)
    else markDead(worker)
  })
  child.on('exit', (code, signal) => {
    if (worker.dead) return
    const detail = worker.stderr.trim().slice(-2_000)
    const message = `插件工具子进程提前退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）${detail ? `：${detail}` : ''}`
    rejectPending(
      worker,
      new EabError(EC.UPSTREAM, message, {
        details: { pluginId: runSpec.instanceKey, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_EXIT' },
      }),
    )
    markDead(worker)
  })
  child.stdin.on('error', () => undefined)
  return worker
}

function runOnWorker(
  worker: WorkerHandle,
  toolName: string,
  args: Record<string, unknown>,
  exec: Record<string, unknown>,
  warmup = false,
): Promise<unknown> {
  if (worker.dead) {
    return Promise.reject(
      new EabError(EC.UPSTREAM, '插件工具子进程已经退出', {
        details: { pluginId: worker.spec.instanceKey, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_EXIT' },
      }),
    )
  }
  if (worker.busy || worker.pending) {
    return Promise.reject(
      new EabError(EC.UPSTREAM, '插件工具子进程正忙，不能同时执行两条请求', {
        details: { pluginId: worker.spec.instanceKey, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_BUSY' },
      }),
    )
  }
  worker.busy = true
  return new Promise<unknown>((resolve, reject) => {
    const id = `sandbox-${Date.now()}-${requestSeq += 1}`
    const timer = null
    worker.pending = { id, toolName, resolve, reject, timer }
    const payload = JSON.stringify({ id, toolName, args, exec, spec: worker.spec, ...(warmup ? { warmup: true } : {}) })
    worker.child.stdin.write(`${payload}\n`, (error) => {
      if (!error || !worker.pending) return
      const pending = worker.pending
      worker.pending = null
      worker.busy = false
      pending.reject(
        new EabError(EC.UPSTREAM, `插件工具请求写入子进程失败：${error.message}`, {
          details: { pluginId: worker.spec.instanceKey, tool: toolName, sandbox: true, code: 'EAB_PLUGIN_SANDBOX_WRITE' },
        }),
      )
    })
  })
}

function scheduleIdleKill(worker: WorkerHandle): void {
  const ttl = idleTtlMs()
  if (!worker.idleTimer) {
    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null
      if (!worker.busy && !worker.pending) killWorker(worker)
    }, ttl)
    worker.idleTimer.unref?.()
  }
}

function trimIdleWorkers(): void {
  const idle = [...idleByKey.values()].flat()
  const cap = Math.min(MAX_IDLE_WORKERS, pluginSandboxMaxWorkers())
  if (idle.length <= cap) return
  idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  for (const worker of idle.slice(0, idle.length - cap)) killWorker(worker)
}

function releaseWorker(worker: WorkerHandle): void {
  try {
    worker.busy = false
    if (worker.dead) return
    // 插件热重载后旧 worker 允许把当前请求跑完，但不再回到空闲池。
    if (!workerIsCurrent(worker)) {
      killWorker(worker)
      return
    }
    if (!idleTtlMs()) {
      killWorker(worker)
      return
    }
    worker.lastUsedAt = Date.now()
    const list = idleByKey.get(worker.key) ?? []
    // 同一实例只留一个空闲 worker；并发调用产生的额外进程直接回收。
    if (list.length > 0) {
      killWorker(worker)
      return
    }
    list.push(worker)
    idleByKey.set(worker.key, list)
    scheduleIdleKill(worker)
    trimIdleWorkers()
  } finally {
    pumpQueue()
  }
}

function acquireWorker(spec: PluginToolSandboxSpec): WorkerHandle {
  const key = specKey(spec)
  const list = idleByKey.get(key)
  while (list && list.length > 0) {
    const worker = list.pop()!
    if (list.length === 0) idleByKey.delete(key)
    if (worker.dead) continue
    if (!workerIsCurrent(worker)) {
      killWorker(worker)
      continue
    }
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer)
      worker.idleTimer = null
    }
    worker.lastUsedAt = Date.now()
    return worker
  }
  return createWorker(spec)
}

/** 预热节流：同一实例同一工具 90 秒内只预热一次，避免每轮工具装配都起进程。 */
const prewarmAt = new Map<string, number>()

/**
 * 预热插件 worker：spawn 子进程并把 host apply 完，之后正式调用直接复用。
 *
 * 首次调用插件时子进程要启动 Node、解包插件、读配置、apply 全部接口，
 * 实测 10–18 秒，正好卡在原来的 10 秒注册等待上，于是第一次调用必失败一次。
 * 预热发生在“本轮工具表装配”时（模型还在生成回答），把这段时间重叠掉。
 * 失败一律静默：预热只是加速，不能因为它让正常调用失败。
 */
export function prewarmPluginToolSandbox(spec: PluginToolSandboxSpec, toolName: string): void {
  if (process.env.EAB_PLUGIN_TOOL_SANDBOX === 'off') return
  const instanceKey = specKey(spec)
  const key = `${instanceKey}::${toolName}`
  const now = Date.now()
  const last = prewarmAt.get(key)
  if (last !== undefined && now - last < 90_000) return
  // 已经有空闲且同代的 worker：host 已经 apply 过，无需再起一个。
  if ((idleByKey.get(instanceKey) ?? []).some((worker) => !worker.dead && workerIsCurrent(worker))) {
    prewarmAt.set(key, now)
    return
  }
  prewarmAt.set(key, now)
  let worker: WorkerHandle
  try {
    worker = createWorker(spec)
  } catch {
    prewarmAt.delete(key)
    return
  }
  const handle = worker
  const guard = setTimeout(() => {
    if (!handle.dead) killWorker(handle)
  }, 45_000)
  guard.unref?.()
  runOnWorker(handle, toolName, {}, {}, true).then(
    () => {
      clearTimeout(guard)
      releaseWorker(handle)
    },
    () => {
      clearTimeout(guard)
      killWorker(handle)
    },
  )
}

export function pluginSandboxPoolStats(): { idle: number; busy: number; total: number; queued: number } {
  let idle = 0
  for (const list of idleByKey.values()) idle += list.length
  return { idle, busy: workers.size - idle, total: workers.size, queued: runQueue.length }
}

/** 某个插件实例自己的 worker 数，供控制台插件详情显示，不暴露全局其他实例。 */
export function pluginSandboxWorkerStats(instanceKey: string): { idle: number; busy: number; total: number; queued: number } {
  let idle = 0
  let busy = 0
  for (const worker of workers) {
    if (worker.spec.instanceKey !== instanceKey) continue
    if (worker.busy || worker.pending) busy += 1
    else idle += 1
  }
  let queued = 0
  for (const entry of runQueue) {
    if (entry.spec.instanceKey === instanceKey) queued += 1
  }
  return { idle, busy, total: idle + busy, queued }
}

/**
 * 插件热重载/停用/卸载时作废该实例的 worker。
 *
 * 空闲 worker 立即回收；正在执行请求的 worker 不中途打断，让调用拿到旧代码的
 * 这次结果，结束后自行退休。新调用从下一代 worker 开始，不会复用旧代码。
 */
export function invalidatePluginSandboxWorkers(instanceKey: string): void {
  // 热重载可能改清单能力；旧的预检口径不能继续挂在新实例上。
  clearPluginSandboxPolicyObservation(instanceKey)
  generations.set(instanceKey, instanceGeneration(instanceKey) + 1)
  for (const worker of [...workers]) {
    if (worker.spec.instanceKey !== instanceKey) continue
    if (worker.busy || worker.pending) {
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer)
        worker.idleTimer = null
      }
      removeFromIdle(worker)
      continue
    }
    killWorker(worker)
  }
}

const stateCleanupTimers = new Map<string, NodeJS.Timeout>()

/**
 * 卸载/停用后延迟清掉该实例的 AppContainer staging 和 profile。
 *
 * 旧 worker 可能仍在执行本次请求：等它退出后再删目录和 profile，避免把运行中的
 * worker 的读取根删掉。等待超过 4 分钟仍忙则放弃，留给下一次启动清扫。
 */
export function schedulePluginSandboxInstanceStateCleanup(
  instanceKey: string,
  stagingRoot?: string,
): void {
  if (process.platform !== 'win32' || stateCleanupTimers.has(instanceKey)) return
  let attempts = 0
  const check = (): void => {
    stateCleanupTimers.delete(instanceKey)
    if (pluginSandboxWorkerStats(instanceKey).total > 0) {
      if (attempts >= 120) return
      attempts += 1
      const timer = setTimeout(check, 2_000)
      timer.unref()
      stateCleanupTimers.set(instanceKey, timer)
      return
    }
    const result = cleanupWindowsAppContainerState(instanceKey, { stagingRoot })
    if (result.error) {
      console.warn(`[eab] AppContainer 清理未完成：${instanceKey} ${result.error}`)
    }
  }
  check()
}

/** 测试/关机用：回收所有 idle 和 busy 子进程，并拒绝还在排队的调用。 */
export function shutdownPluginSandboxWorkers(): void {
  for (const entry of runQueue.splice(0)) {
    entry.reject(new EabError(EC.CANCELLED, '插件工具执行已取消'))
  }
  for (const worker of [...workers]) {
    clearPluginSandboxPolicyObservation(worker.spec.instanceKey)
    killWorker(worker)
  }
  idleByKey.clear()
}

process.once('exit', () => {
  for (const worker of workers) {
    try {
      worker.child.kill('SIGKILL')
    } catch {
      // 父进程退出阶段，忽略
    }
  }
})

/**
 * 一次性 worker：调用方只执行一条工具，结束后立刻回收。测试和排障用。
 */
export function startPluginToolInSandbox(
  toolName: string,
  args: Record<string, unknown>,
  exec: Record<string, unknown>,
  spec: PluginToolSandboxSpec,
): SandboxRun {
  let worker: WorkerHandle | null = null
  let cancelled = false
  const promise = (async () => {
    worker = createWorker(spec)
    if (cancelled) {
      killWorker(worker)
      throw new EabError(EC.CANCELLED, '插件工具执行已取消')
    }
    try {
      return await runOnWorker(worker, toolName, args, exec)
    } finally {
      if (worker) killWorker(worker)
    }
  })()
  return {
    promise,
    cancel: () => {
      cancelled = true
      if (worker) killWorker(worker)
    },
  }
}

/**
 * 常驻 worker：同一实例复用已 apply 的 host；并发调用先看实例/全局 worker
 * 上限，超出的请求排队，等前面的 worker 释放后再启动。父进程的并发位、trace
 * 和超时仍在 `executePluginTool`。
 */
export function runPluginToolInSandbox(
  toolName: string,
  args: Record<string, unknown>,
  exec: Record<string, unknown>,
  spec: PluginToolSandboxSpec,
): SandboxRun {
  let worker: WorkerHandle | null = null
  let queued: QueuedRun | null = null
  let cancelled = false
  let settleReject: ((error: unknown) => void) | null = null

  const promise = new Promise<unknown>((resolve, reject) => {
    settleReject = reject
    const start = () => {
      if (cancelled) {
        reject(new EabError(EC.CANCELLED, '插件工具执行已取消'))
        return
      }
      try {
        const acquired = acquireWorker(spec)
        worker = acquired
        if (cancelled) {
          killWorker(acquired)
          reject(new EabError(EC.CANCELLED, '插件工具执行已取消'))
          return
        }
        runOnWorker(acquired, toolName, args, exec).then(
          (value) => resolve(value),
          (error) => reject(error),
        ).finally(() => {
          const current = worker
          worker = null
          if (current) releaseWorker(current)
        })
      } catch (error) {
        reject(error)
      }
    }
    const entry: QueuedRun = { spec, toolName, args, exec, start, reject }
    queued = entry
    runQueue.push(entry)
    pumpQueue()
  })

  return {
    promise,
    cancel: () => {
      cancelled = true
      if (worker) {
        killWorker(worker)
        worker = null
        return
      }
      if (queued) {
        const index = runQueue.indexOf(queued)
        if (index >= 0) runQueue.splice(index, 1)
        queued = null
        settleReject?.(new EabError(EC.CANCELLED, '插件工具执行已取消'))
        pumpQueue()
      }
    },
  }
}
