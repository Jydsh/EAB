/**
 * D367 早动作认「本机已装应用」：把开始菜单里的快捷方式当成可开目标。
 *
 * 为什么：D363 的快路只认 10 个硬编码应用（chrome/notepad/微信/钉钉…），用户装了别的
 * 东西（比如 WPS、剪映、飞书、Everything）说「打开 XXX」时半句早动作不会动。开始菜单的
 * .lnk 名字本身就是用户眼里的应用名，扫一遍就能把快路扩到全机。
 *
 * 三条边界：
 * 1) 只收 `.lnk`，只扫开始菜单两处（用户 + 公共），不遍历 Program Files——那会慢到几百毫秒；
 * 2) 卸载/更新/修复/帮助/自述这类名字一律不进表：它们被「打开 XXX」误命中会直接把东西卸了；
 * 3) 扫描结果缓存 10 分钟，语音开录时后台扫一次，半句判断只读内存里的表。
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import path from 'node:path'

const CACHE_TTL_MS = 10 * 60_000
/** Store/UWP 那一层要起 PowerShell，缓存久一点（30 分钟），开录只跑第一次。 */
const STORE_CACHE_TTL_MS = 30 * 60_000

/** 名字里带这些词的一律不算「可打开的应用」：命中它们只会把机器搞坏。 */
const SKIP_LABEL = /(?:卸载|更新|升级|修复|帮助|说明|自述|许可|协议|教程|read\s*me|uninstall|updat|repair|help|licen|readme|remove|setup|installer|crash|diagnos|反馈|report)/i

/** 太泛的名字不作目标：用户说「打开设置」不等于要开某个叫「设置」的快捷方式。 */
const GENERIC_LABEL = new Set([
  '设置', '帮助', '文档', '文档说明', '工具', '程序', '应用', 'start', 'settings',
])

/**
 * D370 系统管理类工具：早动作**不直接开**，整句走模型（模型那条链路有确认弹窗）。
 *
 * 原因：这些工具本身「开了不痛不痒」，但用户常常紧接着就让人在里面做危险动作
 * （结束进程、改注册表、删磁盘、改安全策略）。半句识别本来就可能听错，在没听完整句、
 * 也没有弹窗点头的情况下把注册表编辑器拉起来，代价和收益不成比例。
 * 名字用精确 label 匹配（不做子串），避免把「服务」这类泛词带进来。
 */
const SENSITIVE_LABELS = new Set([
  // 英文开始菜单
  'task manager', 'registry editor', 'services', 'computer management', 'event viewer',
  'performance monitor', 'resource monitor', 'task scheduler', 'system configuration',
  'system information', 'disk cleanup', 'dfrgui', 'recoverydrive', 'iscsi initiator',
  'odbc data sources (32-bit)', 'odbc data sources (64-bit)', 'print management',
  'security configuration management', 'windows defender firewall with advanced security',
  'component services', 'run', 'administrative tools',
  // 中文（Store 外壳项 / 中文系统）
  '任务管理器', '注册表编辑器', '服务', '计算机管理', '事件查看器', '性能监视器', '资源监视器',
  '任务计划程序', '系统配置', '系统信息', '磁盘清理', '碎片整理', '恢复驱动器',
  '打印管理', '本地安全策略', '安全配置管理', '组件服务', '运行', 'windows 管理工具',
  'windows defender 防火墙高级安全', 'isci 发起程序',
])

/** 命令名 / .msc 名：别名兜底、模型直接给 target 时也要认出来。 */
const SENSITIVE_TARGETS = new Set([
  'taskmgr', 'regedit', 'services.msc', 'compmgmt.msc', 'eventvwr', 'perfmon', 'resmon',
  'taskschd.msc', 'msconfig', 'msinfo32', 'cleanmgr', 'dfrgui', 'comexp.msc', 'gpedit.msc',
  'secpol.msc', 'wf.msc', 'printmanagement.msc',
])

