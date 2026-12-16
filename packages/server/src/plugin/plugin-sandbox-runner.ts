/**
 * 插件工具子进程 runner。
 *
 * 常驻模式：stdin 可以连续下发多条请求，host 只 apply 一次，工具跨调用复用同一
 * 子进程；每条回包带请求 id，父进程按 id 配对。stdin 结束时正常退出。
 *
 * 协议仍只认 `eabSandbox:true` 的 JSON 行；插件自己的 console 输出全部赶到
 * stderr，避免污染 stdout。
 */
import { createInterface } from 'node:readline'
import { openDatabase, type Db } from '@eab/storage'
import { startPluginHostForSandbox } from './plugin-host.js'
import { pluginToolRegistration } from './plugin-tools.js'
import type { PluginRecord } from '../plugins.js'
import type { PluginScope } from './plugin-scope.js'
import { createPluginDbProxy } from './plugin-sandbox-db-proxy.js'
import { pluginSandboxPolicyForRecord, type PluginSandboxPolicy } from './plugin-sandbox-policy.js'
import {
  beginPluginSandboxPolicyObservation,
  endPluginSandboxPolicyObservation,
  installPluginSandboxPolicyObserver,
} from './plugin-sandbox-policy-observer.js'

interface SandboxRequest {
  id: string
  toolName: string
  args: Record<string, unknown>
  exec: Record<string, unknown>
  /** 预热：只做 host apply + 等工具注册，不执行工具，用于首个真调用不再吃冷启动。 */
  warmup?: boolean
  spec: {
    dbPath: string
    dataRoot: string
    instanceKey: string
    companyId: string
    scope: PluginScope
    record: Record<string, unknown>
    hostEntry: string
  }
}

function send(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ eabSandbox: true, ...value })}\n`)
}

function sendFatal(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ eabSandbox: true, ...value })}\n`, () => process.exit(1))
}

function errorShape(error: unknown): { message: string; stack?: string; code?: string } {
  const value = error as { message?: unknown; stack?: unknown; code?: unknown }
  return {
    message: String(value?.message ?? error ?? '插件工具执行失败'),
    ...(typeof value?.stack === 'string' ? { stack: value.stack.slice(0, 4_000) } : {}),
    ...(typeof value?.code === 'string' ? { code: value.code } : {}),
  }
}

/** 插件可能在 apply 阶段打印日志；把这些输出全部赶到 stderr，stdout 只留协议行。 */
function redirectPluginConsole(): void {
  const write = (...args: unknown[]): void => {
    process.stderr.write(`${args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')}\n`)
  }
  console.log = write
  console.info = write
  console.warn = write
  console.error = write
  console.debug = write
}

/**
 * 等 host 把工具注册出来。
 *
 * 首次启动要解包插件、读配置、apply 全部接口，实测能到 10–18 秒；原来固定 10 秒，
 * 冷启动必然失败一次，用户看到的是“插件 host 没有在 10 秒内注册工具”。
 * 这里放宽到 30 秒（可用 EAB_PLUGIN_HOST_READY_MS 覆盖），并保持 100ms 轮询。
 */
async function waitForTool(instanceKey: string, toolName: string, timeoutMs = pluginHostReadyMs()): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (!toolName || pluginToolRegistration(instanceKey, toolName)) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(
    `插件 host 没有在 ${Math.round(timeoutMs / 1000)} 秒内注册工具「${toolName || '（未知）'}」；`
      + '这是插件首次启动太慢，不是调用参数的问题，不要反复重试同一调用',
  )
}

function pluginHostReadyMs(): number {
  const raw = Number(process.env.EAB_PLUGIN_HOST_READY_MS ?? '')
  return Number.isFinite(raw) && raw >= 5_000 ? raw : 30_000
}

async function main(): Promise<void> {
  redirectPluginConsole()
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const state: { db: Db | null } = { db: null }
  let instanceKey = ''
  let ready: Promise<void> | null = null
  let readyError: unknown = null
  let policy: PluginSandboxPolicy | null = null

  const ensureReady = async (request: SandboxRequest): Promise<void> => {
    if (readyError) throw readyError
    if (ready) return await ready
    ready = (async () => {
      process.env.DSH_HOME = request.spec.dataRoot
      process.env.EAB_DSH_HOME = request.spec.dataRoot
      policy = pluginSandboxPolicyForRecord(
        request.spec.record as unknown as PluginRecord,
        request.spec.dataRoot,
      )
      // 必须在 host apply 之前安装：插件随后 import 的 node:fs / net 等才会绑定到包装函数。
      if (policy) installPluginSandboxPolicyObserver(policy)
      // 有父进程 RPC 目录时走数据库代理：worker 不直接打开共享 eab.db，
      // AppContainer 只读/写自己声明的文件根。没有 RPC 目录时保留旧 harness 直连。
      state.db = createPluginDbProxy() ?? openDatabase({ path: request.spec.dbPath })
      const instance = await startPluginHostForSandbox({
        db: state.db,
        record: request.spec.record as unknown as PluginRecord,
        companyId: request.spec.companyId,
        scope: request.spec.scope,
        dataRoot: request.spec.dataRoot,
        dbPath: request.spec.dbPath,
      })
      if (instance.error) throw new Error(`插件 host 启动失败：${instance.error}`)
      instanceKey = instance.instanceKey
    })().catch((error) => {
      readyError = error
      throw error
    })
    return await ready
  }

  try {
    for await (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let request: SandboxRequest
      try {
        request = JSON.parse(trimmed) as SandboxRequest
      } catch (error) {
        send({ id: null, ok: false, error: errorShape(new Error(`请求不是合法 JSON：${(error as Error)?.message ?? String(error)}`)) })
        continue
      }
      const id = typeof request.id === 'string' ? request.id : null
      try {
        await ensureReady(request)
        await waitForTool(instanceKey, request.toolName)
        if (request.warmup) {
          // 预热：host 已 apply、工具已注册，直接回报，不执行任何业务调用。
          send({ id, ok: true, result: { warmed: request.toolName || true } })
          continue
        }
        const tool = pluginToolRegistration(instanceKey, request.toolName)
        if (!tool) throw new Error(`插件工具「${request.toolName}」未注册`)
        beginPluginSandboxPolicyObservation()
        let result: unknown
        let policyObservation = null
        try {
          result = await tool.execute(request.args, request.exec)
        } finally {
          policyObservation = endPluginSandboxPolicyObservation()
        }
        send({
          id,
          ok: true,
          result: result === undefined ? null : result,
          ...(policyObservation ? { policy: policyObservation } : {}),
        })
      } catch (error) {
        // host 启动失败是进程级故障，继续留在进程里只会重复报同一个错。
        const policyObservation = endPluginSandboxPolicyObservation()
        if (readyError) {
          sendFatal({ id, ok: false, error: errorShape(error), fatal: true, ...(policyObservation ? { policy: policyObservation } : {}) })
          break
        }
        send({ id, ok: false, error: errorShape(error), fatal: false, ...(policyObservation ? { policy: policyObservation } : {}) })
      }
    }
  } finally {
    state.db?.close()
  }
}

main().catch((error) => {
  sendFatal({ id: null, ok: false, error: errorShape(error), fatal: true })
})
