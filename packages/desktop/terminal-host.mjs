/**
 * EAB 本机终端宿主：由桌面主进程用 Electron 的 Node 模式启动。
 * node-pty 只在这个子进程里加载，避免原生 PTY 影响主进程的 IPC 消息循环。
 * 协议是逐行 JSON：stdin 收请求，stdout 发结果和终端数据，stderr 只写诊断。
 */
import readline from 'node:readline'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'

const require = createRequire(import.meta.url)
const sessions = new Map()
let seq = 0
let conptySupported = null
let pty = null

function send(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  } catch {
    // 宿主已经关闭时忽略。
  }
}

function log(message) {
  try {
    process.stderr.write(`[eab-terminal-host] ${message}\n`)
  } catch {
    // 忽略诊断输出失败。
  }
}

function loadPty() {
  if (pty) return pty
  pty = require('node-pty')
  return pty
}

function spawnPty(file, args, options) {
  const ptyApi = loadPty()
  if (conptySupported !== false) {
    try {
      const term = ptyApi.spawn(file, args, { ...options, useConpty: true })
      conptySupported = true
      return { term, backend: 'conpty' }
    } catch {
      // 当前 Windows 环境无法创建 ConPTY 时回退到 WinPTY，两者都是真实 PTY。
      conptySupported = false
    }
  }
  const term = ptyApi.spawn(file, args, { ...options, useConpty: false })
  return { term, backend: 'winpty' }
}

function closeSession(id, notify = true) {
  const session = sessions.get(id)
  if (!session) return
  sessions.delete(id)
  const pid = Number(session.pid) || 0
  if (pid > 0) {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.unref()
    } catch {
      // 进程可能已经退出。
    }
  }
  try {
    session.term.kill()
  } catch {
    // 忽略已退出或已回收。
  }
  if (notify) send({ event: 'closed', id })
}

/**
 * 终端默认继承本机环境，但剥掉明显的凭据类变量：
 * 变量名按非字母数字拆开后，只要有一段命中 KEY/TOKEN/SECRET/PASSWORD 之类就不传给子进程。
 * 只记录被剥掉的变量名，任何时候都不记录变量的值。
 */
const TERMINAL_SECRET_SEGMENTS = new Set([
  'KEY',
  'KEYS',
  'TOKEN',
  'TOKENS',
  'SECRET',
  'SECRETS',
  'PASSWORD',
  'PASSWORDS',
  'PASSWD',
  'CREDENTIAL',
  'CREDENTIALS',
  'COOKIE',
  'COOKIES',
  'APIKEY',
  'AUTHTOKEN',
  'SIGNATURE',
])

function isSensitiveEnvName(name) {
  const segments = String(name || '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
  return segments.some((segment) => segment && TERMINAL_SECRET_SEGMENTS.has(segment))
}

function buildTerminalEnv(request) {
  const env = { ...process.env }
  const stripped = []
  if (request?.inheritEnv !== true) {
    for (const name of Object.keys(env)) {
      if (!isSensitiveEnvName(name)) continue
      delete env[name]
      stripped.push(name)
    }
  }
  // shell 规格自带的变量（例如 bash 的 PS1）在剥离之后再覆盖，保证提示符一定生效。
  Object.assign(env, request?.env && typeof request.env === 'object' ? request.env : {})
  Object.assign(env, {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'EAB',
    EAB_TERMINAL: '1',
  })
  delete env.ELECTRON_RUN_AS_NODE
  return { env, stripped }
}

function createSession(request) {
  seq += 1
  const id = String(request.id || `term_${Date.now().toString(36)}_${seq}`)
  const cols = Math.min(500, Math.max(20, Number(request.cols) || 80))
  const rows = Math.min(200, Math.max(5, Number(request.rows) || 24))
  const cwd = String(request.cwd || process.env.USERPROFILE || 'C:\\')
  const file = String(request.file || '')
  const args = Array.isArray(request.args) ? request.args.map((value) => String(value)) : []
  const { env, stripped } = buildTerminalEnv(request)
  let spawned
  try {
    spawned = spawnPty(file, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env,
      encoding: 'utf8',
      handleFlowControl: false,
    })
  } catch (error) {
    return { ok: false, error: `PTY 启动失败：${error?.message || error}` }
  }
  const term = spawned.term
  const session = {
    id,
    term,
    pid: Number(term.pid) || 0,
    cwd,
    backend: spawned.backend,
  }
  sessions.set(id, session)
  const payload = {
    req: request.req,
    ok: true,
    id,
    pid: session.pid,
    backend: session.backend,
    cwd,
    cols,
    rows,
    // 只回传数量，便于诊断“为什么终端里看不到某个变量”，不回传变量名以外的任何信息。
    envStripped: stripped.length,
  }
  send(payload)
  if (stripped.length) log(`session ${id} env stripped ${stripped.length}: ${stripped.join(', ')}`)
  term.onData((data) => {
    if (!sessions.has(id)) return
    send({ event: 'data', id, data: String(data) })
  })
  term.onExit(({ exitCode, signal }) => {
    if (!sessions.has(id)) return
    sessions.delete(id)
    send({
      event: 'exit',
      id,
      code: exitCode === undefined ? null : exitCode,
      signal: signal === undefined ? null : signal,
    })
  })
  log(`session ${id} started backend=${spawned.backend} pid=${session.pid}`)
  return null
}

function handleRequest(request) {
  if (!request || typeof request !== 'object') return
  switch (String(request.op || '')) {
    case 'create': {
      const error = createSession(request)
      if (error) send({ req: request.req, ...error })
      return
    }
    case 'input': {
      const session = sessions.get(String(request.id || ''))
      if (session) {
        try {
          session.term.write(String(request.data || ''))
        } catch {
          // 终端刚退出时写入失败，忽略。
        }
      }
      return
    }
    case 'resize': {
      const session = sessions.get(String(request.id || ''))
      if (session) {
        const cols = Math.min(500, Math.max(20, Number(request.cols) || 80))
        const rows = Math.min(200, Math.max(5, Number(request.rows) || 24))
        try {
          session.term.resize(cols, rows)
        } catch {
          // 终端已退出时不能 resize。
        }
      }
      return
    }
    case 'close': {
      closeSession(String(request.id || ''))
      if (request.req) send({ req: request.req, ok: true })
      return
    }
    case 'shutdown': {
      for (const id of [...sessions.keys()]) closeSession(id, false)
      if (request.req) send({ req: request.req, ok: true })
      setTimeout(() => process.exit(0), 60)
      return
    }
    default:
      if (request.req) send({ req: request.req, ok: false, error: `未知终端操作：${request.op}` })
  }
}

process.on('uncaughtException', (error) => log(`uncaught: ${error?.stack || error}`))
process.on('unhandledRejection', (error) => log(`unhandled: ${error?.stack || error}`))
process.on('exit', () => {
  for (const id of [...sessions.keys()]) closeSession(id, false)
})

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', (line) => {
  const text = String(line || '').trim()
  if (!text) return
  try {
    handleRequest(JSON.parse(text))
  } catch (error) {
    log(`bad request: ${error?.message || error}`)
  }
})
input.on('close', () => {
  for (const id of [...sessions.keys()]) closeSession(id, false)
  process.exit(0)
})