/** 这条动作要开的是不是系统管理类工具（label 精确匹配，或 target 是命令行/.msc）。 */
export function isSensitiveAppTarget(input) {
  if (!input) return false
  const label = String(input.label || '').trim().toLowerCase()
  if (label && SENSITIVE_LABELS.has(label)) return true
  const target = String(input.target || input.path || '').trim().toLowerCase()
  if (!target) return false
  if (SENSITIVE_TARGETS.has(target)) return true
  const base = target.replace(/\\/g, '/').split('/').pop() || ''
  const stem = base.replace(/\.lnk$/i, '').replace(/\.msc$/i, '')
  if (SENSITIVE_TARGETS.has(stem)) return true
  if (base.endsWith('.msc')) return true
  return false
}

export function normalizeAppLabel(name) {
  return String(name || '')
    .replace(/\.lnk$/i, '')
    .replace(/^\s*(?:快捷方式|shortcut)\s*[-–—]?\s*/i, '')
    .replace(/\s*[-–—]\s*(?:快捷方式|shortcut)$/i, '')
    .trim()
}

export function shouldSkipAppLabel(label) {
  const value = String(label || '').trim()
  if (!value) return true
  if (value.length < 2) return true
  if (GENERIC_LABEL.has(value.toLowerCase())) return true
  return SKIP_LABEL.test(value)
}

function collectLinks(dir, limit) {
  const out = []
  if (!dir || !existsSync(dir)) return out
  let entries = []
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (out.length >= limit) break
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectLinks(full, limit - out.length))
      continue
    }
    if (!/\.lnk$/i.test(entry.name)) continue
    out.push(full)
  }
  return out
}

/**
 * 扫开始菜单，返回 [{ label, path, key }]。同名的只留先扫到的（用户目录优先）。
 */
export function scanInstalledApps(options = {}) {
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 400
  const userDir = options.userDir
    || (process.env.APPDATA ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '')
  const commonDir = options.commonDir
    || (process.env.ProgramData ? path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '')
  const seen = new Set()
  const apps = []
  for (const link of [...collectLinks(userDir, limit), ...collectLinks(commonDir, limit)]) {
    const label = normalizeAppLabel(path.basename(link))
    if (shouldSkipAppLabel(label)) continue
    const key = label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    apps.push({ label, key, path: link })
    if (apps.length >= limit) break
  }
  return apps
}

/**
 * Store/UWP 应用：开始菜单里那些没有 `.lnk` 的条目（照片、计算器、Store、豆包…），
 * 只能从 `Get-StartApps` 拿到。AppID 分四种形态，只有能当目标用的那几种才收：
 *   - AUMID（`包名!入口`，如 `Microsoft.Windows.Photos_8wekyb3d8bbwe!App`）→ `shell:AppsFolder\…`
 *   - `Microsoft.AutoGenerated.{GUID}`（系统外壳项）→ 同上
 *   - 裸别名（`Chrome`）→ `.lnk` 表里已有同名条目，收进来只会重复
 *   - 绝对路径 / http(s) 链接 → 不是「应用」，跳过（路径的 .lnk 已在上面那层）
 */
export function normalizeStoreAppId(appId) {
  const value = String(appId || '').trim()
  if (!value) return ''
  if (/^https?:/i.test(value)) return ''
  if (/^[\\/]/.test(value) || /^[a-zA-Z]:\\/.test(value)) return ''
  if (value.includes('!')) return `shell:AppsFolder\\${value}`
  if (/^Microsoft\./i.test(value)) return `shell:AppsFolder\\${value}`
  if (/^[A-Za-z0-9._-]+$/.test(value)) return '' // 裸别名：别重复
  return ''
}

/** 把 `Get-StartApps` 的原始行整理成 [{ label, key, path }]，同名只留第一条。 */
export function mapStoreAppRows(rows, options = {}) {
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 300
  const seen = new Set()
  const apps = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const label = normalizeAppLabel(row?.Name ?? row?.name)
    if (shouldSkipAppLabel(label)) continue
    const target = normalizeStoreAppId(row?.AppID ?? row?.appId)
    if (!target) continue
    const key = label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    apps.push({ label, key, path: target, source: 'store' })
    if (apps.length >= limit) break
  }
  return apps
}

/** `.lnk` 表在前、Store 表在后，同名保留先出现的（`.lnk` 的窗口行为更可预期）。 */
export function mergeAppTables(linkApps, storeApps) {
  const seen = new Set()
  const merged = []
  for (const app of [...(linkApps || []), ...(storeApps || [])]) {
    const key = String(app?.key || '').toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    merged.push(app)
  }
  return merged
}

