#!/usr/bin/env node
/**
 * EAB 运维 CLI（CLI-01 ~ CLI-05 的可执行部分）。
 *
 * 只做两件事：读本地部署文件 + 调运行中服务的控制台接口。
 * 不直接改数据库，避免绕过审计与校验；恢复数据库必须停服务并显式 --yes。
 *
 * 用法：node scripts/eab.mjs <command> [...]
 *   init                 检查目录与凭据，打印下一步
 *   doctor               健康 / 库 / 密钥 / 备份 / 端口 一键诊断
 *   backup               生成 SQLite 快照；backup --full 生成运行数据备份
 *   restore <file|目录> --yes 停服务后恢复数据库或运行数据备份（危险）
 *   audit verify         校验审计哈希链
 *   audit export         导出 audit.csv 到 .eab-dev/exports
 *   user create          新建成员（参数见 --help）
 *   plugin list          列出插件
 *   start / restart / stop 启动、重启、停止服务（server 子命令可省略）
 *   server               兼容旧写法，等价 start server
 */
import { existsSync, readFileSync, mkdirSync, copyFileSync, readdirSync, writeFileSync, cpSync, renameSync, rmSync, statSync, openSync, closeSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { disableWindowsQuickEdit } from './windows-console.mjs'
import {
  DEFAULT_SEARXNG_URL,
  ensureSearxng,
  normalizeBaseUrl,
  normalizeSearxngPort,
  startSearxng,
  statusSearxng,
  stopSearxng,
  urlPort,
} from './searxng.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEV_DIR = process.env.EAB_HOME ? resolve(process.env.EAB_HOME) : join(ROOT, '.eab-dev')
const SETTINGS_FILE = join(DEV_DIR, 'console-settings.json')

/** 后台服务的持久日志路径；控制台/运维文档都按这个路径找。 */
function serviceLogPath() {
  return join(DEV_DIR, 'service.log')
}

/** 打开后台日志句柄：超过 10MB 轮转成 service.log.1，避免无限增长。 */
function openServiceLog() {
  try {
    mkdirSync(DEV_DIR, { recursive: true })
  } catch {
    // 目录已存在或没有权限，交给 openSync 报错
  }
  const file = serviceLogPath()
  try {
    if (existsSync(file) && statSync(file).size > 10 * 1024 * 1024) renameSync(file, `${file}.1`)
  } catch {
    // 轮转失败不影响启动
  }
  return openSync(file, 'a')
}

function readNetworkSettings() {
  const defaults = { host: '127.0.0.1', chatPort: 8787, adminPort: 8788 }
  const envHost = String(process.env.EAB_HOST ?? '').trim()
  const envChat = Number(process.env.EAB_PORT)
  const envAdmin = Number(process.env.EAB_ADMIN_PORT)
  const port = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= 65535 ? Number(value) : fallback)
  try {
    if (!existsSync(SETTINGS_FILE)) {
      return {
        host: envHost || defaults.host,
        chatPort: port(envChat, defaults.chatPort),
        adminPort: port(envAdmin, defaults.adminPort),
      }
    }
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    return {
      // 环境变量优先：服务进程如果是由 EAB_PORT/EAB_ADMIN_PORT 启动的，
      // stop/restart 必须停同一组端口，否则会去杀默认端口，旧服务永远退不掉。
      host: envHost || (typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : defaults.host),
      chatPort: port(envChat, port(raw.chatPort, defaults.chatPort)),
      adminPort: port(envAdmin, port(raw.adminPort, defaults.adminPort)),
    }
  } catch {
    return {
      host: envHost || defaults.host,
      chatPort: port(envChat, defaults.chatPort),
      adminPort: port(envAdmin, defaults.adminPort),
    }
  }
}

function chatBaseUrl() {
  return process.env.EAB_BASE_URL || `http://127.0.0.1:${readNetworkSettings().chatPort}`
}

function consoleBaseUrl() {
  return process.env.EAB_CONSOLE_BASE_URL || `http://127.0.0.1:${readNetworkSettings().adminPort}`
}

function readCredentials() {
  const file = join(DEV_DIR, 'admin-credentials.txt')
  if (!existsSync(file)) throw new Error('缺少 .eab-dev/admin-credentials.txt，先执行 eab start 让服务初始化')
  const out = {}
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^(username|password)=(.+)$/)
    if (match) out[match[1]] = match[2]
  }
  return out
}

