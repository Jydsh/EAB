import { app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu, clipboard, dialog } from 'electron'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { finished } from 'node:stream/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DesktopLocalProjects } from './local-files.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_COMPANY = 'c1'
const PROBE = process.argv.includes('--probe')
const TERMINAL_PROBE = process.argv.includes('--terminal-probe')
const APP_ICON = path.join(here, 'assets', 'eab.ico')

// 开发态从源码启动时也复用安装版的用户目录与登录配置，避免出现两套账号/标签数据。
app.setName('EAB')

if (process.platform === 'win32') app.setAppUserModelId('com.eab.desktop')

let mainWindow = null
let chatUrl = ''
const browserViews = new Map()

function configPath() {
  return path.join(app.getPath('userData'), 'desktop-config.json')
}

function readLocalConfig() {
  const file = configPath()
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeLocalConfig(patch) {
  const file = configPath()
  const previous = readLocalConfig()
  const next = { ...previous, ...patch, updatedAt: new Date().toISOString() }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(next, null, 2), 'utf8')
  return next
}

/* -------------------------------------------------------------------------- */
/* 本地项目文件桥：项目目录只存在于这台电脑，服务端通过登录态派发文件任务。 */
/* -------------------------------------------------------------------------- */

let localProjectFs = null
let bridgeRunning = false
let bridgeLoopPromise = null
let bridgeRegisteredBase = ''

function ensureDeviceId() {
  const config = readLocalConfig()
  const existing = String(config.desktopDeviceId || '').trim()
  if (/^[A-Za-z0-9_-]{8,80}$/.test(existing)) return existing
  const generated = `dev_${crypto.randomUUID().replace(/-/g, '')}`
  writeLocalConfig({ desktopDeviceId: generated })
  return generated
}

function ensureLocalProjectFs() {
  if (localProjectFs) return localProjectFs
  const config = readLocalConfig()
  localProjectFs = new DesktopLocalProjects({
    bindings: config.localProjectRoots && typeof config.localProjectRoots === 'object'
      ? config.localProjectRoots
      : {},
    onChange: (bindings) => writeLocalConfig({ localProjectRoots: bindings }),
  })
  return localProjectFs
}

function desktopInfo() {
  return {
    desktop: true,
    deviceId: ensureDeviceId(),
    deviceName: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    version: app.getVersion(),
    homeDir: app.getPath('home'),
  }
}

/* -------------------------------------------------------------------------- */
/* 本机终端：node-pty + 真实 PTY。PTY 宿主单独跑在 Electron 的 Node 子进程里， */
/* xterm 只负责显示和键盘；提示符、补全、历史、Ctrl+C 都由 shell 自己处理。 */
/* -------------------------------------------------------------------------- */

const terminalSessions = new Map()
const terminalByConversation = new Map()
const terminalHostPending = new Map()
let terminalHost = null
let terminalHostSeq = 0
let terminalSeq = 0
/** 每个对话一个终端；切走不杀进程，超过上限只回收最久未用的那个。 */
const TERMINAL_RETAIN_LIMIT = 4
const TERMINAL_HISTORY_LIMIT = 256 * 1024
const TERMINAL_OUTPUT_LIMIT = 64 * 1024
const TERMINAL_PROMPT_PATTERN = /(?:^|\n)PS ([^\r\n]*?)> ?$/

function trimTerminalText(text, limit) {
  const value = String(text || '')
  if (value.length <= limit) return value
  const cut = value.slice(value.length - limit)
  const newline = cut.indexOf('\n')
  return newline >= 0 ? cut.slice(newline + 1) : cut
}

/** 去掉 ANSI 颜色、光标和 EAB 自己的 OSC 提示符，只留模型能读的纯文本。 */
function stripTerminalAnsi(text) {
  return String(text || '')
    .replace(/\x1b\]633;EAB;[^\x1b]*(?:\x1b\\|\x07)/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r/g, '')
}

function terminalSessionForConversation(conversationId) {
  const key = String(conversationId || '')
  if (!key) return null
  const id = terminalByConversation.get(key)
  return id ? terminalSessions.get(id) || null : null
}

function touchTerminalSession(session) {
  if (session) session.lastActiveAt = Date.now()
}

function trimTerminalSessions(keepId = '') {
  if (terminalSessions.size <= TERMINAL_RETAIN_LIMIT) return
  const candidates = [...terminalSessions.values()]
    .filter((session) => session.id !== keepId)
    .sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0))
  for (const session of candidates) {
    if (terminalSessions.size <= TERMINAL_RETAIN_LIMIT) break
    closeTerminalSession(session.id)
  }
}

function terminalProbeStage(stage, extra = {}) {
  if (!TERMINAL_PROBE) return
  try {
    appendFileSync(
      path.join(here, '../../.eab-dev/terminal-main-stages.log'),
      `${JSON.stringify({ stage, at: Date.now(), ...extra })}\n`,
      'utf8',
    )
  } catch {
    // 探针日志失败不影响主流程。
  }
}

function terminalHostDiagnostic(text) {
  if (app.isPackaged) return
  try {
    appendFileSync(path.join(here, '../../.eab-dev/terminal-host.log'), `${String(text || '')}\n`, 'utf8')
  } catch {
    // 诊断日志失败不影响终端。
  }
}

function findExecutableOnPath(name) {
  const extensions = String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean)
  const candidates = name.includes('.') ? [name] : extensions.map((ext) => `${name}${ext}`)
  for (const directory of String(process.env.PATH || '').split(';')) {
    const base = directory.trim()
    if (!base) continue
    for (const candidate of candidates) {
      const full = path.join(base, candidate)
      try {
        if (existsSync(full) && statSync(full).isFile()) return full
      } catch {
        // 单个 PATH 目录不可访问时继续找。
      }
    }
  }
  return ''
}

function isRealPowerShellPath(candidate) {
  const value = String(candidate || '')
  if (!value) return false
  // 豆包/沙箱运行时也会往 PATH 注入 pwsh 包装器，它不是用户终端里的 PowerShell。
  if (/\\sandbox_runtime\\/i.test(value) || /\\Doubao\\User Data\\/i.test(value)) return false
  return existsSync(value)
}

function terminalShellSpec() {
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
    const localAppData = process.env.LOCALAPPDATA || ''
    const pwshCandidates = [
      path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
      path.join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe'),
      localAppData ? path.join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe') : '',
    ]
    const pathPwsh = findExecutableOnPath('pwsh.exe')
    const pwsh = pwshCandidates.find((candidate) => isRealPowerShellPath(candidate)) ||
      (isRealPowerShellPath(pathPwsh) ? pathPwsh : '')
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const fallback = existsSync(powershell) ? powershell : findExecutableOnPath('powershell.exe')
    const usePwsh = Boolean(pwsh)
    if (!usePwsh && !fallback) return { ok: false, error: '没有找到 PowerShell 7 或 Windows PowerShell 5.1' }
    const init = [
      '[Console]::InputEncoding=[System.Text.Encoding]::UTF8',
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
      '$OutputEncoding=[System.Text.Encoding]::UTF8',
      "$ProgressPreference='SilentlyContinue'",
      'if (Get-Variable PSStyle -ErrorAction SilentlyContinue) { $PSStyle.OutputRendering="Ansi" }',
      '$__eabBasePrompt = $function:prompt',
      // 统一用稳定提示符，主进程靠输出末尾的 “PS <目录>> ” 判断命令结束；
      // 不覆盖成用户自定义 prompt，否则没法可靠识别命令是否跑完。
      'function global:prompt { "PS $($PWD.Path)> " }',
    ].join('; ')
    return {
      ok: true,
      file: usePwsh ? pwsh : fallback,
      args: ['-NoLogo', '-NoExit', '-Command', init],
      label: usePwsh ? 'PowerShell 7' : 'Windows PowerShell',
    }
  }
  return {
    ok: true,
    file: process.env.SHELL || '/bin/sh',
    args: ['-i'],
    label: path.basename(process.env.SHELL || 'sh'),
  }
}

function resolveTerminalCwd(raw) {
  const requested = String(raw || '').trim()
  if (requested) {
    try {
      if (existsSync(requested) && statSync(requested).isDirectory()) return requested
    } catch {
      // 目录不可访问时回落到用户主目录。
    }
  }
  return app.getPath('home') || os.homedir()
}

function clampTerminalSize(cols, rows) {
  return {
    cols: Math.min(500, Math.max(20, Number(cols) || 80)),
    rows: Math.min(200, Math.max(5, Number(rows) || 24)),
  }
}

function terminalSend(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send(channel, payload)
}

function terminalRunOutput(run) {
  const text = stripTerminalAnsi(run?.raw || '')
  return text.length > TERMINAL_OUTPUT_LIMIT ? text.slice(text.length - TERMINAL_OUTPUT_LIMIT) : text
}

function finishTerminalRun(session, exitCode, cwd, extra = {}) {
  const run = session?.activeRun
  if (!run) return
  session.activeRun = null
  if (run.timer) clearTimeout(run.timer)
  if (run.interruptTimer) clearTimeout(run.interruptTimer)
  const output = terminalRunOutput(run)
  const result = {
    command: run.command,
    output,
    exitCode: Number(exitCode) || 0,
    cwd: String(cwd || session.cwd || ''),
    durationMs: Math.max(0, Date.now() - run.startedAt),
    truncated: output.length >= TERMINAL_OUTPUT_LIMIT,
    interrupted: Boolean(run.interrupted),
    timedOut: Boolean(run.timedOut),
    ...extra,
  }
  session.lastResult = result
  session.busy = false
  touchTerminalSession(session)
  run.resolve(result)
}

function handleTerminalPrompt(session, match) {
  const cwd = String(match?.[1] || '').trim()
  if (cwd) session.cwd = cwd
  session.lastPromptAt = Date.now()
  touchTerminalSession(session)
  // 提示符里的 cwd 是真实终端的当前目录；同步给前端保存到对话快照。
  terminalSend('eab:terminal-meta', {
    id: session.id,
    conversationId: session.conversationId || '',
    cwd: session.cwd || '',
    shell: session.shell || '',
    pid: session.pid || 0,
    running: Boolean(session.activeRun),
  })
  // PowerShell 提示符返回时没有可靠的退出码；命令自身报错会留在输出里，交给 Agent 判断。
  if (session.activeRun) finishTerminalRun(session, 0, cwd)
}

function scanTerminalPrompts(session, text) {
  if (!text || !session.activeRun) return
  // WinPTY 下 OSC/ESC 会被过滤，只发普通文本；看“命令输出之后又出现提示符”就算结束。
  const tail = stripTerminalAnsi(String(session.activeRun.raw || '').slice(-400)).trimEnd()
  TERMINAL_PROMPT_PATTERN.lastIndex = 0
  const match = TERMINAL_PROMPT_PATTERN.exec(tail)
  if (!match) return
  if (process.env.EAB_TERMINAL_DEBUG === '1') {
    try {
      appendFileSync(
        path.join(here, '..', '..', '.eab-dev', 'terminal-prompt-debug.log'),
        `${JSON.stringify({ at: Date.now(), id: session.id, match: match[0], tail })}\n`,
      )
    } catch {
      // 调试日志失败不影响终端。
    }
  }
  handleTerminalPrompt(session, match)
}

function flushTerminalOutput(session) {
  if (!session || !session.pending) return
  const text = session.pending
  session.pending = ''
  session.flushTimer = null
  if (text) terminalSend('eab:terminal-data', { id: session.id, data: text })
}

function queueTerminalOutput(session, text) {
  if (!text || session.closed) return
  touchTerminalSession(session)
  session.history = trimTerminalText(`${session.history || ''}${text}`, TERMINAL_HISTORY_LIMIT)
  if (session.activeRun) {
    session.activeRun.raw = trimTerminalText(`${session.activeRun.raw || ''}${text}`, TERMINAL_HISTORY_LIMIT)
  }
  scanTerminalPrompts(session, text)
  session.pending += String(text)
  if (session.pending.length > 64_000) {
    if (session.flushTimer) clearTimeout(session.flushTimer)
    flushTerminalOutput(session)
    return
  }
  if (session.flushTimer) return
  session.flushTimer = setTimeout(() => flushTerminalOutput(session), 12)
}

function clearTerminalHostPending(error) {
  for (const [key, pending] of terminalHostPending) {
    clearTimeout(pending.timer)
    terminalHostPending.delete(key)
    pending.reject(new Error(error))
  }
}

function handleTerminalHostLine(line) {
  const text = String(line || '').trim()
  if (!text) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    terminalHostDiagnostic(`bad line: ${text.slice(0, 300)}`)
    return
  }
  if (message.req) {
    const pending = terminalHostPending.get(String(message.req))
    if (!pending) return
    clearTimeout(pending.timer)
    terminalHostPending.delete(String(message.req))
    pending.resolve(message)
    return
  }
  const id = String(message.id || '')
  if (message.event === 'data') {
    const session = terminalSessions.get(id)
    if (session) queueTerminalOutput(session, message.data)
    return
  }
  if (message.event === 'exit') {
    const session = terminalSessions.get(id)
    if (!session) return
    session.exited = true
    if (session.flushTimer) clearTimeout(session.flushTimer)
    flushTerminalOutput(session)
    if (session.activeRun) {
      finishTerminalRun(session, message.code === undefined ? 1 : message.code, session.cwd, {
        exited: true,
        signal: message.signal === undefined ? null : message.signal,
      })
    }
    if (session.conversationId && terminalByConversation.get(session.conversationId) === id) {
      terminalByConversation.delete(session.conversationId)
    }
    terminalSessions.delete(id)
    if (session.closed) return
    terminalSend('eab:terminal-exit', {
      id,
      code: message.code === undefined ? null : message.code,
      signal: message.signal === undefined ? null : message.signal,
      error: '',
    })
  }
}

