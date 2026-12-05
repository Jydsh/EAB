/**
 * D14 本地能力包沙箱 · 运行层
 *
 * 只做「把一个已装、已验签的包跑起来并收得回来」。
 * 与安装层共用 `.staging/index.json` 那套目录约定（见 capability-sandbox.mjs）。
 *
 * 口径（与设计稿一致）：
 * - 子进程 cwd 固定在 `<capabilities>/<id>/.work`，不暴露用户目录；
 * - 环境变量白名单净化，只注入 `EAB_CAP_ID` / `EAB_CAP_VERSION` / `EAB_CAP_WORKDIR`；
 * - 协议：子进程按行输出 JSON（`log` / `progress` / `result` / `error`），其余行按日志收；
 * - 超时先 `kill()`，2 秒不退就 `taskkill /T /F`；
 * - 收口两条腿：Job Object（koffi 可用时，内核级） + `taskkill /T` 树杀兜底。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'

import { CapabilityError, capabilityDir, capabilityIndexPath, capabilitiesRoot } from './capability-sandbox.mjs'

const require = createRequire(import.meta.url)

/** 子进程能看到的系统变量，其余（含 EAB_*、TOKEN、代理口令）一律不传 */
const ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'COMSPEC',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]
/** 硬上限，manifest 里写得再大也压到这里 */
export const HARD_TIMEOUT_MS = 600000
const STDERR_TAIL_BYTES = 8192
const MAX_EVENTS = 500

let jobApi
function loadJobApi() {
  if (jobApi !== undefined) return jobApi
  jobApi = null
  try {
    const koffi = require('koffi')
    const kernel32 = koffi.load('kernel32.dll')
    const IO_COUNTERS = koffi.struct('EAB_IO_COUNTERS', {
      ReadOperationCount: 'uint64',
      WriteOperationCount: 'uint64',
      OtherOperationCount: 'uint64',
      ReadTransferCount: 'uint64',
      WriteTransferCount: 'uint64',
      OtherTransferCount: 'uint64',
    })
    const BASIC_LIMIT = koffi.struct('EAB_JOBOBJECT_BASIC_LIMIT_INFORMATION', {
      PerProcessUserTimeLimit: 'int64',
      PerJobUserTimeLimit: 'int64',
      LimitFlags: 'uint32',
      MinimumWorkingSetSize: 'size_t',
      MaximumWorkingSetSize: 'size_t',
      ActiveProcessLimit: 'uint32',
      Affinity: 'size_t',
      PriorityClass: 'uint32',
      SchedulingClass: 'uint32',
    })
    const EXTENDED_LIMIT = koffi.struct('EAB_JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
      BasicLimitInformation: BASIC_LIMIT,
      IoInfo: IO_COUNTERS,
      ProcessMemoryLimit: 'size_t',
      JobMemoryLimit: 'size_t',
      PeakProcessMemoryUsed: 'size_t',
      PeakJobMemoryUsed: 'size_t',
    })
    jobApi = {
      koffi,
      EXTENDED_LIMIT,
      CreateJobObjectW: kernel32.func('void *CreateJobObjectW(void *lpJobAttributes, const char *lpName)'),
      SetInformationJobObject: kernel32.func(
        'bool SetInformationJobObject(void *hJob, int JobObjectInformationClass, EAB_JOBOBJECT_EXTENDED_LIMIT_INFORMATION *lpJobObjectInformation, uint32 cbJobObjectInformationLength)',
      ),
      AssignProcessToJobObject: kernel32.func('bool AssignProcessToJobObject(void *hJob, void *hProcess)'),
      OpenProcess: kernel32.func('void *OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'),
      CloseHandle: kernel32.func('bool CloseHandle(void *hObject)'),
    }
  } catch {
    jobApi = null
  }
  return jobApi
}

/**
 * 给子进程挂 Job Object，`KILL_ON_JOB_CLOSE`。
 * 返回 `{ handle, close }`；不可用或挂不上返回 null，调用方退树杀。
 */