async function login() {
  const cred = readCredentials()
  const res = await fetch(`${consoleBaseUrl()}/api/console/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(cred),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) throw new Error(`控制台登录失败：${body?.message ?? res.status}`)
  // 登录会一次下发多条 Set-Cookie（先清成员会话、再写控制台会话），
  // 只取第一条会拿到已过期的那条，doctor 就会误报“需要控制台会话”。
  const rawCookies =
    typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || '']
  const pairs = rawCookies.map((item) => String(item).split(';')[0].trim())
  const sessionCookie = pairs.find((item) => item.startsWith('eab_console_sid=')) || pairs.find(Boolean) || ''
  return { cookie: sessionCookie, 'x-eab-console': '1' }
}

async function api(path, headers, options = {}) {
  const res = await fetch(`${consoleBaseUrl()}${path}`, { ...options, headers: { ...headers, 'content-type': 'application/json' } })
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    return { ok: res.ok, text }
  }
  if (!res.ok || body?.ok === false) throw new Error(`${path} 失败：${body?.message ?? res.status}`)
  return body.data
}

function argsOf(argv, start) {
  const flags = {}
  const positional = []
  for (const item of argv.slice(start)) {
    if (item.startsWith('--')) {
      // 只按第一个等号拆，避免路径里带 = 时被截断（如 --file=D:/a=b/EAB.zip）。
      const raw = item.slice(2)
      const at = raw.indexOf('=')
      const key = at === -1 ? raw : raw.slice(0, at)
      flags[key] = at === -1 ? true : raw.slice(at + 1)
    } else positional.push(item)
  }
  return { flags, positional }
}

/** `start/restart/stop` 后面可以写 `server`，也可以省略。 */
function assertServerSubcommand(sub, command) {
  if (sub !== undefined && sub !== '' && sub !== 'server' && sub !== 'serve') {
    throw new Error(`用法：eab ${command} [server]（server 可省略）`)
  }
}

async function doctor() {
  const checks = []
  const add = (name, ok, detail, fix = '') => checks.push({ name, ok, detail, fix })
  try {
    const res = await fetch(`${chatBaseUrl()}/api/health`)
    const body = await res.json()
    add('服务', res.ok, `${chatBaseUrl()} · v${body?.data?.version}`, '启动：eab start')
  } catch {
    add('服务', false, '连不上', '在另一个终端执行 eab start')
  }
  for (const [name, path, optional] of [
    ['数据库', join(DEV_DIR, 'eab.db'), false],
    ['控制台凭据', join(DEV_DIR, 'admin-credentials.txt'), false],
    ['密钥文件', join(DEV_DIR, 'secrets.json'), true],
    ['插件目录', join(ROOT, 'plugins', 'catalog.json'), false],
  ]) {
    add(name, existsSync(path) || optional, existsSync(path) ? path : `${path}（可选，配置模型密钥后生成）`, '让服务初始化/检查部署目录')
  }
  try {
    const headers = await login()
    const verify = await api('/api/console/audit/verify', headers)
    add('审计链', verify.ok, `${verify.checked} 条`, '运行 node scripts/eab.mjs audit verify')
    const backups = await api('/api/console/backups', headers)
    add('备份', backups.items.length > 0, `${backups.items.length} 个快照`, 'node scripts/eab.mjs backup')
  } catch (error) {
    const message = error?.message || String(error)
    // 登录失败锁定（有人连续输错密码）不是“服务没起来”，给出能直接照做的处理方式。
    const locked = /锁定|次数过多|RATE_LIMITED/.test(message)
    add(
      '控制台接口',
      false,
      message,
      locked
        ? '登录已被临时锁定：等锁定结束，或在服务器本机重启服务立即解除（node scripts/eab.mjs restart server --background）'
        : '确认服务已启动且本机可访问',
    )
  }
  console.log('\nEAB doctor\n')
  for (const item of checks) console.log(`${item.ok ? 'OK  ' : 'FAIL'} ${item.name.padEnd(8)} ${item.detail}`)
  const failed = checks.filter((item) => !item.ok)
  if (failed.length) {
    console.log('\n修复建议：')
    for (const item of failed) console.log(`- ${item.name}: ${item.fix}`)
  } else {
    console.log('\n全部通过。')
  }
  process.exitCode = failed.length ? 1 : 0
}

async function backup(full = false) {
  const headers = await login()
  const path = full ? '/api/console/backups/runtime' : '/api/console/backups'
  let result = await api(path, headers, { method: 'POST', body: '{}' })
  if (full) {
    let job = result
    while (job.status === 'running') {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000))
      job = await api(`/api/console/backup-jobs/${encodeURIComponent(result.jobId)}`, headers)
    }
    if (job.status === 'failed') throw new Error(job.error || '运行数据备份失败')
    result = job
    console.log(`运行数据备份完成：${result.dir}（${(result.size / 1024 / 1024).toFixed(2)} MB）`)
    console.log(`包含：${result.manifest.includes.join('、')}`)
    console.log(`不包含：${result.manifest.excludes.join('、')}`)
    return
  }
  console.log(`备份完成：${result.file}（${(result.size / 1024 / 1024).toFixed(2)} MB）`)
}

/** 停止服务：显式端口参数优先，否则读控制台保存的网络设置。 */
function stopService(flags = {}) {
  const network = readNetworkSettings()
  const chatPort = flags['chat-port'] !== undefined ? parsePort(flags['chat-port'], '员工对话端口') : network.chatPort
  const adminPort = flags['admin-port'] !== undefined ? parsePort(flags['admin-port'], '管理控制台端口') : network.adminPort
  const ports = [chatPort, adminPort]
  if (process.platform === 'win32') {
    return new Promise((resolvePromise, reject) => {
      const script = [
        `$ErrorActionPreference='SilentlyContinue'`,
        `$stopped=@()`,
        ...ports.map(
          (port) =>
            `$conns=Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue; foreach ($c in $conns) { if ($c.OwningProcess) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue; $stopped += ${port} } }`,
        ),
        `if ($stopped.Count -gt 0) { 'STOPPED:' + ($stopped -join ',') } else { 'NOT_RUNNING' }`,
        `exit 0`,
      ].join('; ')
      const ps = spawn('powershell', ['-NoProfile', '-Command', script])
      let out = ''
      ps.stdout.on('data', (chunk) => (out += chunk))
      ps.on('close', (code) => (code === 0 ? resolvePromise(out.trim()) : reject(new Error(`停止服务失败 ${code}`))))
    })
  }
  for (const port of ports) {
    const pids = spawnSync('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8' })
    for (const pid of String(pids.stdout ?? '').split(/\s+/).filter(Boolean)) {
      try {
        process.kill(Number(pid), 'SIGTERM')
      } catch {
        /* 进程可能已退出 */
      }
    }
  }
  return Promise.resolve('STOPPED')
}

/** 重启前确认端口真的释放；只看 `stop` 的返回码会误以为旧进程已经退出。 */
function waitPortFree(port, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs
  return new Promise((resolvePromise) => {
    const tryOnce = () => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.setTimeout(1200)
      socket.once('connect', () => {
        socket.destroy()
        if (Date.now() > end) resolvePromise(false)
        else setTimeout(tryOnce, 500)
      })
      socket.once('timeout', () => {
        socket.destroy()
        resolvePromise(Date.now() > end ? false : true)
      })
      socket.once('error', () => {
        socket.destroy()
        resolvePromise(true)
      })
    }
    tryOnce()
  })
}

function parsePort(value, label) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label}必须是 1–65535 的整数`)
  return port
}

