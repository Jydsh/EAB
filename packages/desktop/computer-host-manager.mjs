// D359 常驻动作宿主（computer-control.ps1 -AsHost）的进程管理。
//
// 为什么要有这个文件：D358 实测「起一次 helper」固定花 3.7s（PowerShell 冷启动 + 现场
// Add-Type 编译 C# + 装 UIA）。动作是一条条串行发出来的，每次都要重付这 3.7s，
// 表现就是「点了之后半天不动」。改成常驻进程后，这笔钱只在第一次付。
//
// 协议与 virtual-desktop-manager.mjs 一致：stdin/stdout 一行一 JSON。
// 唯一区别是这里每条请求都要一个回包，所以做了三件事：
//   1) 串行队列：同一时刻只有一个动作在宿主里跑，回包不会串线；
//   2) 单请求超时：超时就杀进程，绝不能让一个卡死的动作把后面的全堵住；
//   3) 起不来就明说：spawn / 首次 ping 失败抛 EAB_HOST_UNAVAILABLE，
//      由调用方退回一次性 CLI；动作已经发出去之后再失败则不回退，避免同一个点击被执行两次。
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

export const HOST_UNAVAILABLE = 'EAB_HOST_UNAVAILABLE'
// 动作已经发出去之后宿主才没了：这条不能重放（可能已经点了/打了字），也不该退一次性 CLI。
export const HOST_LOST = 'EAB_HOST_LOST'

const DEFAULT_IDLE_MS = 300_000
const DEFAULT_PING_TIMEOUT_MS = 12_000
// D365：宿主冷起要现场 Add-Type 编 C#、装 UIA，偶尔还赶上杀软扫新装的脚本。
// 原来首次 ping 只给 12 秒，一旦超时就判「起不来」→ 调用方退回一次性 CLI，
// 而一次性 CLI 又要重新冷编译一遍，两笔钱叠起来就是真机上见过的 31 秒。
// 现在启动单独给一档更宽的时限，并且启动失败先就地重来一次（动作还没发出去，重来是安全的）。
const DEFAULT_BOOT_TIMEOUT_MS = 20_000
const DEFAULT_BOOT_ATTEMPTS = 2
const DEFAULT_BOOT_RETRY_DELAY_MS = 300
const DEFAULT_BOOT_COOLDOWN_MS = 30_000
const DEFAULT_BOOT_FLOOR_MS = 20_000
const DEFAULT_BOOT_CEIL_MS = 60_000
const DEFAULT_BOOT_FACTOR = 2.5

/**
 * D366：启动时限按机器自适应。慢机器（杀软全盘扫 + 机械盘）第一次冷起可能要二十几秒，
 * 固定 20 秒会一直踩线；已经实测到过启动耗时的，就按「上次 × 2.5」放宽，但夹在 20–60 秒之间。
 * 没有历史数据时就是 20 秒（正常机器冷起 0.6–1 秒，够用）。
 */
export function adaptiveBootTimeoutMs(slowestBootMs, options = {}) {
  const floor = Number(options.floorMs) > 0 ? Number(options.floorMs) : DEFAULT_BOOT_FLOOR_MS
  const ceil = Number(options.ceilMs) > 0 ? Number(options.ceilMs) : DEFAULT_BOOT_CEIL_MS
  const factor = Number(options.factor) > 0 ? Number(options.factor) : DEFAULT_BOOT_FACTOR
  const slowest = Number(slowestBootMs) > 0 ? Number(slowestBootMs) : 0
  if (!slowest) return floor
  const wanted = Math.round(slowest * factor)
  return Math.min(ceil, Math.max(floor, wanted))
}

function delay(ms) {
  // 注意别 unref：这个等待挂在启动链上，unref 会让「没别的活可干」的宿主把进程直接放走。
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}