function powershellCandidates() {
  const list = []
  if (process.platform !== 'win32') return list
  if (process.env.SystemRoot) {
    list.push(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  }
  list.push('pwsh.exe', 'powershell.exe')
  return list
}

/**
 * 起一次 PowerShell 拿开始菜单条目。中文名字会撞编码，所以让 PS 自己把 JSON 转成
 * base64 再吐出来，Node 只做 base64 解码——避开管道编码的坑。
 */
export function scanStoreApps(options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 12_000
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$rows = Get-StartApps | Select-Object Name, AppID',
    '$json = ConvertTo-Json -InputObject @($rows) -Compress -Depth 3',
    '$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))',
    '[Console]::Out.Write($b64)',
  ].join('; ')
  return new Promise((resolve) => {
    let settled = false
    const finish = (rows) => {
      if (settled) return
      settled = true
      resolve(mapStoreAppRows(rows, options))
    }
    const tryIndex = (index) => {
      if (index >= powershellCandidates().length) return finish([])
      const exe = powershellCandidates()[index]
      execFile(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout) => {
        if (error && !String(stdout || '').trim()) { tryIndex(index + 1); return }
        try {
          const raw = Buffer.from(String(stdout || '').trim(), 'base64').toString('utf8')
          const parsed = JSON.parse(raw)
          finish(Array.isArray(parsed) ? parsed : [parsed])
        } catch {
          tryIndex(index + 1)
        }
      })
    }
    tryIndex(0)
  })
}

/**
 * 带缓存的入口：第一次扫完记 10 分钟，语音开录时调用它不会每次重扫。
 * D368：`.lnk` 之外再补一层 Store/UWP 应用（`shell:AppsFolder`），那一层要起一次
 * PowerShell（本机实测 773ms/103 条），所以只能异步、缓存 30 分钟、开录时后台跑。
 */
export function createInstalledAppIndex(options = {}) {
  let cached = null
  let cachedAt = 0
  const ttl = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : CACHE_TTL_MS
  let storeCache = null
  let storeAt = 0
  const storeTtl = Number(options.storeTtlMs) > 0 ? Number(options.storeTtlMs) : STORE_CACHE_TTL_MS

  const load = (force = false) => {
    const now = Date.now()
    if (!force && cached && now - cachedAt < ttl) return cached
    const startedAt = Date.now()
    let apps = []
    try { apps = scanInstalledApps(options) } catch { apps = [] }
    cached = apps
    cachedAt = now
    return apps.map((app) => ({ ...app, scanMs: Date.now() - startedAt, scannedAt: cachedAt }))
  }

  const loadStore = async (force = false) => {
    const now = Date.now()
    if (!force && storeCache && now - storeAt < storeTtl) return storeCache
    let apps = []
    try { apps = await scanStoreApps(options) } catch { apps = [] }
    storeCache = apps
    storeAt = Date.now()
    return apps
  }

  return {
    list: () => load(false).map(({ label, key, path: link }) => ({ label, key, path: link })),
    listWithStats: () => load(false),
    refresh: () => load(true),
    /** `.lnk` 表 + Store 表（后者首次要起 PowerShell，返回 Promise）。 */
    listAsync: async (force = false) => {
      const links = load(force).map(({ label, key, path: link }) => ({ label, key, path: link }))
      const store = await loadStore(force)
      return mergeAppTables(links, store)
    },
    storeList: () => loadStore(false),
    stats: () => ({
      count: cached ? cached.length : 0,
      cachedAt,
      ageMs: cachedAt ? Date.now() - cachedAt : null,
      storeCount: storeCache ? storeCache.length : 0,
      storeAgeMs: storeAt ? Date.now() - storeAt : null,
    }),
  }
}

/**
 * D369 别名层：用户嘴里说中文俗称，开始菜单/Store 里存的却是英文名
 * （`Notepad.lnk`、`Paint.lnk`、`Task Manager.lnk`、`File Explorer.lnk`、`Snipping Tool.lnk`…），
 * 或者一个应用有好几种叫法（照片 / 照片查看器 / 看图）。这里把「俗称 → 规范名」对齐：
 *   - `targets` 按优先级排列，命中已装应用表就用真实的 .lnk 路径 / `shell:AppsFolder`；
 *   - 表里没有（换了机器、没装、只有 exe）就用 `fallback`（命令名或 URI 方案）兜底，不依赖扫描；
 *   - 只收「叫出来不会误开别的东西」的俗称，两字且太泛的（服务、运行、程序）一律不收。
 */
