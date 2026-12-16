/**
 * 插件 worker 的只读/受限数据库代理。
 *
 * 父进程通过 stdout 收到 `eabSandboxDb` 请求行，执行后把结果写到 worker 专属的
 * `.eab-db-rpc/<id>.json`；worker 用同步文件轮询等待响应。这样 AppContainer 里
 * 的插件不再直接拿到 `eab.db` 文件，也不需要 SQLite sidecar 写权限。
 *
 * 这不是通用 SQL 网关：父进程只放行 `SELECT` / `WITH` 读查询，以及
 * `companies.settings_json` 这一条宿主设置写入。其他写语句在父进程直接拒绝。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '@eab/storage'

type RpcMethod = 'all' | 'get' | 'run'

interface DbRpcResponse {
  ok?: boolean
  result?: unknown
  error?: { code?: string; message?: string }
}

const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4))
let counter = 0

function rpcDir(): string | null {
  const value = process.env.EAB_PLUGIN_DB_RPC_DIR
  return value && value.trim() ? value.trim() : null
}

function encode(value: unknown): unknown {
  if (typeof value === 'bigint') return { __eabType: 'BigInt', value: value.toString() }
  if (Buffer.isBuffer(value)) return { __eabType: 'Buffer', base64: value.toString('base64') }
  if (Array.isArray(value)) return value.map(encode)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = encode(item)
    return out
  }
  return value
}

function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode)
  if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>
    if (item.__eabType === 'BigInt') return BigInt(String(item.value))
    if (item.__eabType === 'Buffer') return Buffer.from(String(item.base64 || ''), 'base64')
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(item)) out[key] = decode(entry)
    return out
  }
  return value
}

function waitForResponse(path: string): DbRpcResponse {
  const timeoutMs = Math.max(1_000, Number(process.env.EAB_PLUGIN_DB_RPC_TIMEOUT_MS) || 15_000)
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('EAB_PLUGIN_DB_RPC_TIMEOUT')
    Atomics.wait(WAIT_ARRAY, 0, 0, 2)
  }
  return JSON.parse(readFileSync(path, 'utf8')) as DbRpcResponse
}

function call(method: RpcMethod, sql: string, params: readonly unknown[]): unknown {
  const dir = rpcDir()
  if (!dir) throw new Error('EAB_PLUGIN_DB_RPC_DIR_MISSING')
  counter += 1
  const id = `${process.pid}-${counter}-${Math.random().toString(16).slice(2, 10)}`
  const request = JSON.stringify({ eabSandboxDb: true, id, method, sql, params: encode(params) })
  process.stdout.write(`${request}\n`)
  const response = waitForResponse(join(dir, `${id}.json`))
  if (!response.ok) {
    const error = new Error(response.error?.message || '插件数据库查询失败') as Error & { code?: string }
    error.code = response.error?.code || 'EAB_PLUGIN_DB_RPC'
    throw error
  }
  return decode(response.result)
}

/** 如果没有 RPC 目录，返回 null，调用方继续走旧的文件式 DB（仅兼容测试 harness）。 */
export function createPluginDbProxy(): Db | null {
  if (!rpcDir()) return null
  const statement = (sql: string) => ({
    all: (...params: unknown[]) => call('all', sql, params),
    get: (...params: unknown[]) => call('get', sql, params),
    run: (...params: unknown[]) => call('run', sql, params),
    iterate: () => {
      throw new Error('EAB_PLUGIN_DB_ITERATE_UNSUPPORTED')
    },
    columns: () => [],
    setReadBigInts: () => undefined,
    sourceSQL: sql,
  })
  return {
    prepare: statement,
    exec: () => {
      throw new Error('EAB_PLUGIN_DB_EXEC_UNSUPPORTED')
    },
    close: () => undefined,
  } as unknown as Db
}