function ensureTerminalHost() {
  if (terminalHost && !terminalHost.killed) return terminalHost
  const helper = path.join(here, 'terminal-host.mjs')
  if (!existsSync(helper)) throw new Error(`终端宿主文件不存在：${helper}`)
  const child = spawn(process.execPath, [helper], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'EAB',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  terminalHost = child
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', handleTerminalHostLine)
  child.stderr?.on('data', (data) => terminalHostDiagnostic(String(data || '')))
  child.on('error', (error) => {
    terminalHostDiagnostic(`host error: ${error?.message || error}`)
    clearTerminalHostPending(`终端宿主启动失败：${error?.message || error}`)
  })
  child.on('exit', (code, signal) => {
    terminalHostDiagnostic(`host exit code=${code} signal=${signal}`)
    terminalHost = null
    for (const [id, session] of terminalSessions) {
      session.closed = true
      if (session.activeRun) {
        finishTerminalRun(session, 1, session.cwd, { exited: true, error: '终端宿主已退出' })
      }
      if (session.conversationId && terminalByConversation.get(session.conversationId) === id) {
        terminalByConversation.delete(session.conversationId)
      }
      terminalSessions.delete(id)
      terminalSend('eab:terminal-exit', {
        id,
        code: null,
        signal: null,
        error: '终端宿主已退出',
      })
    }
    clearTerminalHostPending('终端宿主已退出')
  })
  terminalHostDiagnostic(`host started pid=${child.pid || 0}`)
  return child
}

function sendTerminalHost(payload) {
  const child = ensureTerminalHost()
  if (!child?.stdin?.writable) throw new Error('终端宿主不可写')
  child.stdin.write(`${JSON.stringify(payload)}\n`)
}

function terminalHostRequest(op, payload = {}, timeoutMs = 12_000) {
  terminalHostSeq += 1
  const req = `term_req_${Date.now().toString(36)}_${terminalHostSeq}`
  return new Promise((resolve, reject) => {
    let child
    try {
      child = ensureTerminalHost()
    } catch (error) {
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      terminalHostPending.delete(req)
      reject(new Error(`终端宿主响应超时：${op}`))
    }, timeoutMs)
    timer.unref?.()
    terminalHostPending.set(req, { resolve, reject, timer })
    try {
      child.stdin.write(`${JSON.stringify({ req, op, ...payload })}\n`)
    } catch (error) {
      clearTimeout(timer)
      terminalHostPending.delete(req)
      reject(error)
    }
  })
}

function terminalSessionView(session) {
  return {
    ok: true,
    id: session.id,
    shell: session.shell,
    cwd: session.cwd,
    pid: session.pid,
    backend: session.backend,
    cols: session.cols,
    rows: session.rows,
    conversationId: session.conversationId || '',
    busy: Boolean(session.activeRun),
    history: session.history || '',
    lastResult: session.lastResult || null,
  }
}

async function createTerminalSession(options = {}) {
  const conversationId = String(options.conversationId || '').trim()
  const resumeId = String(options.resumeId || '').trim()
  const resumed = resumeId ? terminalSessions.get(resumeId) : null
  if (resumed && !resumed.closed && !resumed.exited) {
    if (conversationId) {
      resumed.conversationId = conversationId
      terminalByConversation.set(conversationId, resumed.id)
    }
    touchTerminalSession(resumed)
    return terminalSessionView(resumed)
  }
  const existingForConversation = terminalSessionForConversation(conversationId)
  if (existingForConversation) {
    touchTerminalSession(existingForConversation)
    return terminalSessionView(existingForConversation)
  }
  terminalProbeStage('create-start', { cwd: options.cwd, cols: options.cols, rows: options.rows })
  const shell = terminalShellSpec()
  terminalProbeStage('shell-resolved', { shell })
  if (!shell.ok) return { ok: false, error: shell.error }
  const cwd = resolveTerminalCwd(options.cwd)
  const size = clampTerminalSize(options.cols, options.rows)
  terminalSeq += 1
  const id = `term_${Date.now().toString(36)}_${terminalSeq}`
  let result
  try {
    result = await terminalHostRequest('create', {
      id,
      file: shell.file,
      args: shell.args,
      cwd,
      cols: size.cols,
      rows: size.rows,
    })
  } catch (error) {
    terminalProbeStage('create-error', { error: String(error?.message || error) })
    return { ok: false, error: String(error?.message || error) }
  }
  if (!result?.ok) return { ok: false, error: String(result?.error || '终端启动失败') }
  const session = {
    id,
    pid: Number(result.pid) || 0,
    shell: shell.label,
    cwd: String(result.cwd || cwd),
    backend: String(result.backend || ''),
    cols: Number(result.cols) || size.cols,
    rows: Number(result.rows) || size.rows,
    conversationId,
    pending: '',
    history: '',
    activeRun: null,
    lastResult: null,
    /** 用户在提示符里敲了一半、还没回车的字符数：Agent 执行前按等量退格清掉，避免拼进命令。 */
    pendingInput: '',
    flushTimer: null,
    closed: false,
    exited: false,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  }
  terminalSessions.set(id, session)
  if (conversationId) terminalByConversation.set(conversationId, id)
  trimTerminalSessions(id)
  terminalProbeStage('create-return', { id, backend: session.backend, pid: session.pid })
  return terminalSessionView(session)
}

function writeTerminalInput(id, data, options = {}) {
  const session = terminalSessions.get(String(id || ''))
  if (!session || session.closed || session.exited) return false
  const text = String(data || '')
  if (!text) return true
  touchTerminalSession(session)
  if (options.user) {
    // 只记用户键盘输入：回车/退格会改变提示符上的已有内容，其它控制键不影响行缓冲。
    let pending = String(session.pendingInput || '')
    for (const char of text) {
      if (char === '\r' || char === '\n') pending = ''
      else if (char === '\x7f' || char === '\b') pending = pending.slice(0, -1)
      else if (char >= ' ' && char !== '\x1b') pending += char
    }
    session.pendingInput = pending.slice(-500)
  }
  try {
    sendTerminalHost({ op: 'input', id: session.id, data: text })
    return true
  } catch {
    return false
  }
}

function resizeTerminalSession(id, cols, rows) {
  const session = terminalSessions.get(String(id || ''))
  if (!session || session.closed || session.exited) return false
  const size = clampTerminalSize(cols, rows)
  session.cols = size.cols
  session.rows = size.rows
  touchTerminalSession(session)
  try {
    sendTerminalHost({ op: 'resize', id: session.id, cols: size.cols, rows: size.rows })
    return { ok: true, cols: size.cols, rows: size.rows }
  } catch {
    return { ok: false }
  }
}

function adoptTerminalSession(id, conversationId) {
  const session = terminalSessions.get(String(id || ''))
  const target = String(conversationId || '').trim()
  if (!session || session.closed || session.exited) return { ok: false, error: '终端会话不存在' }
  if (!target) return { ok: false, error: '会话标识为空' }
  const previous = String(session.conversationId || '')
  if (previous && terminalByConversation.get(previous) === session.id) {
    terminalByConversation.delete(previous)
  }
  session.conversationId = target
  terminalByConversation.set(target, session.id)
  touchTerminalSession(session)
  return terminalSessionView(session)
}

function terminalResultSnapshot(session, extra = {}) {
  const run = session?.activeRun
  const output = run ? terminalRunOutput(run) : String(session?.lastResult?.output || '')
  return {
    id: String(session?.id || ''),
    conversationId: String(session?.conversationId || ''),
    shell: String(session?.shell || ''),
    cwd: String(session?.cwd || ''),
    running: Boolean(run),
    busy: Boolean(run),
    output,
    exitCode: run ? null : (session?.lastResult?.exitCode ?? null),
    lastCommand: run ? String(run.command || '') : String(session?.lastResult?.command || ''),
    startedAt: run?.startedAt || null,
    ...extra,
  }
}

async function ensureTerminalForConversation(options = {}) {
  const conversationId = String(options.conversationId || '').trim()
  if (!conversationId) return { ok: false, error: '缺少当前对话标识' }
  const existing = terminalSessionForConversation(conversationId)
  if (existing) {
    touchTerminalSession(existing)
    return terminalSessionView(existing)
  }
  const created = await createTerminalSession({
    conversationId,
    cwd: options.cwd,
    cols: options.cols,
    rows: options.rows,
  })
  return created
}

async function runTerminalCommand(options = {}) {
  const conversationId = String(options.conversationId || '').trim()
  const command = String(options.command || '')
  if (!command.trim()) return { ok: false, error: '命令不能为空' }
  if (!conversationId) return { ok: false, error: '缺少当前对话标识' }
  let session = terminalSessionForConversation(conversationId)
  if (!session) {
    const created = await ensureTerminalForConversation({
      conversationId,
      cwd: options.cwd,
      cols: options.cols,
      rows: options.rows,
    })
    if (!created?.ok) return created
    session = terminalSessionForConversation(conversationId)
  }
  if (!session || session.closed || session.exited) return { ok: false, error: '终端会话不可用' }
  terminalSend('eab:terminal-agent-open', {
    id: session.id,
    conversationId,
    shell: session.shell,
    cwd: session.cwd,
    agent: true,
  })
  if (session.activeRun) {
    return {
      ok: false,
      error: '终端正在执行另一条命令',
      code: 'conflict',
      result: terminalResultSnapshot(session),
    }
  }
  let resolveDone = () => undefined
  const done = new Promise((resolve) => { resolveDone = resolve })
  const run = {
    command,
    startedAt: Date.now(),
    raw: '',
    resolve: resolveDone,
    timer: null,
    interruptTimer: null,
    interrupted: false,
    timedOut: false,
  }
  session.activeRun = run
  session.busy = true
  touchTerminalSession(session)
  // 用户可能已在提示符里敲了半行（还没回车）：先按等量退格清掉，再发命令。
  // 不用 Ctrl+U，WinPTY 下它会被当成可打印字符拼进命令（实测变成“^Uecho”）。
  const pendingInput = String(session.pendingInput || '')
  const clearPending = pendingInput ? '\x7f'.repeat(Math.min(pendingInput.length, 500)) : ''
  session.pendingInput = ''
  if (!writeTerminalInput(session.id, `${clearPending}${command}\r`)) {
    session.activeRun = null
    session.busy = false
    return { ok: false, error: '无法写入终端' }
  }

  if (options.detached) {
    const winner = await Promise.race([
      done,
      new Promise((resolve) => setTimeout(() => resolve(null), 180)),
    ])
    if (winner) {
      return { ok: true, result: { ...winner, running: false } }
    }
    return {
      ok: true,
      result: terminalResultSnapshot(session, {
        hint: '命令已发送但仍在运行；用 action=send 处理交互提示，用 action=read 读输出，用 action=interrupt 中断。',
      }),
    }
  }

  const timeoutMs = Math.min(300_000, Math.max(5_000, Number(options.timeoutMs) || 120_000))
  const timedOut = new Promise((resolve) => {
    run.timer = setTimeout(() => {
      run.timedOut = true
      try {
        writeTerminalInput(session.id, '\x03')
      } catch {
        // 终端已退出时忽略。
      }
      resolve({
        ...terminalResultSnapshot(session, {
          timedOut: true,
          exitCode: 130,
          hint: '命令超过等待时间，已发送 Ctrl+C；进程可能仍在清理，可用 action=read 继续观察。',
        }),
        timedOut: true,
      })
    }, timeoutMs)
  })
  const result = await Promise.race([done, timedOut])
  if (result?.timedOut) {
    session.lastResult = result
    return { ok: true, result }
  }
  return { ok: true, result }
}

function readTerminalSession(options = {}) {
  const conversationId = String(options.conversationId || '').trim()
  const session = terminalSessionForConversation(conversationId)
  if (!session) {
    return { ok: false, error: '当前对话还没有打开终端' }
  }
  const snapshot = terminalResultSnapshot(session)
  const tailChars = Math.min(TERMINAL_OUTPUT_LIMIT, Math.max(1_000, Number(options.tailChars) || 12_000))
  const screen = stripTerminalAnsi(session.history || '')
  return {
    ok: true,
    result: {
      ...snapshot,
      screen: screen.length > tailChars ? screen.slice(screen.length - tailChars) : screen,
      output: snapshot.output.length > tailChars ? snapshot.output.slice(snapshot.output.length - tailChars) : snapshot.output,
      truncated: screen.length > tailChars,
    },
  }
}

function sendTerminalInput(options = {}) {
  const conversationId = String(options.conversationId || '').trim()
  const session = terminalSessionForConversation(conversationId)
  if (!session) return { ok: false, error: '当前对话还没有打开终端' }
  const text = String(options.text || '')
  const enter = Boolean(options.enter)
  if (!text && !enter) return { ok: false, error: '输入内容为空' }
  if (!writeTerminalInput(session.id, `${text}${enter ? '\r' : ''}`)) {
    return { ok: false, error: '终端不可写' }
  }
  return { ok: true, result: terminalResultSnapshot(session, { sent: true }) }
}

function interruptTerminalSession(options = {}) {
  const conversationId = String(options.conversationId || '').trim()
  const session = terminalSessionForConversation(conversationId)
  if (!session) return { ok: false, error: '当前对话还没有打开终端' }
  if (!writeTerminalInput(session.id, '\x03')) return { ok: false, error: '终端不可写' }
  const run = session.activeRun
  if (run) {
    run.interrupted = true
    if (run.interruptTimer) clearTimeout(run.interruptTimer)
    run.interruptTimer = setTimeout(() => {
      if (session.activeRun === run) {
        finishTerminalRun(session, 130, session.cwd, { interrupted: true, timedOut: false })
      }
    }, 1_200)
  }
  return { ok: true, result: terminalResultSnapshot(session, { interrupted: Boolean(run) }) }
}

async function openTerminalForConversation(options = {}) {
  const created = await ensureTerminalForConversation(options)
  if (!created?.ok) return created
  terminalSend('eab:terminal-agent-open', {
    id: created.id,
    conversationId: created.conversationId,
    shell: created.shell,
    cwd: created.cwd,
  })
  return created
}



function closeTerminalSession(id) {
  const key = String(id || '')
  const session = terminalSessions.get(key)
  if (!session) return { ok: true, alreadyClosed: true }
  session.closed = true
  const conversationId = String(session.conversationId || '')
  if (conversationId && terminalByConversation.get(conversationId) === key) {
    terminalByConversation.delete(conversationId)
  }
  terminalSessions.delete(key)
  if (session.flushTimer) {
    clearTimeout(session.flushTimer)
    session.flushTimer = null
  }
  if (session.activeRun) {
    // 关闭终端时把正在等待的 Agent 命令收尾，避免桥任务一直挂到超时。
    finishTerminalRun(session, 130, session.cwd, {
      interrupted: true,
      error: '终端已被关闭',
    })
  }
  try {
    sendTerminalHost({ op: 'close', id: key })
  } catch {
    // 宿主没启动时忽略。
  }
  return { ok: true }
}