function attachJob(pid) {
  const api = loadJobApi()
  if (!api) return null
  const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
  const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
  const PROCESS_SET_QUOTA = 0x0100
  const PROCESS_TERMINATE = 0x0001
  let job = null
  let processHandle = null
  try {
    job = api.CreateJobObjectW(null, null)
    if (!job) return null
    const info = {}
    info.BasicLimitInformation = { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE }
    info.IoInfo = {}
    const okSet = api.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, api.koffi.sizeof(api.EXTENDED_LIMIT))
    if (!okSet) {
      api.CloseHandle(job)
      return null
    }
    processHandle = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
    if (!processHandle) {
      api.CloseHandle(job)
      return null
    }
    const assigned = api.AssignProcessToJobObject(job, processHandle)
    api.CloseHandle(processHandle)
    if (!assigned) {
      api.CloseHandle(job)
      return null
    }
    return {
      handle: job,
      close() {
        try {
          api.CloseHandle(job)
        } catch {
          // 句柄关不掉也不影响主流程
        }
      },
    }
  } catch {
    if (job) {
      try {
        api.CloseHandle(job)
      } catch {
        // ignore
      }
    }
    return null
  }
}

function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) {
      resolve(false)
      return
    }
    const proc = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    proc.on('error', () => resolve(false))
    proc.on('exit', (code) => resolve(code === 0))
  })
}

/**
 * 兜底扫后代：父进程已经退出时 `taskkill /T` 会因为目标 pid 不在而失败，
 * 但 `Win32_Process.ParentProcessId` 仍记着它，按这张表把整棵子树找出来杀掉。
 * 只在 Job Object 没挂上时才走，一次约 0.5–1.5 秒。
 */
function sweepDescendants(rootPid) {
  if (!rootPid || process.platform !== 'win32') return Promise.resolve({ killed: 0 })
  const script = [
    `$root = ${Number(rootPid)}`,
    '$all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId',
    '$kill = New-Object System.Collections.Generic.HashSet[int]',
    '$changed = $true',
    'while ($changed) {',
    '  $changed = $false',
    '  foreach ($p in $all) {',
    '    if ($kill.Contains([int]$p.ProcessId)) { continue }',
    `    if ([int]$p.ParentProcessId -eq $root -or $kill.Contains([int]$p.ParentProcessId)) {`,
    '      [void]$kill.Add([int]$p.ProcessId)',
    '      $changed = $true',
    '    }',
    '  }',
    '}',
    'foreach ($id in $kill) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }',
    'Write-Output $kill.Count',
  ].join('; ')
  return new Promise((resolve) => {
    const proc = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk) => {
      out += chunk
    })
    proc.on('error', () => resolve({ killed: 0 }))
    proc.on('close', () => {
      const killed = Number(out.trim().split(/\s+/).pop())
      resolve({ killed: Number.isFinite(killed) ? killed : 0 })
    })
  })
}

function sanitizedEnv(extra) {
  const env = {}
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name]
    if (typeof value === 'string' && value) env[name] = value
  }
  // Electron 主进程里跑 node 脚本要显式打开这个开关
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return { ...env, ...extra }
}

async function readIndexEntry(userDataDir, id) {
  const text = await readFile(capabilityIndexPath(userDataDir), 'utf8').catch(() => '')
  if (!text) throw new CapabilityError(`没有装过 ${id}`, { code: 'EAB_NOT_FOUND' })
  let index
  try {
    index = JSON.parse(text)
  } catch {
    throw new CapabilityError('index.json 读不出来，能力包目录可能被改坏')
  }
  const entry = index?.capabilities?.[id]
  if (!entry || !entry.activeVersion) throw new CapabilityError(`没有装过 ${id}`, { code: 'EAB_NOT_FOUND' })
  return entry
}

/**
 * 跑一个已装的能力包。
 * @param {string} userDataDir
 * @param {string} id
 * @param {{ args?: string[], timeoutMs?: number, onEvent?: (event: object) => void, signal?: AbortSignal }} options
 * @returns {Promise<{ ok:boolean, id:string, version:string, code:number|null, signal:string|null, timedOut:boolean, durationMs:number, result:any, events:object[], stderr:string, workdir:string, containment:string }>}
 */
