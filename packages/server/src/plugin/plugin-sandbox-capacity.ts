/**
 * 插件 worker 的自适应容量。
 *
 * 目标不是把机器跑满，而是先给主服务、SQLite、模型代理和操作系统留出余量，
 * 再把剩下的 CPU 与内存换成 worker 上限。容器里必须优先信 cgroup 配额，
 * 不能直接用宿主机看到的核数和内存。
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'

export type PluginSandboxCapacityMode = 'auto' | 'fixed'

export interface PluginSandboxCapacity {
  readonly mode: PluginSandboxCapacityMode
  /** 实际可用于并发计算的 vCPU，容器内取 cgroup 配额。 */
  readonly vcpu: number
  /** 实际可用于进程的内存，容器内取 cgroup 限额。 */
  readonly totalMemoryMb: number
  readonly maxWorkers: number
  readonly maxInstanceWorkers: number
  readonly workerMemoryMb: number
  readonly cpuSeconds: number
  readonly processLimit: number
}

export interface PluginSandboxCapacityInput {
  readonly vcpu: number
  readonly totalMemoryMb: number
  readonly env?: NodeJS.ProcessEnv
}

export interface SystemProfile {
  readonly vcpu: number
  readonly totalMemoryMb: number
  readonly cpuSource: 'cgroup' | 'os'
  readonly memorySource: 'cgroup' | 'os'
}

const DEFAULT_MAX_WORKERS = 8
const DEFAULT_MAX_INSTANCE_WORKERS = 2
const DEFAULT_WORKER_MEMORY_MB = 768
const DEFAULT_CPU_SECONDS = 300
const DEFAULT_PROCESS_LIMIT = 16

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return null
  }
}

function cgroupCpuLimit(): number | null {
  const v2 = readText('/sys/fs/cgroup/cpu.max')
  if (v2) {
    const [quota, period] = v2.split(/\s+/)
    if (quota && quota !== 'max' && period) {
      const value = Number(quota) / Number(period)
      if (Number.isFinite(value) && value > 0) return Math.max(1, Math.floor(value))
    }
  }
  const quota = Number(readText('/sys/fs/cgroup/cpu/cpu.cfs_quota_us') ?? '')
  const period = Number(readText('/sys/fs/cgroup/cpu/cpu.cfs_period_us') ?? '')
  if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) {
    return Math.max(1, Math.floor(quota / period))
  }
  return null
}

function cgroupMemoryMb(): number | null {
  for (const path of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    const raw = readText(path)
    if (!raw || raw === 'max') continue
    const bytes = Number(raw)
    // 老版本 v1 的“不限”会写成接近 2^63 的数，不能当成真实内存。
    if (Number.isFinite(bytes) && bytes > 0 && bytes < 2 ** 50) {
      return Math.max(1, Math.floor(bytes / 1024 / 1024))
    }
  }
  return null
}

let detectedProfile: SystemProfile | null = null

/** 探测当前进程实际能用的 CPU 和内存；每次进程启动只读一次 cgroup。 */
export function detectSystemProfile(): SystemProfile {
  if (detectedProfile) return detectedProfile
  const osVcpu = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
  const cgroupVcpu = cgroupCpuLimit()
  const cgroupMemory = cgroupMemoryMb()
  const osMemoryMb = Math.floor(os.totalmem() / 1024 / 1024)
  detectedProfile = {
    vcpu: Math.max(1, Math.min(osVcpu || 1, cgroupVcpu ?? Number.MAX_SAFE_INTEGER)),
    totalMemoryMb: Math.max(512, Math.min(osMemoryMb, cgroupMemory ?? Number.MAX_SAFE_INTEGER)),
    cpuSource: cgroupVcpu ? 'cgroup' : 'os',
    memorySource: cgroupMemory ? 'cgroup' : 'os',
  }
  return detectedProfile
}

function workerMemoryMbFor(totalMemoryMb: number): number {
  if (totalMemoryMb < 8 * 1024) return 512
  if (totalMemoryMb <= 32 * 1024) return 768
  if (totalMemoryMb <= 128 * 1024) return 1024
  return 1536
}