function destroyAllTerminals() {
  for (const id of [...terminalSessions.keys()]) closeTerminalSession(id)
}

function stopTerminalHost() {
  const child = terminalHost
  terminalHost = null
  if (!child) return
  try {
    if (child.stdin?.writable) child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`)
  } catch {
    // 忽略。
  }
  setTimeout(() => {
    try {
      if (!child.killed) child.kill()
    } catch {
      // 忽略。
    }
  }, 80).unref?.()
}


async function desktopCookieHeader() {
  if (!chatUrl) return ''
  try {
    const cookies = await webSession().cookies.get({ url: new URL(chatUrl).origin })
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
  } catch {
    return ''
  }
}

async function bridgeRequest(pathname, options = {}) {
  const base = serverBaseUrl()
  if (!base) throw new Error('尚未配置 EAB 服务器')
  const cookie = await desktopCookieHeader()
  if (!cookie) throw Object.assign(new Error('尚未登录'), { code: 'UNAUTHORIZED' })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs) || 35_000)
  try {
    const response = await fetch(new URL(pathname, base), {
      method: options.method || 'GET',
      headers: {
        accept: 'application/json',
        cookie,
        'x-eab-desktop': '1',
        'x-eab-desktop-device': desktopInfo().deviceId,
        ...(options.body ? { 'content-type': 'application/json' } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
    })
    if (response.status === 401 || response.status === 403) {
      throw Object.assign(new Error('尚未登录'), { code: 'UNAUTHORIZED' })
    }
    if (response.status === 204) return null
    const text = await response.text()
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      throw new Error(`桌面文件桥返回了非 JSON 响应（HTTP ${response.status}）`)
    }
    if (!response.ok) {
      const error = new Error(String(payload?.message || payload?.error || `HTTP ${response.status}`))
      error.payload = payload
      throw error
    }
    return payload?.data && typeof payload.data === 'object' ? payload.data : payload
  } finally {
    clearTimeout(timer)
  }
}

async function postDesktopJobResult(job, result) {
  await bridgeRequest(`api/desktop/bridge/jobs/${encodeURIComponent(job.id)}/result`, {
    method: 'POST',
    timeoutMs: 15_000,
    body: result,
  })
}

function terminalJobError(error, hint = '') {
  const code = String(error?.code || '').trim()
  const status = ['not_found', 'forbidden', 'validation', 'conflict'].includes(code)
    ? code
    : 'internal'
  return {
    ok: false,
    error: {
      status,
      message: String(error?.message || error || '桌面终端执行失败'),
      hint: String(error?.hint || hint || ''),
    },
  }
}

async function runDesktopBridgeLoop() {
  while (bridgeRunning) {
    try {
      if (!chatUrl) {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        continue
      }
      const info = desktopInfo()
      const base = serverBaseUrl()
      if (!base) throw new Error('没有可用的服务器地址')
      if (bridgeRegisteredBase !== base) bridgeRegisteredBase = ''
      if (!bridgeRegisteredBase) {
        await bridgeRequest('api/desktop/bridge/register', {
          method: 'POST',
          timeoutMs: 15_000,
          body: {
            deviceId: info.deviceId,
            name: info.deviceName,
            platform: info.platform,
          },
        })
        bridgeRegisteredBase = base
        reportBrowserTabsSoon()
      }
      const jobData = await bridgeRequest(
        `api/desktop/bridge/jobs?deviceId=${encodeURIComponent(info.deviceId)}`,
        { timeoutMs: 28_000 },
      )
      const job = jobData?.job ?? jobData
      if (!bridgeRunning) break
      if (!job?.id) continue
      if (job.kind === 'terminal') {
        // 终端命令可能跑几十秒，不能占住浏览器/文件任务的轮询；单独并发执行并异步回传。
        void executeTerminalBridgeJob(job)
          .then((result) => postDesktopJobResult(job, result))
          .catch((error) => {
            console.warn('[terminal-job] result failed', error?.message || error)
          })
        continue
      }
      const result = job.kind === 'browser'
        ? await executeNativeBrowserJob(job)
        : ensureLocalProjectFs().execute(job)
      await postDesktopJobResult(job, result)
    } catch (error) {
      if (!bridgeRunning) break
      console.warn('[bridge] error', error?.code || error?.message || error)
      // 服务重启、会话过期或设备表丢失时，服务端会要求重新注册，不能一直 409 空转。
      if (error?.code === 'UNAUTHORIZED' || error?.payload?.code === 'EAB_CONFLICT') {
        bridgeRegisteredBase = ''
      }
      await new Promise((resolve) => setTimeout(resolve, error?.code === 'UNAUTHORIZED' ? 4000 : 2500))
    }
  }
}

function restartDesktopBridge() {
  if (!chatUrl) return
  bridgeRegisteredBase = ''
  if (bridgeRunning) return
  bridgeRunning = true
  bridgeLoopPromise = runDesktopBridgeLoop()
    .catch(() => undefined)
    .finally(() => {
      bridgeRunning = false
      bridgeLoopPromise = null
    })
}

function stopDesktopBridge() {
  bridgeRunning = false
  bridgeRegisteredBase = ''
}

function normalizeChatUrl(raw) {
  let text = String(raw || '').trim()
  if (!text) throw new Error('请填写 EAB 服务地址')
  // 允许直接填 IP:端口 或域名，默认按 http 处理；桌面端主要跑在内网。
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) text = `http://${text}`
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('地址格式不正确，请填写例如 http://192.168.1.13:8787/chat')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只支持 http/https 地址')
  }
  if (parsed.username || parsed.password) {
    throw new Error('地址不能包含账号密码')
  }
  if (parsed.pathname === '/' || parsed.pathname === '') {
    parsed.pathname = '/chat'
  }
  if (!parsed.searchParams.get('company') && (parsed.pathname === '/chat' || parsed.pathname === '/chat.html')) {
    parsed.searchParams.set('company', DEFAULT_COMPANY)
  }
  return parsed.href
}

/** 把 Chromium / fetch 的底层错误翻译成用户能照着排查的一句话。 */
function describeConnectionFailure(raw) {
  const cause = raw?.cause
  const text = [
    raw?.message,
    raw?.code,
    cause?.message,
    cause?.code,
    cause?.errno,
  ].filter(Boolean).join(' ').trim()
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED/i.test(text)) {
    return '目标端口拒绝连接。EAB 服务可能没有启动，或地址里的端口不正确。'
  }
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND/i.test(text)) {
    return '找不到这个主机名。请检查服务器 IP、域名或当前网络。'
  }
  if (/ERR_INTERNET_DISCONNECTED|ENETUNREACH|EHOSTUNREACH/i.test(text)) {
    return '当前电脑没有连上网络，或无法到达这个内网地址。'
  }
  if (/ERR_TIMED_OUT|ETIMEDOUT|abort/i.test(text)) {
    return '连接超时。请确认服务器在线，以及防火墙是否允许这个端口。'
  }
  if (/ERR_CERT|CERT_|certificate/i.test(text)) {
    return 'HTTPS 证书校验失败。请检查证书域名、有效期，或改用管理员提供的正确地址。'
  }
  // Chromium 的原始文案通常以 ERR_XXX (-102) 开头，保留后半句更有用。
  return text.replace(/^ERR_[A-Z0-9_]+(?:\s*\(-?\d+\))?\s*/i, '') || '无法连接到 EAB 服务'
}

/**
 * 桌面端只探测公开健康检查，不登录、不读取业务数据。
 * 用于设置页给出“服务可达 / 版本号”，避免用户保存一个完全不通的地址。
 */
async function probeDesktopServer(rawUrl) {
  let normalized = ''
  try {
    normalized = normalizeChatUrl(rawUrl)
  } catch (error) {
    return { ok: false, reachable: false, url: '', error: error.message, code: 'INVALID_URL' }
  }
  let healthUrl
  try {
    const parsed = new URL(normalized)
    const basePath = parsed.pathname.replace(/\/chat(?:\.html)?$/i, '')
    healthUrl = new URL(`${basePath || ''}/api/health`, parsed.origin)
  } catch {
    return { ok: false, reachable: false, url: normalized, error: '地址格式不正确', code: 'INVALID_URL' }
  }
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4500)
  timer.unref?.()
  try {
    const response = await fetch(healthUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
      cache: 'no-store',
    })
    const latencyMs = Date.now() - startedAt
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    const detail = payload?.data && typeof payload.data === 'object' ? payload.data : payload
    if (!response.ok) {
      return {
        ok: false,
        reachable: true,
        status: response.status,
        latencyMs,
        url: normalized,
        error: `服务返回 HTTP ${response.status}，健康检查接口不可用。`,
        code: 'HTTP_STATUS',
      }
    }
    // 健康检查在两个入口都会返回 200；用端口字段识别“管理端口被当成员工工作台”。
    try {
      const parsed = new URL(normalized)
      const actualPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
      const chatPort = Number(detail?.chatPort)
      const adminPort = Number(detail?.adminPort)
      if (Number.isFinite(chatPort) && Number.isFinite(adminPort) && actualPort === adminPort && actualPort !== chatPort) {
        const suggested = new URL(normalized)
        suggested.port = String(chatPort)
        return {
          ok: false,
          reachable: true,
          status: response.status,
          latencyMs,
          url: normalized,
          version: String(detail?.version || ''),
          code: 'WRONG_ENTRY',
          suggestedUrl: suggested.toString(),
          error: `当前地址是管理控制台端口（${adminPort}），员工工作台在 ${suggested.toString()}。请改用员工对话端口。`,
        }
      }
    } catch {
      // 端口字段缺失或 URL 异常时按健康检查通过处理。
    }
    return {
      ok: true,
      reachable: true,
      status: response.status,
      latencyMs,
      url: normalized,
      version: String(detail?.version || ''),
      code: '',
      error: '',
    }
  } catch (error) {
    const code = String(error?.cause?.code || error?.code || '')
    return {
      ok: false,
      reachable: false,
      url: normalized,
      latencyMs: Date.now() - startedAt,
      error: describeConnectionFailure(error),
      code,
    }
  } finally {
    clearTimeout(timer)
  }
}


function readConfiguredChatUrl() {
  const fromEnv = String(process.env.EAB_DESKTOP_URL || '').trim()
  if (fromEnv) {
    try {
      return normalizeChatUrl(fromEnv)
    } catch {
      // 环境变量写错时退回首次配置页，避免启动即白屏。
    }
  }
  const candidates = [configPath(), path.join(here, 'desktop-config.json')]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const url = normalizeChatUrl(parsed?.serverUrl)
      return url
    } catch {
      // 配置损坏或地址非法时继续找下一个来源。
    }
  }
  return ''
}

/**
 * 桌面版加载的是 EAB 服务端页面，不是 localhost。
 * Chromium 默认只在安全上下文暴露 navigator.mediaDevices；内网 HTTP 会让语音按钮直接消失。
 * 启动时把当前 EAB 服务 origin 声明为可信来源，让桌面端在 HTTP 下也能录音；
 * 仅限当前已配置的 EAB origin，不影响右侧打开的其他网站。
 */
function insecureChatOrigin(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''))
    if (parsed.protocol !== 'http:') return ''
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return ''
    return parsed.origin
  } catch {
    return ''
  }
}

const startupChatUrl = readConfiguredChatUrl()
const startupInsecureOrigin = insecureChatOrigin(startupChatUrl)
if (startupInsecureOrigin) {
  // 必须在 app ready 前设置；Chromium 在创建网络上下文时读取该开关。
  app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', startupInsecureOrigin)
}

function saveConfiguredChatUrl(url) {
  writeLocalConfig({ serverUrl: url })
}

let sharedBrowserSession = null
function browserPartition() {
  const owner = String(process.env.EAB_DESKTOP_OWNER || 'default').replace(/[^a-zA-Z0-9_-]/g, '_')
  return `persist:eab-web-${owner}`
}

/**
 * 主窗口和所有原生网页标签必须共用同一个持久会话。
 * 否则用户在 EAB 里登录后只是登录了主窗口，右侧原生标签仍然是无登录状态。
 */
function webSession() {
  if (!sharedBrowserSession) sharedBrowserSession = session.fromPartition(browserPartition())
  return sharedBrowserSession
}

function validPageUrl(raw) {
  const text = String(raw || '').trim()
  if (!text) throw new Error('网址不能为空')
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('网址格式不正确')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只允许 http/https 网页')
  }
  if (parsed.username || parsed.password) throw new Error('网址不能包含账号密码')
  return parsed.href
}

function validAction(raw) {
  const action = String(raw || '').trim()
  if (!['back', 'forward', 'reload', 'navigate'].includes(action)) throw new Error('不支持的浏览器动作')
  return action
}

function safeFavicon(raw) {
  const url = String(Array.isArray(raw) ? raw[0] || '' : raw || '').trim()
  if (!url) return ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href
    if (parsed.protocol === 'data:' && /^data:image\//i.test(url)) return url
    return ''
  } catch {
    return ''
  }
}

function currentState(pageId, extra = {}) {
  const entry = browserViews.get(pageId)
  if (!entry) return null
  const wc = entry.view.webContents
  return {
    native: true,
    pageId,
    sessionId: String(entry.sessionId || ''),
    url: wc.getURL(),
    title: wc.getTitle(),
    favicon: entry.favicon || '',
    loading: wc.isLoading(),
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward(),
    ...extra,
  }
}