export async function runCapability(userDataDir, id, options = {}) {
  const entry = await readIndexEntry(userDataDir, id)
  const version = String(entry.activeVersion)
  const manifest = entry.manifest || {}
  const dir = capabilityDir(userDataDir, id, version)
  const entryRel = String(manifest.entry || '')
  if (!entryRel) throw new CapabilityError('清单没有入口文件，重装一次这个包')
  const entryPath = path.join(dir, ...entryRel.split('/'))
  if (!existsSync(entryPath)) {
    throw new CapabilityError(`入口文件不见了：${entryRel}；目录与 index 不一致，建议重装`, { code: 'EAB_NOT_FOUND' })
  }

  const workdir = path.join(capabilitiesRoot(userDataDir), id, '.work')
  await mkdir(workdir, { recursive: true })

  const timeoutMs = Math.min(
    Math.max(Number(options.timeoutMs || manifest.timeoutMs || 120000), 1000),
    HARD_TIMEOUT_MS,
  )
  const args = [
    ...(Array.isArray(manifest.args) ? manifest.args.map(String) : []),
    ...(Array.isArray(options.args) ? options.args.map(String) : []),
  ]

  const events = []
  const emit = (event) => {
    if (events.length < MAX_EVENTS) events.push(event)
    try {
      options.onEvent?.(event)
    } catch {
      // 回调抛错不打断子进程
    }
  }

  const startedAt = Date.now()
  const child = spawn(process.execPath, [entryPath, ...args], {
    cwd: workdir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: sanitizedEnv({
      EAB_CAP_ID: id,
      EAB_CAP_VERSION: version,
      EAB_CAP_WORKDIR: workdir,
    }),
  })

  const job = child.pid ? attachJob(child.pid) : null
  const containment = job ? 'job+taskkill' : 'taskkill'
  emit({ type: 'system', phase: 'spawn', pid: child.pid, version, containment })

  let stderrTail = ''
  child.stderr?.on('data', (chunk) => {
    stderrTail += chunk.toString('utf8')
    if (stderrTail.length > STDERR_TAIL_BYTES) stderrTail = stderrTail.slice(-STDERR_TAIL_BYTES)
  })

  let pending = ''
  let result
  let parseError = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => {
    pending += chunk
    let index
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index).trim()
      pending = pending.slice(index + 1)
      if (!line) continue
      if (line.startsWith('{')) {
        try {
          const event = JSON.parse(line)
          if (event && typeof event === 'object' && typeof event.type === 'string') {
            if (event.type === 'result') result = event.value
            if (event.type === 'error') parseError = String(event.message || '子进程报错')
            emit(event)
            continue
          }
        } catch {
          // 落回普通日志
        }
      }
      emit({ type: 'log', text: line.slice(0, 4000) })
    }
    if (pending.length > 1024 * 1024) {
      emit({ type: 'log', text: pending.slice(0, 4000) })
      pending = ''
    }
  })

  let timedOut = false
  let aborted = false
  let killTimer = null
  const killNow = () => {
    if (!child.pid) return
    try {
      child.kill()
    } catch {
      // 已经退出了
    }
    killTimer = setTimeout(() => {
      killTree(child.pid).catch(() => {})
    }, 2000)
    killTimer.unref?.()
  }

  const timer = setTimeout(() => {
    timedOut = true
    emit({ type: 'system', phase: 'timeout', timeoutMs })
    killNow()
  }, timeoutMs)
  timer.unref?.()

  const onAbort = () => {
    aborted = true
    emit({ type: 'system', phase: 'abort' })
    killNow()
  }
  options.signal?.addEventListener?.('abort', onAbort, { once: true })

  const { code, signal } = await new Promise((resolve) => {
    child.on('error', (error) => {
      emit({ type: 'system', phase: 'error', message: error.message })
      resolve({ code: null, signal: 'error' })
    })
    child.on('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }))
  })

  clearTimeout(timer)
  if (killTimer) clearTimeout(killTimer)
  options.signal?.removeEventListener?.('abort', onAbort)
  if (pending.trim()) emit({ type: 'log', text: pending.trim().slice(0, 4000) })

  // 进程退了但可能留了孙进程：再扫一遍树，兜住"父进程已退出"的孤儿
  let swept = { killed: 0 }
  if (child.pid) {
    await killTree(child.pid).catch(() => {})
    if (!job) swept = await sweepDescendants(child.pid)
  }
  job?.close()

  const ok = !timedOut && !aborted && code === 0 && !parseError
  emit({ type: 'system', phase: 'exit', code, signal, ok, durationMs: Date.now() - startedAt })

  return {
    ok,
    id,
    version,
    code,
    signal,
    timedOut,
    aborted,
    durationMs: Date.now() - startedAt,
    result,
    error: parseError || (ok ? '' : timedOut ? `超过 ${timeoutMs}ms 没跑完，已收口` : `退出码 ${code}${signal ? ` / ${signal}` : ''}`),
    events,
    stderr: stderrTail,
    workdir,
    containment,
    swept: swept.killed,
  }
}

/** 能力包运行环境自检：Job Object 能不能用，决定收口靠哪条腿 */
export function capabilityRuntimeInfo() {
  const api = loadJobApi()
  return {
    platform: process.platform,
    arch: process.arch,
    electronRunAsNode: Boolean(process.versions.electron),
    jobObject: Boolean(api),
    containment: api ? 'job+taskkill' : 'taskkill',
    node: process.version,
  }
}