/** 首次安装时只在真实终端里询问；回车或 auto 表示交给系统自动选空闲端口。 */
async function askSearxngPort() {
  if (!process.stdin?.isTTY || !process.stdout?.isTTY) return null
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    for (;;) {
      const answer = (await rl.question('SearXNG 端口（1–65535，直接回车自动选择空闲端口）：')).trim()
      if (!answer || /^(auto|自动)$/i.test(answer)) return null
      try {
        return parsePort(answer, 'SearXNG 端口')
      } catch (error) {
        console.log(error.message)
      }
    }
  } finally {
    rl.close()
  }
}

function serverEnv(flags = {}) {
  const network = readNetworkSettings()
  const env = { ...process.env }
  if (flags.host !== undefined) env.EAB_HOST = String(flags.host)
  if (flags['chat-port'] !== undefined) env.EAB_PORT = String(parsePort(flags['chat-port'], '员工对话端口'))
  if (flags['admin-port'] !== undefined) env.EAB_ADMIN_PORT = String(parsePort(flags['admin-port'], '管理控制台端口'))
  if (flags['allow-remote'] === true || flags['allow-remote'] === '1') env.EAB_CONSOLE_ALLOW_REMOTE = '1'
  if (flags['allow-remote'] === false || flags['allow-remote'] === '0') env.EAB_CONSOLE_ALLOW_REMOTE = '0'
  // 没有显式传参时不要写 EAB_HOST/PORT：让服务读控制台保存的网络设置。
  return { env, network }
}

async function waitForHealth(port, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) return true
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500))
  }
  return false
}

async function ensureSearchForStart(searxngPort) {
  if (String(process.env.EAB_SEARXNG_AUTO ?? '1').trim() === '0') {
    return
  }
  try {
    const result = await ensureSearxng({ settingsFile: SETTINGS_FILE, dataDir: DEV_DIR, port: searxngPort })
    if (result.installed || !result.ok) {
      if (result.ok) console.log(result.message)
      else console.warn(`SearXNG 自动部署未完成：${result.message}`)
    }
  } catch (error) {
    console.warn(`SearXNG 自动部署未完成：${error.message}`)
    console.warn('EAB 会继续启动；搜索功能将保持“未配置/不可用”，可稍后执行 eab searxng install 重试。')
  }
}

async function server(flags) {
  const { env, network } = serverEnv(flags)
  const effective = {
    host: flags.host !== undefined ? String(flags.host) : network.host,
    chatPort: flags['chat-port'] !== undefined ? parsePort(flags['chat-port'], '员工对话端口') : network.chatPort,
    adminPort: flags['admin-port'] !== undefined ? parsePort(flags['admin-port'], '管理控制台端口') : network.adminPort,
  }
  const script = fileURLToPath(import.meta.url)
  const background = flags.background === true || flags.background === '1'
  const searxngPort = flags['searxng-port'] !== undefined ? normalizeSearxngPort(flags['searxng-port']) : undefined
  await ensureSearchForStart(searxngPort)
  const childEnv = { ...env, EAB_SEARXNG_AUTO: '0' }
  if (background) {
    // 后台启动以前用 stdio:'ignore'：进程一崩什么线索都没有，只能猜。
    // 现在把 stdout/stderr 落到 .eab-dev/service.log（超过 10MB 轮转一次），
    // 排障至少能看到崩溃栈和启动日志。
    const logFd = openServiceLog()
    if (process.platform === 'win32') {
      // Windows 下不要走 `cmd /c start /b`：那条路径拿不到转发的 stdout/stderr 句柄，
      // 日志会是空文件，启动失败也看不到原因。直接 detached 拉 node，
      // 文件句柄由 spawn 显式继承，父进程退出后子进程继续跑。
      const child = spawn(process.execPath, [script, 'server'], {
        cwd: ROOT,
        env: childEnv,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      })
      child.unref()
    } else {
      const child = spawn(process.execPath, [script, 'server'], {
        cwd: ROOT,
        env: childEnv,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      })
      child.unref()
    }
    // 父进程自己的句柄用完即关；子进程已拿到独立的副本。
    try {
      closeSync(logFd)
    } catch {
      // 忽略：句柄已随 spawn 复制
    }
    const ok = await waitForHealth(effective.chatPort)
    console.log(ok ? `EAB 服务已在后台启动：http://127.0.0.1:${effective.chatPort}/chat` : '后台启动已发出，但 25 秒内没有等到健康检查；查看 .eab-dev/service.log 确认。')
    console.log(`后台日志：${serviceLogPath()}`)
    if (!ok) process.exitCode = 1
    return
  }
  // 前台启动保留日志输出；关掉当前窗口的 Windows 快速编辑，避免点一下终端
  // 就进入选区把 Node 的 stdout 挂起，表现为服务卡住、按回车才恢复。
  // 子进程（pnpm/tsx）带标记，避免 package.json 的 dev 前置脚本重复执行。
  if (disableWindowsQuickEdit()) env.EAB_QUICK_EDIT_GUARDED = '1'
  console.log(`启动 EAB 服务：员工端 ${effective.chatPort} · 控制台 ${effective.adminPort}（地址 ${effective.host}）`)
  // 有些 Windows 环境的 PATH 里没有 pnpm（例如从任务计划或隐藏窗口启动）。
  // 此时回退到等价的 tsx 直启，避免“服务没起来但只提示找不到 pnpm”。
  const hasPnpm = spawnSync('pnpm', ['--version'], { shell: true, stdio: 'ignore', env }).status === 0
  const child = hasPnpm
    ? spawn('pnpm', ['--filter', '@eab/server', 'dev'], {
        cwd: ROOT,
        stdio: 'inherit',
        shell: true,
        env,
      })
    : (() => {
        console.warn('PATH 中找不到 pnpm，改用 tsx 直启服务。')
        return spawn(process.execPath, [join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(ROOT, 'packages', 'server', 'src', 'main.ts')], {
          cwd: ROOT,
          stdio: 'inherit',
          env,
        })
      })()
  child.on('exit', (code) => process.exit(code ?? 0))
}