function emitState(pageId, extra = {}) {
  const state = currentState(pageId, extra)
  if (!state || !mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('eab:browser-state', state)
}

/* -------------------------------------------------------------------------- */
/* 右侧浏览器标签页持久化与 Agent 桥：标签页在本机主进程里常驻，页面刷新不丢。 */
/* -------------------------------------------------------------------------- */

let activeBrowserPageId = ''
let activeChatSessionId = ''
let browserTabsRestored = false
let browserTabsRestoring = false
let browserTabsOwnerUserId = ''
let browserTabsPersistTimer = null
let browserTabsReportTimer = null

/** 右侧标签页按对话归属；没有会话归属的旧标签不会显示在任何对话里。 */
function browserTabsPayload(sessionId = activeChatSessionId) {
  const target = String(sessionId || '')
  const entries = [...browserViews.values()].filter(
    (entry) => String(entry.sessionId || '') === target,
  )
  const tabs = entries.map((entry) => ({
    pageId: entry.pageId,
    sessionId: target,
    title: entry.view.webContents.getTitle() || '',
    url: entry.view.webContents.getURL() || '',
    favicon: entry.favicon || '',
    active: entry.pageId === activeBrowserPageId,
  }))
  const activeEntry = browserViews.get(activeBrowserPageId)
  const activePageId = activeEntry && String(activeEntry.sessionId || '') === target
    ? activeBrowserPageId
    : entries[0]?.pageId || ''
  for (const tab of tabs) tab.active = tab.pageId === activePageId
  return { sessionId: target, activePageId, tabs }
}

/** 切换对话时只显示该对话自己的原生标签，并立即隐藏其它对话的网页视图。 */
function setActiveChatSession(sessionId) {
  const target = String(sessionId || '')
  if (activeChatSessionId === target) return browserTabsPayload(target)
  activeChatSessionId = target
  const first = [...browserViews.values()].find(
    (entry) => String(entry.sessionId || '') === target,
  )
  activeBrowserPageId = first?.pageId || ''
  hideAllViews()
  persistBrowserTabsSoon()
  return browserTabsPayload(target)
}

function browserTabsConfigPayload() {
  const sessions = {}
  for (const entry of browserViews.values()) {
    const sessionId = String(entry.sessionId || '')
    if (!sessionId || !/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) continue
    const group = sessions[sessionId] || { activePageId: '', tabs: [] }
    const active = entry.pageId === activeBrowserPageId
    if (active) group.activePageId = entry.pageId
    group.tabs.push({
      pageId: entry.pageId,
      title: entry.view.webContents.getTitle() || '',
      url: entry.view.webContents.getURL() || '',
      favicon: entry.favicon || '',
    })
    sessions[sessionId] = group
  }
  return {
    version: 2,
    ownerUserId: browserTabsOwnerUserId,
    activeSessionId: activeChatSessionId,
    sessions,
  }
}

function reportBrowserTabsSoon() {
  if (browserTabsReportTimer) clearTimeout(browserTabsReportTimer)
  browserTabsReportTimer = setTimeout(() => {
    browserTabsReportTimer = null
    const payload = browserTabsPayload()
    void bridgeRequest('api/desktop/bridge/tabs', {
      method: 'POST',
      timeoutMs: 10_000,
      body: payload,
    }).catch(() => {
      // 未登录/服务重启期间忽略；下一轮状态变化或桥重连后会再上报。
    })
  }, 500)
}

function persistBrowserTabsSoon() {
  if (browserTabsRestoring) return
  if (browserTabsPersistTimer) clearTimeout(browserTabsPersistTimer)
  browserTabsPersistTimer = setTimeout(() => {
    browserTabsPersistTimer = null
    writeLocalConfig({ browserTabs: browserTabsConfigPayload() })
    reportBrowserTabsSoon()
  }, 300)
}

function persistBrowserTabsNow() {
  if (browserTabsPersistTimer) {
    clearTimeout(browserTabsPersistTimer)
    browserTabsPersistTimer = null
  }
  writeLocalConfig({ browserTabs: browserTabsConfigPayload() })
  reportBrowserTabsSoon()
}

function setActiveBrowserPage(pageId) {
  const target = String(pageId || '')
  if (target && !browserViews.has(target)) return
  activeBrowserPageId = target
  persistBrowserTabsSoon()
}

function resetBrowserTabsForOwner(ownerUserId) {
  for (const entry of browserViews.values()) {
    try {
      entry.view.webContents.close()
    } catch {
      // 已销毁时忽略
    }
    try {
      mainWindow?.contentView?.removeChildView(entry.view)
    } catch {
      // 窗口已关闭时忽略
    }
  }
  browserViews.clear()
  activeBrowserPageId = ''
  activeChatSessionId = ''
  browserTabsOwnerUserId = String(ownerUserId || '')
  writeLocalConfig({
    browserTabs: {
      version: 2,
      ownerUserId: browserTabsOwnerUserId,
      activeSessionId: '',
      sessions: {},
    },
  })
}

async function restoreBrowserTabsIfNeeded(userId = '', sessionId = '') {
  const targetUser = String(userId || '')
  const targetSession = String(sessionId || '')
  if (browserTabsRestored) {
    if (targetUser && browserTabsOwnerUserId && targetUser !== browserTabsOwnerUserId) {
      resetBrowserTabsForOwner(targetUser)
      setActiveChatSession(targetSession)
      reportBrowserTabsSoon()
      return
    }
    if (targetSession !== activeChatSessionId) {
      setActiveChatSession(targetSession)
      reportBrowserTabsSoon()
    }
    return
  }
  browserTabsRestored = true
  if (browserViews.size > 0) {
    setActiveChatSession(targetSession)
    return
  }
  const saved = readLocalConfig().browserTabs
  if (targetUser && saved?.ownerUserId && String(saved.ownerUserId) !== targetUser) {
    resetBrowserTabsForOwner(targetUser)
    setActiveChatSession(targetSession)
    return
  }
  browserTabsOwnerUserId = targetUser || String(saved?.ownerUserId || '')
  const savedSessions = saved?.sessions && typeof saved.sessions === 'object' && !Array.isArray(saved.sessions)
    ? saved.sessions
    : null
  const sessions = savedSessions
    ? Object.entries(savedSessions).map(([key, value]) => [String(key), value])
    : []
  browserTabsRestoring = true
  try {
    let opened = 0
    // 按会话恢复；每个会话最多 12 个，总量上限 24，避免历史会话无限开页面。
    for (const [ownerSessionId, value] of sessions) {
      if (!ownerSessionId || !/^[A-Za-z0-9_-]{1,120}$/.test(ownerSessionId)) continue
      const tabs = Array.isArray(value?.tabs) ? value.tabs : []
      for (const tab of tabs) {
        if (opened >= 24) break
        const pageId = String(tab?.pageId || '')
        if (!/^dp_[A-Za-z0-9_-]{4,80}$/.test(pageId)) continue
        try {
          await openNativePage(String(tab?.url || ''), {
            pageId,
            sessionId: ownerSessionId,
            broadcast: false,
            activate: false,
          })
          opened += 1
        } catch {
          // 历史网址失效（协议变化/数据损坏）时跳过，不影响其它标签。
        }
      }
      if (opened >= 24) break
    }
  } finally {
    browserTabsRestoring = false
  }
  setActiveChatSession(targetSession || String(saved?.activeSessionId || ''))
  const savedActive = String(saved?.sessions?.[activeChatSessionId]?.activePageId || '')
  const currentEntries = [...browserViews.values()].filter(
    (entry) => String(entry.sessionId || '') === activeChatSessionId,
  )
  activeBrowserPageId = currentEntries.some((entry) => entry.pageId === savedActive)
    ? savedActive
    : currentEntries[0]?.pageId || ''
  persistBrowserTabsSoon()
}

function clearPersistedBrowserTabs() {
  browserTabsRestored = true
  activeBrowserPageId = ''
  activeChatSessionId = ''
  browserTabsOwnerUserId = ''
  writeLocalConfig({
    browserTabs: {
      version: 2,
      ownerUserId: '',
      activeSessionId: '',
      sessions: {},
    },
  })
}

function hideAllViews() {
  for (const entry of browserViews.values()) {
    entry.visible = false
    entry.view.setVisible(false)
  }
}

function clampRect(rect) {
  if (!mainWindow || mainWindow.isDestroyed()) return null
  const bounds = mainWindow.getContentBounds()
  const x = Math.max(0, Math.round(Number(rect?.x) || 0))
  const y = Math.max(0, Math.round(Number(rect?.y) || 0))
  const width = Math.max(0, Math.round(Number(rect?.width) || 0))
  const height = Math.max(0, Math.round(Number(rect?.height) || 0))
  return {
    x,
    y,
    width: Math.max(0, Math.min(width, bounds.width - x)),
    height: Math.max(0, Math.min(height, bounds.height - y)),
  }
}

function sendBrowserEvent(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send(channel, payload)
}

function openLinkInNewTab(pageId, rawUrl, disposition) {
  let url = ''
  try {
    url = validPageUrl(rawUrl)
  } catch {
    return
  }
  const activate = disposition !== 'background-tab'
  void openNativePage(url, {
    broadcast: true,
    activate,
    openerPageId: pageId,
    disposition: String(disposition || 'foreground-tab'),
  })
}

function showPageContextMenu(pageId, wc, params) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const template = []
  let linkUrl = ''
  if (params.linkURL) {
    try {
      linkUrl = validPageUrl(params.linkURL)
    } catch {
      linkUrl = ''
    }
  }
  if (linkUrl) {
    template.push(
      { label: '在新标签页打开', click: () => openLinkInNewTab(pageId, linkUrl, 'foreground-tab') },
      { label: '在后台标签页打开', click: () => openLinkInNewTab(pageId, linkUrl, 'background-tab') },
      { label: '在系统浏览器打开', click: () => void shell.openExternal(linkUrl) },
      { type: 'separator' },
      { label: '复制链接地址', click: () => clipboard.writeText(linkUrl) },
      { type: 'separator' },
    )
  }
  if (params.isEditable) {
    template.push(
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' },
      { type: 'separator' },
    )
  } else if (params.selectionText) {
    template.push({ role: 'copy', label: '复制选中文字' }, { type: 'separator' })
  }
  if (wc.navigationHistory.canGoBack()) {
    template.push({ label: '后退', click: () => wc.navigationHistory.goBack() })
  }
  if (wc.navigationHistory.canGoForward()) {
    template.push({ label: '前进', click: () => wc.navigationHistory.goForward() })
  }
  template.push(
    { label: '刷新', click: () => wc.reload() },
    { label: '复制页面地址', click: () => clipboard.writeText(wc.getURL()) },
    { label: '在系统浏览器打开', click: () => void shell.openExternal(wc.getURL()) },
  )
  Menu.buildFromTemplate(template).popup({ window: mainWindow })
}

function handleWindowBrowserShortcut(event, input) {
  if (!input || input.type !== 'keyDown') return
  const key = String(input.key || '')
  const lower = key.toLowerCase()
  const ctrl = Boolean(input.control || input.meta)
  const alt = Boolean(input.alt)
  const send = (command) => {
    event.preventDefault()
    sendBrowserEvent('eab:browser-command', { command, scope: 'shell' })
  }
  if (ctrl && lower === 't') return send('new-tab')
  if (ctrl && lower === 'w') return send('close-tab')
  if (ctrl && key === 'Tab') return send(input.shift ? 'previous-tab' : 'next-tab')
  if (ctrl && lower === 'l') return send('focus-address')
  if (ctrl && lower === 'r') return send('reload')
  if (lower === 'f5') return send('reload')
  if (alt && key === 'ArrowLeft') return send('back')
  if (alt && key === 'ArrowRight') return send('forward')
}

function handleBrowserShortcut(pageId, wc, event, input) {
  if (!input || input.type !== 'keyDown') return
  const key = String(input.key || '')
  const lower = key.toLowerCase()
  const ctrl = Boolean(input.control || input.meta)
  const alt = Boolean(input.alt)
  const send = (command) => {
    event.preventDefault()
    sendBrowserEvent('eab:browser-command', { command, pageId })
  }
  if (ctrl && lower === 't') return send('new-tab')
  if (ctrl && lower === 'w') return send('close-tab')
  if (ctrl && key === 'Tab') return send(input.shift ? 'previous-tab' : 'next-tab')
  if (ctrl && lower === 'l') return send('focus-address')
  if (alt && key === 'ArrowLeft') return send('back')
  if (alt && key === 'ArrowRight') return send('forward')
  if (lower === 'f5' || (ctrl && lower === 'r')) {
    event.preventDefault()
    wc.reload()
  }
}

function wireBrowserView(pageId, view) {
  const wc = view.webContents
  wc.setWindowOpenHandler((details) => {
    // 与豆包浏览器一致：target=_blank / window.open 进入 EAB 自己的标签页，
    // Ctrl+点击或中键点击按 background-tab 在后台打开；当前页的普通链接仍走 will-navigate 同页跳转。
    openLinkInNewTab(pageId, details.url, details.disposition)
    return { action: 'deny' }
  })
  wc.on('will-navigate', (event, url) => {
    try {
      validPageUrl(url)
    } catch {
      event.preventDefault()
    }
  })
  wc.on('will-redirect', (event, url) => {
    try {
      validPageUrl(url)
    } catch {
      event.preventDefault()
    }
  })
  wc.on('context-menu', (_event, params) => showPageContextMenu(pageId, wc, params))
  wc.on('before-input-event', (event, input) => handleBrowserShortcut(pageId, wc, event, input))
  for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) {
    wc.on(event, () => {
      if (event === 'did-navigate') {
        const entry = browserViews.get(pageId)
        if (entry) entry.favicon = ''
      }
      emitState(pageId)
      persistBrowserTabsSoon()
    })
  }
  wc.on('page-favicon-updated', (_event, favicons) => {
    const entry = browserViews.get(pageId)
    if (!entry) return
    const favicon = safeFavicon(favicons)
    if (!favicon || favicon === entry.favicon) return
    entry.favicon = favicon
    emitState(pageId)
    persistBrowserTabsSoon()
  })
  wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame) return
    if (code === -3) return // ERR_ABORTED：用户切页或重复导航
    emitState(pageId, { error: String(description || `加载失败 (${code})`), url })
  })
  wc.on('destroyed', () => {
    const entry = browserViews.get(pageId)
    browserViews.delete(pageId)
    if (activeBrowserPageId === pageId) {
      activeBrowserPageId = [...browserViews.values()].find(
        (item) => String(item.sessionId || '') === String(entry?.sessionId || activeChatSessionId),
      )?.pageId || ''
    }
    persistBrowserTabsSoon()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('eab:browser-closed', { pageId })
  })
}