export const APP_ALIASES = [
  { names: ['记事本', '笔记本', '文本编辑器', 'notepad'], targets: ['notepad', '记事本'], fallback: 'notepad' },
  { names: ['写字板', 'wordpad'], targets: ['wordpad', '写字板'], fallback: 'write' },
  { names: ['画图', '画板', '绘图', 'paint'], targets: ['mspaint', 'paint', '画图'], fallback: 'mspaint' },
  { names: ['截图', '截图工具', '截屏', '屏幕截图'], targets: ['snipping tool', '截图和草图', 'screen sketch', '截图'], fallback: 'ms-screenclip:' },
  { names: ['放大镜', 'magmify', 'magnify'], targets: ['magnify', '放大镜'], fallback: 'magnify' },
  { names: ['讲述人', '屏幕朗读'], targets: ['narrator', '讲述人'], fallback: 'narrator' },
  { names: ['屏幕键盘', '软键盘'], targets: ['on-screen keyboard', '屏幕键盘'], fallback: 'osk' },
  { names: ['字符映射表'], targets: ['character map', '字符映射表'], fallback: 'charmap' },
  { names: ['任务管理器'], targets: ['task manager', '任务管理器'], fallback: 'taskmgr' },
  { names: ['资源监视器'], targets: ['resource monitor', '资源监视器'], fallback: 'resmon' },
  { names: ['性能监视器'], targets: ['performance monitor', '性能监视器'], fallback: 'perfmon' },
  { names: ['事件查看器', '事件日志'], targets: ['event viewer', '事件查看器'], fallback: 'eventvwr' },
  { names: ['计算机管理'], targets: ['computer management', '计算机管理'], fallback: 'compmgmt.msc' },
  { names: ['任务计划程序', '计划任务'], targets: ['task scheduler', '任务计划程序'], fallback: 'taskschd.msc' },
  { names: ['磁盘清理'], targets: ['disk cleanup', '磁盘清理'], fallback: 'cleanmgr' },
  { names: ['磁盘碎片整理', '碎片整理', 'dfrgui'], targets: ['dfrgui', '碎片整理'], fallback: 'dfrgui' },
  { names: ['注册表编辑器', '注册表'], targets: ['registry editor', '注册表编辑器'], fallback: 'regedit' },
  { names: ['系统配置'], targets: ['system configuration', '系统配置'], fallback: 'msconfig' },
  { names: ['系统信息'], targets: ['system information', '系统信息'], fallback: 'msinfo32' },
  { names: ['服务管理器'], targets: ['services', '服务管理器'], fallback: 'services.msc' },
  { names: ['组件服务'], targets: ['component services', '组件服务'], fallback: 'comexp.msc' },
  { names: ['命令提示符', '命令行', '命令窗口'], targets: ['command prompt', '命令提示符'], fallback: 'cmd' },
  { names: ['powershell', 'powershell终端'], targets: ['powershell', 'windows powershell'], fallback: 'powershell' },
  { names: ['文件资源管理器', '资源管理器', '文件管理器', '我的电脑', '此电脑'], targets: ['file explorer', 'explorer', '此电脑', 'computer', '资源管理器'], fallback: 'explorer' },
  { names: ['控制面板'], targets: ['control panel', '控制面板'], fallback: 'control' },
  { names: ['应用商店', '微软商店', '商店', 'microsoft store'], targets: ['microsoft store', '应用商店'], fallback: 'ms-windows-store:' },
  { names: ['远程桌面', '远程桌面连接'], targets: ['remote desktop', '远程桌面连接'], fallback: 'mstsc' },
  { names: ['媒体播放器', '播放器', 'media player'], targets: ['windows media player', 'media player', '媒体播放器'], fallback: 'wmplayer' },
  { names: ['照片查看器', '看图', '相片'], targets: ['照片', 'photos', '相册'], fallback: 'ms-photos:' },
  { names: ['视频编辑器'], targets: ['video editor', '视频编辑器'], fallback: 'ms-photos:' },
  { names: ['邮件', '邮箱'], targets: ['邮件', 'mail'], fallback: 'outlookmail:' },
  { names: ['日历'], targets: ['日历', 'calendar'], fallback: 'outlookcal:' },
  { names: ['相机', '摄像头'], targets: ['相机', 'camera'], fallback: 'microsoft.windows.camera:' },
  { names: ['录音机', '录音'], targets: ['录音机', 'sound recorder'], fallback: 'ms-soundrecorder:' },
  { names: ['时钟', '闹钟', '计时器'], targets: ['时钟', 'alarms'], fallback: 'ms-clock:' },
  { names: ['天气'], targets: ['天气', 'weather'], fallback: 'bingweather:' },
  { names: ['地图'], targets: ['地图', 'maps'], fallback: 'bingmaps:' },
  { names: ['便笺', '便签', '便条'], targets: ['便笺', 'sticky notes'], fallback: 'ms-stickynote:' },
  { names: ['3d查看器'], targets: ['3d 查看器', '3d viewer'], fallback: 'ms-3dviewer:' },
  { names: ['谷歌浏览器', '谷歌', 'chrome'], targets: ['google chrome', 'chrome'], fallback: 'chrome' },
  { names: ['浏览器'], targets: ['google chrome', 'chrome', 'microsoft edge', 'edge', 'firefox'], fallback: 'chrome' },
  { names: ['终端', '终端窗口'], targets: ['windows terminal', 'terminal', 'command prompt'], fallback: 'cmd' },
  { names: ['计算器', 'calculator'], targets: ['计算器', 'calculator', 'calc'], fallback: 'calc' },
  { names: ['微信', 'wechat'], targets: ['微信', 'wechat'], fallback: 'wechat' },
  { names: ['钉钉', 'dingtalk'], targets: ['钉钉', 'dingtalk'], fallback: 'dingtalk' },
  { names: ['飞书', 'lark', 'feishu'], targets: ['飞书', 'lark', 'feishu'], fallback: 'feishu' },
  { names: ['edge浏览器', 'edge'], targets: ['microsoft edge', 'edge'], fallback: 'msedge' },
  { names: ['wps', 'wps office', 'wps办公'], targets: ['wps office', 'wps'], fallback: 'wps' },
  { names: ['豆包'], targets: ['豆包'], fallback: '' },
  { names: ['nodejs', 'node.js'], targets: ['node.js'], fallback: '' },
  { names: ['git bash', 'git命令行'], targets: ['git bash'], fallback: '' },
  { names: ['copilot'], targets: ['copilot'], fallback: '' },
  { names: ['向日葵'], targets: ['向日葵远程控制'], fallback: '' },
  { names: ['语音识别'], targets: ['windows 语音识别', 'speech recognition'], fallback: '' },
  { names: ['管理工具'], targets: ['windows 管理工具', 'administrative tools'], fallback: '' },
]

