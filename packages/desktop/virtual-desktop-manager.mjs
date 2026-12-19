// 虚拟桌面宿主管理：一个桌面一个常驻 PowerShell 宿主，宿主持有桌面句柄和
// KILL_ON_JOB_CLOSE 的 Job Object。EAB 退出/崩溃时管道断开，宿主自行收尾，
// Job 关闭会把隐藏桌面里的应用一起杀掉，避免孤儿进程。
//
// 这个模块不依赖 Electron，便于单测；默认的 spawnHost 只在 Windows 上使用。

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_VIRTUAL_DESKTOP_NAME = 'EAB-Agent-VD'
const HOST_SCRIPT = path.join(here, 'virtual-desktop-host.ps1')
const CLEANUP_SCRIPT = path.join(here, 'virtual-desktop-cleanup.ps1')

/** 只接受真正可执行的 PowerShell 文件，不认 AppX 别名和豆包沙箱包装器。 */
function isUsablePowerShell(file) {
  const value = String(file || '')
  if (!value) return false
  if (/\\WindowsApps\\/i.test(value) || /\\sandbox_runtime\\/i.test(value) || /\\Doubao\\User Data\\/i.test(value)) return false
  try {
    return statSync(value).size > 0
  } catch {
    return false
  }
}

/**
 * 以前这里直接 spawn('pwsh.exe')，Windows 上会优先命中 WindowsApps 的
 * 0 字节 AppExecutionAlias 或豆包沙箱里的 pwsh 包装器，进程创建返回
 * 0xC0EA0001，表现为“打开虚拟桌面失败”。这里统一解析到真实可执行文件。
 */
function resolvePowerShell() {
  const fromEnv = String(process.env.EAB_POWERSHELL || '').trim()
  if (isUsablePowerShell(fromEnv)) return fromEnv
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const candidates = [
    path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
    path.join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]
  for (const candidate of candidates) {
    if (isUsablePowerShell(candidate)) return candidate
  }
  throw new Error('没有找到可用的 PowerShell 7 或 Windows PowerShell 5.1')
}

export function normalizeVirtualDesktopName(value) {
  const name = String(value ?? '').trim() || DEFAULT_VIRTUAL_DESKTOP_NAME
  // 桌面名会拼进 winsta0\<name>，反斜杠和空字符必须去掉；长度跟服务端入参上限一致。
  return name.replace(/\\/g, '-').replace(/\u0000/g, '').slice(0, 60)
}

function defaultSpawnHost(name) {
  const shell = resolvePowerShell()
  return spawn(shell, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', HOST_SCRIPT,
    '-DesktopName', name,
  ], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

/**
 * 启动新宿主前清掉同名旧宿主：旧 pwsh 进程结束会关闭它持有的 Job，
 * 隐藏桌面里的应用随之被系统回收，随后新宿主再打开/创建桌面。
 * 非 Windows 返回空结果；由调用方决定是否启用。
 * @param {string} name
 * @returns {{ ok: boolean, desktopName?: string, killed?: number[], count?: number, errors?: string[], skipped?: string }}
 */
export function reapStaleVirtualDesktopHosts(name) {
  if (process.platform !== 'win32') {
    return { ok: true, desktopName: String(name || DEFAULT_VIRTUAL_DESKTOP_NAME), killed: [], count: 0, skipped: 'not-windows' }
  }
  const shell = resolvePowerShell()
  const output = execFileSync(shell, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', CLEANUP_SCRIPT,
    '-DesktopName', String(name || DEFAULT_VIRTUAL_DESKTOP_NAME),
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8_000,
  })
  const line = String(output || '').trim().split(/\r?\n/).filter(Boolean).at(-1)
  if (!line) throw new Error('虚拟桌面清理脚本没有返回结果')
  try {
    return JSON.parse(line)
  } catch (error) {
    throw new Error(`虚拟桌面清理脚本回包无法解析：${String(error?.message || error)}`)
  }
}

/**
 * @param {object} [options]
 * @param {(name: string) => import('node:child_process').ChildProcess} [options.spawnHost]
 * @param {(name: string) => object} [options.reapStaleHosts] 启动新宿主前清理同名旧宿主；默认不清理。
 * @param {number} [options.requestTimeoutMs]
 * @param {number} [options.idleAfterMs] 超过该时长无请求即标记为 idle，仅派生状态，不回收；回收走 sweepExpired。
 * @param {() => number} [options.now]
 * @param {Pick<Console, 'warn'>} [options.log]
 */