async function openNativePage(rawUrl, options = {}) {
  const url = validPageUrl(rawUrl)
  const requestedPageId = String(options.pageId || '')
  const pageId = /^dp_[A-Za-z0-9_-]{4,80}$/.test(requestedPageId)
    ? requestedPageId
    : `dp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  const browserSession = webSession()
  const view = new WebContentsView({
    webPreferences: {
      session: browserSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  view.setBackgroundColor('#ffffff')
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
  view.setVisible(false)
  mainWindow.contentView.addChildView(view)
  const entry = {
    pageId,
    view,
    visible: false,
    favicon: '',
    sessionId: String(options.sessionId || activeChatSessionId || ''),
  }
  browserViews.set(pageId, entry)
  wireBrowserView(pageId, view)
  view.webContents.loadURL(url).catch(() => undefined)
  if (options.activate !== false) activeBrowserPageId = pageId
  const state = currentState(pageId, {
    url,
    activate: options.activate !== false,
    openerPageId: String(options.openerPageId || ''),
    disposition: String(options.disposition || ''),
  })
  persistBrowserTabsSoon()
  if (options.broadcast) {
    // 由页面自身 window.open / target=_blank 触发的新标签：让工作台把它加入标签栏。
    sendBrowserEvent('eab:browser-tab-open', state)
  }
  return state
}

function waitForWebContentsLoad(wc, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      wc.removeListener('did-stop-loading', finish)
      wc.removeListener('did-fail-load', finish)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    wc.once('did-stop-loading', finish)
    wc.once('did-fail-load', finish)
  })
}

async function navigateNativePage(pageId, rawAction, rawUrl) {
  const entry = browserViews.get(pageId)
  if (!entry) throw new Error('页面不存在或已关闭')
  const action = validAction(rawAction)
  const wc = entry.view.webContents
  if (action === 'navigate') {
    const url = validPageUrl(rawUrl)
    await wc.loadURL(url)
  } else if (action === 'back') {
    if (wc.navigationHistory.canGoBack()) {
      const settled = waitForWebContentsLoad(wc)
      wc.navigationHistory.goBack()
      await settled
    }
  } else if (action === 'forward') {
    if (wc.navigationHistory.canGoForward()) {
      const settled = waitForWebContentsLoad(wc)
      wc.navigationHistory.goForward()
      await settled
    }
  } else if (action === 'reload') {
    const settled = waitForWebContentsLoad(wc)
    wc.reload()
    await settled
  }
  return currentState(pageId)
}

function browserTargetEntry(rawPageId, sessionId = '') {
  const scope = String(sessionId || '')
  const pageId = String(rawPageId || '').trim() || activeBrowserPageId || ''
  let entry = browserViews.get(pageId)
  if (!entry && !rawPageId) {
    entry = [...browserViews.values()].find(
      (item) => !scope || String(item.sessionId || '') === scope,
    )
  }
  if (!entry) throw Object.assign(new Error('右侧没有可操作的浏览器标签页'), { code: 'not_found' })
  if (scope && String(entry.sessionId || '') !== scope) {
    throw Object.assign(new Error('该标签页不属于当前对话'), { code: 'not_found' })
  }
  return entry
}

const NATIVE_SNAPSHOT_SCRIPT = `(() => {
  const textLimit = 8000
  const maxElements = 80
  const compact = (value, max) => String(value || '').replace(/\\s+/g, ' ').trim().slice(0, max)
  const visible = (el) => {
    const rect = el.getBoundingClientRect()
    const style = window.getComputedStyle(el)
    return rect.width > 2 && rect.height > 2 && style.display !== 'none' && style.visibility !== 'hidden'
  }
  const selector = 'a,button,input,select,textarea,summary,[role="button"],[role="link"],[contenteditable="true"]'
  const nodes = [...document.querySelectorAll(selector)].filter(visible).slice(0, maxElements)
  const elements = nodes.map((el, index) => {
    const ref = 'e' + (index + 1)
    el.setAttribute('data-eab-ref', ref)
    const tag = String(el.tagName || '').toLowerCase()
    const type = tag === 'input' ? compact(el.getAttribute('type') || 'text', 20) : null
    const role = tag === 'a' ? 'link'
      : tag === 'button' ? 'button'
        : tag === 'input' ? 'input'
          : tag === 'textarea' ? 'textbox'
            : tag === 'select' ? 'combobox'
              : String(el.getAttribute('role') || tag)
    const rawName = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || el.getAttribute('title') || ''
    return {
      ref,
      role,
      name: compact(rawName, 100),
      tag,
      type,
      value: tag === 'input' || tag === 'textarea' || tag === 'select' ? compact(el.value, 120) : null,
    }
  })
  const rawText = String(document.body?.innerText || '')
  const text = rawText.replace(/\\n{3,}/g, '\\n\\n').trim()
  return {
    title: String(document.title || ''),
    url: String(location.href || ''),
    text: text.slice(0, textLimit),
    truncated: text.length > textLimit,
    elements,
  }
})()`

async function snapshotNativePage(pageId, action, extra = {}) {
  const entry = browserTargetEntry(pageId)
  const wc = entry.view.webContents
  let info = { title: '', url: wc.getURL(), text: '', elements: [], truncated: false }
  try {
    const value = await wc.executeJavaScript(NATIVE_SNAPSHOT_SCRIPT, true)
    if (value && typeof value === 'object') info = value
  } catch {
    // 错误页 / 受限页可能拒绝脚本；仍返回标题和网址，让 Agent知道页面状态。
  }
  const state = currentState(entry.pageId) || {}
  return {
    action,
    pageId: entry.pageId,
    title: String(info.title || state.title || ''),
    url: String(info.url || state.url || ''),
    text: String(info.text || ''),
    elements: Array.isArray(info.elements) ? info.elements : [],
    screenshot: null,
    truncated: Boolean(info.truncated),
    closed: false,
    hint: null,
    native: true,
    ...extra,
  }
}

async function clickNativeRef(entry, ref) {
  const targetRef = String(ref || '').trim()
  if (!/^e[0-9]{1,4}$/.test(targetRef)) throw Object.assign(new Error('元素引用无效，请重新 snapshot'), { code: 'validation' })
  const check = await entry.view.webContents.executeJavaScript(`(() => {
    const node = document.querySelector('[data-eab-ref="${targetRef}"]')
    if (!node) return { ok: false, code: 'not_found', message: '页面元素已变化，请重新 snapshot' }
    const tag = String(node.tagName || '').toLowerCase()
    const type = String(node.type || node.getAttribute('type') || '').toLowerCase()
    const inForm = Boolean(node.closest('form'))
    if (tag === 'select' || tag === 'textarea') return { ok: false, code: 'validation', message: '该元素不支持直接点击' }
    if (tag === 'button' && (inForm || type === 'submit')) return { ok: false, code: 'validation', message: '不允许提交表单' }
    if (tag === 'input' && type !== 'button') return { ok: false, code: 'validation', message: '该输入框不支持直接点击，请用 type' }
    node.scrollIntoView({ block: 'center' })
    node.focus()
    node.click()
    return { ok: true }
  })()`, true)
  if (!check?.ok) throw Object.assign(new Error(String(check?.message || '点击失败')), { code: check?.code || 'validation' })
}

async function typeNativeRef(entry, ref, text) {
  const targetRef = String(ref || '').trim()
  if (!/^e[0-9]{1,4}$/.test(targetRef)) throw Object.assign(new Error('元素引用无效，请重新 snapshot'), { code: 'validation' })
  const value = String(text || '')
  if (!value.trim()) throw Object.assign(new Error('输入内容不能为空'), { code: 'validation' })
  if (value.length > 500) throw Object.assign(new Error('输入内容过长（最多 500 字）'), { code: 'validation' })
  const check = await entry.view.webContents.executeJavaScript(`(() => {
    const node = document.querySelector('[data-eab-ref="${targetRef}"]')
    if (!node) return { ok: false, code: 'not_found', message: '页面元素已变化，请重新 snapshot' }
    const tag = String(node.tagName || '').toLowerCase()
    const type = String(node.type || node.getAttribute('type') || '').toLowerCase()
    if (tag !== 'input' && tag !== 'textarea') return { ok: false, code: 'validation', message: '只能向搜索框或文本框输入内容' }
    if (tag === 'input' && !['search', 'text', 'url'].includes(type)) return { ok: false, code: 'validation', message: '该输入框类型不允许自动输入' }
    node.scrollIntoView({ block: 'center' })
    node.focus()
    if (typeof node.select === 'function') node.select()
    return { ok: true }
  })()`, true)
  if (!check?.ok) throw Object.assign(new Error(String(check?.message || '输入失败')), { code: check?.code || 'validation' })
  await entry.view.webContents.insertText(value)
}

async function scrollNativePage(entry, direction) {
  const delta = direction === 'up' ? -600 : 600
  await entry.view.webContents.executeJavaScript(`window.scrollBy(0, ${delta})`, true)
}

async function screenshotNativePage(entry) {
  const image = await entry.view.webContents.capturePage()
  const buffer = image.toPNG()
  const size = image.getSize()
  return {
    base64: buffer.toString('base64'),
    mime: 'image/png',
    width: size.width,
    height: size.height,
  }
}

function browserRefErrorStatus(code) {
  if (code === 'not_found') return 'not_found'
  if (code === 'forbidden') return 'forbidden'
  if (code === 'conflict') return 'conflict'
  return 'validation'
}

async function executeNativeBrowserJob(job) {
  const args = job?.args && typeof job.args === 'object' ? job.args : {}
  const action = String(args.action || 'snapshot').trim()
  const sessionId = String(args.sessionId || activeChatSessionId || '')
  try {
    if (action === 'list') {
      const payload = browserTabsPayload(sessionId)
      const active = payload.tabs.find((tab) => tab.pageId === payload.activePageId)
      return {
        ok: true,
        result: {
          action,
          pageId: payload.activePageId || null,
          title: active?.title || '',
          url: active?.url || '',
          text: payload.tabs.length === 0
            ? '右侧浏览器当前没有标签页。'
            : `右侧浏览器共有 ${payload.tabs.length} 个标签页：${payload.tabs.map((tab, index) => `${index + 1}. ${tab.active ? '[当前] ' : ''}${tab.title || '未命名页面'} ${tab.url}`).join('；')}`,
          elements: [],
          screenshot: null,
          truncated: false,
          closed: false,
          hint: null,
          native: true,
          activePageId: payload.activePageId,
          tabs: payload.tabs,
        },
      }
    }
    if (action === 'open') {
      const rawUrl = String(args.url || '').trim()
      if (!rawUrl) throw Object.assign(new Error('打开网页需要 url'), { code: 'validation' })
      const state = await openNativePage(rawUrl, {
        broadcast: true,
        activate: true,
        sessionId,
      })
      const entry = browserViews.get(state.pageId)
      await waitForWebContentsLoad(entry.view.webContents)
      return { ok: true, result: await snapshotNativePage(state.pageId, 'open') }
    }
    const entry = browserTargetEntry(args.pageId, sessionId)
    if (action === 'activate') {
      const payload = browserTabsPayload(sessionId)
      setActiveBrowserPage(entry.pageId)
      sendBrowserEvent('eab:browser-activate', { pageId: entry.pageId, tabs: payload.tabs })
      return { ok: true, result: await snapshotNativePage(entry.pageId, 'activate') }
    }
    if (action === 'snapshot') {
      return { ok: true, result: await snapshotNativePage(entry.pageId, 'snapshot') }
    }
    if (action === 'click') {
      await clickNativeRef(entry, args.ref)
      await new Promise((resolve) => setTimeout(resolve, 300))
      return { ok: true, result: await snapshotNativePage(entry.pageId, 'click') }
    }
    if (action === 'type') {
      await typeNativeRef(entry, args.ref, args.text)
      await new Promise((resolve) => setTimeout(resolve, 120))
      return { ok: true, result: await snapshotNativePage(entry.pageId, 'type') }
    }
    if (action === 'scroll') {
      await scrollNativePage(entry, args.direction === 'up' ? 'up' : 'down')
      await new Promise((resolve) => setTimeout(resolve, 200))
      return { ok: true, result: await snapshotNativePage(entry.pageId, 'scroll') }
    }
    if (action === 'navigate' || action === 'back' || action === 'forward' || action === 'reload') {
      setActiveBrowserPage(entry.pageId)
      await navigateNativePage(entry.pageId, action, args.url)
      return { ok: true, result: await snapshotNativePage(entry.pageId, action) }
    }
    if (action === 'screenshot') {
      const shot = await screenshotNativePage(entry)
      return {
        ok: true,
        result: {
          ...(await snapshotNativePage(entry.pageId, 'screenshot')),
          screenshotBase64: shot.base64,
          screenshotMime: shot.mime,
          screenshotWidth: shot.width,
          screenshotHeight: shot.height,
        },
      }
    }
    if (action === 'close') {
      const pageId = entry.pageId
      browserViews.delete(pageId)
      try {
        entry.view.webContents.close()
      } catch {
        // 已销毁忽略
      }
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(entry.view)
      if (activeBrowserPageId === pageId) activeBrowserPageId = [...browserViews.keys()][0] || ''
      persistBrowserTabsSoon()
      return {
        ok: true,
        result: {
          action: 'close', pageId, title: null, url: null, text: null, elements: [],
          screenshot: null, truncated: false, closed: true, hint: null, native: true,
        },
      }
    }
    throw Object.assign(new Error(`不支持的浏览器操作：${action}`), { code: 'validation' })
  } catch (error) {
    return {
      ok: false,
      error: {
        status: browserRefErrorStatus(error?.code),
        message: String(error?.message || error),
        hint: '桌面右侧浏览器操作失败；确认标签页仍打开，并在页面变化后重新 snapshot。',
      },
    }
  }
}

async function executeTerminalBridgeJob(job) {
  const args = job?.args && typeof job.args === 'object' ? job.args : {}
  const action = String(args.action || 'read').trim().toLowerCase()
  const conversationId = String(args.sessionId || args.conversationId || activeChatSessionId || '').trim()
  const cwd = String(args.cwd || '').trim()
  const cols = Number(args.cols) || 0
  const rows = Number(args.rows) || 0
  try {
    if (!conversationId) {
      throw Object.assign(new Error('缺少当前对话标识，终端不能跨对话执行'), { code: 'validation' })
    }
    if (action === 'open' || action === 'ensure') {
      const opened = await openTerminalForConversation({ conversationId, cwd, cols, rows })
      if (!opened?.ok) throw Object.assign(new Error(String(opened?.error || '终端启动失败')), { code: 'internal' })
      return { ok: true, result: opened }
    }
    if (action === 'run' || action === 'exec') {
      await openTerminalForConversation({ conversationId, cwd, cols, rows })
      const ran = await runTerminalCommand({
        conversationId,
        command: String(args.command || ''),
        timeoutMs: args.timeoutMs,
        detached: Boolean(args.detached),
      })
      if (!ran?.ok) {
        throw Object.assign(new Error(String(ran?.error || '终端命令执行失败')), {
          code: ran?.code || 'conflict',
          result: ran?.result,
        })
      }
      return { ok: true, result: ran.result }
    }
    if (action === 'send' || action === 'input') {
      const sent = sendTerminalInput({
        conversationId,
        text: String(args.text ?? args.input ?? ''),
        enter: Boolean(args.enter),
      })
      if (!sent?.ok) throw Object.assign(new Error(String(sent?.error || '终端写入失败')), { code: 'validation' })
      return { ok: true, result: sent.result }
    }
    if (action === 'read' || action === 'snapshot') {
      const read = readTerminalSession({ conversationId, tailChars: args.tailChars })
      if (!read?.ok) throw Object.assign(new Error(String(read?.error || '终端读取失败')), { code: 'not_found' })
      return { ok: true, result: read.result }
    }
    if (action === 'interrupt' || action === 'ctrl-c') {
      const interrupted = interruptTerminalSession({ conversationId })
      if (!interrupted?.ok) throw Object.assign(new Error(String(interrupted?.error || '终端中断失败')), { code: 'validation' })
      return { ok: true, result: interrupted.result }
    }
    if (action === 'close') {
      const session = terminalSessionForConversation(conversationId)
      if (session) closeTerminalSession(session.id)
      return { ok: true, result: { closed: Boolean(session), conversationId } }
    }
    if (action === 'restart') {
      const session = terminalSessionForConversation(conversationId)
      const previousCwd = session?.cwd || cwd
      if (session) closeTerminalSession(session.id)
      const opened = await openTerminalForConversation({ conversationId, cwd: previousCwd, cols, rows })
      if (!opened?.ok) throw Object.assign(new Error(String(opened?.error || '终端重启失败')), { code: 'internal' })
      return { ok: true, result: opened }
    }
    throw Object.assign(new Error(`不支持的终端操作：${action}`), { code: 'validation' })
  } catch (error) {
    return terminalJobError(error, '确认 EAB 桌面端在线，并允许 Agent 操作当前对话的终端。')
  }
}

async function applyDesktopSessionCookie() {
  // 仅用于本机自动化验收：显式传 EAB_DESKTOP_COOKIE 时注入当前员工会话。
  // 打包后的正式应用不走这个分支，正常由用户在窗口内登录。
  if (app.isPackaged) return
  const raw = String(process.env.EAB_DESKTOP_COOKIE || '').trim()
  if (!raw) return
  const origin = new URL(chatUrl).origin
  await webSession().cookies.set({
    url: origin,
    name: 'eab_session',
    value: raw,
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
  })
}

/* -------------------------------------------------------------------------- */
/* 桌面自动更新：版本清单、下载、SHA256 校验和静默安装。更新源固定为登录的 EAB 服务器。 */
/* -------------------------------------------------------------------------- */

const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const UPDATE_STARTUP_DELAY_MS = 12 * 1000
let updateTimer = null
let updateStartupTimer = null
let updateChecking = false
let updateAutoDownloadedFor = ''
let updateDownloading = false
let updateApplyTimer = null
let updateState = {
  status: 'idle',
  current: app.getVersion(),
  latest: '',
  version: '',
  progress: 0,
  received: 0,
  total: 0,
  error: '',
}

function versionParts(value) {
  const parts = String(value || '').match(/\d+/g)
  return parts ? parts.map((part) => Number(part)) : []
}

function compareVersions(left, right) {
  const a = versionParts(left)
  const b = versionParts(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function serverBaseUrl() {
  if (!chatUrl) return ''
  try {
    const parsed = new URL(chatUrl)
    parsed.search = ''
    parsed.hash = ''
    if (!parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, parsed.pathname.lastIndexOf('/') + 1) || '/'
    }
    return parsed.href
  } catch {
    return ''
  }
}

function sendUpdateState(patch = {}) {
  updateState = { ...updateState, ...patch }
  sendBrowserEvent('eab:update-state', updateState)
  return updateState
}

function setTaskbarProgress(value) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try {
    mainWindow.setProgressBar(value)
  } catch {
    // 某些窗口状态下不支持任务栏进度，忽略即可。
  }
}

function resolveUpdateDownloadUrl(raw) {
  const base = serverBaseUrl()
  if (!base) throw new Error('尚未配置 EAB 服务器')
  const baseUrl = new URL(base)
  const target = new URL(String(raw || '/download/desktop/setup'), baseUrl)
  // 更新必须来自当前登录的 EAB 服务器，避免被服务端元数据带到第三方地址。
  if (target.origin !== baseUrl.origin) throw new Error('更新地址必须来自当前 EAB 服务器')
  return target.href
}

async function fetchUpdateInfo() {
  const base = serverBaseUrl()
  if (!base) throw new Error('尚未配置 EAB 服务器')
  const url = new URL('api/desktop/update', base)
  url.searchParams.set('platform', 'win32')
  url.searchParams.set('arch', 'x64')
  url.searchParams.set('currentVersion', app.getVersion())
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
      cache: 'no-store',
    })
    if (!response.ok) throw new Error(`更新检查失败（HTTP ${response.status}）`)
    const payload = await response.json()
    const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload
    if (!data || !data.version) throw new Error('服务器没有返回桌面版本信息')
    return {
      version: String(data.version),
      current: String(data.currentVersion || app.getVersion()),
      hasUpdate: Boolean(data.hasUpdate) || compareVersions(String(data.version), app.getVersion()) > 0,
      downloadUrl: String(data.downloadUrl || '/download/desktop/setup'),
      fileName: String(data.fileName || data.file || ''),
      size: Number(data.size) || 0,
      sha256: String(data.sha256 || ''),
      publishedAt: String(data.publishedAt || ''),
      notes: String(data.notes || ''),
      mandatory: Boolean(data.mandatory),
    }
  } finally {
    clearTimeout(timer)
  }
}

function updatesDir() {
  return path.join(app.getPath('userData'), 'updates')
}

function pendingUpdatePath() {
  return path.join(updatesDir(), 'pending-update.json')
}

function readPendingUpdate() {
  const file = pendingUpdatePath()
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    try {
      rmSync(file, { force: true })
    } catch {
      // 忽略
    }
    return null
  }
}

function removePendingUpdate(pending) {
  try {
    rmSync(pendingUpdatePath(), { force: true })
  } catch {
    // 忽略
  }
  const raw = String(pending?.file || '')
  if (!raw) return
  const resolved = path.resolve(raw)
  if (path.dirname(resolved) !== path.resolve(updatesDir())) return
  try {
    rmSync(resolved, { force: true })
  } catch {
    // 忽略
  }
}

function writePendingUpdate(info, file, sha256, size) {
  mkdirSync(updatesDir(), { recursive: true })
  writeFileSync(
    pendingUpdatePath(),
    JSON.stringify(
      {
        version: info.version,
        file,
        sha256,
        size,
        publishedAt: info.publishedAt || '',
        savedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    'utf8',
  )
}

function restorePendingUpdate() {
  const pending = readPendingUpdate()
  if (!pending) return updateState
  const current = app.getVersion()
  const version = String(pending.version || '')
  const file = String(pending.file || '')
  if (!version || !file || compareVersions(version, current) <= 0) {
    removePendingUpdate(pending)
    return updateState
  }
  if (!existsSync(file)) {
    removePendingUpdate(pending)
    return updateState
  }
  let size = 0
  try {
    size = statSync(file).size
  } catch {
    removePendingUpdate(pending)
    return updateState
  }
  if (pending.size && size !== Number(pending.size)) {
    removePendingUpdate(pending)
    return updateState
  }
  const digest = crypto.createHash('sha256').update(readFileSync(file)).digest('hex')
  if (pending.sha256 && digest !== String(pending.sha256).toLowerCase()) {
    removePendingUpdate(pending)
    return updateState
  }
  return sendUpdateState({
    status: 'ready',
    current,
    latest: version,
    version,
    installedFile: file,
    size,
    received: size,
    total: size,
    progress: 1,
    error: '',
  })
}

async function autoDownloadUpdate(info) {
  if (!info?.version) return updateState
  if (updateAutoDownloadedFor === info.version) return updateState
  updateAutoDownloadedFor = info.version
  const state = await downloadUpdate(info, { silent: true })
  if (state?.status === 'error') updateAutoDownloadedFor = ''
  return state
}

async function checkForUpdates(options = {}) {
  const interactive = Boolean(options.interactive)
  if (!chatUrl) {
    return sendUpdateState({ status: 'unconfigured', current: app.getVersion(), error: '' })
  }
  if (updateChecking || updateDownloading) return updateState
  if (updateState.status === 'installing') return updateState
  if (updateState.status === 'ready') return updateState
  updateChecking = true
  sendUpdateState({ status: 'checking', current: app.getVersion(), error: '' })
  try {
    const info = await fetchUpdateInfo()
    if (info.hasUpdate) {
      const state = sendUpdateState({
        status: 'available',
        current: app.getVersion(),
        latest: info.version,
        version: info.version,
        downloadUrl: info.downloadUrl,
        fileName: info.fileName,
        size: info.size,
        sha256: info.sha256,
        publishedAt: info.publishedAt,
        notes: info.notes,
        mandatory: info.mandatory,
        error: '',
      })
      if (updateAutoDownloadedFor !== info.version) {
        void autoDownloadUpdate(state)
      }
      return state
    }
    const state = sendUpdateState({
      status: 'current',
      current: app.getVersion(),
      latest: info.version,
      version: info.version,
      error: '',
    })
    if (interactive) {
      await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'EAB 已是最新版本',
        message: `当前已是最新版本 v${app.getVersion()}`,
        buttons: ['知道了'],
        noLink: true,
      })
    }
    return state
  } catch (error) {
    const message = String(error?.message || error)
    const state = sendUpdateState({ status: 'error', current: app.getVersion(), error: message })
    if (interactive) {
      await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '检查更新失败',
        message: '暂时无法从当前 EAB 服务器检查桌面版本',
        detail: message,
        buttons: ['知道了'],
        noLink: true,
      })
    }
    return state
  } finally {
    updateChecking = false
  }
}

function safeUpdateFileName(info) {
  const raw = String(info.fileName || `EAB-Setup-${info.version}-x64.exe`)
  const name = path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, '_')
  return name.toLowerCase().endsWith('.exe') ? name : `EAB-Setup-${info.version}-x64.exe`
}

async function downloadUpdate(info, options = {}) {
  if (updateDownloading || !info?.version) return updateState
  const silent = Boolean(options.silent)
  updateDownloading = true
  const dir = updatesDir()
  const target = path.join(dir, safeUpdateFileName(info))
  const part = `${target}.part`
  const previous = readPendingUpdate()
  if (previous && path.resolve(String(previous.file || '')) !== path.resolve(target)) {
    removePendingUpdate(previous)
  }
  mkdirSync(dir, { recursive: true })
  rmSync(part, { force: true })
  setTaskbarProgress(2)
  sendUpdateState({
    status: 'downloading',
    version: info.version,
    latest: info.version,
    progress: 0,
    received: 0,
    total: Number(info.size) || 0,
    error: '',
  })
  let stream = null
  try {
    const response = await fetch(resolveUpdateDownloadUrl(info.downloadUrl), {
      headers: { accept: 'application/octet-stream' },
      cache: 'no-store',
    })
    if (!response.ok || !response.body) throw new Error(`下载更新失败（HTTP ${response.status}）`)
    const total = Number(response.headers.get('content-length')) || Number(info.size) || 0
    stream = createWriteStream(part)
    const hash = crypto.createHash('sha256')
    let received = 0
    let lastEmit = 0
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk)
      stream.write(buffer)
      hash.update(buffer)
      received += buffer.length
      const now = Date.now()
      if (now - lastEmit > 250) {
        lastEmit = now
        const progress = total > 0 ? Math.min(1, received / total) : 0
        setTaskbarProgress(total > 0 ? progress : 2)
        sendUpdateState({ status: 'downloading', received, total, progress })
      }
    }
    stream.end()
    await finished(stream)
    stream = null
    if (total > 0 && received !== total) throw new Error(`更新包不完整（${received}/${total} 字节）`)
    const digest = hash.digest('hex').toLowerCase()
    if (info.sha256 && digest !== String(info.sha256).toLowerCase()) {
      throw new Error('更新包 SHA256 校验失败，已删除下载文件')
    }
    renameSync(part, target)
    writePendingUpdate(info, target, digest, received)
    setTaskbarProgress(-1)
    return sendUpdateState({
      status: 'ready',
      version: info.version,
      latest: info.version,
      installedFile: target,
      received,
      total: total || received,
      progress: 1,
      error: '',
    })
  } catch (error) {
    setTaskbarProgress(-1)
    if (stream) {
      try {
        stream.destroy()
      } catch {
        // 忽略
      }
    }
    rmSync(part, { force: true })
    const message = String(error?.message || error)
    const state = sendUpdateState({ status: 'error', error: message })
    if (!silent) {
      await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: '更新下载失败',
        message: 'EAB 桌面版更新没有完成',
        detail: message,
        buttons: ['知道了'],
        noLink: true,
      })
    }
    return state
  } finally {
    updateDownloading = false
  }
}

async function applyUpdate(installerPath) {
  if (!installerPath || !existsSync(installerPath)) return { started: false, error: '更新安装包不存在' }
  if (updateState.status === 'installing') return { started: false, error: '更新正在安装' }
  // 安装确认由员工端页面自绘浮层负责；主进程只执行已经确认的安装请求。
  // 这样不再弹系统原生 messageBox，更新提示和 EAB 的视觉语言保持一致。
  sendUpdateState({ status: 'installing', version: updateState.latest, error: '' })
  const scriptPath = path.join(app.getPath('userData'), 'updates', 'apply-update.ps1')
  const script = `param([string]$Installer)
$ErrorActionPreference = 'Stop'
$log = Join-Path $PSScriptRoot 'apply-update.log'
function Write-UpdateLog([string]$Message) {
  "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $Message" | Add-Content -Path $log -Encoding utf8
}
try {
  "=== begin $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Set-Content -Path $log -Encoding utf8
  Write-UpdateLog "installer=$Installer"
  Write-UpdateLog "currentPid=$PID"
  # 安装器需要管理员权限；当前 EAB 以普通用户运行时，RunAs 会触发一次 UAC 确认。
  # 安装器是 in-place 升级，不会先卸载旧版本；安装器内部用 taskkill /IM EAB.exe /F 关闭客户端。
  $expectedVersion = ''
  try { $expectedVersion = (Get-Item -LiteralPath $Installer).VersionInfo.FileVersion } catch {}
  $process = Start-Process -FilePath $Installer -ArgumentList '/S' -Verb RunAs -Wait -PassThru
  $exitCode = $null
  if ($null -ne $process) { $exitCode = $process.ExitCode }
  Write-UpdateLog "installer exit $exitCode"
  if ($null -ne $exitCode -and $exitCode -ne 0) {
    throw "installer exit $exitCode"
  }
  $installDir = ''
  try {
    $installDir = (Get-ItemProperty -Path 'HKLM:\\Software\\EAB' -Name InstallDir).InstallDir
  } catch {
    Write-UpdateLog "read HKLM install dir failed: $($_.Exception.Message)"
  }
  if (-not $installDir) { $installDir = Join-Path $env:ProgramFiles 'EAB' }
  $exe = Join-Path $installDir 'EAB.exe'
  if (-not (Test-Path -LiteralPath $exe)) { throw "installed exe not found: $exe" }
  $installedVersion = ''
  for ($i = 0; $i -lt 60; $i++) {
    try {
      $installedVersion = (Get-ItemProperty -Path 'HKLM:\\Software\\EAB' -Name Version).Version
    } catch {}
    if (-not $installedVersion) {
      try { $installedVersion = (Get-Content -LiteralPath (Join-Path $installDir '.eab-install') -Raw).Trim() } catch {}
    }
    if ($expectedVersion -and $installedVersion -eq $expectedVersion) { break }
    if (-not $expectedVersion) { break }
    Start-Sleep -Seconds 1
  }
  Write-UpdateLog "installed=$installedVersion expected=$expectedVersion"
  if ($expectedVersion -and $installedVersion -ne $expectedVersion) {
    throw "installed version mismatch: $installedVersion (expected $expectedVersion)"
  }
  Write-UpdateLog "restart=$exe"
  Start-Sleep -Milliseconds 1200
  Start-Process -FilePath $exe
  Write-UpdateLog 'ok'
} catch {
  Write-UpdateLog "error: $($_.Exception.Message)"
  exit 1
}
`
  mkdirSync(path.dirname(scriptPath), { recursive: true })
  writeFileSync(scriptPath, script, 'utf8')
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const wscriptPath = path.join(systemRoot, 'System32', 'wscript.exe')
  const bootstrapPath = path.join(path.dirname(scriptPath), 'apply-update.vbs')
  // Windows PowerShell 在完全无控制台句柄时（Node 的 stdio:'ignore'）会静默退出，
  // 所以先用 wscript 这个 GUI 宿主起一个隐藏控制台，再由它启动 PowerShell。
  const bootstrap = `Dim cmd
cmd = Chr(34) & "${powershellPath}" & Chr(34) & " -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & Chr(34) & "${scriptPath}" & Chr(34) & " -Installer " & Chr(34) & "${installerPath}" & Chr(34)
CreateObject("WScript.Shell").Run cmd, 0, False
`
  writeFileSync(bootstrapPath, bootstrap.replace(/\n/g, '\r\n'), 'utf8')
  const spawnLogPath = path.join(path.dirname(scriptPath), 'apply-spawn.log')
  const logSpawn = (message) => {
    try {
      appendFileSync(spawnLogPath, `${new Date().toISOString()} ${message}\n`, 'utf8')
    } catch {
      // 诊断日志写不进去时不影响更新主流程
    }
  }
  logSpawn(`begin wscript=${wscriptPath} installer=${installerPath}`)
  try {
    const child = spawn(wscriptPath, [bootstrapPath], { detached: true, stdio: 'ignore', windowsHide: true })
    logSpawn(`spawned pid=${child.pid ?? ''}`)
    child.on('error', (error) => {
      logSpawn(`error ${error?.message || error}`)
      if (updateApplyTimer) clearTimeout(updateApplyTimer)
      updateApplyTimer = null
      sendUpdateState({
        status: 'ready',
        version: updateState.latest,
        error: `安装辅助进程启动失败：${String(error?.message || error)}`,
      })
    })
    child.on('exit', (code, signal) => {
      logSpawn(`exit code=${code ?? ''} signal=${signal ?? ''}`)
    })
    child.unref()
  } catch (error) {
    logSpawn(`throw ${error?.message || error}`)
    sendUpdateState({
      status: 'ready',
      version: updateState.latest,
      error: `安装辅助进程启动失败：${String(error?.message || error)}`,
    })
    return { started: false, error: String(error?.message || error) }
  }
  // 不在这里主动 app.quit()：安装器会在取得管理员权限后自己结束 EAB.exe。
  // 如果用户取消 UAC，客户端应保持打开并留下 apply-update.log，而不是先关掉再什么都不发生。
  if (updateApplyTimer) clearTimeout(updateApplyTimer)
  updateApplyTimer = setTimeout(() => {
    updateApplyTimer = null
    // 安装器开始后几乎立刻结束 EAB 主进程；能走到这里通常说明 UAC 被取消或脚本没启动。
    sendUpdateState({
      status: 'error',
      version: updateState.latest,
      error: '安装没有开始，可能取消了 Windows 管理员权限；请重新点击安装',
    })
  }, 120_000)
  updateApplyTimer.unref?.()
  return { started: true }
}

function scheduleUpdateChecks() {
  if (updateStartupTimer) clearTimeout(updateStartupTimer)
  if (updateTimer) clearInterval(updateTimer)
  updateStartupTimer = null
  updateTimer = null
  if (!chatUrl) return
  updateStartupTimer = setTimeout(() => {
    updateStartupTimer = null
    void checkForUpdates({ interactive: false })
  }, UPDATE_STARTUP_DELAY_MS)
  updateTimer = setInterval(() => {
    void checkForUpdates({ interactive: false })
  }, UPDATE_CHECK_INTERVAL_MS)
}

function destroyAllViews() {
  for (const entry of browserViews.values()) {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.contentView.removeChildView(entry.view)
      }
      entry.view.webContents.close()
    } catch {
      // 已销毁时忽略
    }
  }
  browserViews.clear()
}

async function loadSetupPage(options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const state = ['first-run', 'settings', 'error'].includes(options.state) ? options.state : 'first-run'
  await mainWindow.loadFile(path.join(here, 'setup.html'), {
    query: {
      state,
      target: String(options.target || chatUrl || ''),
      reason: String(options.reason || ''),
      message: String(options.message || ''),
      returnable: options.returnable === false ? '0' : '1',
    },
  })
}

async function readLoadedPageText(maxChars = 2000) {
  if (!mainWindow || mainWindow.isDestroyed()) return ''
  try {
    const text = await mainWindow.webContents.executeJavaScript(
      `(() => String(document.body ? document.body.innerText : '').slice(0, ${Number(maxChars) || 2000}))()`,
      true,
    )
    return String(text || '')
  } catch {
    return ''
  }
}

/** 页面能打开、但服务返回 404/403/500 等错误页时，同样回到可操作的连接配置页。 */
function describeWorkspaceEntryFailure(status, body) {
  const text = String(body || '')
  if (/管理控制台端口|管理端口/.test(text)) {
    return {
      reason: 'wrong-entry',
      message: '当前地址是 EAB 管理控制台端口，只提供管理后台，不提供员工工作台。请向管理员确认员工对话端口的地址后再修改。',
    }
  }
  if (/员工对话端口/.test(text)) {
    return {
      reason: 'wrong-entry',
      message: '当前地址是员工对话端口，不能打开管理控制台。请填写员工工作台地址。',
    }
  }
  if (/EAB_NOT_FOUND/.test(text)) {
    return {
      reason: 'wrong-entry',
      message: `这个地址没有提供员工工作台页面（HTTP ${status}）。请确认端口和路径是否对应员工端入口。`,
    }
  }
  if (status === 401 || status === 403) {
    return {
      reason: 'auth-error',
      message: `服务端拒绝访问（HTTP ${status}）。请确认地址正确，并重新登录后再试。`,
    }
  }
  if (status >= 500) {
    return {
      reason: 'server-error',
      message: `EAB 服务返回 HTTP ${status}，服务可能正在启动或后端异常，请稍后重试。`,
    }
  }
  return {
    reason: 'wrong-entry',
    message: `EAB 服务返回 HTTP ${status}，没有提供可用的员工工作台页面。`,
  }
}

async function loadChatPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!chatUrl) {
    await loadSetupPage({ state: 'first-run', returnable: false })
    return
  }
  destroyAllViews()
  let httpStatus = 0
  const onNavigate = (_event, _url, responseCode) => {
    const code = Number(responseCode)
    if (Number.isFinite(code) && code > 0) httpStatus = code
  }
  mainWindow.webContents.on('did-navigate', onNavigate)
  try {
    await mainWindow.loadURL(chatUrl)
  } catch (err) {
    const message = describeConnectionFailure(err)
    await loadSetupPage({
      state: 'error',
      target: chatUrl,
      message,
      returnable: false,
    })
    return
  } finally {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.removeListener('did-navigate', onNavigate)
    }
  }
  if (httpStatus >= 400) {
    const body = await readLoadedPageText()
    const failure = describeWorkspaceEntryFailure(httpStatus, body)
    await loadSetupPage({
      state: 'error',
      target: chatUrl,
      reason: failure.reason,
      message: failure.message,
      returnable: false,
    })
  }
}

async function createWindow() {
  chatUrl = readConfiguredChatUrl()
  if (chatUrl) await applyDesktopSessionCookie()
  // Windows 默认菜单会把 Ctrl+W 注册成“关闭窗口”加速键，导致网页标签的 Ctrl+W 永远收不到。
  // EAB 自己接管浏览器快捷键，所以直接移除默认应用菜单。
  if (process.platform === 'win32') Menu.setApplicationMenu(null)
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#f7f8fa',
    title: 'EAB',
    icon: existsSync(APP_ICON) ? APP_ICON : undefined,
    show: false,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      session: webSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow.setMenuBarVisibility(false)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // 聊天页里的文档/外链仍允许打开系统浏览器；OAuth 类弹窗不在这里处理。
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.once('ready-to-show', () => mainWindow.show())
  // 主页面刷新时不要销毁右侧标签页和终端：标签页本体在 Electron 主进程里，
  // 刷新只重建聊天页面。这里先隐藏，等新页面通过 eab:browser-tabs 取回并重新绑定。
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      hideAllViews()
      // 终端 PTY 保留在宿主进程里，刷新后按对话快照 resume，不杀进程。
    }
  })
  mainWindow.webContents.on('render-process-gone', () => {
    if (browserViews.size > 0) persistBrowserTabsNow()
    destroyAllViews()
    destroyAllTerminals()
    browserTabsRestored = false
  })
  // 地址栏 / 新标签输入框在主窗口渲染进程里，原生页的 before-input-event 接不到；
  // 主窗口也补一份快捷键，chat.js 用 scope=shell 判断网页工作台是否在前台。
  mainWindow.webContents.on('before-input-event', (event, input) => {
    handleWindowBrowserShortcut(event, input)
  })
  await loadChatPage()
  restorePendingUpdate()
  scheduleUpdateChecks()
  restartDesktopBridge()
  mainWindow.on('closed', () => {
    // 退出前同步落盘一次，避免最后一个标签页的防抖保存还没执行。
    if (browserViews.size > 0) persistBrowserTabsNow()
    destroyAllViews()
    destroyAllTerminals()
    stopDesktopBridge()
    mainWindow = null
  })
}

ipcMain.handle('eab:server-info', () => ({
  serverUrl: chatUrl,
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
}))

ipcMain.handle('eab:save-server', async (_event, rawUrl) => {
  const url = normalizeChatUrl(rawUrl)
  const changed = url !== chatUrl
  chatUrl = url
  updateAutoDownloadedFor = ''
  saveConfiguredChatUrl(url)
  if (changed) {
    clearPersistedBrowserTabs()
    const pending = readPendingUpdate()
    if (pending) removePendingUpdate(pending)
    if (updateState.status === 'ready' || updateState.status === 'available') {
      sendUpdateState({
        status: 'idle',
        current: app.getVersion(),
        latest: '',
        version: '',
        installedFile: '',
        progress: 0,
        received: 0,
        total: 0,
        error: '',
      })
    }
  }
  // Chromium 的可信来源开关必须在进程启动前写入。
  // 如果用户是在首次配置页把服务从 HTTPS 改成内网 HTTP，先把配置落盘再重启一次，
  // 否则当前进程没有 mediaDevices，语音按钮会一直是灰的。
  const nextInsecureOrigin = insecureChatOrigin(url)
  if (nextInsecureOrigin && nextInsecureOrigin !== startupInsecureOrigin) {
    setTimeout(() => {
      app.relaunch()
      app.exit(0)
    }, 150)
    return { serverUrl: url, restarting: true }
  }
  await loadChatPage()
  scheduleUpdateChecks()
  restartDesktopBridge()
  return { serverUrl: url }
})

ipcMain.handle('eab:open-server-settings', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { opened: false }
  destroyAllViews()
  await loadSetupPage({
    state: 'settings',
    target: chatUrl,
    returnable: Boolean(chatUrl),
  })
  return { opened: true }
})

ipcMain.handle('eab:return-to-chat', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { returned: false }
  await loadChatPage()
  return { returned: true }
})

ipcMain.handle('eab:test-server', async (_event, rawUrl) => probeDesktopServer(rawUrl))

ipcMain.handle('eab:get-server', () => ({ serverUrl: chatUrl, returnable: Boolean(chatUrl) }))

/**
 * 本地项目目录选择：文件夹选择框在桌面客户端所在机器弹出，
 * 返回真实绝对路径给网页；服务端只接受已存在且可写的目录。
 */
ipcMain.handle('eab:desktop-info', () => desktopInfo())

ipcMain.handle('eab:terminal-create', async (_event, options) => {
  terminalProbeStage('ipc-create')
  const result = await createTerminalSession({
    cwd: options?.cwd,
    cols: options?.cols,
    rows: options?.rows,
    conversationId: options?.conversationId,
    resumeId: options?.resumeId,
  })
  terminalProbeStage('ipc-create-return', { ok: result?.ok, id: result?.id, error: result?.error })
  return result
})

ipcMain.handle('eab:terminal-adopt', (_event, id, conversationId) =>
  adoptTerminalSession(String(id || ''), String(conversationId || '')),
)

ipcMain.on('eab:terminal-input', (_event, id, data) => {
  writeTerminalInput(id, data, { user: true })
})

ipcMain.on('eab:terminal-resize', (_event, id, cols, rows) => {
  resizeTerminalSession(id, cols, rows)
})

ipcMain.handle('eab:terminal-clipboard-read', () => clipboard.readText())

ipcMain.handle('eab:terminal-close', (_event, id) => closeTerminalSession(id))

ipcMain.handle('eab:terminal-restart', async (_event, id) => {
  const previous = terminalSessions.get(String(id || ''))
  const cwd = previous?.cwd || ''
  const conversationId = previous?.conversationId || ''
  closeTerminalSession(id)
  return createTerminalSession({ cwd, conversationId })
})

ipcMain.handle('eab:terminal-copy', (_event, text) => {
  const value = String(text || '')
  if (!value) return { ok: false, error: '没有可复制的内容' }
  clipboard.writeText(value)
  return { ok: true, length: value.length }
})

ipcMain.handle('eab:bind-project', (_event, payload) => {
  try {
    const projectId = String(payload?.projectId || '').trim()
    const rootPath = String(payload?.rootPath || '').trim()
    if (!projectId || !rootPath) return { ok: false, error: '项目或目录为空' }
    const saved = ensureLocalProjectFs().bind(projectId, rootPath)
    return { ok: true, projectId, rootPath: saved.rootRealPath, name: saved.name }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:unbind-project', (_event, projectId) => {
  try {
    return { ok: true, ...ensureLocalProjectFs().unbind(projectId) }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:sync-projects', (_event, projects) => {
  const fs = ensureLocalProjectFs()
  const saved = []
  const rejected = []
  for (const item of Array.isArray(projects) ? projects : []) {
    const projectId = String(item?.id || '').trim()
    const rootPath = String(item?.rootPath || '').trim()
    if (!projectId || !rootPath) continue
    try {
      const binding = fs.bind(projectId, rootPath)
      saved.push({ projectId, rootPath: binding.rootRealPath })
    } catch (error) {
      rejected.push({ projectId, error: String(error?.message || error) })
    }
  }
  return { ok: true, saved, rejected }
})

ipcMain.handle('eab:pick-directory', async (_event, options) => {
  const parent = BrowserWindow.getFocusedWindow() || mainWindow
  const config = {
    title: String(options?.title || '选择本地项目文件夹'),
    buttonLabel: '选择此文件夹',
    properties: ['openDirectory', 'createDirectory'],
  }
  const defaultPath = String(options?.defaultPath || '').trim()
  if (defaultPath) config.defaultPath = defaultPath
  const result = parent && !parent.isDestroyed()
    ? await dialog.showOpenDialog(parent, config)
    : await dialog.showOpenDialog(config)
  if (result.canceled || result.filePaths.length === 0) return { canceled: true, path: '' }
  const chosen = result.filePaths[0]
  return { canceled: false, path: chosen, name: path.basename(chosen) }
})

ipcMain.handle('eab:open-path', async (_event, targetPath) => {
  const target = String(targetPath || '').trim()
  if (!target) return { ok: false, error: '路径为空' }
  if (!existsSync(target)) return { ok: false, error: '路径不存在' }
  // 只允许打开文件夹：避免网页侧借 shell.openPath 启动任意可执行文件。
  let stat
  try {
    stat = statSync(target)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '无法访问路径' }
  }
  if (!stat.isDirectory()) return { ok: false, error: '只允许打开文件夹' }
  const error = await shell.openPath(target)
  return error ? { ok: false, error } : { ok: true }
})

ipcMain.handle('eab:reveal-path', async (_event, targetPath) => {
  const target = String(targetPath || '').trim()
  if (!target) return { ok: false, error: '路径为空' }
  if (!existsSync(target)) return { ok: false, error: '路径不存在' }
  // 在资源管理器里定位文件或文件夹，不直接执行目标。
  shell.showItemInFolder(target)
  return { ok: true }
})

ipcMain.handle('eab:update-state-get', () => updateState)
ipcMain.handle('eab:update-check', () => checkForUpdates({ interactive: true }))
ipcMain.handle('eab:update-download', async () => {
  if (updateState.status === 'ready') return updateState
  if (!updateState.latest) return checkForUpdates({ interactive: true })
  return downloadUpdate(updateState)
})
ipcMain.handle('eab:update-apply', () => applyUpdate(updateState.installedFile))

ipcMain.handle('eab:open', (_event, url) => openNativePage(url))
ipcMain.handle('eab:navigate', (_event, pageId, action, url) => navigateNativePage(String(pageId || ''), action, url))
ipcMain.handle('eab:close', (_event, pageId) => {
  const entry = browserViews.get(String(pageId || ''))
  if (!entry) return { closed: true }
  browserViews.delete(entry.pageId)
  try {
    entry.view.webContents.close()
  } catch {
    // 已销毁时忽略
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(entry.view)
  if (activeBrowserPageId === entry.pageId) {
    activeBrowserPageId = [...browserViews.values()].find(
      (item) => String(item.sessionId || '') === String(entry.sessionId || ''),
    )?.pageId || ''
  }
  persistBrowserTabsSoon()
  return { closed: true, pageId: String(pageId || '') }
})

ipcMain.handle('eab:browser-tabs', async (_event, userId, sessionId) => {
  await restoreBrowserTabsIfNeeded(String(userId || ''), String(sessionId || ''))
  return browserTabsPayload(String(sessionId || activeChatSessionId || ''))
})

ipcMain.handle('eab:set-browser-session', (_event, sessionId) => {
  const payload = setActiveChatSession(String(sessionId || ''))
  reportBrowserTabsSoon()
  return payload
})

/**
 * 草稿首条消息落库后，把空白草稿（sessionId 为空）的原生标签整体改归正式会话。
 * 只接收明确列出的 pageId，避免把其它对话的标签误收养。
 */
ipcMain.handle('eab:adopt-browser-session', (_event, sessionId, pageIds) => {
  const target = String(sessionId || '')
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(target)) {
    return { ok: false, error: '会话标识无效' }
  }
  const wanted = new Set(
    (Array.isArray(pageIds) ? pageIds : [])
      .map((id) => String(id || ''))
      .filter((id) => /^[A-Za-z0-9_-]{1,120}$/.test(id)),
  )
  const adopted = []
  for (const entry of browserViews.values()) {
    if (!wanted.has(entry.pageId)) continue
    if (String(entry.sessionId || '') !== '') continue
    entry.sessionId = target
    adopted.push(entry.pageId)
  }
  activeChatSessionId = target
  const activeEntry = browserViews.get(activeBrowserPageId)
  activeBrowserPageId = activeEntry && String(activeEntry.sessionId || '') === target
    ? activeBrowserPageId
    : adopted[0] || ''
  persistBrowserTabsSoon()
  reportBrowserTabsSoon()
  return { ok: true, adopted, ...browserTabsPayload(target) }
})

ipcMain.handle('eab:activate-tab', (_event, pageId) => {
  const target = String(pageId || '')
  const entry = browserViews.get(target)
  if (!entry) return { ok: false, error: '页面不存在或已关闭' }
  if (String(entry.sessionId || '') !== activeChatSessionId) {
    return { ok: false, error: '该标签页不属于当前对话' }
  }
  setActiveBrowserPage(target)
  sendBrowserEvent('eab:browser-activate', { pageId: target, tabs: browserTabsPayload().tabs })
  return { ok: true, pageId: target }
})

ipcMain.on('eab:bounds', (_event, payload) => {
  const entry = browserViews.get(String(payload?.pageId || ''))
  if (!entry) return
  if (String(entry.sessionId || '') !== activeChatSessionId) {
    entry.visible = false
    entry.view.setVisible(false)
    return
  }
  const rect = clampRect(payload?.rect)
  if (!rect || rect.width < 24 || rect.height < 24) {
    entry.visible = false
    entry.view.setVisible(false)
    return
  }
  entry.view.setBounds(rect)
  if (!entry.visible) {
    entry.visible = true
    entry.view.setVisible(true)
  }
})

ipcMain.on('eab:show', (_event, pageId) => {
  const target = String(pageId || '')
  const targetEntry = target ? browserViews.get(target) : null
  if (targetEntry && String(targetEntry.sessionId || '') !== activeChatSessionId) return
  for (const [id, entry] of browserViews) {
    const visible = id === target
    entry.visible = visible
    entry.view.setVisible(visible)
  }
  if (target && browserViews.has(target)) setActiveBrowserPage(target)
})

ipcMain.on('eab:hide-all', () => hideAllViews())

ipcMain.on('eab:focus-shell', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.focus()
})

ipcMain.on('eab:focus-page', (_event, pageId) => {
  const entry = browserViews.get(String(pageId || ''))
  if (!entry) return
  setActiveBrowserPage(entry.pageId)
  entry.view.webContents.focus()
})

// 仅开发态可用的自检口：返回窗口内容区与每个原生页的实时 bounds/可见性。
// 打包后的正式应用不暴露内部视图结构。
ipcMain.handle('eab:diagnostics', () => {
  if (app.isPackaged) return { ok: false, reason: 'packaged' }
  return {
    ok: true,
    window: mainWindow && !mainWindow.isDestroyed() ? mainWindow.getContentBounds() : null,
    views: [...browserViews.values()].map((entry) => ({
      pageId: entry.pageId,
      visible: entry.visible,
      bounds: entry.view.getBounds(),
      url: entry.view.webContents.getURL(),
      title: entry.view.webContents.getTitle(),
      favicon: entry.favicon || '',
      loading: entry.view.webContents.isLoading(),
    })),
  }
})

app.whenReady().then(async () => {
  if (TERMINAL_PROBE) {
    const probeFile = path.join(here, '../../.eab-dev/terminal-probe-result.json')
    const writeProbe = (value) => {
      try {
        writeFileSync(probeFile, JSON.stringify(value, null, 2), 'utf8')
      } catch {
        // 探针写盘失败不影响退出。
      }
    }
    const watchdog = setTimeout(() => {
      writeProbe({ ok: false, stage: 'timeout' })
      app.quit()
    }, 20_000)
    watchdog.unref?.()
    // 终端自检：隐藏窗口加载 preload，通过真实 IPC 启动 PowerShell、写入命令并读取输出。
    mainWindow = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(here, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    })
    writeProbe({ stage: 'window-created' })
    await mainWindow.loadURL('data:text/html;charset=utf-8,<body>terminal probe</body>')
    writeProbe({ stage: 'loaded' })
    const setup = await mainWindow.webContents.executeJavaScript(`
      window.__term = { data: [], exit: [] };
      window.eabDesktop.onTerminalData((p) => window.__term.data.push(p));
      window.eabDesktop.onTerminalExit((p) => window.__term.exit.push(p));
      typeof window.eabDesktop.terminalCreate
    `)
    writeProbe({ stage: 'preload-ready', setup })
    const quick = await mainWindow.webContents.executeJavaScript(`
      Promise.race([
        Promise.all([window.eabDesktop.getServerInfo(), window.eabDesktop.diagnostics()]),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000)),
      ])
    `)
    writeProbe({ stage: 'quick-invoke', quick })
    let created
    try {
      created = await mainWindow.webContents.executeJavaScript(`
        Promise.resolve(window.eabDesktop.terminalCreate({ cwd: ${JSON.stringify(path.resolve(here, '../..'))} }))
          .then((value) => ({ kind: 'resolved', value }))
          .catch((error) => ({ kind: 'rejected', error: String(error?.stack || error) }))
      `)
    } catch (error) {
      writeProbe({ stage: 'create-threw', error: String(error?.stack || error) })
      clearTimeout(watchdog)
      app.quit()
      return
    }
    writeProbe({ stage: 'created', created })
    if (created?.kind !== 'resolved') {
      clearTimeout(watchdog)
      app.quit()
      return
    }
    created = created.value
    await new Promise((resolve) => setTimeout(resolve, 900))
    await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalInput(${JSON.stringify(created.id)}, ${JSON.stringify('echo 中文终端测试\r\n')})`,
    )
    await new Promise((resolve) => setTimeout(resolve, 700))
    await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalInput(${JSON.stringify(created.id)}, ${JSON.stringify('cd D:\\\r')})`,
    )
    await new Promise((resolve) => setTimeout(resolve, 500))
    await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalInput(${JSON.stringify(created.id)}, ${JSON.stringify('$PWD.Path\r')})`,
    )
    await new Promise((resolve) => setTimeout(resolve, 500))
    const beforeExit = await mainWindow.webContents.executeJavaScript('window.__term')
    await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalInput(${JSON.stringify(created.id)}, ${JSON.stringify('exit\r\n')})`,
    )
    await new Promise((resolve) => setTimeout(resolve, 700))
    const afterExit = await mainWindow.webContents.executeJavaScript('window.__term')
    const copied = await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalCopy(${JSON.stringify('EAB terminal copy probe')})`,
    )
    const text = (afterExit.data || []).map((item) => item.data || '').join('')
    const result = {
      ok: Boolean(
        created.ok &&
          text.includes('中文终端测试') &&
          text.includes('D:\\') &&
          (afterExit.exit || []).length > 0 &&
          copied.ok,
      ),
      stage: 'done',
      setup,
      created,
      text,
      hasChinese: text.includes('中文终端测试'),
      hasDriveSwitch: text.includes('D:\\'),
      exit: afterExit.exit,
      copy: copied,
    }
    clearTimeout(watchdog)
    writeProbe(result)
    console.log(JSON.stringify(result))
    setTimeout(() => app.quit(), 200)
    return
  }
  if (PROBE) {
    // 冒烟探针：不开窗口，只验证 Electron 能启动并创建原生 WebContentsView。
    const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } })
    await view.webContents.loadURL('https://example.com/')
    console.log(JSON.stringify({ ok: true, title: view.webContents.getTitle(), url: view.webContents.getURL() }))
    app.quit()
    return
  }
  createWindow().catch((err) => {
    console.error('[eab-desktop] create window failed', err)
    app.quit()
  })
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow().catch(() => undefined)
    }
  })
})

app.on('before-quit', () => {
  destroyAllTerminals()
  stopTerminalHost()
})

app.on('window-all-closed', () => {
  stopDesktopBridge()
  if (updateStartupTimer) clearTimeout(updateStartupTimer)
  if (updateTimer) clearInterval(updateTimer)
  if (process.platform !== 'darwin') app.quit()
})
