/**
 * D7 桌面 Doctor：一键体检
 *
 * 六项检查，每项都只回四种结论之一：
 *   ok   通过 —— 功能链路按设计工作
 *   warn 注意 —— 能用，但有隐患（例如系统代理开着而本地地址不在绕过名单里）
 *   fail 失败 —— 这条链路现在是断的，必须修
 *   skip 跳过 —— 本机/本版本不需要检查（例如非 Windows 上没有 Office 注册表）
 *
 * 体检只读：不写配置、不改权限、不启动可见窗口。唯一的"动作"是一次健康检查请求、
 * 一次默认 shell 启动探测和一段内存采样，都带超时。
 *
 * 与 DSH 的口径一致：结论是给人看的短句，修复建议是可执行的下一步，
 * 结构化数据留给诊断包（exportDesktopDiagnostics 会把 report 原样合并进去）。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

export const DOCTOR_CHECK_IDS = ['server', 'bridge', 'browser', 'terminal', 'office', 'proxy']

export const DOCTOR_STATUS_LABEL = {
  ok: '通过',
  warn: '注意',
  fail: '失败',
  skip: '跳过',
}

const HEALTH_TIMEOUT_MS = 4000
const SHELL_PROBE_TIMEOUT_MS = 6000
const DEFAULT_SAMPLE_MS = 3000
const MAX_SAMPLE_MS = 30000
const SAMPLE_INTERVAL_MS = 500

/* -------------------------------------------------------------------------- */
/* 小工具                                                                      */
/* -------------------------------------------------------------------------- */

function mb(bytes) {
  return Math.round((Number(bytes) || 0) / 1024 / 1024)
}

function runFile(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const done = (payload) => {
      if (settled) return
      settled = true
      resolve(payload)
    }
    try {
      execFile(file, args, { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
        done({
          ok: !error,
          code: error?.code ?? 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: error ? String(error.message || error) : '',
        })
      })
    } catch (error) {
      done({ ok: false, code: -1, stdout: '', stderr: '', error: String(error?.message || error) })
    }
  })
}

/** 读注册表：key 存在返回文本，否则 null。值名省略时读默认值。 */
async function regQuery(key, value = '') {
  if (process.platform !== 'win32') return null
  const args = value ? ['query', key, '/v', value] : ['query', key, '/ve']
  const result = await runFile('reg.exe', args, 2000)
  return result.ok ? result.stdout : null
}

/** 从 reg query 输出里取 "名称  REG_SZ  内容" 的内容段。 */
function regValue(text, name) {
  if (!text) return ''
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue
    if (name && !line.trim().startsWith(name)) continue
    const match = line.match(/REG_[A-Z_]+\s+(.*)$/)
    if (match) return match[1].trim()
  }
  return ''
}

function emptyCheck(id, title) {
  return { id, title, status: 'skip', summary: '未检查', details: [], fix: '' }
}

/* -------------------------------------------------------------------------- */
/* 1. 服务连接                                                                 */
/* -------------------------------------------------------------------------- */