function positiveEnv(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = Number(env[name] ?? '')
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null
}

/**
 * 纯函数：给定机器规格和环境变量，算出插件 worker 容量。
 * 优先级：单项环境变量 > 自动值；`EAB_PLUGIN_TOOL_CAPACITY=fixed` 时退回旧固定值。
 */
export function computePluginSandboxCapacity(input: PluginSandboxCapacityInput): PluginSandboxCapacity {
  const vcpu = Math.max(1, Math.floor(input.vcpu || 1))
  const totalMemoryMb = Math.max(512, Math.floor(input.totalMemoryMb || 512))
  const env = input.env ?? {}
  const mode: PluginSandboxCapacityMode =
    String(env.EAB_PLUGIN_TOOL_CAPACITY ?? '').toLowerCase() === 'fixed' ? 'fixed' : 'auto'

  let maxWorkers = DEFAULT_MAX_WORKERS
  let maxInstanceWorkers = DEFAULT_MAX_INSTANCE_WORKERS
  let workerMemoryMb = DEFAULT_WORKER_MEMORY_MB
  let cpuSeconds = DEFAULT_CPU_SECONDS
  let processLimit = DEFAULT_PROCESS_LIMIT

  if (mode === 'auto') {
    workerMemoryMb = workerMemoryMbFor(totalMemoryMb)
    const reserveMb = Math.max(1024, Math.round(totalMemoryMb * 0.25))
    const workerBudgetMb = Math.max(workerMemoryMb, totalMemoryMb - reserveMb)
    const coreBudget = Math.floor(vcpu / 2)
    const memoryBudget = Math.floor(workerBudgetMb / workerMemoryMb)
    maxWorkers = clamp(Math.min(coreBudget, memoryBudget), 1, 32)
    maxInstanceWorkers = clamp(Math.floor(maxWorkers / 4), 1, 4)
    cpuSeconds = clamp(vcpu * 60, 300, 3_600)
    processLimit = clamp(vcpu, 8, 64)
  }

  maxWorkers = clamp(positiveEnv(env, 'EAB_PLUGIN_TOOL_WORKER_MAX') ?? maxWorkers, 1, 64)
  maxInstanceWorkers = clamp(
    positiveEnv(env, 'EAB_PLUGIN_TOOL_WORKER_INSTANCE_MAX') ?? Math.min(maxInstanceWorkers, maxWorkers),
    1,
    maxWorkers,
  )
  workerMemoryMb = clamp(positiveEnv(env, 'EAB_PLUGIN_TOOL_WORKER_MEMORY_MB') ?? workerMemoryMb, 128, 8_192)
  cpuSeconds = clamp(positiveEnv(env, 'EAB_PLUGIN_TOOL_WORKER_CPU_SECONDS') ?? cpuSeconds, 1, 3_600)
  processLimit = clamp(positiveEnv(env, 'EAB_PLUGIN_TOOL_WORKER_PROCESS_LIMIT') ?? processLimit, 1, 256)

  return {
    mode,
    vcpu,
    totalMemoryMb,
    maxWorkers,
    maxInstanceWorkers,
    workerMemoryMb,
    cpuSeconds,
    processLimit,
  }
}

/** 当前进程的容量；每次调用都重新应用环境变量，测试可临时覆盖。 */
export function pluginSandboxCapacity(): PluginSandboxCapacity {
  const profile = detectSystemProfile()
  return computePluginSandboxCapacity({
    vcpu: profile.vcpu,
    totalMemoryMb: profile.totalMemoryMb,
    env: process.env,
  })
}

/** 启动日志用的一行摘要。 */
export function pluginSandboxCapacitySummary(capacity = pluginSandboxCapacity()): string {
  const memoryGb = Math.round((capacity.totalMemoryMb / 1024) * 10) / 10
  return `${capacity.mode === 'fixed' ? '固定容量' : '自动容量'}：${capacity.vcpu} vCPU / ${memoryGb}GB → worker ${capacity.maxWorkers}（实例 ${capacity.maxInstanceWorkers}）· ${capacity.workerMemoryMb}MB · CPU ${capacity.cpuSeconds}s · 进程 ${capacity.processLimit}`
}