export function createVirtualDesktopManager(options = {}) {
  const spawnHost = options.spawnHost || defaultSpawnHost
  const reapStaleHosts = typeof options.reapStaleHosts === 'function'
    ? options.reapStaleHosts
    : () => ({ ok: true, killed: [], count: 0, skipped: 'disabled' })
  const requestTimeoutMs = Number(options.requestTimeoutMs) || 30_000
  const idleAfterMs = Number(options.idleAfterMs) || 10 * 60_000
  const nowFn = typeof options.now === 'function' ? options.now : Date.now
  const log = options.log || console
  const sessions = new Map()

  function failPending(entry, error) {
    for (const pending of entry.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    entry.pending.clear()
  }

  function drop(entry) {
    if (sessions.get(entry.name) === entry) sessions.delete(entry.name)
    failPending(entry, new Error('虚拟桌面宿主已退出'))
  }

  function readLine(entry, line) {
    let payload
    try {
      payload = JSON.parse(line)
    } catch {
      // 宿主的 stderr 才是诊断来源；stdout 只接受一行一个 JSON，坏行直接忽略。
      return
    }
    const id = Number(payload?.id)
    if (!Number.isFinite(id)) return
    const pending = entry.pending.get(id)
    if (!pending) return
    entry.pending.delete(id)
    clearTimeout(pending.timer)
    if (payload?.ok === true) pending.resolve(payload)
    else pending.reject(new Error(String(payload?.error || '虚拟桌面宿主返回失败')))
  }

  function reapBeforeStart(name) {
    let result
    try {
      result = reapStaleHosts(name) || { ok: true, killed: [], count: 0 }
    } catch (error) {
      log.warn?.(`[eab-desktop] 清理旧虚拟桌面宿主失败，继续启动新宿主：${error?.message || error}`)
      return { ok: false, killed: [], count: 0, errors: [String(error?.message || error)] }
    }
    const killed = Array.isArray(result.killed) ? result.killed : []
    if (killed.length > 0) {
      log.warn?.(`[eab-desktop] 启动前清理旧虚拟桌面宿主 ${name}：PID ${killed.join(', ')}`)
    } else if (result.ok === false) {
      const errors = Array.isArray(result.errors) ? result.errors.join('；') : ''
      log.warn?.(`[eab-desktop] 清理旧虚拟桌面宿主未完全成功（${name}）${errors ? `：${errors}` : ''}`)
    }
    return result
  }

  function start(name) {
    const startupCleanup = reapBeforeStart(name)
    const entry = {
      name,
      child: null,
      buffer: '',
      stderr: '',
      seq: 0,
      pending: new Map(),
      createdAt: Date.now(),
      lastActiveAt: nowFn(),
      startupCleanup,
    }
    try {
      const child = spawnHost(name)
      entry.child = child
      child.stdout?.on('data', (chunk) => {
        entry.buffer += String(chunk || '')
        let newline = entry.buffer.indexOf('\n')
        while (newline >= 0) {
          const line = entry.buffer.slice(0, newline).trim()
          entry.buffer = entry.buffer.slice(newline + 1)
          if (line) readLine(entry, line)
          newline = entry.buffer.indexOf('\n')
        }
      })
      child.stderr?.on('data', (chunk) => {
        entry.stderr = `${entry.stderr}${String(chunk || '')}`.slice(-600)
      })
      child.on('error', (error) => {
        drop(entry)
        log.warn?.(`[eab-desktop] 虚拟桌面宿主启动失败：${error?.message || error}`)
      })
      child.on('exit', (code) => {
        drop(entry)
        if (code !== 0 && code !== null) {
          log.warn?.(`[eab-desktop] 虚拟桌面宿主退出（${code}）${entry.stderr ? `：${entry.stderr.trim()}` : ''}`)
        }
      })
      sessions.set(name, entry)
      return entry
    } catch (error) {
      entry.stderr = String(error?.message || error)
      failPending(entry, error)
      throw error
    }
  }

  function ensure(name) {
    const normalized = normalizeVirtualDesktopName(name)
    const existing = sessions.get(normalized)
    if (existing && existing.child && existing.child.exitCode === null) {
      existing.lastActiveAt = nowFn()
      return existing
    }
    return start(normalized)
  }

  function touch(entry) {
    entry.lastActiveAt = nowFn()
  }

  function request(name, payload, timeoutMs = requestTimeoutMs) {
    const entry = ensure(name)
    touch(entry)
    const id = ++entry.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pending.delete(id)
        reject(new Error(`虚拟桌面操作超时（${payload.cmd || 'request'}）`))
      }, Math.max(1_000, Number(timeoutMs) || requestTimeoutMs))
      entry.pending.set(id, { resolve, reject, timer })
      try {
        entry.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
      } catch (error) {
        entry.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  function has(name) {
    const normalized = normalizeVirtualDesktopName(name)
    const entry = sessions.get(normalized)
    return Boolean(entry && entry.child && entry.child.exitCode === null)
  }

  function withoutRequestId(payload) {
    const { id, ...rest } = payload || {}
    return rest
  }

  async function create(name, args = {}) {
    const payload = await request(name, {
      cmd: 'create',
      target: String(args.target || ''),
      arguments: String(args.arguments || ''),
      relaunch: args.relaunch === true,
    }, 45_000)
    return withoutRequestId(payload)
  }

  async function launch(name, args = {}) {
    const payload = await request(name, {
      cmd: 'launch',
      target: String(args.target || ''),
      arguments: String(args.arguments || ''),
    }, 45_000)
    return withoutRequestId(payload)
  }

  async function status(name, timeoutMs = 15_000) {
    return withoutRequestId(await request(name, { cmd: 'status' }, timeoutMs))
  }

  /** 只读能力自检：回宿主侧的桌面/Job/Explorer/UIA 可达性矩阵，不创建应用。 */
  async function probe(name, timeoutMs = 10_000) {
    return withoutRequestId(await request(name, { cmd: 'probe' }, timeoutMs))
  }

  async function frame(name, args = {}, timeoutMs = 10_000) {
    return withoutRequestId(await request(name, {
      cmd: 'frame',
      mode: String(args.mode || 'desktop'),
      windowId: Number(args.windowId) || 0,
      maxDimension: Number(args.maxDimension) || 1400,
    }, timeoutMs))
  }

  async function input(name, args = {}, timeoutMs = 6_000) {
    return withoutRequestId(await request(name, {
      cmd: 'input',
      kind: String(args.kind || 'pointer'),
      action: String(args.action || ''),
      xRatio: Number(args.xRatio) || 0,
      yRatio: Number(args.yRatio) || 0,
      buttons: Number(args.buttons) || 0,
      detail: Number(args.detail) || 1,
      delta: Number(args.delta) || 0,
      axis: ['vertical', 'horizontal'].includes(String(args.axis)) ? String(args.axis) : 'vertical',
      text: String(args.text || ''),
      key: String(args.key || ''),
      modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
    }, timeoutMs))
  }

  async function iconMetrics(name, args = {}, timeoutMs = 10_000) {
    return withoutRequestId(await request(name, {
      cmd: 'iconMetrics',
      limit: Number(args.limit) || 100,
    }, timeoutMs))
  }

  /** 菜单栏点击返回的菜单树只是结构；选中后由这里把命令号回传成 WM_COMMAND。 */
  async function menuCommand(name, args = {}, timeoutMs = 10_000) {
    return withoutRequestId(await request(name, {
      cmd: 'menuCommand',
      windowId: Number(args.windowId) || 0,
      commandId: Number(args.commandId) || 0,
    }, timeoutMs))
  }

  /** Alt 助记键：直接读当前窗口的经典菜单栏结构，不依赖鼠标点击。 */
  async function menuBar(name, args = {}, timeoutMs = 10_000) {
    return withoutRequestId(await request(name, {
      cmd: 'menuBar',
      windowId: Number(args.windowId) || 0,
    }, timeoutMs))
  }

  /** 预览窗「已开窗口」列表切换：把目标窗口还原并抬到本桌面最上层。 */
  async function focusWindow(name, args = {}, timeoutMs = 10_000) {
    return withoutRequestId(await request(name, {
      cmd: 'focusWindow',
      windowId: Number(args.windowId) || 0,
    }, timeoutMs))
  }

  /** 预览窗资源读数：宿主按窗口所属进程汇总 CPU/内存，不触碰窗口内容。 */
  async function stats(name, timeoutMs = 10_000) {
    return withoutRequestId(await request(name, { cmd: 'stats' }, timeoutMs))
  }

  /** 开始面板只读应用清单；点应用后再走 openApp，真正启动仍在宿主桌面里。 */
  async function startApps(name, timeoutMs = 20_000) {
    return withoutRequestId(await request(name, { cmd: 'startApps' }, timeoutMs))
  }

  async function openApp(name, args = {}, timeoutMs = 45_000) {
    return withoutRequestId(await request(name, {
      cmd: 'openApp',
      appId: String(args.appId || ''),
      name: String(args.name || ''),
    }, timeoutMs))
  }

  /** 应用图标按批取，避免一次把 99 个图标全算完占住宿主。 */
  async function appIcons(name, args = {}, timeoutMs = 30_000) {
    return withoutRequestId(await request(name, {
      cmd: 'appIcons',
      appIds: Array.isArray(args.appIds) ? args.appIds.slice(0, 30).map(String) : [],
    }, timeoutMs))
  }

  async function close(name, timeoutMs = 15_000) {
    const normalized = normalizeVirtualDesktopName(name)
    const entry = sessions.get(normalized)
    if (!entry) return { ok: true, closed: false, desktopName: normalized, note: '虚拟桌面宿主本来就没开' }
    try {
      const result = await request(normalized, { cmd: 'close' }, timeoutMs)
      return withoutRequestId(result)
    } finally {
      try { entry.child.kill() } catch { /* 已退出 */ }
      drop(entry)
    }
  }

  function terminateEntry(entry) {
    const child = entry.child
    // 先让宿主自己走 finally（关 Job、按 PID 兜底杀隐藏桌面里的应用），
    // 立刻 kill 会跳过清理，把记事本/浏览器这些留在系统里。
    try { child.stdin.write(`${JSON.stringify({ cmd: 'quit' })}\n`) } catch { /* 管道已断 */ }
    try { child.stdin.end() } catch { /* 管道已断 */ }
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } }, 2500)
    if (typeof timer.unref === 'function') timer.unref()
    drop(entry)
  }

  /**
   * 回收超过 maxIdleMs 没有任何请求的空闲会话；返回被回收的桌面名列表。
   * maxIdleMs 非正数时不回收，返回空数组。
   */
  function sweepExpired(maxIdleMs) {
    const idleMs = Number(maxIdleMs)
    if (!Number.isFinite(idleMs) || idleMs <= 0) return []
    const now = nowFn()
    const closed = []
    for (const [name, entry] of [...sessions]) {
      if (now - entry.lastActiveAt >= idleMs) {
        terminateEntry(entry)
        closed.push(name)
      }
    }
    return closed
  }

  function shutdown() {
    for (const entry of sessions.values()) {
      terminateEntry(entry)
    }
    sessions.clear()
  }

  function list() {
    const now = nowFn()
    return [...sessions.values()].map((entry) => {
      const idleForMs = Math.max(0, now - entry.lastActiveAt)
      return {
        name: entry.name,
        pid: entry.child?.pid || null,
        pending: entry.pending.size,
        createdAt: entry.createdAt,
        lastActiveAt: entry.lastActiveAt,
        staleHostsKilled: Array.isArray(entry.startupCleanup?.killed) ? entry.startupCleanup.killed.length : 0,
        startupCleanupOk: entry.startupCleanup?.ok !== false,
        idle: idleForMs >= idleAfterMs,
        idleForMs,
      }
    })
  }

  return {
    normalizeName: normalizeVirtualDesktopName,
    has,
    ensure,
    create,
    launch,
    status,
    probe,
    frame,
    input,
    menuBar,
    menuCommand,
    focusWindow,
    stats,
    startApps,
    openApp,
    appIcons,
    iconMetrics,
    close,
    shutdown,
    list,
    sweepExpired,
  }
}

export const virtualDesktopManager = createVirtualDesktopManager()