async function checkServer(ctx) {
  const check = emptyCheck('server', '服务连接')
  const raw = String(ctx.chatUrl || '')
  let url
  try {
    url = new URL(raw)
  } catch {
    check.status = 'fail'
    check.summary = '服务地址无法解析'
    check.details = [`当前地址：${raw || '（空）'}`]
    check.fix = '在设置 →「服务连接」里填写完整地址，例如 http://127.0.0.1:8787/chat?company=c1'
    return check
  }

  const origin = url.origin
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname)
  check.details.push(`地址：${origin}`)
  check.details.push(`本机健康上报：${ctx.healthStatus?.status || 'unknown'}${ctx.healthStatus?.message ? `（${ctx.healthStatus.message}）` : ''}`)

  let health = null
  const started = Date.now()
  try {
    const response = await fetch(`${origin}/api/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    })
    const latency = Date.now() - started
    const text = await response.text()
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
    health = {
      httpStatus: response.status,
      latency,
      version: payload?.data?.version || payload?.version || '',
      uptimeSec: Number(payload?.data?.uptimeSec ?? payload?.uptimeSec ?? 0),
      devAuth: Boolean(payload?.data?.devAuth ?? payload?.devAuth),
      role: payload?.data?.role || payload?.role || '',
    }
    check.details.push(`GET /api/health → HTTP ${response.status}，${latency}ms`)
    if (health.version) {
      check.details.push(`服务版本：${health.version}；客户端版本：${ctx.appVersion || '未知'}`)
    }
    if (health.uptimeSec > 0) {
      check.details.push(`服务已运行：${Math.round(health.uptimeSec / 60)} 分钟`)
    }
  } catch (error) {
    check.details.push(`GET /api/health 失败：${String(error?.name === 'TimeoutError' ? '超时' : error?.message || error)}`)
  }

  if (health && health.httpStatus >= 200 && health.httpStatus < 300) {
    check.status = 'ok'
    check.summary = `服务在线（${health.latency}ms${health.version ? ` · v${health.version}` : ''}）`
    if (health.devAuth) {
      check.status = 'warn'
      check.summary = '服务在线，但开着开发登录态'
      check.fix = '正式环境请关闭 devAuth（服务端配置 DEV_AUTH=false），否则任何本机程序都能以任意用户身份进来'
    }
  } else if (health) {
    check.status = 'fail'
    check.summary = `服务返回 HTTP ${health.httpStatus}`
    check.fix = '到服务端机器上查看服务日志；确认反向代理把 /api/health 也转发到了 EAB 服务'
  } else {
    check.status = 'fail'
    check.summary = '连不上服务'
    check.fix = loopback
      ? '本机服务没起来：在 EAB 服务目录执行启动脚本，确认 8787 端口在监听（netstat -ano | findstr 8787）'
      : '确认服务地址、端口和网络可达；若服务在另一台机器，检查防火墙是否放行该端口'
  }

  if (!loopback && url.protocol === 'http:') {
    check.details.push('警告：远程地址使用 http，明文传输')
    if (check.status === 'ok') {
      check.status = 'warn'
      check.summary = `${check.summary}；远程连接未加密`
      check.fix = '远程部署请启用 HTTPS（Nginx 反代 + 证书），或在可信内网使用'
    }
  }
  return check
}

/* -------------------------------------------------------------------------- */
/* 2. 桌面桥（设备身份 + 能力租约）                                             */
/* -------------------------------------------------------------------------- */

async function checkBridge(ctx) {
  const check = emptyCheck('bridge', '桌面桥')
  const info = ctx.desktopInfo?.() || {}
  const lease = ctx.leaseState?.() || {}

  if (!info.deviceId) {
    check.status = 'fail'
    check.summary = '本机没有设备标识'
    check.fix = '退出 EAB 后重新启动；仍失败则删除用户数据目录下的 desktop-config.json 里的 deviceId 后重试'
    return check
  }
  check.details.push(`设备：${info.deviceName || '未知'}（${String(info.deviceId).slice(0, 8)}…）`)

  const mode = String(lease.mode || '')
  const scopeCount = Array.isArray(lease.scopes) ? lease.scopes.length : 0
  const expiresAt = Number(lease.expiresAt || 0)

  if (mode === 'active') {
    check.status = 'ok'
    const leftMin = expiresAt ? Math.max(0, Math.round((expiresAt - Date.now()) / 60000)) : 0
    check.summary = `租约有效（${scopeCount} 项能力${leftMin ? ` · ${leftMin} 分钟后到期` : ''}）`
    check.details.push(`租约号：${lease.leaseId ? `${String(lease.leaseId).slice(0, 10)}…` : '（未返回）'}`)
    if (scopeCount < 7) {
      check.details.push(`能力上限：${(lease.scopes || []).join('、') || '无'}`)
    }
  } else if (mode === 'legacy') {
    check.status = 'warn'
    check.summary = '服务端未启用能力租约，桌面端降级放行'
    check.fix = '把服务端升级到支持 /api/desktop/lease 的版本，否则越权调用无法被审'
  } else if (mode === 'unauthenticated') {
    check.status = 'fail'
    check.summary = '未登录，受保护的动作都会被拒'
    check.details.push(`最近错误：${lease.lastError || 'unauthenticated'}`)
    check.fix = '在工作台里重新登录 EAB 账号，然后回到这里重新体检'
  } else if (mode === 'job') {
    check.status = 'ok'
    check.summary = '当前动作携带任务级租约'
  } else {
    check.status = 'warn'
    check.summary = '尚未申请过租约'
    check.details.push(`状态：${mode || 'none'}`)
    check.fix = '打开一次终端或网页标签再体检；持续如此说明服务端租约接口不可用'
  }
  return check
}

/* -------------------------------------------------------------------------- */
/* 3. 浏览器隔离                                                               */
/* -------------------------------------------------------------------------- */

async function checkBrowser(ctx) {
  const check = emptyCheck('browser', '浏览器')
  let snapshot = null
  try {
    snapshot = await ctx.browserSnapshot?.()
  } catch (error) {
    check.status = 'fail'
    check.summary = '读取浏览器状态失败'
    check.details = [String(error?.message || error)]
    return check
  }
  if (!snapshot) {
    check.status = 'skip'
    check.summary = '当前版本没有浏览器面板'
    return check
  }

  const user = snapshot.cookies?.user
  const agent = snapshot.cookies?.agent
  const views = Array.isArray(snapshot.views) ? snapshot.views : []
  check.details.push(`用户分区：${snapshot.partition || '未知'}（${user == null ? '读取失败' : `${user} 个 Cookie`}）`)
  check.details.push(`Agent 分区：${snapshot.agentPartition || '未知'}（${agent == null ? '读取失败' : `${agent} 个 Cookie`}）`)
  check.details.push(`当前标签：${views.length} 个${views.length ? `（${views.map((v) => `${v.kind === 'agent' ? 'Agent' : '用户'}${v.loading ? '加载中' : ''}`).join('、')}）` : ''}`)

  if (agent == null || user == null) {
    check.status = 'warn'
    check.summary = 'Cookie 数量读取不完整'
    check.fix = '重启客户端后重试；持续失败请导出诊断包'
    return check
  }
  if (agent > 0) {
    check.status = 'fail'
    check.summary = `Agent 分区混入了 ${agent} 个 Cookie`
    check.fix = '这是隔离被破坏的信号：清空 Agent 分区（退出客户端后删除用户数据目录下 Agent-browser 相关分区目录），并把操作步骤反馈给开发'
    return check
  }
  check.status = 'ok'
  check.summary = `隔离正常（用户 ${user} 个 Cookie / Agent 0 个${views.length ? ` · ${views.length} 个标签` : ''}）`
  return check
}

/* -------------------------------------------------------------------------- */
/* 4. 终端                                                                     */
/* -------------------------------------------------------------------------- */

async function checkTerminal(ctx) {
  const check = emptyCheck('terminal', '本机终端')
  const shells = ctx.terminalShells?.() || []
  const defaultShellId = String(ctx.defaultShellId || 'powershell')
  check.details.push(`默认终端：${defaultShellId}`)
  check.details.push(`可选：${shells.map((s) => `${s.label}${s.available ? '' : '（不可用）'}`).join('、') || '无'}`)

  let ptyOk = false
  try {
    await import('node-pty')
    ptyOk = true
  } catch (error) {
    check.details.push(`node-pty 加载失败：${String(error?.message || error).slice(0, 160)}`)
  }

  const target = shells.find((s) => s.id === defaultShellId)
  if (!target || !target.available) {
    check.status = 'fail'
    check.summary = `默认终端不可用${target?.reason ? `（${target.reason}）` : ''}`
    check.fix = '安装 PowerShell 7（winget install Microsoft.PowerShell）或把默认终端改为 cmd.exe；重装客户端可修复 node-pty 缺失'
    return check
  }
  if (!ptyOk) {
    check.status = 'fail'
    check.summary = '终端组件（node-pty）缺失'
    check.fix = '重新安装 EAB 客户端；终端依赖原生模块，手工替换文件无效'
    return check
  }

  const probe = ctx.terminalProbe ? await ctx.terminalProbe() : null
  if (probe && probe.ok === false) {
    check.status = 'fail'
    check.summary = '默认终端启动失败'
    check.details.push(`探测输出：${String(probe.error || '').slice(0, 200)}`)
    check.fix = '在系统里手动执行一次 PowerShell 确认能用；若被杀软拦截，把 EAB 安装目录加入白名单'
    return check
  }
  if (probe?.ms) check.details.push(`启动探测：${probe.ms}ms`)

  check.status = 'ok'
  check.summary = `终端可用（${target.title || target.label}${probe?.ms ? ` · ${probe.ms}ms` : ''}）`
  return check
}

/* -------------------------------------------------------------------------- */
/* 5. Office / 文档                                                            */
/* -------------------------------------------------------------------------- */

const OFFICE_APPS = [
  { id: 'word', label: 'Microsoft Word', exe: 'WINWORD.EXE' },
  { id: 'excel', label: 'Microsoft Excel', exe: 'EXCEL.EXE' },
  { id: 'powerpoint', label: 'Microsoft PowerPoint', exe: 'POWERPNT.EXE' },
  { id: 'wps', label: 'WPS 文字', exe: 'wps.exe' },
  { id: 'et', label: 'WPS 表格', exe: 'et.exe' },
  { id: 'wpp', label: 'WPS 演示', exe: 'wpp.exe' },
]

/** 从 `"C:\...\wps.exe" /args "%1"` 里取出可执行文件路径。 */
function exeFromCommand(command) {
  const text = String(command || '').trim()
  if (!text) return ''
  const quoted = text.match(/^"([^"]+\.exe)"/i)
  if (quoted) return quoted[1]
  const bare = text.match(/^([^\s"]+\.exe)/i)
  return bare ? bare[1] : ''
}

async function checkOffice(ctx) {
  const check = emptyCheck('office', 'Office 文档')
  if (process.platform !== 'win32') {
    check.status = 'skip'
    check.summary = '非 Windows 平台，文档交给系统默认应用'
    return check
  }

  const found = []
  for (const app of OFFICE_APPS) {
    const key = `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${app.exe}`
    const text = await regQuery(key, '')
    const exePath = regValue(text, '') || regValue(text, '(Default)')
    if (exePath && existsSync(exePath)) found.push({ ...app, path: exePath })
  }
  check.details.push(found.length ? `已安装：${found.map((a) => a.label).join('、')}` : 'App Paths 里没有 Word / Excel / PowerPoint / WPS')

  // WPS 这类安装器常常不写 App Paths，只在 .docx 的文件关联里登记，
  // 所以真正的判据是"双击 .docx 能不能起来"，看默认 ProgId 的 open 命令。
  const docxProgId = regValue(await regQuery('HKCR\\.docx', ''), '')
  let handler = null
  if (docxProgId) {
    const command = regValue(await regQuery(`HKCR\\${docxProgId}\\shell\\open\\command`, ''), '')
    const exe = exeFromCommand(command)
    handler = { progId: docxProgId, command, exe, exists: Boolean(exe && existsSync(exe)) }
    check.details.push(`.docx 默认打开方式：${docxProgId}${exe ? `（${path.basename(exe)}${handler.exists ? '' : ' · 文件不存在'}）` : ''}`)
  } else {
    check.details.push('.docx 没有默认打开方式')
  }

  if (handler?.exists) {
    check.status = 'ok'
    const apps = found.length ? ` · 已装 ${found.map((a) => a.label).join('、')}` : ''
    check.summary = `双击 .docx 能打开（${path.basename(handler.exe)}${apps}）`
    return check
  }
  if (found.some((a) => ['word', 'wps'].includes(a.id))) {
    check.status = 'warn'
    check.summary = '装了办公软件，但 .docx 没有可用关联'
    check.fix = '在 Windows 设置 → 应用 → 默认应用里把 .docx 关联到 Word 或 WPS，否则"用本机应用打开"会失败'
    return check
  }
  check.status = 'warn'
  check.summary = '本机没有能打开 Office 文档的应用'
  check.fix = '安装 Microsoft Office 或 WPS；否则只能在服务端配置 OnlyOffice 后在线预览，无法用本机应用打开'
  return check
}

/* -------------------------------------------------------------------------- */
/* 6. 代理                                                                     */
/* -------------------------------------------------------------------------- */

const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

async function checkProxy(ctx) {
  const check = emptyCheck('proxy', '网络代理')
  const envProxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
    .map((name) => [name, String(process.env[name] || '').trim()])
    .filter(([, value]) => Boolean(value))

  let proxyEnable = false
  let proxyServer = ''
  let proxyOverride = ''

  if (process.platform === 'win32') {
    const text = await regQuery(INTERNET_SETTINGS, '')
    proxyEnable = /0x0*1\b/i.test(regValue(text, 'ProxyEnable') || '')
    proxyServer = regValue(text, 'ProxyServer') || ''
    proxyOverride = regValue(text, 'ProxyOverride') || ''
  }
  if (proxyEnable) check.details.push(`系统代理：已开启（${proxyServer || '未填地址'}）`)
  else check.details.push('系统代理：未开启')
  if (process.platform === 'win32') check.details.push(`绕过名单：${proxyOverride || '（空）'}`)
  if (envProxy.length) check.details.push(`环境变量：${envProxy.map(([name, value]) => `${name}=${value}`).join('；')}`)
  else check.details.push('环境变量：无')

  let host = ''
  try {
    host = new URL(String(ctx.chatUrl || '')).hostname
  } catch {
    host = ''
  }
  const bypassTokens = proxyOverride.split(';').map((item) => item.trim().toLowerCase()).filter(Boolean)
  const covered = (name) => {
    if (!name) return false
    const lower = name.toLowerCase()
    return bypassTokens.some((token) => token === lower || token === `<${lower}>` || (token.startsWith('*.') && lower.endsWith(token.slice(1))))
  }
  const localCovered = ['127.0.0.1', 'localhost', host].every(covered) || covered(host) || covered('127.0.0.1')

  if (!proxyEnable && !envProxy.length) {
    check.status = 'ok'
    check.summary = '没有开启代理，流量直连'
    return check
  }
  if (proxyEnable && !localCovered) {
    check.status = 'warn'
    check.summary = '系统代理开着，服务地址不在绕过名单里'
    check.details.push(`受影响地址：${host || '未知'}`)
    check.fix = `在代理软件的绕过名单里加上 127.0.0.1;localhost;${host || '服务地址'}，否则本地服务会被代理绕一圈甚至连不上`
    return check
  }
  if (envProxy.length && !proxyEnable) {
    check.status = 'warn'
    check.summary = '只有环境变量里有代理'
    check.fix = '如果服务在内网，请确认 NO_PROXY 包含服务地址；终端里启动的命令会继承这些变量'
    return check
  }
  check.status = 'ok'
  check.summary = '代理已开启，但服务地址在绕过名单里'
  return check
}

/* -------------------------------------------------------------------------- */
/* 内存采样                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 内存采样：按固定间隔读一次进程指标，最多 30 秒。
 * 结论只看趋势（首尾差），不做泄漏判定 —— 一次采样的斜率不足以定泄漏。
 */
async function sampleMemory(ctx, windowMs) {
  const span = Math.min(Math.max(Number(windowMs) || DEFAULT_SAMPLE_MS, 1000), MAX_SAMPLE_MS)
  const samples = []
  const started = Date.now()
  const read = () => {
    try {
      return ctx.metrics?.() || null
    } catch {
      return null
    }
  }
  for (;;) {
    const metrics = read()
    if (metrics) samples.push({ at: Date.now() - started, ...metrics })
    if (Date.now() - started >= span) break
    await new Promise((resolve) => setTimeout(resolve, SAMPLE_INTERVAL_MS))
  }
  const first = samples[0]
  const last = samples[samples.length - 1]
  const totals = samples.map((s) => Number(s.totalWorkingSetMb) || 0)
  return {
    windowMs: span,
    sampleCount: samples.length,
    intervalMs: SAMPLE_INTERVAL_MS,
    firstTotalMb: first ? Number(first.totalWorkingSetMb) || 0 : 0,
    lastTotalMb: last ? Number(last.totalWorkingSetMb) || 0 : 0,
    minTotalMb: totals.length ? Math.min(...totals) : 0,
    maxTotalMb: totals.length ? Math.max(...totals) : 0,
    growthMb: first && last ? (Number(last.totalWorkingSetMb) || 0) - (Number(first.totalWorkingSetMb) || 0) : 0,
    processes: last?.processes || 0,
    samples: samples.map((s) => ({ at: s.at, totalWorkingSetMb: s.totalWorkingSetMb, mainRssMb: s.mainRssMb })),
  }
}

/* -------------------------------------------------------------------------- */
/* 汇总                                                                        */
/* -------------------------------------------------------------------------- */

function overallOf(checks) {
  const has = (status) => checks.some((item) => item.status === status)
  if (has('fail')) return 'fail'
  if (has('warn')) return 'warn'
  if (has('ok')) return 'ok'
  return 'skip'
}

function summaryOf(checks) {
  const counts = { ok: 0, warn: 0, fail: 0, skip: 0 }
  for (const item of checks) counts[item.status] = (counts[item.status] || 0) + 1
  const parts = []
  if (counts.ok) parts.push(`${counts.ok} 项通过`)
  if (counts.warn) parts.push(`${counts.warn} 项注意`)
  if (counts.fail) parts.push(`${counts.fail} 项失败`)
  if (counts.skip) parts.push(`${counts.skip} 项跳过`)
  return { counts, text: `共 ${checks.length} 项：${parts.join('、') || '没有结论'}` }
}

/** 复制到剪贴板 / 写进诊断包的人读版本。 */
export function formatDoctorReport(report) {
  if (!report) return ''
  const lines = [
    `EAB 桌面体检 ${new Date(report.generatedAt).toLocaleString('zh-CN')}`,
    `客户端 ${report.app?.version || '未知'}（${report.app?.packaged ? '安装版' : '开发版'}） · ${report.app?.platform || ''}/${report.app?.arch || ''}`,
    `结论：${DOCTOR_STATUS_LABEL[report.overall] || report.overall} —— ${report.summary}`,
    '',
  ]
  for (const item of report.checks || []) {
    lines.push(`[${DOCTOR_STATUS_LABEL[item.status] || item.status}] ${item.title}：${item.summary}`)
    for (const detail of item.details || []) lines.push(`    ${detail}`)
    if (item.fix) lines.push(`    修复建议：${item.fix}`)
  }
  if (report.memory) {
    lines.push('')
    lines.push(`内存采样 ${Math.round(report.memory.windowMs / 1000)}s：${report.memory.firstTotalMb}MB → ${report.memory.lastTotalMb}MB（峰值 ${report.memory.maxTotalMb}MB，${report.memory.processes} 个进程）`)
  }
  return lines.join('\n')
}

/**
 * 跑一遍六项检查 + 内存采样。
 * @param {object} ctx 主进程注入的上下文（见 main.mjs 的 doctorContext）
 * @param {{ sampleMs?: number, checks?: string[] }} options
 */
export async function runDoctor(ctx = {}, options = {}) {
  const started = Date.now()
  const wanted = new Set(Array.isArray(options.checks) && options.checks.length ? options.checks : DOCTOR_CHECK_IDS)
  const sampleMs = Math.min(Math.max(Number(options.sampleMs) || DEFAULT_SAMPLE_MS, 1000), MAX_SAMPLE_MS)

  const runners = {
    server: checkServer,
    bridge: checkBridge,
    browser: checkBrowser,
    terminal: checkTerminal,
    office: checkOffice,
    proxy: checkProxy,
  }

  const tasks = DOCTOR_CHECK_IDS.filter((id) => wanted.has(id)).map(async (id) => {
    const title = { server: '服务连接', bridge: '桌面桥', browser: '浏览器', terminal: '本机终端', office: 'Office 文档', proxy: '网络代理' }[id]
    try {
      return await runners[id](ctx)
    } catch (error) {
      return {
        id,
        title,
        status: 'fail',
        summary: '检查过程出错',
        details: [String(error?.stack || error?.message || error).slice(0, 400)],
        fix: '导出诊断包反馈给开发；其他项仍然可以参考',
      }
    }
  })

  const [results, memory] = await Promise.all([
    Promise.all(tasks),
    sampleMemory(ctx, sampleMs),
  ])

  const checks = results
  const overall = overallOf(checks)
  const summary = summaryOf(checks)
  const report = {
    ok: true,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    app: {
      version: String(ctx.appVersion || ''),
      packaged: Boolean(ctx.packaged),
      platform: process.platform,
      arch: process.arch,
      electron: String(process.versions.electron || ''),
      node: String(process.versions.node || ''),
    },
    server: { url: String(ctx.chatUrl || '') },
    overall,
    summary: summary.text,
    counts: summary.counts,
    checks,
    memory,
    // 结构化事件：主进程按 level 落日志，导出诊断包时一起带走。
    events: checks
      .filter((item) => item.status !== 'ok')
      .map((item) => ({
        at: new Date().toISOString(),
        level: item.status === 'fail' ? 'error' : item.status === 'warn' ? 'warn' : 'info',
        check: item.id,
        message: `${item.title}：${item.summary}${item.fix ? `｜建议：${item.fix}` : ''}`,
      })),
  }
  return report
}