function hostError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function createComputerHostManager(options = {}) {
  const helperPath = String(options.helperPath || '')
  const resolveShell = typeof options.resolveShell === 'function' ? options.resolveShell : null
  const log = typeof options.log === 'function' ? options.log : () => {}
  const idleMs = Number(options.idleMs) > 0 ? Number(options.idleMs) : DEFAULT_IDLE_MS
  const pingTimeoutMs = Number(options.pingTimeoutMs) > 0
    ? Number(options.pingTimeoutMs)
    : DEFAULT_PING_TIMEOUT_MS
  const bootTimeoutMs = Number(options.bootTimeoutMs) > 0
    ? Number(options.bootTimeoutMs)
    : DEFAULT_BOOT_TIMEOUT_MS
  const bootAttempts = Number(options.bootAttempts) > 0
    ? Math.min(4, Math.floor(Number(options.bootAttempts)))
    : DEFAULT_BOOT_ATTEMPTS
  const bootRetryDelayMs = Number(options.bootRetryDelayMs) >= 0
    ? Number(options.bootRetryDelayMs)
    : DEFAULT_BOOT_RETRY_DELAY_MS
  // 启动刚失败过就先别再来一遍：否则每条动作都要先白等一个启动时限再降级，
  // 反而比一开始就走一次性 CLI 更慢。冷却结束后的第一条动作再试宿主。
  const bootCooldownMs = Number(options.bootCooldownMs) >= 0
    ? Number(options.bootCooldownMs)
    : DEFAULT_BOOT_COOLDOWN_MS
  // 仅自检用：人为把启动拖慢，验证「启动慢时是排队等宿主，而不是立刻降级」。
  const bootDelayMs = Number(options.bootDelayMs) > 0 ? Number(options.bootDelayMs) : 0
  // D366：动态时限——调用方可以按机器历史给一个「这次启动该等多久」。
  const resolveBootTimeout = typeof options.resolveBootTimeout === 'function' ? options.resolveBootTimeout : null
  // D366：每次启动的结果都回调出去，调用方据此把「上次启动耗时」记进配置。
  const onBoot = typeof options.onBoot === 'function' ? options.onBoot : null

  const state = {
    child: null,
    ready: false,
    starting: null,
    pending: null,
    queue: Promise.resolve(),
    idleTimer: null,
    seq: 0,
    restarts: 0,
    lastPingMs: null,
    bootFailures: 0,
    lastBootError: null,
    lastBootMs: null,
    lastBootFailAt: null,
  }

  function clearIdle() {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer)
      state.idleTimer = null
    }
  }

  function scheduleIdle() {
    clearIdle()
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null
      shutdown('空闲退出')
    }, idleMs)
    if (state.idleTimer.unref) state.idleTimer.unref()
  }

  function failPending(error) {
    const pending = state.pending
    state.pending = null
    if (!pending) return
    clearTimeout(pending.timer)
    pending.reject(error)
  }

  function teardown(child, reason) {
    if (!child) return
    try { child.stdin.end() } catch { /* 已经断了 */ }
    try { child.kill() } catch { /* 已经退出 */ }
    log(`宿主退出：${reason}`)
  }

  function shutdown(reason) {
    clearIdle()
    const child = state.child
    state.child = null
    state.ready = false
    state.starting = null
    if (child) teardown(child, reason)
    failPending(hostError(HOST_UNAVAILABLE, '电脑操作宿主已退出'))
  }

  function onLine(line) {
    const text = String(line || '').trim()
    if (!text) return
    let payload = null
    try { payload = JSON.parse(text) } catch {
      // 动作体里不该有裸输出；真有就是宿主自己的日志，丢掉但不影响回包解析。
      log(`宿主非 JSON 输出：${text.slice(0, 200)}`)
      return
    }
    const pending = state.pending
    if (!pending) return
    state.pending = null
    clearTimeout(pending.timer)
    pending.resolve(payload)
  }

  function attach(child) {
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        onLine(line)
        index = buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim()
      if (text) log(`宿主 stderr：${text.slice(0, 300)}`)
    })
    child.on('error', (error) => {
      if (state.child === child) {
        state.child = null
        state.ready = false
        state.starting = null
      }
      failPending(hostError(HOST_UNAVAILABLE, `电脑操作宿主起不来：${error.message || error}`))
    })
    child.on('exit', (code, signal) => {
      const wasCurrent = state.child === child
      if (wasCurrent) {
        state.child = null
        state.ready = false
        state.starting = null
      }
      if (wasCurrent) {
        failPending(hostError(HOST_LOST, `电脑操作宿主退出（${signal || code}）`))
        log(`宿主进程结束：code=${code} signal=${signal || '-'}`)
      }
    })
  }

  function spawnHost() {
    if (!resolveShell) throw hostError(HOST_UNAVAILABLE, '没有 PowerShell 解析器')
    if (!helperPath || !existsSync(helperPath)) {
      throw hostError(HOST_UNAVAILABLE, '电脑接管组件缺失，请重新安装 EAB')
    }
    const shell = resolveShell()
    if (!shell || !shell.ok) {
      throw hostError(HOST_UNAVAILABLE, (shell && shell.error) || '没有找到可用的 PowerShell')
    }
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy', 'Bypass',
      '-File', helperPath,
      '-AsHost',
    ]
    const child = spawn(shell.file || 'powershell.exe', args, { windowsHide: true })
    state.child = child
    attach(child)
    return child
  }

  /** 一条请求 = 一行 JSON 进、一行 JSON 出。调用方保证 payload 可 JSON 化。 */
  function request(payload, timeoutMs, options2 = {}) {
    const child = state.child
    if (!child || child.exitCode !== null || !state.child) {
      throw hostError(HOST_UNAVAILABLE, '电脑操作宿主不在运行')
    }
    if (state.pending) throw hostError(HOST_UNAVAILABLE, '电脑操作宿主还在处理上一条动作')
    const id = ++state.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // 卡死的动作不能留着堵后面：整条宿主一起收掉，下次动作重建。
        if (state.pending && state.pending.id === id) {
          state.pending = null
          const active = state.child
          state.child = null
          state.ready = false
          const error = hostError(options2.timeoutCode || HOST_LOST, options2.timeoutMessage || '电脑操作超时')
          // 标记「这条是等超时等出来的」：启动阶段据此区分「起不来」和「起得慢」。
          error.isTimeout = true
          reject(error)
          if (active) teardown(active, options2.timeoutReason || '单条动作超时')
        }
      }, timeoutMs)
      state.pending = { id, resolve, reject, timer }
      const write = () => {
        // 超时先动手的话，这里就不该再往已经收掉的宿主里写。
        if (!state.pending || state.pending.id !== id) return
        try {
          child.stdin.write(`${JSON.stringify(payload)}\n`)
        } catch (error) {
          state.pending = null
          clearTimeout(timer)
          reject(hostError(HOST_UNAVAILABLE, `电脑操作宿主写入失败：${error.message || error}`))
        }
      }
      // 自检用：故意晚一点写，模拟宿主答得慢（计时的钟在 request 进来时就已经走了）。
      const preDelayMs = Number(options2.preDelayMs) > 0 ? Number(options2.preDelayMs) : 0
      if (preDelayMs > 0) setTimeout(write, preDelayMs)
      else write()
    })
  }

  /** 一次完整启动：spawn + ping。任何阶段失败都抛 HOST_UNAVAILABLE（动作还没发出去）。 */
  async function bootOnce(attempt) {
    const startedAt = Date.now()
    if (attempt > 1) state.restarts += 1
    spawnHost()
    let limit = bootTimeoutMs
    if (resolveBootTimeout) {
      try {
        const wanted = Number(resolveBootTimeout())
        if (wanted > 0) limit = wanted
      } catch { /* 读不到历史就按默认时限走 */ }
    }
    state.lastBootTimeoutMs = limit
    const pong = await request({ cmd: 'ping', action: 'ping' }, limit, {
      timeoutMessage: '电脑操作宿主启动超时',
      timeoutReason: '启动超时',
      timeoutCode: HOST_UNAVAILABLE,
      // 自检用：spawn 之后才拖，模拟「宿主被杀软/首次编译拖住，迟迟不回 ping」。
      preDelayMs: bootDelayMs,
    })
    if (!pong || pong.ok !== true) {
      throw hostError(HOST_UNAVAILABLE, '电脑操作宿主自检没通过')
    }
    state.ready = true
    state.lastPingMs = Date.now() - startedAt
    state.lastBootMs = state.lastPingMs
    return state.lastPingMs
  }

  /** 首次拉起：spawn + ping，失败就就地重来（最多 bootAttempts 次）。 */
  function ensureReady() {
    if (state.child && state.ready) return Promise.resolve()
    if (state.starting) return state.starting
    if (state.lastBootFailAt && Date.now() - state.lastBootFailAt < bootCooldownMs) {
      // 刚失败过（多半是超时）：这条动作直接走一次性 CLI，别再白等一个启动时限。
      return Promise.reject(hostError(HOST_UNAVAILABLE, `电脑操作宿主冷却中（${state.lastBootError || '上次启动失败'}）`))
    }
    state.starting = (async () => {
      let lastError = null
      for (let attempt = 1; attempt <= bootAttempts; attempt += 1) {
        try {
          const ms = await bootOnce(attempt)
          if (state.restarts > 0) log(`宿主重建完成（第 ${state.restarts} 次）`)
          log(`宿主就绪：${ms}ms（第 ${attempt} 次尝试，时限 ${state.lastBootTimeoutMs}ms）`)
          state.lastBootFailAt = null
          if (onBoot) {
            try { onBoot({ ok: true, ms, attempt, timeoutMs: state.lastBootTimeoutMs }) } catch { /* 记录失败不影响动作 */ }
          }
          return ms
        } catch (error) {
          lastError = error
          state.bootFailures += 1
          state.lastBootError = `${error?.message || error}${error?.isTimeout ? '（超时）' : ''}`
          state.lastBootFailAt = Date.now()
          if (onBoot) {
            try {
              onBoot({ ok: false, error: state.lastBootError, isTimeout: Boolean(error?.isTimeout), attempt, timeoutMs: state.lastBootTimeoutMs })
            } catch { /* 记录失败不影响动作 */ }
          }
          log(`宿主启动失败（第 ${attempt}/${bootAttempts} 次）：${state.lastBootError}`)
          // 动作从未写进宿主，重来不会重复执行。只有「快速失败」（spawn 失败、脚本缺失、
          // 自检没过）才值得就地重来；等超时那种说明宿主本来就在慢慢编，再来一遍只会再等一轮。
          if (error?.code !== HOST_UNAVAILABLE || error?.isTimeout || attempt >= bootAttempts) break
          shutdown(`启动失败（第 ${attempt} 次）`)
          if (bootRetryDelayMs > 0) await delay(bootRetryDelayMs)
        }
      }
      throw lastError || hostError(HOST_UNAVAILABLE, '电脑操作宿主起不来')
    })()
    const starting = state.starting
    starting.then(
      () => { if (state.starting === starting) state.starting = null },
      () => { if (state.starting === starting) state.starting = null; shutdown('启动失败') },
    )
    return starting
  }

  /**
   * 对外唯一入口。队列保证串行；宿主不在就先拉起。
   * 抛出 HOST_UNAVAILABLE 表示「动作还没发出去」，调用方可以安全退回一次性 CLI。
   */
  function execute(payload, timeoutMs = 20_000) {
    const run = async () => {
      clearIdle()
      await ensureReady()
      try {
        return await request(payload, timeoutMs)
      } finally {
        if (state.child) scheduleIdle()
      }
    }
    const next = state.queue.then(run, run)
    state.queue = next.then(() => undefined, () => undefined)
    return next
  }

  function status() {
    return {
      running: Boolean(state.child),
      ready: Boolean(state.ready),
      pid: state.child?.pid ?? null,
      pending: Boolean(state.pending),
      lastPingMs: state.lastPingMs,
      restarts: state.restarts,
      bootFailures: state.bootFailures,
      lastBootError: state.lastBootError,
      lastBootMs: state.lastBootMs,
      lastBootTimeoutMs: state.lastBootTimeoutMs ?? null,
    }
  }

  function restart(reason) {
    state.restarts += 1
    shutdown(reason || '主动重建')
  }

  return { execute, ensureReady, status, restart, shutdown }
}