/**
 * 把一个别名的 `targets` 落到已装应用表：优先级 = targets 数组顺序 → 快捷方式优先 → 名字更短。
 * 应用名包含规范名也算（`visual studio code` 命中 `code`、`windows media player` 命中 `media player`）。
 */
export function resolveAliasTarget(entry, apps) {
  const targets = (entry?.targets || []).map((t) => String(t || '').toLowerCase()).filter(Boolean)
  if (!targets.length) return null
  let best = null
  for (const app of Array.isArray(apps) ? apps : []) {
    const key = String(app?.key || app?.label || '').toLowerCase()
    if (!key) continue
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]
      if (key !== target && !key.includes(target)) continue
      const score = [i, app.source === 'store' ? 1 : 0, key.length]
      if (!best || score[0] < best.score[0]
        || (score[0] === best.score[0] && score[1] < best.score[1])
        || (score[0] === best.score[0] && score[1] === best.score[1] && score[2] < best.score[2])) {
        best = { app, score }
      }
    }
  }
  if (!best) return null
  return { label: String(best.app.label || ''), path: String(best.app.path || ''), source: best.app.source === 'store' ? 'store' : 'alias' }
}

/**
 * 在整句里找别名，只保留「要打开它」的位置。多个别名命中时先比**谁离动词更近**
 * （「打开记事本，然后再打开任务管理器」该先开记事本），同样位置再比名字长短
 * （「照片查看器」不会被同一句里的「照片」抢走）。
 */