async function restart(flags) {
  console.log(`服务：${await stopService(flags)}`)
  const network = readNetworkSettings()
  const chatPort = flags['chat-port'] !== undefined ? parsePort(flags['chat-port'], '员工对话端口') : network.chatPort
  const adminPort = flags['admin-port'] !== undefined ? parsePort(flags['admin-port'], '管理控制台端口') : network.adminPort
  const [chatFree, adminFree] = await Promise.all([waitPortFree(chatPort), waitPortFree(adminPort)])
  if (!chatFree || !adminFree) {
    throw new Error(`端口未释放：员工端 ${chatPort}${chatFree ? '' : '（占用）'} / 控制台 ${adminPort}${adminFree ? '' : '（占用）'}，已中止重启`)
  }
  await server(flags)
}

const UPDATE_REPO = (process.env.EAB_UPDATE_REPO ?? 'Jydsh/EAB').trim() || 'Jydsh/EAB'
const UPDATE_API_BASE = (process.env.EAB_UPDATE_API_BASE ?? 'https://api.github.com').replace(/\/+$/, '')

function updateHeaders() {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'EAB-CLI' }
  if (process.env.EAB_GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.EAB_GITHUB_TOKEN}`
  return headers
}

/** 404 返回 null，让“指定版本不存在”和“GitHub 不可用”给出不同提示。 */
async function githubReleaseApi(pathname) {
  const res = await fetch(`${UPDATE_API_BASE}/repos/${UPDATE_REPO}${pathname}`, {
    headers: updateHeaders(),
    signal: AbortSignal.timeout(15000),
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`读取 GitHub Release 失败：HTTP ${res.status}`)
  return res.json()
}

function releaseFromBody(body) {
  const version = String(body?.tag_name ?? '').replace(/^v/i, '')
  if (!version) throw new Error('Release 没有版本号')
  const zips = (body.assets ?? []).filter((item) => {
    const name = String(item.name ?? '').toLowerCase()
    return /\.zip$/i.test(name)
      && !/blockmap|checksum|sha256|digest/i.test(name)
      && !/(installer|setup|portable|desktop|windows|win32|win64|mac|darwin|linux|appimage|msi|exe)/i.test(name)
  })
  const sourceAsset = zips.sort((a, b) => {
    const score = (item) => {
      const lower = String(item.name ?? '').toLowerCase()
      let value = 0
      if (/source|src/.test(lower)) value += 50
      if (/eab/.test(lower)) value += 20
      if (/(installer|setup|portable|desktop|windows|win32|win64|mac|darwin|linux|appimage|msi|exe)/.test(lower)) value -= 100
      return value
    }
    return score(b) - score(a)
  })[0]
  return {
    version,
    sourceUrl: sourceAsset?.browser_download_url ?? body.zipball_url,
    sourceDigest: sourceAsset?.digest ? String(sourceAsset.digest) : null,
    htmlUrl: body.html_url,
    publishedAt: body.published_at ?? null,
  }
}

async function latestRelease() {
  const body = await githubReleaseApi('/releases/latest')
  if (!body) throw new Error('GitHub 上还没有可用的 Release')
  return releaseFromBody(body)
}

async function releaseByVersion(version) {
  for (const tag of [`v${version}`, version]) {
    const body = await githubReleaseApi(`/releases/tags/${encodeURIComponent(tag)}`)
    if (!body) continue
    const release = releaseFromBody(body)
    if (release.version !== version) {
      throw new Error(`Release ${tag} 的版本是 v${release.version}，不是 v${version}`)
    }
    return release
  }
  // tag 命名不统一时兜底查最近 100 个 Release，按去掉 v 后的版本号精确匹配。
  const releases = await githubReleaseApi('/releases?per_page=100')
  const found = Array.isArray(releases)
    ? releases.find((item) => String(item?.tag_name ?? '').replace(/^v/i, '') === version)
    : null
  if (found) return releaseFromBody(found)
  throw new Error(`GitHub 上找不到版本 v${version} 的 Release`)
}

function normalizeReleaseVersion(value) {
  const version = String(value ?? '').trim().replace(/^v/i, '')
  const parsed = parseDateVersion(version)
  if (!parsed) throw new Error('版本号格式应为 vYYYY.MM.DD 或 vYYYY.MM.DD.NN')
  const [year, month, day, sequence] = parsed
  const base = `${year}.${String(month).padStart(2, '0')}.${String(day).padStart(2, '0')}`
  return sequence > 0 ? `${base}.${String(sequence).padStart(2, '0')}` : base
}

function compareDateVersions(left, right) {
  const a = parseDateVersion(left)
  const b = parseDateVersion(right)
  if (!a || !b) return null
  for (let i = 0; i < 4; i += 1) {
    if (a[i] === b[i]) continue
    return a[i] > b[i] ? 1 : -1
  }
  return 0
}

async function listReleases(flags) {
  const rawLimit = Number.parseInt(String(flags.limit ?? ''), 10)
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, rawLimit)) : 20
  const body = await githubReleaseApi(`/releases?per_page=${limit}`)
  if (!Array.isArray(body)) throw new Error('GitHub 返回的 Release 列表格式不正确')
  const current = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  const releases = body
    .filter((item) => item && item.draft !== true && item.tag_name)
    .map((item) => releaseFromBody(item))
  if (releases.length === 0) throw new Error('GitHub 上还没有可用的 Release')
  console.log(`当前版本：v${current}`)
  console.log(`可用版本（最多 ${limit} 个）：`)
  for (const release of releases) {
    const date = release.publishedAt ? new Date(release.publishedAt).toISOString().slice(0, 10) : '未知日期'
    const mark = release.version === current ? '  ← 当前版本' : ''
    console.log(`  v${release.version}  ${date}  ${release.htmlUrl ?? ''}${mark}`)
  }
  console.log('\n查看指定版本：eab update <版本> --check')
  console.log('安装指定版本：eab update <版本>')
}

async function update(flags, positional = []) {
  if (flags.list === true || flags.list === '1' || flags.list === 'true') {
    await listReleases(flags)
    return
  }
  // 本地源码包：GitHub 直连不通时，用浏览器下载好的 zip 走同一套备份/替换/回滚流程。
  const fileFlag = typeof flags.file === 'string' ? flags.file.trim()
    : typeof flags.local === 'string' ? flags.local.trim() : ''
  if (flags.file === true || flags.local === true) {
    throw new Error('--file 需要源码包路径，例如 --file=C:/Users/jy/upd/EAB-2026.12.05.zip')
  }
  const positionalRaw = positional[0]?.trim() ?? ''
  const localArg = fileFlag || (/\.zip$/i.test(positionalRaw) ? positionalRaw : '')
  if (localArg) {
    await updateFromLocalFile(flags, localArg)
    return
  }
  const current = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  if (positional.length > 1) throw new Error('只能指定一个版本号')
  const positionalVersion = positional[0]?.trim() ?? ''
  if (flags.version === true && !positionalVersion) throw new Error('--version 需要版本号，例如 --version=2026.11.19')
  const flagVersion = typeof flags.version === 'string' ? flags.version.trim() : ''
  if (positionalVersion && flagVersion) {
    const a = normalizeReleaseVersion(positionalVersion)
    const b = normalizeReleaseVersion(flagVersion)
    if (a !== b) throw new Error(`版本号只能指定一个：${a} / ${b}`)
  }
  const requestedRaw = flagVersion || positionalVersion
  const requested = requestedRaw ? normalizeReleaseVersion(requestedRaw) : ''
  const release = requested ? await releaseByVersion(requested) : await latestRelease()
  const target = release.version
  const comparison = compareDateVersions(current, target)
  const same = comparison === 0
  const newer = comparison !== null && comparison < 0
  const force = flags.force === true || flags.force === '1' || flags.force === 'true'
  const checkOnly = flags.check === true || flags.check === '1' || flags.check === 'true'
    || flags['dry-run'] === true || flags['dry-run'] === '1' || flags['dry-run'] === 'true'

  console.log(`当前版本：v${current}`)
  if (requested) {
    const relation = same ? '当前版本' : newer ? '升级' : '降级'
    console.log(`目标版本：v${target}（${relation}）`)
  } else {
    console.log(`最新版本：v${target}${newer ? '（有新版本）' : '（已是最新）'}`)
  }
  if (release.htmlUrl) console.log(`Release：${release.htmlUrl}`)
  const installCommand = `eab update${requested ? ` ${target}` : ''}${force ? ' --force' : ''}`

  if (same && !force) {
    console.log(`\n当前已是 v${target}；如需重装，执行：${installCommand} --force`)
    return
  }
  if (!requested && !newer && !force) {
    console.log('\n当前已是最新版本，无需更新')
    return
  }
  if (!release.sourceUrl) throw new Error('该 Release 没有源码压缩包，无法更新')
  const action = same ? '重装' : newer ? '升级' : '降级'
  if (checkOnly) {
    console.log(`\n预览：将执行${action}到 v${target}，未安装`)
    console.log(`执行安装：${installCommand}`)
    return
  }
  console.log(`正在停止服务并执行${action}…`)
  await stopService()
  const digestArgs = release.sourceDigest ? [`--sha256=${release.sourceDigest}`] : []
  const code = await new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [
        join(ROOT, 'scripts', 'eab-update.mjs'),
        '--apply',
        `--url=${release.sourceUrl}`,
        `--version=${target}`,
        `--root=${ROOT}`,
        '--restart=1',
        ...digestArgs,
      ],
      { cwd: ROOT, stdio: 'inherit', env: { ...process.env } },
    )
    child.on('exit', (value) => resolvePromise(value ?? 1))
  })
  process.exitCode = code
}

/** 用本地下载好的 Release 源码包更新；备份、替换、装依赖、重启、回滚全部复用在线流程，只跳过下载。 */
async function updateFromLocalFile(flags, localPath) {
  const current = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  const absolute = resolve(localPath)
  if (!existsSync(absolute)) throw new Error(`本地源码包不存在：${absolute}`)
  if (!/\.zip$/i.test(absolute)) throw new Error(`本地源码包必须是 .zip：${absolute}`)
  const versionFlag = typeof flags.version === 'string' ? normalizeReleaseVersion(flags.version) : ''
  const checkOnly = flags.check === true || flags.check === '1' || flags.check === 'true'
    || flags['dry-run'] === true || flags['dry-run'] === '1' || flags['dry-run'] === 'true'

  console.log(`当前版本：v${current}`)
  console.log(`来源：本地源码包 ${absolute}`)
  if (versionFlag) {
    console.log(`目标版本：v${versionFlag}（安装前会与包内版本核对）`)
  } else {
    console.log('目标版本：以源码包内 package.json 为准')
  }
  if (checkOnly) {
    console.log(`\n预览：将用本地包${versionFlag ? `更新到 v${versionFlag}` : '更新'}，未安装`)
    console.log(`执行安装：eab update --file=${absolute}`)
    return
  }
  console.log('正在停止服务并执行更新…')
  await stopService()
  const extra = []
  if (versionFlag) extra.push(`--version=${versionFlag}`)
  if (typeof flags.sha256 === 'string' && flags.sha256.trim()) extra.push(`--sha256=${flags.sha256.trim()}`)
  const code = await new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [
        join(ROOT, 'scripts', 'eab-update.mjs'),
        '--apply',
        `--file=${absolute}`,
        `--root=${ROOT}`,
        '--restart=1',
        ...extra,
      ],
      { cwd: ROOT, stdio: 'inherit', env: { ...process.env } },
    )
    child.on('exit', (value) => resolvePromise(value ?? 1))
  })
  process.exitCode = code
}

function parseDateVersion(value) {
  const match = /^(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d{2}))?$/.exec(String(value ?? '').trim().replace(/^v/i, ''))
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const sequence = match[4] === undefined ? 0 : Number(match[4])
  if (month < 1 || month > 12 || day < 1) return null
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  if (day > daysInMonth) return null
  if (match[4] !== undefined && (sequence < 1 || sequence > 99)) return null
  return [year, month, day, sequence]
}

function installCli() {
  const script = fileURLToPath(import.meta.url)
  if (process.platform === 'win32') {
    const binDir = join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || ROOT, 'AppData', 'Local'), 'EAB', 'bin')
    mkdirSync(binDir, { recursive: true })
    const cmd = join(binDir, 'eab.cmd')
    writeFileSync(cmd, `@echo off\r\nnode "${script}" %*\r\n`, 'ascii')
    const ps = [
      `$bin = '${binDir.replace(/'/g, "''")}'`,
      `$p = [Environment]::GetEnvironmentVariable('Path','User')`,
      `if (($p -split ';') -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';') + ';' + $bin), 'User') }`,
    ].join('; ')
    const result = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr || '写入用户 PATH 失败')
    console.log(`已安装 eab 命令：${cmd}`)
    console.log(`已把 ${binDir} 加入用户 PATH；新开终端后执行：eab start`)
    return
  }
  const home = process.env.HOME || '~'
  const binDir = join(home, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const target = join(binDir, 'eab')
  try {
    if (existsSync(target)) spawnSync('rm', ['-f', target])
    spawnSync('ln', ['-s', script, target])
    spawnSync('chmod', ['+x', script])
  } catch (error) {
    throw new Error(`创建 ${target} 失败：${error.message}`)
  }
  console.log(`已创建：${target} → ${script}`)
  console.log(`确认 ${binDir} 在 PATH 中后，执行：eab start`)
}