export default createComputerHostManager

/**
 * 启动时清一次上一代进程留下的孤儿宿主：主进程被任务管理器强杀时不会走 before-quit，
 * 那条 powershell 会一直挂到空闲超时。这里按命令行特征认人（-AsHost + 本脚本名），
 * 不按进程名乱杀。启动时本进程还没起宿主，所以不会误杀自己。
 */
export function reapStaleComputerHosts(options = {}) {
  if (process.platform !== 'win32') return { ok: true, killed: 0, skipped: 'not-windows' }
  const shell = typeof options.resolveShell === 'function' ? options.resolveShell() : null
  const file = (shell && shell.ok && shell.file) || 'powershell.exe'
  const script = [
    // 注意：这条查询进程自己的命令行里也带着 'computer-control.ps1' 与 '-AsHost'，
    // 不过滤自己就会把自己 Stop-Process 掉，清理也就白跑了。
    "$targets = Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and (($_.CommandLine.Contains('computer-control.ps1') -and $_.CommandLine.Contains('-AsHost')) -or $_.CommandLine.Contains('computer-overlay.ps1')) }",
    '$ids = @($targets | ForEach-Object { $_.ProcessId })',
    'foreach ($procId in $ids) { try { Stop-Process -Id $procId -Force -ErrorAction Stop } catch { } }',
    "[pscustomobject]@{ killed = $ids.Count } | ConvertTo-Json -Compress",
  ].join('; ')
  try {
    const output = execFileSync(file, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8_000,
    })
    const line = String(output || '').trim().split(/\r?\n/).filter(Boolean).at(-1)
    return { ok: true, ...(line ? JSON.parse(line) : { killed: 0 }) }
  } catch (error) {
    return { ok: false, killed: 0, error: String((error && error.message) || error) }
  }
}