export function matchAliasApp(text, apps, verb) {
  const value = String(text || '')
  if (!value.trim()) return null
  const span = verb instanceof RegExp ? verbSpan(value, verb) : (verb && typeof verb === 'object' ? verb : null)
  const lowered = value.toLowerCase()
  let best = null
  for (const entry of APP_ALIASES) {
    for (const name of entry.names) {
      const key = String(name || '').toLowerCase()
      if (key.length < 2) continue
      const at = lowered.indexOf(key)
      if (at < 0) continue
      if (!allowMatchAt(lowered, at, at + key.length, span)) continue
      if (!best || at < best.at || (at === best.at && key.length > best.key.length)) best = { entry, key, at }
    }
  }
  if (!best) return null
  const fallbackTarget = String(best.entry.fallback || '').trim()
  const resolved = resolveAliasTarget(best.entry, apps)
  if (resolved && resolved.path) {
    // 带着兜底一起返回：有些 `.lnk`（比如资源管理器的 File Explorer.lnk）Start-Process 会报
    // 「系统找不到所需的全部信息」，调用方失败后可以拿兜底命令再开一次。
    return {
      label: resolved.label,
      target: resolved.path,
      key: best.key,
      source: resolved.source,
      via: 'alias-table',
      fallback: fallbackTarget && fallbackTarget !== resolved.path ? fallbackTarget : '',
    }
  }
  if (fallbackTarget) {
    return { label: String(best.entry.names[0] || ''), target: fallbackTarget, key: best.key, source: 'alias', via: 'alias-fallback', fallback: '' }
  }
  return null
}

/** 动词在句子里的位置（去掉 g 标志取第一处），用于判断应用名是不是「要打开的目标」。 */
export function verbSpan(text, verb) {
  if (!verb) return null
  const source = String(text || '')
  if (!source.trim()) return null
  const re = verb.global ? new RegExp(verb.source, verb.flags.replace(/g/g, '')) : verb
  const match = re.exec(source)
  if (!match) return null
  return { start: match.index, end: match.index + match[0].length }
}

/** 允许出现在动词前的那层薄壳：「把/帮我/请…」；出现「上/里/那个文件」这类就不算目标。 */
const PRE_VERB_FILLER = /^[把帮请给你我他她它们吧啊了吗么呢麻烦先再就替跟对和与一下的\s]*$/

/**
 * 应用名只有在动词之后，或紧贴动词之前（中间只隔「把/帮我」这层壳）才算「要打开它」。
 * 「微信上那个文件你打开看看」这类描述句因此不会误开微信。
 */
export function allowMatchAt(value, start, end, span) {
  if (!span) return true
  // D371「看」类收尾（打开看看 / 打开看一眼）说明要的是「看一眼现成的东西」，
  // 不是去开一个新的：这种句子只认动词后面的目标，「这个截图你打开看看」不再去开截图工具。
  if (span.afterVerbOnly && start < span.end) return false
  if (start >= span.end) return true
  if (end > span.start) return true
  const gap = String(value || '').slice(end, span.start)
  if (!gap.length) return true
  if (gap.length > 4) return false
  return PRE_VERB_FILLER.test(gap)
}

/**
 * 在整句里找已装应用名，只保留「要打开」的位置；多个命中时先比谁离动词更近
 * （「打开记事本，然后再打开任务管理器」先开记事本），位置相同再比名字长短
 * （避免「微信读书」被「微信」抢走）。
 */
export function matchInstalledApp(text, apps, verb) {
  const value = String(text || '')
  if (!value.trim() || !Array.isArray(apps) || apps.length === 0) return null
  const span = verb instanceof RegExp ? verbSpan(value, verb) : (verb && typeof verb === 'object' ? verb : null)
  const lower = value.toLowerCase()
  let best = null
  for (const app of apps) {
    const key = String(app?.key || '').toLowerCase()
    if (key.length < 2) continue
    const at = lower.indexOf(key)
    if (at < 0) continue
    if (!allowMatchAt(lower, at, at + key.length, span)) continue
    if (!best || at < best.at || (at === best.at && key.length > best.key.length)) {
      best = { app, key, at, label: String(app.label || '') }
    }
  }
  return best ? { label: best.label, target: String(best.app.path || ''), key: best.key } : null
}