function runtimeManifest(target) {
  try {
    if (!statSync(target).isDirectory()) return null
    const file = join(target, 'manifest.json')
    if (!existsSync(file)) return null
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    return manifest?.format === 'eab-runtime-backup-v1' ? manifest : null
  } catch {
    return null
  }
}

async function restore(file) {
  if (!file) throw new Error('用法：node scripts/eab.mjs restore <备份文件|运行数据备份目录> --yes')
  const target = resolve(file)
  if (!existsSync(target)) throw new Error(`备份不存在：${target}`)
  const db = join(DEV_DIR, 'eab.db')
  if (!existsSync(db)) throw new Error(`当前数据库不存在：${db}`)
  const stopped = await stopService()
  const stamp = Date.now()
  const safety = join(DEV_DIR, `restore-safety-${stamp}`)
  mkdirSync(safety, { recursive: true })
  copyFileSync(db, join(safety, 'eab.db'))
  console.log(`服务：${stopped}`)
  console.log(`当前库已先备份到：${join(safety, 'eab.db')}`)

  const manifest = runtimeManifest(target)
  if (manifest) {
    // 先把当前运行目录整体挪到安全目录，再按 manifest 回填；失败时
    // 至少旧目录还在 restore-safety-* 里，不会被半覆盖。
    for (const relative of manifest.includes) {
      if (relative === 'eab.db') continue
      const current = join(DEV_DIR, relative)
      if (existsSync(current)) renameSync(current, join(safety, relative))
    }
    copyFileSync(join(target, 'eab.db'), db)
    for (const relative of manifest.includes) {
      if (relative === 'eab.db') continue
      const source = join(target, 'runtime', relative)
      if (existsSync(source)) cpSync(source, join(DEV_DIR, relative), { recursive: true })
    }
    rmSync(`${db}-wal`, { force: true })
    rmSync(`${db}-shm`, { force: true })
    console.log(`已恢复运行数据：${target} → ${DEV_DIR}`)
    console.log(`旧运行目录保存在：${safety}`)
    console.log('现在重新启动：eab start')
    return
  }

  copyFileSync(target, db)
  rmSync(`${db}-wal`, { force: true })
  rmSync(`${db}-shm`, { force: true })
  console.log(`已恢复：${target} → ${db}`)
  console.log(`当前库的安全副本：${join(safety, 'eab.db')}`)
  console.log('现在重新启动：eab start')
}

async function audit(sub) {
  const headers = await login()
  if (sub === 'verify') {
    const result = await api('/api/console/audit/verify', headers)
    console.log(result.ok ? `审计链完整，共 ${result.checked} 条。` : `审计链断裂于 #${result.brokenAt}`)
    if (!result.ok) {
      for (const reason of result.reasons) console.log(`- ${reason}`)
      process.exitCode = 1
    }
    return
  }
  if (sub === 'export') {
    const res = await fetch(`${consoleBaseUrl()}/api/console/audit/export?format=csv`, { headers })
    if (!res.ok) throw new Error(`导出失败 ${res.status}`)
    const dir = join(DEV_DIR, 'exports')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const file = join(dir, `audit-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(file, Buffer.from(await res.arrayBuffer()))
    console.log(`已导出：${file}`)
    return
  }
  throw new Error('用法：audit verify | audit export')
}

async function userCreate(args) {
  const headers = await login()
  const name = args.name
  const deptId = args.dept || args['dept-id']
  const password = args.password
  if (!name || !deptId || !password) {
    throw new Error('用法：user create --name=张三 --dept=d10 --password=至少8位 [--no=U_ZS] [--roles=member]')
  }
  const roles = args.roles ? String(args.roles).split(',') : ['member']
  const result = await api('/api/console/members', headers, {
    method: 'POST',
    body: JSON.stringify({ name, deptId, employeeNo: args.no, password, roles }),
  })
  console.log(`成员已创建：${result.id} · ${result.name} · 工号 ${result.employeeNo}`)
  console.log('让他到 /chat 用工号 + 密码登录。')
}

async function pluginList() {
  const headers = await login()
  const data = await api('/api/console/plugins', headers)
  for (const plugin of data.plugins) {
    console.log(`${plugin.enabled ? '启用' : '停用'}  ${plugin.id}  v${plugin.version ?? '—'}  ${plugin.name}`)
  }
  if (data.plugins.length === 0) console.log('没有安装插件。到控制台「插件」页安装。')
}

function init() {
  if (!existsSync(DEV_DIR)) mkdirSync(DEV_DIR, { recursive: true })
  const hasCred = existsSync(join(DEV_DIR, 'admin-credentials.txt'))
  console.log(`EAB 目录：${ROOT}`)
  console.log(`部署目录：${DEV_DIR}`)
  console.log(hasCred ? '控制台凭据已存在（重复执行不会覆盖）。' : '还没有控制台凭据；执行 eab start 首次生成。')
  console.log('\n下一步：')
  console.log('1. pnpm install')
  console.log('2. pnpm typecheck && pnpm test')
  console.log('3. eab start（或 node scripts/eab.mjs start）')
  console.log('4. 浏览器打开 http://127.0.0.1:8788/admin 用 admin 登录')
  console.log('5. 员工打开 http://127.0.0.1:8787/chat 用工号+密码登录')
  const accounts = join(DEV_DIR, 'demo-accounts.txt')
  if (existsSync(accounts)) console.log(`\n演示员工账号：${accounts}`)
  const backups = join(DEV_DIR, 'backups')
  if (existsSync(backups)) console.log(`备份目录：${backups}（${readdirSync(backups).length} 个）`)
}

async function searxngCommand(sub, flags) {
  const action = sub ?? 'status'
  const settingsFile = SETTINGS_FILE
  const dataDir = DEV_DIR
  const rawPort = flags.port !== undefined ? flags.port : flags['searxng-port']
  const port = rawPort !== undefined ? normalizeSearxngPort(rawPort) : undefined
  if (action === 'install' || action === 'ensure') {
    const chosenPort = port === undefined ? await askSearxngPort() : port
    const result = await ensureSearxng({ settingsFile, dataDir, port: chosenPort })
    console.log(result.message)
    if (!result.ok) process.exitCode = 1
    return
  }
  if (action === 'start') {
    const result = await startSearxng({ settingsFile, dataDir, port })
    console.log(result.message)
    if (!result.ok) process.exitCode = 1
    return
  }
  if (action === 'stop') {
    const result = await stopSearxng({ dataDir })
    console.log(result.stopped ? 'SearXNG 已停止' : '没有由 EAB 管理的 SearXNG 在运行')
    return
  }
  if (action === 'restart') {
    await stopSearxng({ dataDir })
    const result = await startSearxng({ settingsFile, dataDir, port })
    console.log(result.message)
    if (!result.ok) process.exitCode = 1
    return
  }
  if (action === 'status' || action === 'show') {
    const status = await statusSearxng({ settingsFile, dataDir })
    const provider = process.env.EAB_WEB_SEARCH_PROVIDER || status.configuredProvider
    const sameRuntimePort = status.state && Number(status.state.port) === urlPort(status.url)
    const mode = !sameRuntimePort
      ? status.healthy
        ? '已有外部实例（非 EAB 自动安装）'
        : '未安装（配置指向其它地址）'
      : status.state?.mode === 'docker'
        ? 'Docker'
        : status.state?.mode === 'native'
          ? '本机 Python'
          : '未安装'
    console.log(`provider：${provider}`)
    console.log(`地址：${status.url}`)
    console.log(`状态：${status.healthy ? '可用' : '不可用'}`)
    console.log(`运行时：${mode}`)
    console.log(`目录：${status.runtime}`)
    if (flags.verbose === true || flags.verbose === '1') console.log(JSON.stringify(status.state ?? {}, null, 2))
    return
  }
  if (action === 'url') {
    const config = readSearchConfig()
    console.log(normalizeBaseUrl(config.searxngUrl || DEFAULT_SEARXNG_URL))
    return
  }
  throw new Error('用法：searxng install|start|restart [--port=8080|auto] | searxng stop|status|url')
}

function readSearchConfig() {
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    return {
      provider: raw.webSearch?.provider ?? 'auto',
      searxngUrl: raw.webSearch?.searxngUrl ?? '',
    }
  } catch {
    return { provider: 'auto', searxngUrl: '' }
  }
}

function version() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  console.log(`EAB CLI v${pkg.version}`)
}

function help() {
  console.log(`EAB CLI
  eab -v, --version    显示当前版本
  eab -h, --help       显示帮助
  eab start [server] [--background] [--host=0.0.0.0] [--chat-port=8787] [--admin-port=8788] [--searxng-port=8080|auto]
  eab restart [server] [--background]   先停止，再按 start 参数启动
  eab stop [server]                    停止本机 EAB 服务
  eab server                           兼容旧写法，等价 eab start server
  eab update                            升级到 GitHub 最新版本
  eab update <版本>                     升级或降级到指定版本（如 2026.11.19）
  eab update --version=<版本>           同上，兼容旧写法
  eab update <版本> --force             同版本重装
  eab update --list [--limit=20]        列出 GitHub Release 版本
  eab update [<版本>] --check           只检查目标版本，不安装
  eab update --file=<源码zip>           用浏览器下载好的源码包更新（GitHub 直连不通时用）
  eab update --apply                    兼容旧写法，等同 eab update
  eab install-cli
  eab init
  eab doctor
  eab backup           生成 SQLite 快照
  eab backup --full    生成运行数据备份（含插件包、dsh-home、workspaces，不含密钥）
  eab restore <file|目录> --yes 停服务后恢复数据库或运行数据备份（危险）
  eab audit verify
  eab audit export
  eab user create --name=张三 --dept=d10 --password=Eab@2026demo --no=U_ZS --roles=member
  eab plugin list
  eab searxng status          查看自动部署的 SearXNG 地址、状态和运行时
  eab searxng install [--port=8080|auto]  立即安装/补齐 SearXNG；省略 --port 时终端会询问，回车自动选空闲端口
  eab searxng start [--port=8080|auto]    启动已安装的运行时
  eab searxng stop                        停止 EAB 管理的 SearXNG
  eab searxng restart [--port=8080|auto]  先停止，再在新端口启动
  eab searxng url             输出当前搜索地址

也可以直接执行：node scripts/eab.mjs <command>
`)
}

const [command, rawSub, ...rest] = process.argv.slice(2)
const sub = rawSub && !rawSub.startsWith('--') ? rawSub : undefined
const { flags, positional } = argsOf(process.argv, 3)
try {
  if (!command || command === 'help' || command === '--help' || command === '-h') help()
  else if (command === 'version' || command === '-v' || command === '--version') version()
  else if (command === 'init') init()
  else if (command === 'doctor') await doctor()
  else if (command === 'backup') await backup(flags.full === true || flags.full === '1')
  else if (command === 'restore') {
    if (!flags.yes) throw new Error('恢复会覆盖当前数据库或运行数据，确认后加 --yes')
    await restore(sub)
  } else if (command === 'audit') await audit(sub)
  else if (command === 'user') {
    if (sub !== 'create') throw new Error('用法：user create ...')
    await userCreate(flags)
  } else if (command === 'plugin') {
    if (sub !== 'list') throw new Error('用法：plugin list')
    await pluginList()
  } else if (command === 'searxng') {
    await searxngCommand(sub, flags)
  } else if (command === 'server' || command === 'serve') {
    await server(flags)
  } else if (command === 'start') {
    assertServerSubcommand(sub, 'start')
    await server(flags)
  } else if (command === 'restart') {
    assertServerSubcommand(sub, 'restart')
    await restart(flags)
  } else if (command === 'stop') {
    assertServerSubcommand(sub, 'stop')
    console.log(`服务：${await stopService(flags)}`)
  } else if (command === 'update') {
    await update(flags, positional)
  } else if (command === 'install-cli') {
    installCli()
  } else {
    help()
    process.exitCode = 2
  }
} catch (error) {
  console.error(`错误：${error.message}`)
  process.exitCode = 1
}
