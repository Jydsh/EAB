import { app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu, clipboard, dialog, Tray, nativeImage, Notification, globalShortcut, screen, powerSaveBlocker, crashReporter, protocol, desktopCapturer, safeStorage } from 'electron'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { finished } from 'node:stream/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import dns from 'node:dns'
import http from 'node:http'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DesktopLocalProjects, listEntries, readText, writeText, editText, searchMachineByName } from './local-files.mjs'
import { FileBridgeError, copyFileVerified, downloadToArtifact, resolveSourceFile } from './file-bridge.mjs'
import { createLeaseGuard, scopeForChannel } from './lease-guard.mjs'
import { gitCommit, gitDiff, gitDiscard, gitStage, gitStatus } from './project-git.mjs'
import {
  computerActionFingerprint,
  createComputerActionTrace,
  dedupeWindowFor,
  isReadonlyComputerAction,
  isTransientComputerError,
} from './computer-idempotency.mjs'
import { runDoctor, formatDoctorReport } from './doctor.mjs'
import { createVirtualDesktopManager, reapStaleVirtualDesktopHosts, DEFAULT_VIRTUAL_DESKTOP_NAME } from './virtual-desktop-manager.mjs'
import { createComputerHostManager, reapStaleComputerHosts, HOST_UNAVAILABLE, adaptiveBootTimeoutMs } from './computer-host-manager.mjs'
import { createComputerMemory } from './computer-memory.mjs'
import { createEarlyActionGate, isSpeculateBlocked, cleanSpeculateText, mapSpeculateAction } from './voice-early-action.mjs'
import { createInstalledAppIndex, isSensitiveAppTarget, matchInstalledApp, matchAliasApp } from './installed-apps.mjs'
import { createLocalHiddenProvider, normalizeDesktopSessionKind } from './desktop-session-provider.mjs'
import { parseDesktopDeepLink } from './desktop-deep-link.mjs'
import {
  cleanApprovalExpiries,
  resolveComputerApprovalOverride,
  resolveOneShotGrant,
  cleanOneShotGrants,
} from './computer-approval.mjs'
import {
  ASR_MODEL_BYTES,
  ASR_MODEL_LABEL,
  asrModelDir,
  asrModelStatus,
  ensureAsrModel,
  importAsrModel,
  removeAsrModel,
} from './asr-model.mjs'
// D14：本地能力包沙箱（安装层 + 运行层）
import {
  CapabilityError,
  addTrustKey,
  capabilitiesRoot,
  cleanupCapabilityLeftovers,
  ensureDevKey,
  installCapability,
  listCapabilities,
  removeCapability,
  removeTrustKey,
  trustKeysOf,
} from './capability-sandbox.mjs'
import { capabilityRuntimeInfo, runCapability } from './capability-run.mjs'
// 内置本机工具（随安装包自带，装完即可用）：ffmpeg 这类
import { installBundledToolsPath, listLocalTools } from './local-tools.mjs'
import {
  RECORDER_VERSION,
  assertScript,
  buildSkillFiles,
  createFlow,
  eventToStep,
  flowStepSummary,
  locatorFindScript,
  normalizeFlow,
  recorderScript,
  skillIdFor,
  stepLabel,
  summarizeDryRun,
} from './recorder.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const virtualDesktops = createVirtualDesktopManager({ reapStaleHosts: reapStaleVirtualDesktopHosts })
// R2：空闲虚拟桌面定时回收。默认 30 分钟内没有任何请求即回收宿主，每 60 秒扫描一次，可用环境变量覆盖。
const VD_IDLE_LIMIT_MS = Number(process.env.EAB_VD_IDLE_MS) || 30 * 60_000
const VD_SWEEP_INTERVAL_MS = Number(process.env.EAB_VD_SWEEP_MS) || 60_000
let virtualDesktopSweepTimer = null
const DEFAULT_COMPANY = 'c1'
const PROBE = process.argv.includes('--probe')
const TERMINAL_PROBE = process.argv.includes('--terminal-probe')
// D1 自检：真窗口打崩渲染进程，验证自动恢复且终端不丢。
const RENDERER_PROBE = process.argv.includes('--renderer-recovery-probe')
// D10 自检：租约签发 / 收窄越权 / 过期拒绝。
const LEASE_PROBE = process.argv.includes('--lease-probe')
// D9 自检：唤起耗时、上下文采集、提交落到输入框。
const LAUNCHER_PROBE = process.argv.includes('--launcher-probe')
const APP_ICON = path.join(here, 'assets', 'eab.ico')
// 桌面端默认走本机界面（app://eab + Bearer API）；旧远端 /chat 只作为降级入口。
// 需要排障或临时回退时用 --classic-ui 或 EAB_DESKTOP_UI=0。
const DESKTOP_UI_ENABLED = !process.argv.includes('--classic-ui')
  && process.env.EAB_DESKTOP_UI !== '0'
const DESKTOP_UI_ROOT_CANDIDATES = [
  path.join(here, 'desktop-ui'),
  path.join(here, '..', 'desktop-ui', 'dist'),
]
function desktopUiRoot() {
  return DESKTOP_UI_ROOT_CANDIDATES.find((candidate) => existsSync(path.join(candidate, 'index.html'))) || ''
}
// 桌面端自己的员工会话凭据：Windows 上用 DPAPI 加密后落盘，不写 localStorage。
const DESKTOP_CLIENT_TOKEN_FILE = path.join(app.getPath('userData'), 'desktop-client-session.bin')

// 开发态从源码启动时也复用安装版的用户目录与登录配置，避免出现两套账号/标签数据。
// 本机项目 HTML 预览使用独立的 eab-preview 协议：右侧标签页能加载项目内
// 相对 CSS/JS/图片，同时协议处理器只放行已绑定项目目录，不暴露任意 file://。
// 本机媒体（图片/视频/音频）不走自定义 scheme：Chromium 会以 URL 安全检查为由
// 拒掉 <video>，改由 startLocalMediaServer() 起一个只绑 127.0.0.1 的小服务。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'eab-preview',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    // 桌面端自带界面：页面源固定为 app://eab，服务端按这个 Origin 精确放行 CORS。
    // standard + secure 才能有正常 Origin、fetch、SSE 和 localStorage 语义。
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
])

app.setName('EAB')

const DESKTOP_LOG_DIR = path.join(app.getPath('userData'), 'logs')
const DESKTOP_LOG_FILE = path.join(DESKTOP_LOG_DIR, 'main.log')
// D4：Agent/用户产物落到桌面端数据目录下的 artifacts，按天分文件夹；
// 另存为与拖出只放行「已绑定项目根 + 这个目录」，别处文件一律不外送。
const ARTIFACT_DIR = path.join(app.getPath('userData'), 'artifacts')
const DESKTOP_CRASH_DIR = path.join(app.getPath('userData'), 'CrashDumps')
const DESKTOP_LOG_MAX_BYTES = 5 * 1024 * 1024

function rotateDesktopLog() {
  try {
    if (existsSync(DESKTOP_LOG_FILE) && statSync(DESKTOP_LOG_FILE).size >= DESKTOP_LOG_MAX_BYTES) {
      renameSync(DESKTOP_LOG_FILE, path.join(DESKTOP_LOG_DIR, 'main.1.log'))
    }
  } catch {
    // 日志轮转失败不能影响应用启动。
  }
}

function logValue(value) {
  if (value instanceof Error) return value.stack || value.message || String(value)
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function writeDesktopLog(level, values) {
  try {
    mkdirSync(DESKTOP_LOG_DIR, { recursive: true })
    rotateDesktopLog()
    const text = values.map(logValue).join(' ')
    appendFileSync(DESKTOP_LOG_FILE, `[${new Date().toISOString()}] [${level}] ${text}\n`, 'utf8')
  } catch {
    // 本地日志不可写时继续运行，不把诊断能力变成启动阻断。
  }
}

function initDesktopDiagnostics() {
  const originals = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  }
  console.log = (...values) => {
    originals.log(...values)
    writeDesktopLog('info', values)
  }
  console.warn = (...values) => {
    originals.warn(...values)
    writeDesktopLog('warn', values)
  }
  console.error = (...values) => {
    originals.error(...values)
    writeDesktopLog('error', values)
  }
  try {
    mkdirSync(DESKTOP_LOG_DIR, { recursive: true })
    mkdirSync(DESKTOP_CRASH_DIR, { recursive: true })
    app.setPath('crashDumps', DESKTOP_CRASH_DIR)
    crashReporter.start({
      productName: 'EAB',
      companyName: 'EAB',
      submitURL: 'http://127.0.0.1/',
      uploadToServer: false,
      compress: true,
      extra: {
        appVersion: app.getVersion(),
        packaged: String(app.isPackaged),
      },
    })
    console.log('[eab-desktop] diagnostics ready', {
      logFile: DESKTOP_LOG_FILE,
      crashDir: DESKTOP_CRASH_DIR,
    })
  } catch (error) {
    console.error('[eab-desktop] diagnostics init failed', error)
  }
}

initDesktopDiagnostics()

process.on('uncaughtException', (error) => {
  console.error('[eab-desktop] uncaught exception', error)
})
process.on('unhandledRejection', (reason) => {
  console.error('[eab-desktop] unhandled rejection', reason)
})
app.on('render-process-gone', (_event, _contents, details) => {
  console.error('[eab-desktop] render process gone', details)
})
app.on('child-process-gone', (_event, details) => {
  console.error('[eab-desktop] child process gone', details)
})

if (process.platform === 'win32') app.setAppUserModelId('com.eab.desktop')

// 桌面端按豆包式常驻模型运行：关闭主窗口只隐藏到托盘，第二次启动只唤回已有实例。
// 单实例锁必须在 app ready 之前拿；拿不到锁的进程直接退出。
const instanceLock = app.requestSingleInstanceLock()
if (!instanceLock) app.quit()
else {
  app.on('second-instance', (_event, argv) => {
    // D8：安装器在覆盖安装前用该参数请求优雅退出，不再直接 taskkill。
    if (Array.isArray(argv) && argv.includes(INSTALLER_QUIT_FLAG)) {
      requestInstallerQuit()
      return
    }
    // 第二次启动可能是普通双击，也可能是 eab:// 深链；深链要落到具体会话。
    // 系统右键「用 EAB 打开」走 --open-file，优先于普通唤回。
    const shellTarget = openFileArg(argv)
    if (argv.includes(OPEN_FILE_FLAG) || argv.some((arg) => String(arg || '').startsWith(`${OPEN_FILE_FLAG}=`))) {
      console.log(`[eab-desktop] open-with argv=${JSON.stringify(argv)} target=${shellTarget}`)
    }
    if (shellTarget) {
      void openFileFromShell(shellTarget).catch((error) => {
        console.warn('[eab-desktop] open-with failed', error)
      })
      return
    }
    const link = desktopLinkArgs(argv)
    if (link && handleDesktopDeepLink(link)) return
    if (app.isReady()) showMainWindow()
    else void app.whenReady().then(() => showMainWindow())
  })
}

let mainWindow = null
let consoleWindow = null
let consoleWindowStateTimer = null
let consoleFailureDialogOpen = false
let tray = null
let isQuitting = false
let shutdownStarted = false
let chatUrl = ''
const browserViews = new Map()
const START_IN_BACKGROUND = process.argv.includes('--background')
// D8：安装器会用该参数请求 EAB 收尾退出（不是用户手动退出），避免安装时硬杀进程。
const INSTALLER_QUIT_FLAG = '--eab-installer-quit'
const INSTALLER_QUIT_REQUEST = process.argv.includes(INSTALLER_QUIT_FLAG)
const WAKE_SHORTCUT = 'CommandOrControl+Alt+E'
const WAKE_SHORTCUT_LABEL = 'Ctrl+Alt+E'
// D9：AI 启动器热键。首选 Ctrl+Alt+Space（中文输入法常占用 Ctrl+Space，避开它），
// 被占用时依次回退，结果写进桌面日志与设置页。
const LAUNCHER_SHORTCUTS = [
  { accelerator: 'CommandOrControl+Alt+Space', label: 'Ctrl+Alt+Space' },
  { accelerator: 'CommandOrControl+Shift+Space', label: 'Ctrl+Shift+Space' },
  { accelerator: 'CommandOrControl+Alt+K', label: 'Ctrl+Alt+K' },
]
let launcherShortcut = null
let launcherWindow = null
let virtualPreviewWindow = null
let virtualPreviewDesktopName = ''
let virtualPreviewProvider = 'local-hidden'
// R3-B0：桌面主动发起的只读共享。帧只回传服务端内存，不落盘、不接受输入。
let virtualShare = null
/**
 * D350：右栏「虚拟桌面」面板开着时算一个观察者。
 * 之前只有独立预览窗能看这块隐藏桌面，Agent 一动电脑就凭空弹出一个窗口；
 * 现在应用内也有同源面板，有观察者在就不要再弹独立窗。
 */
let virtualDesktopWatchers = 0
/**
 * D352：Agent 在虚拟桌面里的最近一次动作。
 * 预览窗据此显示“Agent 正在做什么”，也让用户随时按「接管」把方向盘抢回来。
 */
let virtualDesktopAgentActivity = { at: 0, action: '', label: '', desktopName: '', sessionId: '', paused: false }
let virtualDesktopAgentTimer = null
let virtualDesktopTopTimer = null
/** 用户接管期间挂在这里的会话；命中时 Agent 的动作直接退回，不跟用户抢鼠标。 */
let virtualDesktopTakeover = { sessionId: '', at: 0 }
/** 最近一次唤起时间与"是否真正拿到过焦点"，用于区分"用户点走"和"系统没给焦点" */
let launcherShownAt = 0
let launcherFocused = false
// D10：能力租约守卫。request 复用桌面端已有的带登录态请求（bridgeRequest）。
const desktopLease = createLeaseGuard({
  request: (pathname, options) => bridgeRequest(pathname, options),
  log: (level, message, extra) => writeDesktopLog(level, ['[lease]', message, extra]),
})
let leaseSessionId = ''

/** 从 IPC 参数里捞当前对话 id，只用于租约审计，不影响权限判定 */
function leaseSessionFromArgs(args = []) {
  for (const item of args) {
    if (item && typeof item === 'object') {
      const candidate = item.conversationId || item.sessionId
      if (candidate) return String(candidate)
    }
  }
  return ''
}

/**
 * D10：能力型 IPC 统一加租约前置校验。
 *
 * 用覆盖 ipcMain.handle / ipcMain.on 的方式而不是逐个改 handler：
 * 全仓四十多个通道，逐个加一定漏，漏的那个就是绕过路径。
 * 没登记在 lease-guard 的 LEASE_SCOPE 里的通道（窗口、偏好、更新等）原样放行。
 */
function installLeaseIpcGuard() {
  const rawHandle = ipcMain.handle.bind(ipcMain)
  const rawOn = ipcMain.on.bind(ipcMain)
  const denied = (channel, verdict) => ({
    ok: false,
    code: 'EAB_LEASE_DENIED',
    channel,
    scope: verdict.scope,
    leaseId: verdict.leaseId,
    reason: verdict.reason || '',
    message: verdict.message || '当前租约不允许该操作',
  })
  ipcMain.handle = (channel, listener) => {
    if (!scopeForChannel(channel)) return rawHandle(channel, listener)
    return rawHandle(channel, async (event, ...args) => {
      const verdict = await desktopLease.assert(channel, { sessionId: leaseSessionFromArgs(args) || leaseSessionId })
      if (!verdict.ok) {
        writeDesktopLog('warn', ['[lease] denied', channel, verdict.reason, verdict.message])
        return denied(channel, verdict)
      }
      return listener(event, ...args)
    })
  }
  ipcMain.on = (channel, listener) => {
    if (!scopeForChannel(channel)) return rawOn(channel, listener)
    return rawOn(channel, (event, ...args) => {
      // 已持有有效租约时走同步路径：终端输入这种高频事件不能被异步校验打乱时序。
      if (desktopLease.peek(channel)) return listener(event, ...args)
      void desktopLease
        .assert(channel, { sessionId: leaseSessionFromArgs(args) || leaseSessionId })
        .then((verdict) => {
          if (!verdict.ok) {
            writeDesktopLog('warn', ['[lease] denied', channel, verdict.reason, verdict.message])
            return
          }
          listener(event, ...args)
        })
    })
  }
}
installLeaseIpcGuard()
let shortcutRegistered = false
let pendingNotificationOpen = null
let pendingConnectorOauth = null
let desktopTargetReady = false
const activeNotifications = new Set()
let trayUnreadCount = 0
let activeTaskCount = 0
let powerSaveBlockerId = null
// 电脑接管期间的保持唤醒：接管开着时屏幕不能自己灭，否则截图是黑的、坐标点击也会打偏。
let computerAwakeBlockerId = null
let serviceHealth = { status: 'online', message: '' }
let trayMenu = null

function desktopLinkArgs(argv = []) {
  return argv.find((arg) => /^eab:\/\//i.test(String(arg || '').trim())) || ''
}

function handleDesktopDeepLink(raw) {
  const target = parseDesktopDeepLink(raw)
  if (!target) {
    console.warn('[eab-desktop] ignored deep link', raw)
    return false
  }
  console.log('[eab-desktop] deep link open', target)
  if (target.kind === 'oauth') return openDesktopOauth(target.oauth)
  return openDesktopTarget(target)
}

// 冷启动参数里可能直接带 eab://，先挂起，窗口加载完成后再切会话。
const initialDesktopLink = desktopLinkArgs(process.argv)
if (initialDesktopLink) handleDesktopDeepLink(initialDesktopLink)

app.on('open-url', (event, url) => {
  // macOS 通过 open-url 投递协议；Windows 走 second-instance 的 argv。
  event.preventDefault()
  handleDesktopDeepLink(url)
})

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
  // 先写临时文件再原子替换：电脑接管的闸门会在动作到来时读这份配置，
  // 直接 writeFileSync 是「先截断再写」，恰好读在中间的回合会把空文件当成“没授权”，
  // 动作被误拒成「电脑接管未开启」（D287 真机实测到过一次）。
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 临时文件清不掉不影响本次写入结果 */
    }
    throw error
  }
  return next
}

/* ----------------------------------------------------------------------
   多连接 Profile（D2）
   一个 Profile = 一套 serverUrl + 独立网页分区 + 独立窗口态 + 独立网页标签。
   老配置只有单个 serverUrl，迁移成 id=default 的 Profile，分区名仍是
   persist:eab-web-default，所以升级后不会要求重新登录。
   ---------------------------------------------------------------------- */

const PROFILE_DEFAULT_ID = 'default'

function sanitizeProfileId(raw) {
  const id = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
  return id ? id.slice(0, 40) : ''
}

/** 默认 Profile 的分区后缀兼容早先 `EAB_DESKTOP_OWNER` 并行多实例的命名。 */
function profilePartitionSuffix(profileId) {
  if (profileId === PROFILE_DEFAULT_ID) {
    const owner = String(process.env.EAB_DESKTOP_OWNER || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_')
    if (owner) return owner
  }
  return sanitizeProfileId(profileId) || PROFILE_DEFAULT_ID
}

function profileHostName(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).host
  } catch {
    return ''
  }
}

function normalizeProfileEntry(raw, fallbackId = '') {
  if (!raw || typeof raw !== 'object') return null
  const id = sanitizeProfileId(raw.id) || sanitizeProfileId(fallbackId)
  if (!id) return null
  let serverUrl = ''
  try {
    serverUrl = normalizeChatUrl(raw.serverUrl)
  } catch {
    serverUrl = ''
  }
  const host = profileHostName(serverUrl)
  const name = String(raw.name || '').trim().slice(0, 40) || host || id
  const createdAt = String(raw.createdAt || '').trim().slice(0, 40)
  return {
    id,
    name,
    serverUrl,
    createdAt: createdAt || new Date().toISOString(),
    lastUsedAt: String(raw.lastUsedAt || '').trim().slice(0, 40),
  }
}

function readProfilesState() {
  const config = readLocalConfig()
  const rawList = Array.isArray(config.profiles) ? config.profiles : []
  const profiles = []
  for (const entry of rawList) {
    const normalized = normalizeProfileEntry(entry)
    if (!normalized || profiles.some((item) => item.id === normalized.id)) continue
    profiles.push(normalized)
  }
  if (!profiles.length) {
    // 老配置只有单个 serverUrl：迁移成默认 Profile，分区与登录态原样沿用。
    let legacyUrl = ''
    try {
      legacyUrl = normalizeChatUrl(config.serverUrl)
    } catch {
      legacyUrl = ''
    }
    if (legacyUrl) {
      profiles.push({
        id: PROFILE_DEFAULT_ID,
        name: '默认环境',
        serverUrl: legacyUrl,
        createdAt: String(config.updatedAt || '').slice(0, 40) || new Date().toISOString(),
        lastUsedAt: String(config.updatedAt || '').slice(0, 40),
      })
    }
  }
  const wanted = sanitizeProfileId(config.activeProfile)
  const activeId = profiles.some((item) => item.id === wanted)
    ? wanted
    : (profiles.find((item) => item.id === PROFILE_DEFAULT_ID)?.id || profiles[0]?.id || '')
  return { profiles, activeId }
}

function activeProfile() {
  const state = readProfilesState()
  return state.profiles.find((item) => item.id === state.activeId) || null
}

function activeProfileId() {
  return readProfilesState().activeId || PROFILE_DEFAULT_ID
}

/** 写入 Profile 列表时同步 `serverUrl`，旧版读取逻辑和降级安装仍能工作。 */
function persistProfiles(profiles, activeId) {
  const active = profiles.find((item) => item.id === activeId) || profiles[0] || null
  return writeLocalConfig({
    profiles,
    activeProfile: active ? active.id : '',
    serverUrl: active ? active.serverUrl : '',
  })
}

/** 老配置（只有 serverUrl）在启动时落成 default Profile，之后的读写都走 profiles[]。 */
function migrateProfilesIfNeeded() {
  const config = readLocalConfig()
  if (Array.isArray(config.profiles) && config.profiles.length) return false
  const state = readProfilesState()
  if (!state.profiles.length) return false
  persistProfiles(state.profiles, state.activeId)
  return true
}

function profileIdFromUrl(rawUrl) {
  const host = profileHostName(rawUrl).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const base = sanitizeProfileId(host) || 'env'
  const { profiles } = readProfilesState()
  if (!profiles.some((item) => item.id === base)) return base
  for (let i = 2; i < 100; i += 1) {
    const candidate = sanitizeProfileId(`${base}-${i}`)
    if (candidate && !profiles.some((item) => item.id === candidate)) return candidate
  }
  return sanitizeProfileId(`${base}-${Date.now().toString(36)}`) || 'env'
}

function profilesPayload() {
  const { profiles, activeId } = readProfilesState()
  return {
    ok: true,
    activeId,
    profiles: profiles.map((item) => ({
      id: item.id,
      name: item.name,
      serverUrl: item.serverUrl,
      host: profileHostName(item.serverUrl),
      active: item.id === activeId,
    })),
  }
}

/**
 * 内网 HTTPS 证书信任只做“按站点 + 按证书指纹”的固定信任。
 * 不关闭全局证书校验，也不信任任意主机；证书轮换后会自动重新回到待确认状态。
 */
function normalizeTrustedHttpsHosts(value) {
  const output = {}
  if (!value || typeof value !== 'object') return output
  for (const [rawHost, entry] of Object.entries(value)) {
    const host = String(rawHost || '').trim().toLowerCase()
    if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(host)) continue
    const fingerprint = String(entry?.fingerprint || '').trim()
    if (!/^sha256\/[A-Za-z0-9+/=]+$/.test(fingerprint)) continue
    output[host] = {
      fingerprint,
      subjectName: String(entry?.subjectName || '').slice(0, 300),
      issuerName: String(entry?.issuerName || '').slice(0, 300),
      trustedAt: String(entry?.trustedAt || '').slice(0, 80),
    }
  }
  return output
}

let trustedHttpsHosts = normalizeTrustedHttpsHosts(readLocalConfig().trustedHttpsHosts)
const lastCertificateRequests = new Map()

function publicCertificateInfo(info) {
  if (!info) return null
  return {
    hostname: info.hostname,
    fingerprint: info.fingerprint,
    subjectName: info.subjectName,
    issuerName: info.issuerName,
    validStart: info.validStart,
    validExpiry: info.validExpiry,
  }
}

function certificateRequestInfo(request) {
  const certificate = request?.certificate
  if (!certificate) return null
  const hostname = String(request.hostname || '').trim().toLowerCase()
  if (!hostname) return null
  return {
    hostname,
    fingerprint: String(certificate.fingerprint || ''),
    subjectName: String(certificate.subjectName || '').slice(0, 300),
    issuerName: String(certificate.issuerName || '').slice(0, 300),
    validStart: Number(certificate.validStart) || 0,
    validExpiry: Number(certificate.validExpiry) || 0,
  }
}


function trayIconPath() {
  const candidates = [
    APP_ICON,
    path.join(here, 'installer', 'assets', 'eab.ico'),
    path.join(here, 'installer', 'assets', 'eab.png'),
  ]
  return candidates.find((file) => existsSync(file)) || ''
}

function launchAtLoginSupported() {
  return app.isPackaged && (process.platform === 'win32' || process.platform === 'darwin')
}

function registerDesktopProtocol() {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return
  try {
    // 安装包写 HKLM 协议注册；这里补用户级注册并处理开发态路径。
    const ok = app.isPackaged
      ? app.setAsDefaultProtocolClient('eab')
      : app.setAsDefaultProtocolClient('eab', process.execPath, [path.resolve(process.argv[1] || here)])
    console.log('[eab-desktop] protocol registration', { ok, packaged: app.isPackaged })
  } catch (error) {
    console.warn('[eab-desktop] register eab protocol failed', error)
  }
}

function normalizeClock(value, fallback) {
  const raw = String(value || '').trim()
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw)
  if (!match) return fallback
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function notificationCategoryConfig(value) {
  const raw = value && typeof value === 'object' ? value : {}
  return {
    done: raw.done !== false,
    failed: raw.failed !== false,
    approval: raw.approval !== false,
    clarify: raw.clarify !== false,
  }
}

function quietHoursConfig(value) {
  const raw = value && typeof value === 'object' ? value : {}
  return {
    enabled: raw.enabled === true,
    start: normalizeClock(raw.start, '22:00'),
    end: normalizeClock(raw.end, '08:00'),
  }
}

function desktopPreferenceConfig() {
  const stored = readLocalConfig().desktopPrefs
  const value = stored && typeof stored === 'object' ? stored : {}
  return {
    launchAtLogin: value.launchAtLogin === true,
    globalShortcut: value.globalShortcut !== false,
    taskNotifications: value.taskNotifications !== false,
    notificationSound: value.notificationSound !== false,
    // D6：默认关闭“完整继承环境变量”，终端里拿不到 *_KEY/*_TOKEN 这类凭据。
    terminalInheritEnv: value.terminalInheritEnv === true,
    // D15：跨应用语音输入默认开启，热键固定 Ctrl+Alt+M（避开 Office 的 Ctrl+Alt+V 选择性粘贴、Ctrl+Alt+E 是唤回）。
    voiceInput: value.voiceInput !== false,
    // D278：语音唤醒默认关闭——开着就会常驻占用麦克风，必须用户自己点头。
    voiceWake: value.voiceWake === true,
    wakeName: typeof value.wakeName === 'string' ? value.wakeName : '',
    // D378：唤醒后默认进语音对话；选 input 就维持老的「只做语音输入」。
    wakeAction: value.wakeAction === 'input' ? 'input' : 'conversation',
    // D363 语音半句早动作：默认关闭——开着就会在你还没说完时先开应用或网站。
    voiceEarlyAction: value.voiceEarlyAction === true,
    // D375 半句投机：在早动作之上多给模型一次「猜一步」的机会，默认开启。
    // 只在 voiceEarlyAction 打开时才真的生效（关掉早动作就完全不联网、不猜）。
    voiceSpeculate: value.voiceSpeculate !== false,
    // D386 播报分段：默认 hybrid（首句按 40 字切保证开口快，之后按整句保语气连贯）；
    // short 全短句、sentence 全整句。
    speechSegmentMode:
      value.speechSegmentMode === 'short' || value.speechSegmentMode === 'sentence'
        ? value.speechSegmentMode
        : 'hybrid',
    notificationCategories: notificationCategoryConfig(value.notificationCategories),
    quietHours: quietHoursConfig(value.quietHours),
  }
}

function terminalEnvInheritEnabled() {
  try {
    return desktopPreferenceConfig().terminalInheritEnv === true
  } catch {
    return false
  }
}

function desktopPreferences() {
  const prefs = desktopPreferenceConfig()
  return {
    ...prefs,
    launchAtLoginSupported: launchAtLoginSupported(),
    globalShortcutRegistered: shortcutRegistered,
    shortcut: WAKE_SHORTCUT_LABEL,
    closeToTray: true,
    // D15：设置页要显示语音热键的开启状态与占用情况
    voiceHotkey: VOICE_HOTKEY_LABEL,
    voiceHotkeyRegistered: voiceHotkeyRegistered,
    // D278：语音唤醒是否真的在听（麦克风打开失败时 active=false + error）
    wakeActive: wakeStarted,
    wakeError: wakeLastError,
  }
}

function applyLaunchAtLogin(enabled) {
  if (!launchAtLoginSupported()) return false
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      openAsHidden: Boolean(enabled) && process.platform === 'darwin',
      path: process.execPath,
      args: enabled ? ['--background'] : [],
    })
    return true
  } catch (error) {
    console.warn('[eab-desktop] apply login item failed', error)
    return false
  }
}

function applyGlobalShortcut(enabled) {
  if (shortcutRegistered) {
    try {
      globalShortcut.unregister(WAKE_SHORTCUT)
    } catch {
      // 快捷键已失效时忽略。
    }
    shortcutRegistered = false
  }
  if (!enabled || isQuitting) return false
  try {
    shortcutRegistered = globalShortcut.register(WAKE_SHORTCUT, () => {
      showMainWindow()
    })
  } catch (error) {
    shortcutRegistered = false
    console.warn('[eab-desktop] register global shortcut failed', error)
  }
  if (!shortcutRegistered) {
    console.warn(`[eab-desktop] global shortcut unavailable: ${WAKE_SHORTCUT_LABEL}`)
  }
  return shortcutRegistered
}

function setDesktopPreferences(patch = {}) {
  const previous = desktopPreferenceConfig()
  const next = { ...previous }
  if (typeof patch.launchAtLogin === 'boolean') next.launchAtLogin = patch.launchAtLogin
  if (typeof patch.globalShortcut === 'boolean') next.globalShortcut = patch.globalShortcut
  if (typeof patch.voiceInput === 'boolean' && next.voiceInput !== patch.voiceInput) {
    next.voiceInput = patch.voiceInput
    // 关掉时要顺手收掉正在录音的悬浮窗，否则麦克风指示灯还亮着
    applyVoiceHotkey(patch.voiceInput)
  }
  if (typeof patch.voiceWake === 'boolean') next.voiceWake = patch.voiceWake
  if (typeof patch.wakeName === 'string') next.wakeName = patch.wakeName.trim().slice(0, 24)
  if (patch.wakeAction === 'conversation' || patch.wakeAction === 'input') next.wakeAction = patch.wakeAction
  if (typeof patch.voiceEarlyAction === 'boolean') next.voiceEarlyAction = patch.voiceEarlyAction
  if (typeof patch.voiceSpeculate === 'boolean') next.voiceSpeculate = patch.voiceSpeculate
  if (patch.speechSegmentMode === 'short' || patch.speechSegmentMode === 'sentence' || patch.speechSegmentMode === 'hybrid') {
    next.speechSegmentMode = patch.speechSegmentMode
  }
  if (typeof patch.taskNotifications === 'boolean') next.taskNotifications = patch.taskNotifications
  if (typeof patch.notificationSound === 'boolean') next.notificationSound = patch.notificationSound
  if (typeof patch.terminalInheritEnv === 'boolean') {
    const changed = next.terminalInheritEnv !== patch.terminalInheritEnv
    next.terminalInheritEnv = patch.terminalInheritEnv
    // 已经开着的终端不会因为改设置而重建，只能对之后新建的会话生效。
    if (changed) terminalHostDiagnostic(`terminal env inherit ${patch.terminalInheritEnv ? 'on' : 'off'}`)
  }
  if (patch.notificationCategories && typeof patch.notificationCategories === 'object') {
    next.notificationCategories = {
      ...previous.notificationCategories,
      ...notificationCategoryConfig({ ...previous.notificationCategories, ...patch.notificationCategories }),
    }
  }
  if (patch.quietHours && typeof patch.quietHours === 'object') {
    next.quietHours = quietHoursConfig({ ...previous.quietHours, ...patch.quietHours })
  }
  writeLocalConfig({ desktopPrefs: next })
  applyLaunchAtLogin(next.launchAtLogin)
  applyGlobalShortcut(next.globalShortcut)
  if (typeof patch.voiceWake === 'boolean' || typeof patch.wakeName === 'string') {
    // 唤醒词是起监听时下发给采集窗的，名字变了要重开监听才会生效。
    const wakeRenamed = next.wakeName !== previous.wakeName
    if (wakeRenamed && next.voiceWake) {
      stopWakeListener('wake-name-change')
      void startWakeListener()
    } else {
      void applyWakePreference(next.voiceWake === true)
    }
  }
  refreshTrayStatus()
  return desktopPreferences()
}

function flushPendingNotificationOpen(force = false) {
  if (!pendingNotificationOpen || !mainWindow || mainWindow.isDestroyed()) return false
  if (!desktopTargetReady) return false
  if (!force && mainWindow.webContents.isLoading()) return false
  const payload = pendingNotificationOpen
  pendingNotificationOpen = null
  try {
    mainWindow.webContents.send('eab:desktop-notification-open', payload)
    return true
  } catch (error) {
    console.warn('[eab-desktop] deliver notification click failed', error)
    return false
  }
}

function flushPendingConnectorOauth(force = false) {
  if (!pendingConnectorOauth || !mainWindow || mainWindow.isDestroyed()) return false
  if (!desktopTargetReady) return false
  if (!force && mainWindow.webContents.isLoading()) return false
  const payload = pendingConnectorOauth
  pendingConnectorOauth = null
  try {
    mainWindow.webContents.send('eab:connector-oauth', payload)
    return true
  } catch (error) {
    console.warn('[eab-desktop] deliver connector oauth callback failed', error)
    return false
  }
}

function openDesktopTarget(payload) {
  const sessionId = String(payload?.sessionId || '')
  const messageId = String(payload?.messageId || '')
  if (!sessionId && !messageId) return false
  pendingNotificationOpen = { sessionId, messageId }
  if (!app.isReady()) return true
  showMainWindow()
  flushPendingNotificationOpen()
  return true
}

function openDesktopOauth(oauth) {
  if (!oauth) return false
  pendingConnectorOauth = oauth
  if (!app.isReady()) return true
  showMainWindow()
  flushPendingConnectorOauth()
  return true
}

function clockMinutes(value) {
  const raw = normalizeClock(value, '00:00')
  const [hour, minute] = raw.split(':').map(Number)
  return hour * 60 + minute
}

function quietHoursActive(prefs, now = new Date()) {
  const quiet = prefs?.quietHours
  if (!quiet?.enabled) return false
  const start = clockMinutes(quiet.start)
  const end = clockMinutes(quiet.end)
  const current = now.getHours() * 60 + now.getMinutes()
  if (start === end) return true
  if (start < end) return current >= start && current < end
  return current >= start || current < end
}

function showTaskNotification(payload = {}) {
  const prefs = desktopPreferenceConfig()
  if (isQuitting || !prefs.taskNotifications || !Notification.isSupported()) return { shown: false }
  const category = ['done', 'failed', 'approval', 'clarify'].includes(payload.category)
    ? payload.category
    : 'done'
  if (payload.preview !== true) {
    if (prefs.notificationCategories[category] === false) return { shown: false, reason: 'category-off' }
    // 审批不受免打扰限制，避免后台工作卡在等待确认。
    if (category !== 'approval' && quietHoursActive(prefs)) return { shown: false, reason: 'quiet-hours' }
  }
  const focused = Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    mainWindow.isFocused() &&
    !mainWindow.isMinimized()
  )
  // 小窗就在用户眼前展开时同样算"正在看"，不再弹系统通知/不闪主窗口
  const launcherWatching = Boolean(
    launcherWindow &&
    !launcherWindow.isDestroyed() &&
    launcherWindow.isVisible() &&
    !launcherWindow.isMinimized() &&
    launcherWindow.isFocused()
  )
  // 用户正在看当前界面时不再弹系统通知；其他会话或窗口在后台时才提醒。
  if ((focused || launcherWatching) && payload.force !== true) return { shown: false }
  const title = String(payload.title || 'EAB 任务已完成').slice(0, 80)
  const body = String(payload.body || '回复已生成').replace(/\s+/g, ' ').trim().slice(0, 140)
  try {
    const notification = new Notification({
      title,
      body,
      icon: trayIconPath() || undefined,
      silent: prefs.notificationSound === false,
    })
    activeNotifications.add(notification)
    const release = () => activeNotifications.delete(notification)
    notification.on('close', release)
    notification.on('click', () => {
      release()
      openDesktopTarget(payload)
    })
    notification.show()
    if (payload.sessionId) {
      trayUnreadCount += 1
      refreshTrayStatus()
    }
    if (!focused && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.flashFrame(true)
      } catch {
        // 某些窗口管理器不支持闪烁，不影响通知本身。
      }
    }
    return { shown: true }
  } catch (error) {
    console.warn('[eab-desktop] show task notification failed', error)
    return { shown: false }
  }
}

let windowStateTimer = null

/** 窗口尺寸按 Profile 分开存，切环境不会把上一个环境的窗口几何带过去。 */
function readStoredWindowState() {
  const config = readLocalConfig()
  const key = profilePartitionSuffix(activeProfileId())
  const map = config.windowStateByProfile
  if (map && typeof map === 'object' && map[key]) return map[key]
  // default 之前只写过 windowState，保持兼容。
  if (activeProfileId() === PROFILE_DEFAULT_ID) return config.windowState
  return null
}

function writeStoredWindowState(value) {
  const config = readLocalConfig()
  const key = profilePartitionSuffix(activeProfileId())
  const map = { ...(config.windowStateByProfile && typeof config.windowStateByProfile === 'object' ? config.windowStateByProfile : {}) }
  map[key] = value
  const patch = { windowStateByProfile: map }
  if (activeProfileId() === PROFILE_DEFAULT_ID) patch.windowState = value
  writeLocalConfig(patch)
}

function restoredWindowState() {
  const raw = readStoredWindowState()
  const valid = raw &&
    Number.isFinite(raw.x) && Number.isFinite(raw.y) &&
    Number.isFinite(raw.width) && Number.isFinite(raw.height) &&
    raw.width >= 800 && raw.height >= 500
  if (!valid) {
    const area = screen.getPrimaryDisplay().workArea
    return {
      bounds: {
        width: Math.min(1440, area.width),
        height: Math.min(900, area.height),
      },
      maximized: false,
    }
  }
  const candidate = {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.round(raw.width),
    height: Math.round(raw.height),
  }
  const area = screen.getDisplayMatching(candidate).workArea
  const width = Math.max(1100, Math.min(candidate.width, area.width))
  const height = Math.max(700, Math.min(candidate.height, area.height))
  const x = Math.min(Math.max(candidate.x, area.x), area.x + Math.max(0, area.width - width))
  const y = Math.min(Math.max(candidate.y, area.y), area.y + Math.max(0, area.height - height))
  return {
    bounds: { x, y, width, height },
    maximized: raw.maximized === true,
  }
}

function persistWindowStateNow() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try {
    const bounds = mainWindow.getNormalBounds()
    writeStoredWindowState({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      maximized: mainWindow.isMaximized(),
    })
  } catch (error) {
    console.warn('[eab-desktop] persist window state failed', error)
  }
}

function scheduleWindowStatePersist() {
  if (windowStateTimer) clearTimeout(windowStateTimer)
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null
    persistWindowStateNow()
  }, 250)
}

function showMainWindow() {
  if (isQuitting) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    void createWindow().catch((error) => {
      console.error('[eab-desktop] create window failed', error)
    })
    return
  }
  try {
    mainWindow.setSkipTaskbar(false)
  } catch {
    // 某些窗口管理器不支持，忽略。
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  try {
    mainWindow.flashFrame(false)
  } catch {
    // 忽略不支持闪烁的窗口管理器。
  }
  if (trayUnreadCount > 0) {
    trayUnreadCount = 0
    refreshTrayStatus()
  }
}

function windowChromeState() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { maximized: false, focused: false, fullscreen: false }
  }
  return {
    maximized: mainWindow.isMaximized(),
    focused: mainWindow.isFocused(),
    fullscreen: mainWindow.isFullScreen(),
  }
}

function sendWindowChromeState() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try {
    mainWindow.webContents.send('eab:window-chrome-state', windowChromeState())
  } catch {
    // 页面尚未就绪或正在销毁时忽略。
  }
}

function mainWindowForEvent(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return null
  return event?.sender === mainWindow.webContents ? mainWindow : null
}

/**
 * 工作台当前真实的 origin。
 *
 * 以 `mainWindow` 已加载的地址为准，而不是配置里的 `chatUrl`：用户可能改过默认环境，
 * 也可能被服务端 301 到 https（配置里还写着 http），此时窗口里能用的 origin 和配置
 * 里的已经不是一个东西。配置只在窗口还没加载出来时兜底。
 */
function workbenchOrigin() {
  try {
    const current = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : ''
    if (current) {
      const url = new URL(current)
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
    }
  } catch {
    /* 回退到配置 */
  }
  try {
    return chatUrl ? new URL(chatUrl).origin : ''
  } catch {
    return ''
  }
}

/**
 * 校验并归整服务端给出的后台入口。
 *
 * 部署口径是「域名直接进工作台，域名 + /admin 进管理后台」，所以后台地址的权威来源
 * 就是当前工作台所在的那个 origin。服务端按反代头推导，推错（http/https 不一致、
 * 或退回内部端口）时这里按下面的规则纠回来：
 * - 路径必须是 /admin；
 * - 主机名必须和工作台一致（不允许把任意站点塞进后台窗口）；
 * - 同主机同端口但协议不同 → 跟随工作台的协议（反代把 http 升成 https 的常见情况）；
 * - 同主机不同端口 → 视为「本机 + 端口分离」部署，保留服务端给的后台端口。
 */
function normalizeConsoleEntryUrl(raw) {
  const text = String(raw || '').trim()
  if (!text) throw new Error('管理后台地址为空')
  const home = workbenchOrigin()
  if (!home) throw new Error('工作台地址未知，无法定位管理后台')
  const base = new URL(home)
  const target = new URL(text, base)
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('管理后台地址协议不受支持')
  if (!/^\/(?:admin(?:\/|$)|api\/console\/entry$)/.test(target.pathname)) throw new Error('管理后台地址路径无效')
  if (target.hostname !== base.hostname) {
    throw new Error(`管理后台地址不属于当前服务（${target.hostname}）`)
  }
  if (target.port === base.port && target.protocol !== base.protocol) {
    // 同源部署下协议必须跟着地址栏走，否则会被反代直接拒掉。
    target.protocol = base.protocol
  }
  return target
}

function restoredConsoleWindowState() {
  const raw = readLocalConfig().consoleWindow
  const area = screen.getPrimaryDisplay().workArea
  const defaultWidth = Math.min(1360, area.width)
  const defaultHeight = Math.min(900, area.height)
  const valid = raw &&
    Number.isFinite(raw.x) && Number.isFinite(raw.y) &&
    Number.isFinite(raw.width) && Number.isFinite(raw.height) &&
    raw.width >= 1024 && raw.height >= 720
  if (!valid) {
    return {
      bounds: {
        x: area.x + Math.max(0, Math.round((area.width - defaultWidth) / 2)),
        y: area.y + Math.max(0, Math.round((area.height - defaultHeight) / 2)),
        width: defaultWidth,
        height: defaultHeight,
      },
      maximized: false,
    }
  }
  const candidate = {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width: Math.round(raw.width),
    height: Math.round(raw.height),
  }
  const matched = screen.getDisplayMatching(candidate).workArea
  const width = Math.min(Math.max(1024, candidate.width), matched.width)
  const height = Math.min(Math.max(720, candidate.height), matched.height)
  const x = Math.min(Math.max(candidate.x, matched.x), matched.x + Math.max(0, matched.width - width))
  const y = Math.min(Math.max(candidate.y, matched.y), matched.y + Math.max(0, matched.height - height))
  return {
    bounds: { x, y, width, height },
    maximized: raw.maximized === true,
  }
}

function persistConsoleWindowStateNow() {
  if (!consoleWindow || consoleWindow.isDestroyed()) return
  try {
    const bounds = consoleWindow.getNormalBounds()
    writeLocalConfig({
      consoleWindow: {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
        maximized: consoleWindow.isMaximized(),
      },
    })
  } catch (error) {
    console.warn('[eab-desktop] persist console window state failed', error)
  }
}

function scheduleConsoleWindowStatePersist() {
  if (consoleWindowStateTimer) clearTimeout(consoleWindowStateTimer)
  consoleWindowStateTimer = setTimeout(() => {
    consoleWindowStateTimer = null
    persistConsoleWindowStateNow()
  }, 250)
}

function focusConsoleWindow() {
  if (!consoleWindow || consoleWindow.isDestroyed()) return
  if (consoleWindow.isMinimized()) consoleWindow.restore()
  consoleWindow.show()
  consoleWindow.focus()
}

async function promptConsoleLoadFailure(win, target, detail) {
  if (!win || win.isDestroyed() || isQuitting) return
  if (consoleFailureDialogOpen) return
  consoleFailureDialogOpen = true
  try {
    if (!win.isVisible()) win.show()
    win.focus()
    // 不把失败窗口设为模态父窗口：该窗口的导航 Promise 已拒绝，
    // Windows 下会把这个拒绝抛进 showMessageBox，导致提示框被自动确认。
    const result = await dialog.showMessageBox({
      type: 'error',
      title: 'EAB 管理后台',
      message: '管理后台连接失败',
      detail: `${detail || '无法连接到管理后台服务。'}\n\n工作台仍可正常使用。`,
      buttons: ['重试', '用浏览器打开', '关闭'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })
    // 先释放对话框互斥，重试再次失败时 did-fail-load 才能继续提示，
    // 而不是被旧对话框的 finally 吞掉。
    consoleFailureDialogOpen = false
    if (result.response === 0 && !win.isDestroyed() && !isQuitting) {
      await win.loadURL(target)
      return
    }
    if (result.response === 1) {
      // 反代/证书把内嵌窗口挡住时，交给系统浏览器至少能让用户先看到后台。
      if (/^https?:\/\//i.test(target || '')) void shell.openExternal(target)
      if (!win.isDestroyed()) win.close()
      return
    }
    if (!win.isDestroyed()) win.close()
  } catch (error) {
    console.error('[eab-desktop] console load failure dialog failed', error)
  } finally {
    consoleFailureDialogOpen = false
  }
}

function isWorkbenchChatUrl(rawUrl) {
  const home = workbenchOrigin()
  if (!home) return false
  try {
    const target = new URL(rawUrl)
    const base = new URL(home)
    // 只比主机名与端口，不锁协议：http 被 301 到 https 时仍要认成工作台。
    return (
      target.hostname === base.hostname &&
      target.port === base.port &&
      (target.pathname === '/chat' || target.pathname.startsWith('/chat/'))
    )
  } catch {
    return false
  }
}

function returnToWorkbenchFromConsole() {
  if (!consoleWindow || consoleWindow.isDestroyed()) {
    showMainWindow()
    return
  }
  // 关闭后台窗口后由 closed 回调回焦工作台，避免后台窗口里再加载一份网页版对话。
  consoleWindow.close()
}

function guardConsoleNavigation(win, event, rawUrl) {
  let next = null
  try {
    next = new URL(rawUrl)
  } catch {
    event.preventDefault()
    return
  }
  if (isWorkbenchChatUrl(next.href)) {
    event.preventDefault()
    returnToWorkbenchFromConsole()
    return
  }
  if (next.origin === win.__eabConsoleOrigin) return
  event.preventDefault()
  if (/^https?:\/\//i.test(next.href)) void shell.openExternal(next.href)
}

/**
 * 后台窗口的候选地址，按优先级排列。
 *
 * 设计口径是「域名 + /admin」同源进入，所以同源地址永远排第一；服务端在旧口径下
 * 会给出 `host:adminPort`，那个端口往往只监听 127.0.0.1，局域网里打不开，因此降级为
 * 候选而不是直接采用。加载失败时依次换下一个，全都失败才弹提示。
 */
function consoleEntryCandidates(target) {
  const list = []
  const push = (url) => {
    const text = String(url || '')
    if (text && !list.includes(text)) list.push(text)
  }
  // 服务端给的一次性入口票据是唯一能换到成员会话的地址，必须排第一；
  // 同源 /admin 只作为协议/端口不一致时的兜底。
  push(target.toString())
  const home = workbenchOrigin()
  if (home) {
    try {
      const sameOrigin = new URL('/admin', home)
      sameOrigin.search = target.search
      push(sameOrigin.toString())
    } catch {
      /* 工作台地址异常时只用服务端给的那个 */
    }
  }
  return list
}

function createConsoleWindow(rawUrl) {
  const target = normalizeConsoleEntryUrl(rawUrl)
  const candidates = consoleEntryCandidates(target)
  const href = candidates[0]
  // 服务端推导的入口和实际打开的地址经常不一致（协议、端口），这一行是线上排查的唯一依据。
  writeDesktopLog('info', [
    '[console] open',
    { entry: String(rawUrl || ''), href, candidates, workbench: workbenchOrigin() },
  ])
  if (consoleWindow && !consoleWindow.isDestroyed()) {
    if (consoleWindow.webContents.getURL() !== href) {
      // 复用窗口重载时也要重置候选队列，否则失败后没有回退地址。
      consoleWindow.__eabConsoleEntryUrl = href
      consoleWindow.__eabConsoleQueue = candidates.slice(1)
      try {
        consoleWindow.__eabConsoleOrigin = new URL(href).origin
      } catch {
        /* 非法候选只会在加载阶段失败 */
      }
      void consoleWindow.loadURL(href).catch((error) => {
        console.warn('[eab-desktop] reload console window failed', error)
      })
    }
    focusConsoleWindow()
    return { ok: true, reused: true }
  }

  const restored = restoredConsoleWindowState()
  const win = new BrowserWindow({
    ...restored.bounds,
    minWidth: 1024,
    minHeight: 720,
    backgroundColor: '#f7f8fa',
    title: 'EAB 管理后台',
    icon: trayIconPath() || undefined,
    show: false,
    frame: true,
    autoHideMenuBar: true,
    webPreferences: {
      // 管理后台与工作台共用 Cookie 会话，但不加载工作台 preload，
      // 因此拿不到电脑接管、终端、文件等本机 IPC。
      session: webSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  consoleWindow = win
  win.__eabConsoleOrigin = new URL(href).origin
  win.__eabConsoleEntryUrl = href
  win.__eabConsoleQueue = candidates.slice(1)
  win.setMenuBarVisibility(false)
  // 管理后台页面自带 document.title，原生标题栏必须保持“EAB 管理后台”，
  // 否则窗口标题会跟随页面变成“EAB 管理控制台”。
  win.on('page-title-updated', (event) => {
    event.preventDefault()
    win.setTitle('EAB 管理后台')
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWorkbenchChatUrl(url)) {
      returnToWorkbenchFromConsole()
      return { action: 'deny' }
    }
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => guardConsoleNavigation(win, event, url))
  win.webContents.on('will-redirect', (event, url) => guardConsoleNavigation(win, event, url))
  win.webContents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return
    const detail = `${description || '加载失败'}（${code}）${failedUrl ? `\n${failedUrl}` : ''}`
    writeDesktopLog('warn', ['[console] load failed', { code, description, failedUrl, detail }])
    // 同源地址不通时先静默换下一个候选（通常是端口分离部署的后台地址），
    // 用户不该为部署形态的差异点一次“重试”。
    const next = Array.isArray(win.__eabConsoleQueue) ? win.__eabConsoleQueue.shift() : ''
    if (next && !win.isDestroyed() && !isQuitting) {
      writeDesktopLog('info', ['[console] fallback', { next }])
      win.__eabConsoleEntryUrl = next
      try {
        win.__eabConsoleOrigin = new URL(next).origin
      } catch {
        /* 非法候选只会走到失败提示 */
      }
      void win.loadURL(next).catch((error) => {
        console.warn('[eab-desktop] load console window failed', error)
      })
      return
    }
    void promptConsoleLoadFailure(win, win.__eabConsoleEntryUrl, detail)
  })
  win.webContents.on('did-finish-load', () => {
    // 后台 502/404 也算“加载成功”（Electron 只报网络层失败），留一条地址记录便于对账。
    if (win.isDestroyed()) return
    writeDesktopLog('info', ['[console] loaded', { url: win.webContents.getURL() }])
  })
  win.once('ready-to-show', () => {
    if (isQuitting || win.isDestroyed()) return
    // 加载失败时提示框已由 promptConsoleLoadFailure 弹出，避免 ready-to-show
    // 再次抢焦点或把模态框顶掉。
    if (consoleFailureDialogOpen) return
    if (restored.maximized) {
      try {
        win.maximize()
      } catch {
        // 忽略不支持最大化的窗口管理器。
      }
    }
    win.show()
    win.focus()
  })
  for (const eventName of ['resize', 'move', 'maximize', 'unmaximize']) {
    win.on(eventName, scheduleConsoleWindowStatePersist)
  }
  win.on('closed', () => {
    persistConsoleWindowStateNow()
    if (consoleWindow === win) consoleWindow = null
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) showMainWindow()
  })
  void win.loadURL(href).catch((error) => {
    console.warn('[eab-desktop] load console window failed', error)
  })
  return { ok: true, reused: false }
}

/* ------------------------------------------------------------------ *
 * D9 AI 启动器
 *
 * 热键唤起一个 640 宽的小窗，自带三类上下文：当前选中文字、屏幕截图、最近文件。
 * 上下文在窗口出现之前就采好（窗口一拿到焦点，前台控件的选区就没了）。
 * ------------------------------------------------------------------ */
// 豆包同款形态：小窗内就是真实会话，所以尺寸按竖版聊天窗给（可用鼠标拖拽改大小）
const LAUNCHER_SIZE = { width: 520, height: 680 }
/** 启动器里加载的就是主窗口那套聊天页，加这个参数让页面切成紧凑形态 */
const LAUNCHER_EMBED_QUERY = 'embed=launcher'
let launcherLoadedUrl = ''
/** 只摆一次位置：用户拖过窗口之后再唤起就沿用他自己的位置和尺寸 */
let launcherPlaced = false
/** 自检脚本（EAB_LAUNCHER_EVAL）只跑一次，正常启动和 HOLD 模式共用 */
const launcherEvalState = { started: false }
const LAUNCHER_SELECTION_TIMEOUT_MS = 600
let launcherHelper = null
let launcherHelperWait = null
let launcherHelperBuffer = ''

function launcherHelperArgs() {
  const script = path.join(here, 'launcher-context.ps1')
  return { script, isWin: process.platform === 'win32' && existsSync(script) }
}

/** 常驻一个 PowerShell 读选区：热键时只需一次 IPC + UIA 读取，省掉 500ms 冷启动 */
function ensureLauncherHelper() {
  const { script, isWin } = launcherHelperArgs()
  if (!isWin) return null
  if (launcherHelper && !launcherHelper.killed && launcherHelper.exitCode === null) return launcherHelper
  const command = process.env.ComSpec || 'cmd.exe'
  const child = spawn(
    command,
    ['/D', '/S', '/C', `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${script}" -Serve`],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  launcherHelperBuffer = ''
  child.stdout?.on('data', (chunk) => {
    launcherHelperBuffer += String(chunk)
    const lines = launcherHelperBuffer.split(/\r?\n/)
    launcherHelperBuffer = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim() || !launcherHelperWait) continue
      const resolve = launcherHelperWait
      launcherHelperWait = null
      try {
        const parsed = JSON.parse(line)
        resolve({ selection: String(parsed?.selection || ''), source: String(parsed?.source || '') })
      } catch {
        resolve({ selection: '', source: '' })
      }
    }
  })
  const clear = () => {
    if (launcherHelper === child) launcherHelper = null
    if (launcherHelperWait) {
      const resolve = launcherHelperWait
      launcherHelperWait = null
      resolve({ selection: '', source: '' })
    }
  }
  child.on('exit', clear)
  child.on('error', clear)
  launcherHelper = child
  return child
}

function launcherSelection() {
  const helper = ensureLauncherHelper()
  if (!helper) return Promise.resolve({ selection: '', source: '' })
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      if (launcherHelperWait === onReady) launcherHelperWait = null
      resolve(value)
    }
    const onReady = () => {
      try {
        helper.stdin?.write('sel\n')
      } catch {
        finish({ selection: '', source: '' })
      }
    }
    launcherHelperWait = finish
    onReady()
    setTimeout(() => finish({ selection: '', source: '' }), LAUNCHER_SELECTION_TIMEOUT_MS)
  })
}

/** 最近文件：桌面 / 下载 / 文档 里按修改时间取最新的几个；只要文档类，快捷方式和安装包不收 */
const LAUNCHER_FILE_EXTENSIONS = new Set([
  'md', 'txt', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'pdf', 'ppt', 'pptx', 'json', 'html', 'htm', 'rtf',
])
function launcherRecentFiles(limit = 6) {
  const folders = ['Desktop', 'Downloads', 'Documents']
  const found = []
  for (const name of folders) {
    const dir = path.join(app.getPath('home'), name)
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue
        const ext = path.extname(entry.name).slice(1).toLowerCase()
        if (!LAUNCHER_FILE_EXTENSIONS.has(ext)) continue
        const full = path.join(dir, entry.name)
        try {
          const info = statSync(full)
          if (!info.size) continue
          found.push({ name: entry.name, path: full, mtime: info.mtimeMs, size: info.size })
        } catch {
          /* 单个文件读不到跳过 */
        }
      }
    } catch {
      /* 目录不存在跳过 */
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, limit)
}

/**
 * 抓一张整屏缩略图。
 * 注意：小窗唤起时不再自动调用——豆包的小窗不会替你截屏，自动塞一张截图只会污染输入区。
 * 这段保留给以后可能的手动「截屏」入口用。
 */
async function launcherScreenshot() {
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 720 },
    })
    const source = sources.find((item) => item.id.startsWith('screen:')) || sources[0]
    if (!source || source.thumbnail.isEmpty()) return null
    const size = source.thumbnail.getSize()
    return {
      dataUrl: `data:image/png;base64,${source.thumbnail.toPNG().toString('base64')}`,
      width: size.width,
      height: size.height,
      name: `屏幕截图-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`,
    }
  } catch (error) {
    writeDesktopLog('warn', ['[launcher] screenshot failed', String(error?.message || error)])
    return null
  }
}

/** 把主窗口的聊天地址改写成启动器形态；没有服务器地址时给一个可读的兜底提示 */
function launcherPageUrl() {
  if (!chatUrl) {
    return `data:text/html;charset=utf-8,${encodeURIComponent(
      '<body style="margin:0;display:grid;place-items:center;height:100vh;font:14px/1.6 Microsoft YaHei UI,sans-serif;color:#7b8290;background:#fff">还没有配置 EAB 服务器地址，先在主窗口完成连接。</body>',
    )}`
  }
  return `${chatUrl}${chatUrl.includes('?') ? '&' : '?'}${LAUNCHER_EMBED_QUERY}`
}

function createLauncherWindow() {
  if (launcherWindow && !launcherWindow.isDestroyed()) return launcherWindow
  const win = new BrowserWindow({
    ...LAUNCHER_SIZE,
    show: false,
    frame: false,
    // 内嵌真实聊天页后要能拖拽改大小、能在任务栏里找回，和豆包的小窗一致
    resizable: true,
    minWidth: 420,
    minHeight: 480,
    movable: true,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    hasShadow: true,
    alwaysOnTop: true,
    title: 'EAB 小窗',
    webPreferences: {
      // 复用主窗口的 preload：页面里就是聊天页，需要同一套桌面桥（同时额外暴露 eabLauncher）
      preload: path.join(here, 'preload.cjs'),
      // 必须和主窗口同一个会话分区，否则小窗里是"未登录"，只会看到一个登录页
      partition: browserPartition(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 启动器要"立刻能打字"，不能被后台节流拖慢首帧
      backgroundThrottling: false,
    },
  })
  launcherWindow = win
  win.setMenuBarVisibility(false)
  win.setAlwaysOnTop(true, 'floating')
  win.on('focus', () => {
    launcherFocused = true
  })
  // 小窗是要能连续对话的：点别处不再自动收起，只按 Esc / 热键 / 关闭按钮才收
  win.on('closed', () => {
    if (launcherWindow === win) launcherWindow = null
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    writeDesktopLog('warn', ['[launcher] renderer gone', details?.reason || ''])
    if (launcherWindow === win) launcherWindow = null
    try {
      win.destroy()
    } catch {
      /* 已销毁 */
    }
  })
  // 小窗里装的是真实聊天页；服务器地址改过之后要换一页，否则还会连旧服务
  const target = launcherPageUrl()
  if (target !== launcherLoadedUrl) {
    launcherLoadedUrl = target
    void win.loadURL(target).catch((error) => {
      writeDesktopLog('warn', ['[launcher] load failed', String(error?.message || error)])
    })
  }
  // 正常启动时也能用小窗自检脚本（EAB_LAUNCHER_EVAL），方便验收标题栏按钮
  if (process.env.EAB_LAUNCHER_EVAL && !launcherEvalState.started) {
    launcherEvalState.started = true
    setTimeout(() => {
      if (!launcherWindow || launcherWindow.isDestroyed()) return
      void launcherWindow.webContents
        .executeJavaScript(process.env.EAB_LAUNCHER_EVAL)
        .then((r) => writeDesktopLog('info', ['[launcher] eval', JSON.stringify(r ?? null)]))
        .catch((error) => writeDesktopLog('warn', ['[launcher] eval failed', String(error?.message || error)]))
    }, Number(process.env.EAB_LAUNCHER_EVAL_DELAY || 3500))
  }
  return win
}

async function showLauncher() {
  const startedAt = Date.now()
  // 窗口先建（隐藏，不抢焦点），页面加载和选区读取并行，谁慢等谁
  const win = createLauncherWindow()
  if (win.isDestroyed()) return
  // 选区必须在窗口抢焦点之前读；截图慢，放到窗口出来以后再补
  const selection = await launcherSelection()
  const selectionMs = Date.now() - startedAt
  const recentFiles = launcherRecentFiles(4)
  // 唤起时不读剪贴板：豆包小窗不会把上一次复制的东西自动塞进来，
  // 只有用户真的选中了文字才带引用条；没选中就是空输入框。
  const focusedText = selection.selection || ''
  const warn = false
  if (win.webContents.isLoading()) {
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  }
  const loadMs = Date.now() - startedAt
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const area = display.workArea
  // 已经由用户拖过位置/改过大小的窗口，再唤起时不要重置它的几何
  if (!launcherPlaced) {
    launcherPlaced = true
    win.setBounds({
      x: Math.round(area.x + (area.width - LAUNCHER_SIZE.width) / 2),
      y: Math.round(area.y + Math.min(140, area.height * 0.16)),
      width: LAUNCHER_SIZE.width,
      height: LAUNCHER_SIZE.height,
    })
  }
  win.show()
  win.focus()
  launcherShownAt = Date.now()
  launcherFocused = win.isFocused()
  // 前台锁可能让第一次 focus 落空：稍后再抢两次，避免"窗口在那儿但打不了字"
  const reclaimFocus = (delay) => {
    setTimeout(() => {
      if (!launcherWindow || launcherWindow.isDestroyed() || !launcherWindow.isVisible()) return
      if (launcherWindow.isFocused()) return
      launcherWindow.focus()
      launcherWindow.webContents.focus()
    }, delay)
  }
  if (!launcherFocused) {
    reclaimFocus(60)
    reclaimFocus(400)
  }
  writeDesktopLog('info', ['[launcher] bounds', win.getBounds()])
  win.webContents.send('eab:launcher-context', {
    selection: focusedText,
    screenshot: null,
    recentFiles: recentFiles.map((item) => ({ name: item.name, path: item.path })),
    status: '就绪',
    warn,
  })
  const readyMs = Date.now() - startedAt
  writeDesktopLog('info', [
    '[launcher] shown',
    {
      readyMs,
      selectionMs,
      loadMs,
      selectionChars: focusedText.length,
      selectionSource: selection.selection ? 'uia' : '',
      recentFiles: recentFiles.length,
    },
  ])
  // 不自动截图：豆包小窗唤起后不会替你截屏，这里只在用户主动发图/粘贴时才有附件
}

function hideLauncher() {
  if (launcherWindow && !launcherWindow.isDestroyed() && launcherWindow.isVisible()) launcherWindow.hide()
}

/** 启动器把内容交给工作台：显示主窗 → 把上下文投回页面 → 关闭自己 */
function submitLauncher(payload = {}) {
  hideLauncher()
  if (!mainWindow || mainWindow.isDestroyed()) return
  showMainWindow()
  mainWindow.webContents.send('eab:launcher-submit', {
    text: String(payload?.text || ''),
    selection: String(payload?.selection || ''),
    screenshot: payload?.screenshot || null,
    recentFiles: Array.isArray(payload?.recentFiles) ? payload.recentFiles : [],
  })
  writeDesktopLog('info', [
    '[launcher] submit',
    {
      textChars: String(payload?.text || '').length,
      selectionChars: String(payload?.selection || '').length,
      screenshot: Boolean(payload?.screenshot),
      recentFiles: Array.isArray(payload?.recentFiles) ? payload.recentFiles.length : 0,
    },
  ])
}

/** 逐个尝试候选热键，注册成功即止；都失败就只记日志，不影响其它功能 */
function registerLauncherShortcut() {
  if (launcherShortcut) {
    try {
      globalShortcut.unregister(launcherShortcut.accelerator)
    } catch {
      /* 已失效 */
    }
    launcherShortcut = null
  }
  for (const candidate of LAUNCHER_SHORTCUTS) {
    let registered = false
    try {
      registered = globalShortcut.register(candidate.accelerator, () => {
        // 先落一行：万一后面窗口没出来，也能分清是"键没送到"还是"窗口出不来"
        writeDesktopLog('info', ['[launcher] hotkey', candidate.label])
        // 和豆包一致：已经开着就再按一次收起，不在前台唤起时换成"唤到前面来"
        if (launcherWindow && !launcherWindow.isDestroyed() && launcherWindow.isVisible() && launcherWindow.isFocused()) {
          hideLauncher()
          return
        }
        void showLauncher().catch((error) => {
          writeDesktopLog('warn', ['[launcher] show failed', String(error?.message || error)])
        })
      })
    } catch {
      registered = false
    }
    if (registered) {
      launcherShortcut = { ...candidate, registered: true }
      writeDesktopLog('info', ['[launcher] shortcut registered', candidate.label])
      return candidate.label
    }
  }
  writeDesktopLog('warn', ['[launcher] shortcut unavailable', LAUNCHER_SHORTCUTS.map((item) => item.label).join(' / ')])
  return ''
}

function notifyResidentMode() {  const message = 'EAB 已收起窗口，后台任务继续运行。点击托盘图标即可恢复。'
  try {
    if (tray && process.platform === 'win32' && typeof tray.displayBalloon === 'function') {
      tray.displayBalloon({ title: 'EAB 仍在后台运行', content: message, iconType: 'info' })
      return
    }
    if (Notification.isSupported()) {
      new Notification({ title: 'EAB 仍在后台运行', body: message, icon: trayIconPath() || undefined }).show()
    }
  } catch {
    // 系统通知被策略禁用时不打断关闭流程。
  }
}

function trayStatusItems() {
  const items = []
  if (activeTaskCount > 0) items.push(`${activeTaskCount} 个任务执行中`)
  if (trayUnreadCount > 0) items.push(`${trayUnreadCount} 条未读提醒`)
  if (serviceHealth.status !== 'online') items.push('服务连接中断')
  return items
}

function currentPreviewProvider(name = '') {
  if (virtualPreviewProvider !== 'local-hidden') {
    throw new Error(`${virtualPreviewProvider} 执行环境尚未启用，当前只有本机隐藏桌面可用`)
  }
  return createLocalHiddenProvider(virtualDesktops, { name })
}

function virtualShareState() {
  if (!virtualShare) return { ok: true, active: false }
  return {
    ok: true,
    active: !virtualShare.stopped,
    sessionId: virtualShare.sessionId,
    viewUrl: virtualShare.viewUrl,
    qrDataUrl: virtualShare.qrDataUrl,
    desktopName: virtualShare.desktopName,
    expiresAt: virtualShare.expiresAt,
    frames: virtualShare.frames,
    errors: virtualShare.errors,
    inputs: virtualShare.inputs,
    lastInputError: virtualShare.lastInputError,
    lastError: virtualShare.lastError,
    controlActive: Boolean(virtualShare.controlActive),
  }
}

async function stopVirtualShare(reason = 'user') {
  const share = virtualShare
  if (!share) return { ok: true, active: false }
  virtualShare = null
  share.stopped = true
  if (share.timer) clearTimeout(share.timer)
  if (share.inputTimer) clearTimeout(share.inputTimer)
  try {
    await bridgeRequest(`api/desktop/observe/sessions/${encodeURIComponent(share.sessionId)}/close`, {
      method: 'POST',
      timeoutMs: 10_000,
      body: { reason: String(reason || 'user').slice(0, 80) },
    })
  } catch (error) {
    writeDesktopLog('warn', ['[virtual-share] close failed', String(error?.message || error)])
  }
  return { ok: true, active: false, sessionId: share.sessionId }
}

async function pumpVirtualShare() {
  const share = virtualShare
  if (!share || share.stopped || share.busy) return
  share.busy = true
  try {
    const frame = await currentPreviewProvider(share.desktopName).frame({
      mode: 'desktop',
      maxDimension: 1280,
    })
    if (!virtualShare || virtualShare !== share || share.stopped) return
    if (!frame?.ok || !frame?.data) throw new Error(String(frame?.error || '抓帧失败'))
    const pushed = await bridgeRequest(`api/desktop/observe/sessions/${encodeURIComponent(share.sessionId)}/frame`, {
      method: 'POST',
      timeoutMs: 12_000,
      body: {
        data: frame.data,
        mime: String(frame.mime || 'image/jpeg'),
        width: Number(frame.width) || 0,
        height: Number(frame.height) || 0,
      },
    })
    const pushedInfo = pushed?.session || pushed
    if (pushedInfo?.control) share.controlActive = Boolean(pushedInfo.control.active)
    if (virtualShare !== share || share.stopped) return
    share.frames += 1
    share.errors = 0
    share.lastError = ''
  } catch (error) {
    if (virtualShare !== share || share.stopped) return
    share.errors += 1
    share.lastError = String(error?.message || error).slice(0, 200)
    if (error?.code === 'UNAUTHORIZED' || error?.httpStatus === 401 || error?.httpStatus === 403) {
      writeDesktopLog('warn', ['[virtual-share] unauthorized, stop sharing'])
      void stopVirtualShare('unauthorized')
      return
    }
    if (error?.httpStatus === 404 || error?.httpStatus === 409) {
      writeDesktopLog('warn', ['[virtual-share] session expired/closed, stop sharing'])
      share.stopped = true
      share.lastError = '共享会话已结束'
      if (virtualShare === share) virtualShare = null
      return
    }
    if (share.errors >= 12) {
      writeDesktopLog('warn', ['[virtual-share] too many frame errors, stop sharing'])
      share.stopped = true
      share.lastError = '连续抓帧失败，已停止共享'
      if (virtualShare === share) virtualShare = null
    }
  } finally {
    share.busy = false
    if (virtualShare === share && !share.stopped) {
      const delay = 450 + Math.min(share.errors, 6) * 300
      share.timer = setTimeout(() => { void pumpVirtualShare() }, delay)
    }
  }
}

async function applyVirtualShareInput(share, input) {
  if (!input || typeof input !== 'object') return
  const name = share.desktopName
  if (input.kind === 'key') {
    await currentPreviewProvider(name).input({
      kind: 'key',
      key: String(input.key || '').slice(0, 20),
      text: String(input.text || ''),
      modifiers: Array.isArray(input.modifiers) ? input.modifiers.slice(0, 4).map(String) : [],
    })
    return
  }
  await currentPreviewProvider(name).input({
    kind: 'pointer',
    action: String(input.action || '').slice(0, 10),
    xRatio: Math.max(0, Math.min(1, Number(input.xRatio) || 0)),
    yRatio: Math.max(0, Math.min(1, Number(input.yRatio) || 0)),
    buttons: Math.max(0, Math.min(3, Number(input.buttons) || 0)),
    detail: Number(input.detail) === 2 ? 2 : 1,
    delta: Math.max(-2400, Math.min(2400, Number(input.delta) || 0)),
    axis: input.axis === 'horizontal' ? 'horizontal' : 'vertical',
  })
}

async function pullVirtualShareInputs() {
  const share = virtualShare
  if (!share || share.stopped || share.inputBusy) return
  if (!share.controlActive) {
    // 没有操作租约时不打服务端；下一帧回包会带回 control.active。
    share.inputTimer = setTimeout(() => { void pullVirtualShareInputs() }, 700)
    return
  }
  share.inputBusy = true
  try {
    const payload = await bridgeRequest(`api/desktop/observe/sessions/${encodeURIComponent(share.sessionId)}/input/pull`, {
      method: 'POST',
      timeoutMs: 8_000,
      body: {},
    })
    const inputs = Array.isArray(payload?.inputs) ? payload.inputs : []
    for (const input of inputs) {
      if (!virtualShare || virtualShare !== share || share.stopped) return
      try {
        await applyVirtualShareInput(share, input)
        share.inputs += 1
        share.lastInputError = ''
      } catch (error) {
        share.lastInputError = String(error?.message || error).slice(0, 200)
        writeDesktopLog('warn', ['[virtual-share] input failed', share.lastInputError])
      }
    }
  } catch (error) {
    if (virtualShare === share && !share.stopped) {
      share.lastInputError = String(error?.message || error).slice(0, 200)
    }
  } finally {
    share.inputBusy = false
    if (virtualShare === share && !share.stopped) {
      share.inputTimer = setTimeout(() => { void pullVirtualShareInputs() }, share.controlActive ? 120 : 700)
    }
  }
}

async function startVirtualShare(desktopName = '') {
  const name = String(desktopName || '').trim() || DEFAULT_VIRTUAL_DESKTOP_NAME
  if (virtualPreviewProvider !== 'local-hidden') {
    throw new Error(`${virtualPreviewProvider} 执行环境尚未启用，不能共享画面`)
  }
  if (!virtualDesktops.has(name)) throw new Error('虚拟桌面还没启动')
  if (virtualShare) await stopVirtualShare('restart')
  const created = await bridgeRequest('api/desktop/observe/sessions', {
    method: 'POST',
    timeoutMs: 15_000,
    body: { desktopName: name, ttlSec: 600 },
  })
  const session = created?.session || created
  if (!session?.id) throw new Error('服务端没有返回共享会话')
  const base = String(process.env.EAB_VIRTUAL_SHARE_PUBLIC_BASE || '').trim() || serverBaseUrl()
  const viewerPath = String(session.viewerPath || `/observe.html?session=${encodeURIComponent(session.id)}`)
  const viewUrl = new URL(viewerPath, base).href
  const share = {
    sessionId: String(session.id),
    desktopName: name,
    viewUrl,
    qrDataUrl: String(session.qrDataUrl || ''),
    expiresAt: Number(session.expiresAt) || 0,
    frames: 0,
    inputs: 0,
    errors: 0,
    lastInputError: '',
    lastError: '',
    busy: false,
    inputBusy: false,
    controlActive: false,
    stopped: false,
    timer: null,
    inputTimer: null,
  }
  virtualShare = share
  try { clipboard.writeText(viewUrl) } catch { /* 剪贴板不可用不影响共享 */ }
  void pumpVirtualShare()
  void pullVirtualShareInputs()
  return virtualShareState()
}

function openVirtualDesktopPreview(desktopName = '', options = {}) {
  const focus = options.focus !== false
  const name = String(desktopName || '').trim() || DEFAULT_VIRTUAL_DESKTOP_NAME
  const provider = normalizeDesktopSessionKind(options.provider)
  const query = `?desktop=${encodeURIComponent(name)}&provider=${encodeURIComponent(provider)}`
  if (virtualPreviewWindow && !virtualPreviewWindow.isDestroyed()) {
    if (virtualPreviewDesktopName !== name || virtualPreviewProvider !== provider) {
      if (virtualShare) void stopVirtualShare('preview-switched')
      virtualPreviewDesktopName = name
      virtualPreviewProvider = provider
      void virtualPreviewWindow.loadURL(`${pathToFileURL(path.join(here, 'virtual-desktop-preview.html')).href}${query}`)
    }
    if (!virtualPreviewWindow.isVisible()) {
      if (focus) virtualPreviewWindow.show()
      else virtualPreviewWindow.showInactive()
    }
    if (focus) virtualPreviewWindow.focus()
    return virtualPreviewWindow
  }
  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 820,
    minHeight: 560,
    backgroundColor: '#f3f4f6',
    title: 'EAB 虚拟桌面',
    icon: trayIconPath() || undefined,
    show: false,
    frame: false,
    roundedCorners: true,
    hasShadow: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, 'virtual-desktop-preview-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  virtualPreviewWindow = win
  virtualPreviewDesktopName = name
  virtualPreviewProvider = provider
  // 预览窗是「人跟 Agent 一起看的那块屏」，它换屏时顶部条也要跟过去。
  attachComputerBarFollow(win)
  let revealed = false
  const reveal = () => {
    if (revealed || win.isDestroyed()) return
    revealed = true
    if (focus) win.show()
    else win.showInactive()
  }
  win.once('ready-to-show', reveal)
  win.on('closed', () => {
    if (virtualPreviewWindow === win) {
      virtualPreviewWindow = null
      virtualPreviewDesktopName = ''
      virtualPreviewProvider = 'local-hidden'
      if (virtualShare) void stopVirtualShare('preview-closed')
    }
  })
  void win.loadURL(`${pathToFileURL(path.join(here, 'virtual-desktop-preview.html')).href}${query}`).then(reveal)
  return win
}

/** Agent 首次进入虚拟桌面时自动把画面摆出来，但不抢用户当前焦点。 */
function revealVirtualDesktopPreview(desktopName) {
  try {
    // D350：应用内右栏面板正在看这块桌面，就不要再凭空弹一个独立窗口。
    if (virtualDesktopWatchers > 0) return
    // Agent 调 virtualCreate 时常不带 desktopName，服务端/宿主会落到默认桌面；
    // 预览 URL 必须也用同一个默认名，否则页面的 input/status 全都会报“还没启动”。
    const name = String(desktopName || '').trim() || DEFAULT_VIRTUAL_DESKTOP_NAME
    const win = openVirtualDesktopPreview(name, { focus: false })
    // showInactive 在刚创建/未聚焦的窗口上偶尔不把窗口抬出来；补两次兜底，仍不抢焦点。
    const show = () => {
      try {
        if (!win || win.isDestroyed()) return
        if (!win.isVisible()) win.showInactive()
      } catch { }
    }
    setTimeout(show, 900)
    setTimeout(show, 2200)
  } catch (error) {
    writeDesktopLog('warn', ['[virtual-desktop] preview auto open failed', String(error?.message || error)])
  }
}

/** 动作名 → 用户看得懂的两个字。Agent 每步都往这里过一遍。 */
const VIRTUAL_DESKTOP_ACTION_LABELS = {
  click: '点击',
  move: '移动',
  drag: '拖动',
  scroll: '滚动',
  type: '输入',
  key: '按键',
  keyDown: '按键',
  keyUp: '按键',
  screenshot: '截屏',
  observe: '观察',
  launch: '启动',
  virtualLaunch: '启动',
  virtualCreate: '建桌面',
  virtualStatus: '读窗口',
  menu: '菜单',
  menuClick: '菜单',
  menuBar: '菜单',
  menuCommand: '菜单',
  window: '切窗口',
  focus: '切窗口',
  axClick: '点控件',
  axInvoke: '调控件',
  axSetValue: '填控件',
  axToggle: '切开关',
  axSelect: '选择',
  axFocus: '聚焦',
  axSnapshot: '读界面',
  axFind: '找控件',
  wait: '等待',
  fsList: '列文件',
  fsRead: '读文件',
  fsWrite: '写文件',
  fsEdit: '改文件',
  waitForChange: '等画面变化',
}

function virtualDesktopActionLabel(action, args) {
  const base = VIRTUAL_DESKTOP_ACTION_LABELS[action] || String(action || '操作')
  const x = Number(args?.x)
  const y = Number(args?.y)
  if ((action === 'click' || action === 'move' || action === 'drag') && Number.isFinite(x) && Number.isFinite(y)) {
    return `${base} ${Math.round(x)},${Math.round(y)}`
  }
  if (action === 'type' && args?.text) return `${base}「${String(args.text).replace(/\s+/g, ' ').slice(0, 18)}」`
  if (action === 'key' && args?.key) return `${base} ${String(args.key).replace(/\s+/g, ' ').slice(0, 20)}`
  if (action === 'scroll' && args?.delta) return `${base} ${args.delta > 0 ? '下滑' : '上滑'}`
  if (action === 'launch' || action === 'virtualLaunch') {
    const tail = String(args?.target || '').split(/[\\/]/).filter(Boolean).pop()
    if (tail) return `${base} ${tail.replace(/\.(exe|lnk)$/i, '').slice(0, 20)}`
  }
  if ((action === 'menu' || action === 'menuClick') && args?.menu) return `${base} ${String(args.menu).slice(0, 20)}`
  if ((action === 'fsList' || action === 'fsRead' || action === 'fsWrite' || action === 'fsEdit') && args?.path) {
    const tail = String(args.path).replace(/\\/g, '/').split('/').filter(Boolean).slice(-2).join('/')
    return `${base} ${tail.slice(0, 28)}`
  }
  if (action === 'focus' || action === 'window') {
    const title = String(args?.window || args?.title || '').slice(0, 20)
    if (title) return `${base} ${title}`
  }
  return base
}

function broadcastVirtualDesktopActivity() {
  if (!virtualPreviewWindow || virtualPreviewWindow.isDestroyed()) return
  try {
    virtualPreviewWindow.webContents.send('eab:vd-agent-activity', {
      action: virtualDesktopAgentActivity.action,
      label: virtualDesktopAgentActivity.label,
      desktopName: virtualDesktopAgentActivity.desktopName,
      sessionId: virtualDesktopAgentActivity.sessionId,
      active: Date.now() - virtualDesktopAgentActivity.at < 12_000,
      paused: Boolean(virtualDesktopAgentActivity.paused),
      takeover: Boolean(virtualDesktopTakeover.sessionId && virtualDesktopTakeover.sessionId === virtualDesktopAgentActivity.sessionId),
    })
  } catch { }
}

/**
 * Agent 动一次虚拟桌面就记一次，并把窗口顶上来。
 * 主窗口常年最大化，只 showInactive 的话预览窗会被压在后面，用户根本看不见 Agent 在干嘛。
 */
function noteVirtualDesktopAgentActivity(action, args, sessionId) {
  virtualDesktopAgentActivity = {
    at: Date.now(),
    action: String(action || ''),
    label: virtualDesktopActionLabel(action, args),
    desktopName: String(args?.desktopName || '').trim() || DEFAULT_VIRTUAL_DESKTOP_NAME,
    sessionId: String(sessionId || virtualDesktopAgentActivity.sessionId || ''),
    paused: virtualDesktopTakeover.sessionId === String(sessionId || ''),
  }
  broadcastVirtualDesktopActivity()
  bumpPreviewWindow()
  // Agent 第一次动这块桌面时把窗口带出来：用户不需要预先打开，也不会错过 Agent 在干什么。
  if (!virtualPreviewWindow || virtualPreviewWindow.isDestroyed()) {
    revealVirtualDesktopPreview(virtualDesktopAgentActivity.desktopName)
  }
  clearTimeout(virtualDesktopAgentTimer)
  virtualDesktopAgentTimer = setTimeout(() => {
    virtualDesktopAgentActivity = { ...virtualDesktopAgentActivity, at: 0, action: '', label: '' }
    broadcastVirtualDesktopActivity()
  }, 12_000)
}

/** Agent 干活期间让预览窗浮在最上层，停手 12 秒后自动撤掉置顶。 */
function bumpPreviewWindow() {
  const win = virtualPreviewWindow
  if (!win || win.isDestroyed()) return
  try {
    if (!win.isVisible()) win.showInactive()
    if (!virtualDesktopTakeover.sessionId) {
      win.setAlwaysOnTop(true, 'floating')
      win.moveTop()
    }
  } catch { }
  clearTimeout(virtualDesktopTopTimer)
  virtualDesktopTopTimer = setTimeout(() => {
    try {
      if (win && !win.isDestroyed()) win.setAlwaysOnTop(false)
    } catch { }
  }, 12_000)
}

/** 用户接管中：同一会话的隔离桌面动作一律退回，不跟用户抢鼠标键盘。 */
function virtualDesktopTakeoverFor(sessionId) {
  const holder = virtualDesktopTakeover.sessionId
  if (!holder) return false
  if (!sessionId) return true
  return holder === String(sessionId)
}

function refreshTrayStatus() {
  if (!tray || tray.isDestroyed?.()) return
  const items = trayStatusItems()
  tray.setToolTip(items.length ? `EAB · ${items.join(' · ')}` : 'EAB 企业智能体')
  const template = []
  if (items.length) {
    template.push({ label: items.join(' · '), enabled: false })
    template.push({ type: 'separator' })
  }
  template.push({ label: '打开 EAB', click: () => showMainWindow() })
  template.push({
    label: 'AI 启动器',
    click: () => {
      void showLauncher().catch((error) => {
        writeDesktopLog('warn', ['[launcher] show failed', String(error?.message || error)])
      })
    },
  })
  template.push({
    label: '虚拟桌面预览',
    click: () => openVirtualDesktopPreview(),
  })
  template.push({ type: 'separator' })
  template.push({
    label: '检查更新',
    click: () => {
      showMainWindow()
      void checkForUpdates({ interactive: true })
    },
  })
  template.push({ type: 'separator' })
  template.push({
    label: '退出 EAB',
    click: () => {
      isQuitting = true
      app.quit()
    },
  })
  trayMenu = Menu.buildFromTemplate(template)
  tray.setContextMenu(trayMenu)
}

function applyActiveTaskCount(raw) {
  const count = Math.max(0, Math.min(99, Math.round(Number(raw) || 0)))
  if (count !== activeTaskCount) activeTaskCount = count
  if (activeTaskCount > 0) {
    if (powerSaveBlockerId === null) {
      try {
        powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
      } catch (error) {
        console.warn('[eab-desktop] power save blocker failed', error)
      }
    }
  } else if (powerSaveBlockerId !== null) {
    try {
      powerSaveBlocker.stop(powerSaveBlockerId)
    } catch {
      // 系统已释放时忽略。
    }
    powerSaveBlockerId = null
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      // 2 表示不确定进度：EAB 只知道还有任务在跑，不虚构百分比。
      mainWindow.setProgressBar(activeTaskCount > 0 ? 2 : -1)
    } catch {
      // 忽略不支持任务栏进度的平台。
    }
  }
  refreshTrayStatus()
}

function releasePowerSaveBlocker() {
  if (powerSaveBlockerId === null) return
  try {
    powerSaveBlocker.stop(powerSaveBlockerId)
  } catch {
    // 退出阶段忽略。
  }
  powerSaveBlockerId = null
}

function syncComputerAwake(enabled) {
  const want = enabled === true
  if (want) {
    if (computerAwakeBlockerId !== null) return
    try {
      computerAwakeBlockerId = powerSaveBlocker.start('prevent-display-sleep')
    } catch (error) {
      console.warn('[eab-desktop] computer awake blocker failed', error)
    }
  } else if (computerAwakeBlockerId !== null) {
    try {
      powerSaveBlocker.stop(computerAwakeBlockerId)
    } catch {
      // 系统已释放时忽略。
    }
    computerAwakeBlockerId = null
  }
}

function applyServiceHealth(payload = {}) {
  serviceHealth = {
    status: payload.status === 'offline' ? 'offline' : 'online',
    message: String(payload.message || '').slice(0, 120),
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setTitle(serviceHealth.status === 'online' ? 'EAB' : 'EAB · 连接中断')
    } catch {
      // 忽略窗口已销毁的边缘情况。
    }
  }
  refreshTrayStatus()
}

function createTray() {
  if (tray || isQuitting) return
  const iconPath = trayIconPath()
  if (!iconPath) return
  const image = nativeImage.createFromPath(iconPath)
  if (image.isEmpty()) return

  tray = new Tray(image)
  tray.setToolTip('EAB 企业智能体')
  refreshTrayStatus()
  // 左键单击和双击都恢复窗口；右键由 setContextMenu 交给系统菜单。
  tray.on('click', () => showMainWindow())
  tray.on('double-click', () => showMainWindow())
}

/**
 * D8：安装器请求退出。走正常 before-quit → shutdownDesktop 收尾：
 * 停终端宿主、落盘标签页与窗口状态、flush 登录态，然后进程退出。
 * 安装器侧会先发这个参数、等进程消失，最后才兜底 taskkill。
 */
function requestInstallerQuit() {
  try {
    console.log('[eab-desktop] installer quit requested')
  } catch {
    // 忽略日志失败。
  }
  isQuitting = true
  setTimeout(() => app.quit(), 80)
}

function shutdownDesktop() {
  if (shutdownStarted) return
  shutdownStarted = true
  if (windowStateTimer) {
    clearTimeout(windowStateTimer)
    windowStateTimer = null
  }
  persistWindowStateNow()
  releasePowerSaveBlocker()
  // D9：启动器与常驻选区助手一起收掉，避免残留 powershell 进程。
  try {
    if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.destroy()
  } catch {
    /* 已销毁 */
  }
  try {
    launcherHelper?.stdin?.write('quit\n')
    launcherHelper?.kill()
  } catch {
    /* 助手已退出 */
  }
  launcherHelper = null
  // 桌面端登录态保存在 Chromium 默认持久会话里；退出前主动落盘，
  // 避免干净退出后下一次启动又回登录页。
  try {
    session.defaultSession.flushStorageData()
    void session.defaultSession.cookies.flushStore().catch(() => {})
  } catch {
    // 会话已销毁或系统正在强制关机时忽略。
  }
  try {
    if (browserViews.size > 0) persistBrowserTabsNow()
  } catch {
    // 退出阶段落盘失败不应拦住进程退出。
  }
  try {
    destroyAllViews()
  } catch {
    // 已销毁时忽略。
  }
  try {
    destroyAllTerminals()
  } catch {
    // 已销毁时忽略。
  }
  stopDesktopBridge()
  if (virtualShare) void stopVirtualShare('app-shutdown')
  if (virtualDesktopSweepTimer) {
    clearInterval(virtualDesktopSweepTimer)
    virtualDesktopSweepTimer = null
  }
  // P2.5：宿主随主进程收掉；宿主退出会关 Job，隐藏桌面里的应用一起被内核杀掉。
  try {
    virtualDesktops.shutdown()
  } catch {
    // 退出路径不抛错
  }
  try {
    stopTerminalHost()
  } catch {
    // 已退出时忽略。
  }
  try {
    if (shortcutRegistered) globalShortcut.unregister(WAKE_SHORTCUT)
    shortcutRegistered = false
  } catch {
    // 退出阶段快捷键注册表已释放时忽略。
  }
  pendingNotificationOpen = null
  if (updateStartupTimer) clearTimeout(updateStartupTimer)
  if (updateTimer) clearInterval(updateTimer)
  if (tray) {
    try {
      tray.destroy()
    } catch {
      // 已销毁时忽略。
    }
    tray = null
  }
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
    indexDir: path.join(DESKTOP_LOG_DIR, '..', 'file-index'),
  })
  return localProjectFs
}

function previewContentType(relPath) {
  const ext = String(relPath || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || ''
  const types = {
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    ico: 'image/x-icon',
    bmp: 'image/bmp',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    wasm: 'application/wasm',
    pdf: 'application/pdf',
  }
  return types[ext] || 'application/octet-stream'
}

function registerLocalPreviewProtocol() {
  // 主窗口和原生网页标签都跑在 persist:eab-web-* 分区里；protocol.handle
  // 必须注册到同一个 Session，否则 WebContentsView 打开 eab-preview 会得到空白页。
  const previewSession = webSession()
  previewSession.protocol.handle('eab-preview', async (request) => {
    try {
      const parsed = new URL(request.url)
      if (String(parsed.hostname || '') !== 'project') {
        return new Response('无效的项目预览地址', { status: 400 })
      }
      const rawParts = String(parsed.pathname || '').split('/').filter(Boolean)
      const projectId = (() => {
        try {
          return decodeURIComponent(rawParts.shift() || '')
        } catch {
          return ''
        }
      })()
      if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) {
        return new Response('无效的项目预览地址', { status: 400 })
      }
      const relPath = rawParts.map((part) => {
        try {
          return decodeURIComponent(part)
        } catch {
          return part
        }
      }).join('/')
      const resolved = ensureLocalProjectFs().resolvePreview(projectId, relPath || '.')
      if (resolved.size > 64 * 1024 * 1024) {
        return new Response('项目文件过大，无法预览', { status: 413 })
      }
      // net.fetch(file://) 不会带 charset，中文 HTML 会被按 Latin-1 解码成乱码；
      // 这里直接读取字节并显式声明 MIME 与 UTF-8。
      const body = await readFile(resolved.filePath)
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': previewContentType(resolved.relPath),
          'cache-control': 'no-store',
        },
      })
    } catch (error) {
      const status = Number(error?.statusCode || error?.status) || 404
      return new Response(String(error?.message || '项目文件不存在'), {
        status: status >= 400 && status <= 599 ? status : 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }
  })
}

function localPreviewPageUrl(projectId, relPath) {
  const id = String(projectId || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(id)) throw new Error('项目标识无效')
  const clean = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  const resolved = ensureLocalProjectFs().resolvePreview(id, clean || '.', { htmlOnly: true })
  const encoded = resolved.relPath.split('/').map((part) => encodeURIComponent(part)).join('/')
  return `eab-preview://project/${encodeURIComponent(id)}/${encoded}`
}

/**
 * 聊天页里的本机媒体（图片/视频/音频）走 eab-media://local/?p=<绝对路径>。
 * 聊天页本身在 http://127.0.0.1:8787，`<video src="file:///D:/…">` 会被同源策略拦，
 * 读成 data URL 又会把整段视频塞进渲染进程内存；这里按 Range 分片返回字节，
 * 播放器能 seek，几十 MB 的视频也不用整段常驻。
 */
const LOCAL_MEDIA_MIME = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
}

/** 能力包产物落在 userData\capabilities 下；正式安装后这是 AppData，得单独放行。 */
function isUnderCapabilityRoot(absPath) {
  try {
    const base = path.resolve(capabilitiesRoot(app.getPath('userData'))).toLowerCase()
    const target = path.resolve(absPath).toLowerCase()
    return target === base || target.startsWith(`${base}${path.sep}`)
  } catch {
    return false
  }
}

function assertLocalMediaPath(raw) {
  const info = assertLocalPreviewPath(raw)
  if (!LOCAL_MEDIA_MIME[info.ext]) throw new Error(`不是可预览的媒体文件：${info.ext || '未知类型'}`)
  return info
}

/**
 * 本机媒体服务：只绑 127.0.0.1 的临时 HTTP 口，路径必须过 assertLocalMediaPath，
 * URL 带本次进程的随机 token。
 *
 * 为什么不用自定义 scheme：Chromium 对 <video>/<audio> 从 http 页面加载自定义 scheme
 * 有 URL 安全检查，直接给 "Media load rejected by URL safety check"（code 4）；
 * 走回环 http 既没有这条限制，Range 也能正常分片。
 */
let localMediaServer = null
let localMediaReady = null
let localMediaToken = ''

function startLocalMediaServer() {
  if (localMediaReady) return localMediaReady
  localMediaToken = crypto.randomBytes(16).toString('hex')
  const server = http.createServer((req, res) => {
    const fail = (status, message) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(message)
    }
    try {
      const parsed = new URL(String(req.url || '/'), 'http://127.0.0.1')
      if (parsed.pathname !== '/media') return fail(404, 'not found')
      if (String(parsed.searchParams.get('k') || '') !== localMediaToken) return fail(403, 'forbidden')
      const info = assertLocalMediaPath(String(parsed.searchParams.get('p') || ''))
      const total = info.stat.size
      const base = {
        'content-type': LOCAL_MEDIA_MIME[info.ext],
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      }
      const range = String(req.headers.range || '').trim()
      const matched = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (matched && (matched[1] || matched[2])) {
        const start = matched[1] ? Number(matched[1]) : Math.max(0, total - Number(matched[2] || 0))
        let end = matched[1] && matched[2] ? Number(matched[2]) : total - 1
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          res.writeHead(416, { ...base, 'content-range': `bytes */${total}` })
          res.end()
          return
        }
        end = Math.min(end, total - 1)
        res.writeHead(206, {
          ...base,
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${total}`,
        })
        createReadStream(info.absPath, { start, end }).pipe(res)
        return
      }
      res.writeHead(200, { ...base, 'content-length': String(total) })
      createReadStream(info.absPath).pipe(res)
    } catch (error) {
      const message = String(error?.message || '本机媒体读取失败')
      fail(/不允许|不存在|无法访问|不是文件/.test(message) ? 403 : 500, message)
    }
  })
  localMediaReady = new Promise((resolve, reject) => {
    server.once('error', (error) => {
      localMediaServer = null
      localMediaReady = null
      reject(error)
    })
    server.listen(0, '127.0.0.1', () => {
      localMediaServer = server
      const address = server.address()
      const base = `http://127.0.0.1:${address.port}`
      console.log(`[eab-desktop] local media server on ${base}`)
      resolve(base)
    })
  })
  return localMediaReady
}

/** 给渲染进程的视频/音频地址；路径先校验，拿不到就抛给前端显示失败提示。 */
async function localMediaUrl(absPath) {
  const info = assertLocalMediaPath(absPath)
  const base = await startLocalMediaServer()
  return `${base}/media?k=${localMediaToken}&p=${encodeURIComponent(info.absPath)}`
}

/* -------------------------------------------------------------------------- */
/* 电脑接管：Agent 通过桌面桥请求鼠标、键盘、窗口和应用操作。                  */
/* 默认关闭；只在用户明确开启当前对话或始终允许后执行。                         */
/* -------------------------------------------------------------------------- */

const COMPUTER_SESSION_TTL_MS = 8 * 60 * 60 * 1000
const COMPUTER_LOG_FILE = path.join(DESKTOP_LOG_DIR, 'computer-control.log')

function computerControlConfig() {
  const stored = readLocalConfig().computerControl
  const value = stored && typeof stored === 'object' ? stored : {}
  const mode = ['off', 'session', 'always'].includes(value.mode) ? value.mode : 'off'
  const sessions = value.sessions && typeof value.sessions === 'object' ? value.sessions : {}
  const clean = {}
  for (const [sessionId, expiresAt] of Object.entries(sessions)) {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) continue
    const expires = Number(expiresAt)
    if (Number.isFinite(expires) && expires > Date.now()) clean[sessionId] = expires
  }
  // 「操作授权：全部允许」是用户在本机会话里点出来的授权，和「电脑接管」分开存：
  // 它只在对应会话有效，且必须由本机 UI 的 IPC 写入，服务端单独把会话改成 allow 不会自动生效。
  const approvals = cleanApprovalExpiries(value.approvals)
  // 暂停位跟着会话授权走：会话过期后暂停也一并作废，免得下次开新对话还停着。
  const pausedRaw = value.paused && typeof value.paused === 'object' ? value.paused : {}
  const paused = {}
  for (const sessionId of Object.keys(pausedRaw)) {
    if (pausedRaw[sessionId] !== true) continue
    // always 档没有 sessions 条目，它的暂停位单独认；session/allow 档只认还没过期的会话。
    if (mode === 'always' || clean[sessionId] || approvals[sessionId]) paused[sessionId] = true
  }
  return { mode, sessions: clean, paused, confirmSensitive: value.confirmSensitive !== false, approvals }
}

// once（仅本次）一次性放行凭证：只存内存，不落本地配置；动作收口即核销，进程重启自动清空。
let oneShotGrants = {}

function computerControlState(sessionId = '', approvalMode = '', oneShotGrantId = '') {
  const config = computerControlConfig()
  const target = String(sessionId || '').trim()
  const expiresAt = target ? Number(config.sessions[target] || 0) : 0
  const normalizedApproval = String(approvalMode || '').trim().toLowerCase()
  // 操作授权必须两头对齐：本轮请求确实来自胶囊（allow / smart），且用户在这台机器上为同一会话登记过。
  const { override: approvalOverride, trust: approvalTrust, expiresAt: approvalExpiresAt } = resolveComputerApprovalOverride({
    approvalMode: normalizedApproval,
    approvals: config.approvals,
    sessionId: target,
  })
  // once 一次性凭证：grantId 命中内存表、会话一致、未过期且未核销才放行。
  const { override: oneShotOverride, grantId: activeOneShotGrantId, expiresAt: oneShotExpiresAt } = resolveOneShotGrant({
    grantId: oneShotGrantId,
    oneShotGrants,
    sessionId: target,
  })
  const enabled = config.mode === 'always' || (config.mode === 'session' && expiresAt > Date.now()) || approvalOverride || oneShotOverride
  return {
    mode: config.mode,
    enabled,
    sessionEnabled: expiresAt > Date.now(),
    approvalOverride,
    approvalTrust: approvalOverride ? approvalTrust : '',
    oneShotOverride,
    oneShotGrantId: oneShotOverride ? activeOneShotGrantId : null,
    approvalMode: normalizedApproval || 'smart',
    approvalExpiresAt: approvalOverride ? approvalExpiresAt : 0,
    oneShotExpiresAt: oneShotOverride ? oneShotExpiresAt : 0,
    paused: Boolean(target && config.paused[target]),
    expiresAt: expiresAt || 0,
    sessionId: target,
    ttlHours: COMPUTER_SESSION_TTL_MS / 3_600_000,
    confirmSensitive: config.confirmSensitive !== false,
    authorization: oneShotOverride
      ? '仅本次（一次性授权）'
      : approvalOverride
        ? (approvalTrust === 'smart' ? '按需确认（操作授权）' : '完全访问（操作授权）')
        : config.mode === 'always'
          ? '长期授权（始终允许）'
          : expiresAt > Date.now()
            ? '本次对话授权'
            : '未授权',
  }
}

function setComputerControl(payload = {}) {
  const mode = ['off', 'session', 'always'].includes(payload.mode) ? payload.mode : 'off'
  const sessionId = String(payload.sessionId || '').trim()
  const previous = computerControlConfig()
  const next = {
    mode,
    sessions: mode === 'session' ? { ...previous.sessions } : {},
    // 关掉接管时连暂停位、操作授权一起清空；always 档也保留自己的暂停位。
    paused: mode === 'off' ? {} : { ...previous.paused },
    approvals: mode === 'off' ? {} : { ...previous.approvals },
    confirmSensitive: typeof payload.confirmSensitive === 'boolean' ? payload.confirmSensitive : previous.confirmSensitive !== false,
  }
  if (mode === 'session') {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) {
      throw new Error('当前对话还没有会话标识，无法开启本次对话接管')
    }
    next.sessions[sessionId] = Date.now() + COMPUTER_SESSION_TTL_MS
    // 从「关闭」重新开本次对话接管时清掉暂停位：用户点的是“开”，不该顺手把刹车踩着。
    if (previous.mode === 'off') delete next.paused[sessionId]
  }
  writeLocalConfig({ computerControl: next })
  if (mode === 'off') oneShotGrants = {}
  // 关掉接管时顶部条没有存在意义，直接收起；其它档位把结论推给条。
  if (mode === 'off') hideComputerBar()
  else pushComputerBarState()
  syncComputerAwake(computerControlState(sessionId).enabled)
  try {
    mainWindow?.webContents?.send('eab:computer-control-changed')
  } catch {
    // 窗口关闭时不广播
  }
  return computerControlState(sessionId)
}

/**
 * 「操作授权」胶囊在本机会话里点选后，把它登记成电脑动作的显式授权。
 * 两档都登记，但记下是哪一档：按需确认（smart）只放行按需确认请求，
 * 完全访问（allow）才放行完全访问；服务端把会话远程调档也不会让登记档跟着升。
 */
function setComputerApproval(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim()
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) {
    throw new Error('当前对话还没有会话标识，无法登记操作授权')
  }
  const allow = payload.allow === true
  const mode = String(payload.mode || '').trim().toLowerCase() === 'smart' ? 'smart' : 'allow'
  const previous = computerControlConfig()
  const next = {
    mode: previous.mode,
    sessions: { ...previous.sessions },
    paused: { ...previous.paused },
    approvals: { ...previous.approvals },
    confirmSensitive: previous.confirmSensitive !== false,
  }
  if (allow) next.approvals[sessionId] = { expiresAt: Date.now() + COMPUTER_SESSION_TTL_MS, mode: mode === 'smart' ? 'smart' : 'allow' }
  else delete next.approvals[sessionId]
  writeLocalConfig({ computerControl: next })
  // 授权档位变更也进审计日志：排查「界面显示完全访问、本机登记却是指按需确认」时能直接看写入顺序。
  logComputerAction(sessionId, { action: allow ? 'grant-approval' : 'revoke-approval', approvalMode: mode }, { ok: true })
  if (allow) syncComputerAwake(true)
  try {
    mainWindow?.webContents?.send('eab:computer-control-changed')
  } catch {
    // 窗口关闭时不广播
  }
  return computerControlState(sessionId, allow ? mode : '')
}

/**
 * 登记 once（仅本次）一次性放行凭证：只存内存，不落本地配置。
 * 由前端 decide 回调经 preload 桥下发；凭证绑定会话，短 TTL，动作收口即核销。
 */
function setComputerOneShot(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim()
  const grantId = String(payload.grantId || '').trim()
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(sessionId) || !grantId) {
    throw new Error('会话标识或一次性凭证缺失，无法登记仅本次授权')
  }
  const ttlMs = Number(payload.ttlMs)
  const expiresAt = Date.now() + (Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 60_000)
  oneShotGrants = cleanOneShotGrants(oneShotGrants)
  oneShotGrants[grantId] = { sessionId, expiresAt, consumed: false }
  syncComputerAwake(true)
  return computerControlState(sessionId, 'once', grantId)
}

/** 核销一次性凭证：本次动作收口后调用，核销后同一张凭证不能再放行下一条动作。 */
function consumeOneShotGrant(grantId) {
  const id = String(grantId || '').trim()
  if (!id || !oneShotGrants[id]) return
  oneShotGrants[id].consumed = true
}

/**
 * 状态条上的「暂停 / 继续」。暂停只挂起动作，不改授权档位：
 * 下一条电脑动作在桥里被拦下并返回 status=paused，模型据此停下来问用户。
 */
function setComputerPause(payload = {}) {
  const sessionId = String(payload.sessionId || '').trim()
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) {
    throw new Error('当前对话还没有会话标识，无法暂停电脑接管')
  }
  const paused = payload.paused === true
  const previous = computerControlConfig()
  const next = {
    mode: previous.mode,
    sessions: { ...previous.sessions },
    paused: { ...previous.paused },
    approvals: { ...previous.approvals },
    confirmSensitive: previous.confirmSensitive !== false,
  }
  if (paused) {
    if (!previous.sessions[sessionId] && previous.mode !== 'always' && !previous.approvals[sessionId]) {
      throw new Error('这个对话还没有接管授权，先开启再暂停')
    }
    next.paused[sessionId] = true
  } else {
    delete next.paused[sessionId]
  }
  writeLocalConfig({ computerControl: next })
  // 顶部控制条与主窗口胶囊同源：任一处切暂停，另一处立刻跟着变。
  syncComputerBarPaused(paused)
  // 虚拟桌面预览窗的头顶状态位也要跟着走：条上按了暂停，那扇窗里就该看到「已暂停」。
  if (virtualDesktopAgentActivity.sessionId) {
    virtualDesktopAgentActivity = { ...virtualDesktopAgentActivity, paused }
    broadcastVirtualDesktopActivity()
  }
  try {
    mainWindow?.webContents?.send('eab:computer-control-changed')
  } catch {
    // 窗口关闭时不广播
  }
  // 顶部控制条也要立刻反映同一结论：暂停位、授权档位都是一处改、处处一致。
  pushComputerBarState()
  return computerControlState(sessionId)
}

/* -------------------------------------------------------------------------- */
/* D353 屏幕顶部「电脑接管」控制条                                              */
/* -------------------------------------------------------------------------- */

const COMPUTER_BAR_WIDTH = 520
const COMPUTER_BAR_HEIGHT = 44
// 停手 20 秒后自动收起：条只兜住「Agent 正在动手」这段时间，不当常驻面板。
const COMPUTER_BAR_IDLE_MS = 20_000

let computerBarWindow = null
let computerBarSessionId = ''
let computerBarDetail = ''
let computerBarIdleTimer = null
let computerBarDisplayHooked = false
let computerBarRepositionTimer = null
let computerBarTickTimer = null
// 这一轮接管已经做了几步、从什么时候开始算：条上给「第几步 · 已多久」，用户一眼知道节奏。
let computerBarSteps = 0
let computerBarStartedAt = 0
// 当前这条动作是不是打在隔离桌面（虚拟桌面）上：只有那块桌面的动作才吃「接管」。
let computerBarIsolated = false
// 已经挂过移动监听的目标窗口：同一条只挂一次，避免开合多次后监听器堆叠。
const computerBarFollowTargets = new WeakSet()

function computerBarState() {
  const sessionId = computerBarSessionId
  const state = sessionId ? computerControlState(sessionId) : computerControlState()
  const takeover = Boolean(sessionId && virtualDesktopTakeover.sessionId === sessionId)
  return {
    ok: true,
    visible: Boolean(computerBarWindow && !computerBarWindow.isDestroyed() && computerBarWindow.isVisible()),
    paused: Boolean(state.paused),
    enabled: Boolean(state.enabled),
    // 接管期间 Agent 已被实体拦住，暂停位没有意义；两枚按钮互斥，界面只留「交还」。
    canPause: Boolean(state.enabled) && Boolean(sessionId) && !takeover,
    canTakeover: Boolean(sessionId) && computerBarIsolated,
    takeover,
    authorization: state.authorization,
    mode: state.mode,
    label: computerBarDetail,
    steps: computerBarSteps,
    elapsedMs: computerBarStartedAt ? Date.now() - computerBarStartedAt : 0,
    sessionId,
    liveChanging: liveFrameFresh(sessionId, 2600),
  }
}

/** 主屏顶部居中；副屏插拔、改分辨率后跟着回位。 */
/**
 * 条跟着「人正在用的那块屏」走，而不是死钉主屏：
 * 有虚拟桌面预览窗时跟它（Agent 就在那块屏上动手），否则跟主窗口，都没有才落回主屏。
 */
function computerBarDisplay() {
  const candidates = []
  if (virtualPreviewWindow && !virtualPreviewWindow.isDestroyed()) candidates.push(virtualPreviewWindow)
  if (mainWindow && !mainWindow.isDestroyed()) candidates.push(mainWindow)
  for (const target of candidates) {
    try {
      const bounds = target.getBounds()
      if (!bounds || bounds.width <= 0) continue
      const display = screen.getDisplayMatching(bounds)
      if (display) return display
    } catch { }
  }
  return screen.getPrimaryDisplay()
}

function positionComputerBar() {
  const win = computerBarWindow
  if (!win || win.isDestroyed()) return
  try {
    const display = computerBarDisplay()
    const area = display.workArea || display.bounds
    win.setBounds({
      x: Math.round(area.x + (area.width - COMPUTER_BAR_WIDTH) / 2),
      y: Math.round(area.y + 12),
      width: COMPUTER_BAR_WIDTH,
      height: COMPUTER_BAR_HEIGHT,
    })
  } catch { }
}

/** 窗口换屏 / 拖到副屏时条要跟过去；拖动期间节流，别每帧都 setBounds。 */
function attachComputerBarFollow(target) {
  if (!target || target.isDestroyed?.() || computerBarFollowTargets.has(target)) return
  computerBarFollowTargets.add(target)
  const schedule = () => {
    clearTimeout(computerBarRepositionTimer)
    computerBarRepositionTimer = setTimeout(() => positionComputerBar(), 180)
  }
  try { target.on('move', schedule) } catch { }
  try { target.on('resize', schedule) } catch { }
}

function pushComputerBarState() {
  const win = computerBarWindow
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send('eab:computer-bar-state-changed', computerBarState())
  } catch { }
}

function ensureComputerBarWindow() {
  if (computerBarWindow && !computerBarWindow.isDestroyed()) return computerBarWindow
  const win = new BrowserWindow({
    width: COMPUTER_BAR_WIDTH,
    height: COMPUTER_BAR_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: true,
    title: 'EAB 电脑接管',
    webPreferences: {
      preload: path.join(here, 'computer-bar-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  computerBarWindow = win
  // screen-saver 级别才压得住最大化的主窗口和全屏应用；normal 级会被它们盖住。
  try { win.setAlwaysOnTop(true, 'screen-saver') } catch { }
  try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }) } catch { }
  win.on('closed', () => {
    if (computerBarWindow === win) computerBarWindow = null
    clearTimeout(computerBarIdleTimer)
    computerBarIdleTimer = null
  })
  win.once('ready-to-show', () => { pushComputerBarState() })
  if (!computerBarDisplayHooked) {
    computerBarDisplayHooked = true
    screen.on('display-metrics-changed', () => positionComputerBar())
    screen.on('display-added', () => positionComputerBar())
    screen.on('display-removed', () => positionComputerBar())
  }
  attachComputerBarFollow(mainWindow)
  void win.loadURL(pathToFileURL(path.join(here, 'computer-bar.html')).href)
  return win
}

function showComputerBar(sessionId, detail) {
  const id = String(sessionId || computerBarSessionId || '')
  if (!id) return
  computerBarSessionId = id
  if (typeof detail === 'string') computerBarDetail = detail.slice(0, 40)
  const win = ensureComputerBarWindow()
  positionComputerBar()
  if (!win.isVisible()) {
    // showInactive：Agent 正在别的应用里打字，条不能把它顶下去。
    win.showInactive()
  }
  // 秒级心跳：条上「已多久」得自己走，不能只在动作到来时跳一次。
  if (!computerBarTickTimer) {
    computerBarTickTimer = setInterval(() => {
      if (computerBarWindow && !computerBarWindow.isDestroyed() && computerBarWindow.isVisible()) pushComputerBarState()
    }, 1000)
  }
  pushComputerBarState()
}

/** Agent 每动一次就喂一次：条出现、细节刷新、空闲计时重置。 */
function noteComputerBarActivity(sessionId, action, args, options = {}) {
  let detail = String(action || '')
  try {
    detail = virtualDesktopActionLabel(String(action || ''), args || {})
  } catch { }
  // 只有打在隔离桌面上的动作才给「接管」：本机屏幕上的动作接管没有落点。
  computerBarIsolated = options.isolated === undefined
    ? Boolean(args && (args.desktopName || args.virtual === true))
    : Boolean(options.isolated)
  // 换了对话就重新计步与计时，不要把上一场的节奏带到这一场。
  if (String(sessionId || '') !== String(computerBarSessionId || '')) {
    computerBarSteps = 0
    computerBarStartedAt = 0
  }
  if (!computerBarStartedAt) computerBarStartedAt = Date.now()
  computerBarSteps += 1
  showComputerBar(sessionId, detail)
  clearTimeout(computerBarIdleTimer)
  computerBarIdleTimer = setTimeout(() => {
    // 暂停着就留着：用户要能看见「已暂停」并点继续。
    const pausedNow = Boolean(computerControlConfig().paused[String(computerBarSessionId || '')])
    if (pausedNow) return
    // 接管着也留着：方向盘在用户手里，条是「交还」的唯一系统级入口。
    if (virtualDesktopTakeover.sessionId) return
    hideComputerBar()
  }, COMPUTER_BAR_IDLE_MS)
}

/** 暂停态变化也要让条跟着动：暂停时留着，恢复后 20 秒无动作再收。 */
function syncComputerBarPaused(paused) {
  if (!computerBarWindow || computerBarWindow.isDestroyed()) return
  if (!computerBarSessionId) return
  clearTimeout(computerBarIdleTimer)
  computerBarIdleTimer = null
  if (paused) {
    if (!computerBarWindow.isVisible()) showComputerBar(computerBarSessionId, computerBarDetail)
    pushComputerBarState()
    return
  }
  pushComputerBarState()
  computerBarIdleTimer = setTimeout(() => hideComputerBar(), COMPUTER_BAR_IDLE_MS)
}

function hideComputerBar() {
  clearTimeout(computerBarIdleTimer)
  computerBarIdleTimer = null
  clearInterval(computerBarTickTimer)
  computerBarTickTimer = null
  computerBarDetail = ''
  computerBarIsolated = false
  computerBarSteps = 0
  computerBarStartedAt = 0
  const win = computerBarWindow
  if (win && !win.isDestroyed() && win.isVisible()) win.hide()
}

function isComputerBarClient(event) {
  return Boolean(computerBarWindow && !computerBarWindow.isDestroyed() && event.sender === computerBarWindow.webContents)
}

function isComputerControlAllowed(sessionId) {
  const allowed = computerControlState(sessionId).enabled
  // 真正要动手的那一刻再确保屏幕没睡，避免设备卡里开着接管但屏幕早灭了。
  if (allowed) syncComputerAwake(true)
  return allowed
}

function logComputerAction(sessionId, args, outcome) {
  try {
    mkdirSync(DESKTOP_LOG_DIR, { recursive: true })
    const entry = {
      at: new Date().toISOString(),
      sessionId: String(sessionId || ''),
      action: String(args?.action || ''),
      x: args?.x ?? null,
      y: args?.y ?? null,
      toX: args?.toX ?? null,
      toY: args?.toY ?? null,
      key: args?.key ? String(args.key).slice(0, 80) : null,
      target: args?.target ? String(args.target).slice(0, 300) : null,
      window: args?.window ? String(args.window).slice(0, 200) : null,
      ref: args?.ref ? String(args.ref).slice(0, 20) : null,
      option: args?.option ? String(args.option).slice(0, 80) : null,
      displayId: args?.displayId ?? null,
      observe: args?.observe === true,
      textChars: typeof args?.text === 'string' ? args.text.length : null,
      // 授权档位随日志留档：被闸门拦下的那一条能直接看出是「用户没开」还是「请求没带档位」。
      approval: args?.approvalMode ? String(args.approvalMode).slice(0, 16) : null,
      oneShot: args?.oneShotGrantId ? true : null,
      desktop: args?.desktop ? String(args.desktop).slice(0, 12) : null,
      duplicate: args?.duplicate === true || outcome?.duplicate === true,
      retried: outcome?.retriedOnce === true,
      ok: outcome?.ok === true,
      error: outcome?.error
        ? String(outcome.error.message || outcome.error).slice(0, 300)
        : null,
    }
    appendFileSync(COMPUTER_LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    // 审计日志写入失败不影响操作本身
  }
}

// D359：动作走常驻宿主。原来每条动作现起一次 pwsh（实测 3.7s 固定开销），
// 现在首次拉起之后一条动作只要几十毫秒；宿主起不来才退回下面的一次性 CLI。
let computerActionHost = null

function noteComputerHost(message) {
  try {
    appendFileSync(
      COMPUTER_LOG_FILE,
      `${JSON.stringify({
        at: new Date().toISOString(),
        kind: 'host',
        message: String(message || '').slice(0, 300),
      })}\n`,
      'utf8',
    )
  } catch {
    // 日志写失败不影响动作
  }
}

/**
 * D366：宿主启动的历史。落进本机配置（和 desktopPrefs 同一份文件，但独立一个键），
 * 只记「最慢一次启动」与次数，用来把启动时限按机器实际情况放宽——固定 20 秒在慢机器上会一直踩线。
 */
function computerHostBootStats() {
  const raw = readLocalConfig().computerHostBoot
  const value = raw && typeof raw === 'object' ? raw : {}
  return {
    slowestBootMs: Number(value.slowestBootMs) > 0 ? Number(value.slowestBootMs) : 0,
    lastBootMs: Number(value.lastBootMs) > 0 ? Number(value.lastBootMs) : 0,
    boots: Number(value.boots) > 0 ? Math.floor(Number(value.boots)) : 0,
    failures: Number(value.failures) > 0 ? Math.floor(Number(value.failures)) : 0,
    lastBootAt: typeof value.lastBootAt === 'string' ? value.lastBootAt : '',
  }
}

function computerHostBootTimeout() {
  // 环境变量优先，方便真机压测时直接钉住某一档。
  const forced = Number(process.env.EAB_HOST_BOOT_TIMEOUT_MS)
  if (forced > 0) return forced
  return adaptiveBootTimeoutMs(computerHostBootStats().slowestBootMs)
}

function recordComputerHostBoot(info) {
  if (!info || typeof info !== 'object') return
  const stats = computerHostBootStats()
  const next = info.ok
    ? {
      slowestBootMs: Math.max(stats.slowestBootMs, Number(info.ms) || 0),
      lastBootMs: Number(info.ms) || 0,
      boots: stats.boots + 1,
      failures: stats.failures,
      lastBootAt: new Date().toISOString(),
    }
    : {
      slowestBootMs: stats.slowestBootMs,
      lastBootMs: stats.lastBootMs,
      boots: stats.boots + 1,
      failures: stats.failures + 1,
      lastBootAt: new Date().toISOString(),
    }
  try {
    writeLocalConfig({ computerHostBoot: next })
  } catch { /* 记录失败不影响动作 */ }
}

function computerHost() {
  if (computerActionHost) return computerActionHost
  computerActionHost = createComputerHostManager({
    helperPath: path.join(here, 'computer-control.ps1'),
    resolveShell: terminalPowerShellSpec,
    log: noteComputerHost,
    // D365：启动单独给宽时限，慢启动就地重来，别一超时就把活儿甩给一次性 CLI 重编译一遍。
    bootTimeoutMs: 20_000,
    // D366：时限按机器历史自适应（最慢一次 × 2.5，夹在 20–60 秒）。
    resolveBootTimeout: computerHostBootTimeout,
    onBoot: recordComputerHostBoot,
    bootAttempts: Number(process.env.EAB_HOST_BOOT_ATTEMPTS) || 2,
    // 刚启动失败过就先走一次性 CLI，别让每条动作都白等一个启动时限。
    bootCooldownMs: Number(process.env.EAB_HOST_BOOT_COOLDOWN_MS) >= 0
      ? Number(process.env.EAB_HOST_BOOT_COOLDOWN_MS)
      : 30_000,
    // 仅自检：人为拖慢启动，验证「慢启动时排队等宿主，而不是立刻降级」。
    bootDelayMs: Number(process.env.EAB_HOST_BOOT_DELAY_MS) || 0,
  })
  return computerActionHost
}

async function runComputerHelper(payload, timeoutMs = 20_000) {
  try {
    return await computerHost().execute(payload, timeoutMs)
  } catch (error) {
    if (error?.code !== HOST_UNAVAILABLE) throw error
    // 只有「动作还没发出去」才允许回退，发出去之后再失败不重放，避免同一个点击被执行两次。
    // D365：宿主已经自己重试过启动轮，到这里说明真的起不来（脚本缺失/PowerShell 被拦），
    // 才退回一次性 CLI——它是最后兜底，不是「慢一点就换路」。
    noteComputerHost(`宿主启动重试后仍不可用，退回一次性 CLI：${error.message || error}`)
    return runComputerHelperOnce(payload, timeoutMs)
  }
}

function runComputerHelperOnce(payload, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const helper = path.join(here, 'computer-control.ps1')
    if (!existsSync(helper)) {
      reject(new Error('电脑接管组件缺失，请重新安装 EAB'))
      return
    }
    const powerShell = terminalPowerShellSpec()
    if (!powerShell.ok) {
      reject(new Error(powerShell.error || '没有找到可用的 PowerShell'))
      return
    }
    const shell = powerShell.file || process.env.EAB_POWERSHELL || 'powershell.exe'
    const child = spawn(shell, [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy', 'Bypass',
      '-File', helper,
    ], { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let finished = false
    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      try { child.kill() } catch { /* 已退出 */ }
      reject(new Error('电脑操作超时'))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += String(chunk || '') })
    child.stderr.on('data', (chunk) => { stderr += String(chunk || '') })
    child.on('error', (error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      const text = stdout.trim()
      if (!text) {
        reject(new Error(stderr.trim() || `电脑操作组件退出异常（${code}）`))
        return
      }
      try {
        resolve(JSON.parse(text.split(/\r?\n/).pop()))
      } catch {
        reject(new Error(`电脑操作返回格式无效：${text.slice(0, 300)}`))
      }
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

// P2.5：独立桌面从「每次动作现起 helper」提升为「一个桌面一个常驻宿主」。
// virtualCreate / virtualLaunch / virtualStatus / virtualClose 走宿主；
// 其余 isolated 动作仍由 computer-control.ps1 执行，但先确保宿主已建好 Job，
// 这样后起的应用都会被 KILL_ON_JOB_CLOSE 收口。宿主不可用时退回原 helper，
// 不让旧路径因为新组件缺失直接失效。
const VIRTUAL_DESKTOP_ACTIONS = new Set([
  'virtualCreate',
  'virtualLaunch',
  'virtualStatus',
  'virtualProbe',
  'virtualClose',
])

// 本地静态自检：宿主未启动时不新起进程，只核对打包资源是否齐全，运行时能力矩阵等宿主起来后再 probe。
function probeLocalVirtualDesktop() {
  const resourceFiles = [
    'virtual-desktop-host.ps1',
    'virtual-desktop-manager.mjs',
    'virtual-desktop-preview.html',
    'virtual-desktop-preview-preload.cjs',
    'computer-control.ps1',
  ]
  const resources = Object.fromEntries(resourceFiles.map((file) => [file, existsSync(path.join(here, file))]))
  return {
    ok: Object.values(resources).every(Boolean),
    desktop: 'isolated',
    desktopOpen: false,
    explorerAvailable: null,
    uiaAvailable: null,
    resources,
    platform: process.platform,
    limits: [
      '宿主未启动；桌面/Explorer/UIA 运行时能力需建立虚拟桌面后读取',
      '隐藏桌面不是安全沙箱，无文件/网络隔离',
      'Store/UWP 应用进不了隐藏桌面',
      '无任务栏/开始菜单',
    ],
  }
}

function isIsolatedDesktop(args) {
  return String(args?.desktop || '').trim().toLowerCase() === 'isolated'
}

/** 不驱动鼠标键盘、不启动应用的动作：用户接管虚拟桌面时仍然放行，方便 Agent 继续读画面等交还。 */
const COMPUTER_READONLY_ACTIONS = new Set([
  'recall',
  'memoryStats',
  'screenshot',
  'observe',
  'axSnapshot',
  'axFind',
  'status',
  // 枚举窗口只是读一遍当前桌面有什么，不动鼠标键盘：接管期间 Agent 也要能看现场。
  'windows',
  'virtualStatus',
  'virtualProbe',
  'virtualFrame',
  'wait',
  // 文件只读动作不动鼠标键盘，接管期间照样可以看：用户接管时 Agent 至少还能读现状。
  'fsList',
  'fsRead',
  // 等画面变化只看不动手：用户接管时 Agent 仍可继续等画面。
  'waitForChange',
  // D360 可见层：画光标、框重点，不动鼠标键盘，接管期间照常画给用户看。
  'pointer',
  'annotate',
  'pointerHide',
  'overlayStatus',
])

async function runComputerAction(action, args, sessionId, timeoutMs = 20_000) {
  const name = args?.desktopName
  // 用户按了「接管」就把方向盘交给人：驱动类动作直接退回，让模型自己等用户交还。
  // 但只读动作（看窗口、截屏、读文件、画光标）不抢鼠标键盘，接管期间照样放行——
  // 不然 Agent 连「现在桌面长什么样」都读不到，交还后也没法接着干。
  if (isIsolatedDesktop(args) && virtualDesktopTakeoverFor(sessionId) && !COMPUTER_READONLY_ACTIONS.has(action)) {
    return {
      ok: false,
      error: {
        status: 'blocked',
        message: '用户已经从 EAB 手里接管了这块虚拟桌面',
        hint: '先停手，等用户在虚拟桌面窗口里点「交还」后再继续；期间可以先说明你在等什么。',
      },
    }
  }
  if (action === 'virtualCreate' || action === 'virtualLaunch' || isIsolatedDesktop(args)) {
    noteVirtualDesktopAgentActivity(action, args, sessionId)
  }
  if (VIRTUAL_DESKTOP_ACTIONS.has(action)) {
    // status/close 在宿主没开时仍走原 helper：它们要能读到/清掉旧路径留下的桌面。
    if (action === 'virtualStatus' && !virtualDesktops.has(name)) {
      return runComputerHelper({ ...args, action, sessionId }, timeoutMs)
    }
    if (action === 'virtualClose' && !virtualDesktops.has(name)) {
      return runComputerHelper({ ...args, action, sessionId }, timeoutMs)
    }
    if (action === 'virtualCreate') {
      try {
        const result = await virtualDesktops.create(name, args)
        revealVirtualDesktopPreview(name)
        return result
      } catch {
        // 打包漏文件 / PowerShell 起不来时仍按旧 helper 建桌面；这时没有 Job 收口，属于降级。
        const result = await runComputerHelper({ ...args, action, sessionId }, timeoutMs)
        revealVirtualDesktopPreview(name)
        return result
      }
    }
    if (action === 'virtualLaunch') {
      try {
        const result = await virtualDesktops.launch(name, args)
        revealVirtualDesktopPreview(name)
        return result
      } catch {
        const result = await runComputerHelper({ ...args, action, sessionId }, timeoutMs)
        revealVirtualDesktopPreview(name)
        return result
      }
    }
    if (action === 'virtualStatus') {
      const result = await virtualDesktops.status(name)
      // 叠加本地管理器的空闲派生状态：idle/idleForMs 用于预览与设置页提示，不依赖宿主回包。
      const meta = virtualDesktops.list().find((s) => s.name === virtualDesktops.normalizeName(name))
      if (meta) {
        result.idle = meta.idle
        result.idleForMs = meta.idleForMs
        if (!result.hostPid) result.hostPid = meta.pid
      }
      if (Number(result?.windowCount) > 0) revealVirtualDesktopPreview(name)
      return result
    }
    if (action === 'virtualProbe') {
      // 只读自检：宿主已存在就读运行时矩阵，未启动则回本地静态资源核对，不新起宿主。
      const explicitName = String(args?.desktopName || '').trim()
      if (!explicitName) {
        // 设置页不带桌面名。宿主是按桌面名分开放的，只认默认名的话，Agent 用过别的名字后
        // 这里会一直回「宿主未启动」；改成读最近活跃的那个宿主，读到的就是真实运行时。
        const active = virtualDesktops.list()
          .filter((item) => virtualDesktops.has(item.name))
          .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))[0]
        if (active) {
          const result = await virtualDesktops.probe(active.name)
          return { ...result, desktopName: active.name }
        }
        return probeLocalVirtualDesktop()
      }
      if (virtualDesktops.has(name)) return virtualDesktops.probe(name)
      return probeLocalVirtualDesktop()
    }
    if (action === 'virtualClose') return virtualDesktops.close(name)
  }
  if (isIsolatedDesktop(args)) {
    try {
      await virtualDesktops.ensure(name)
      revealVirtualDesktopPreview(name)
    } catch {
      // 宿主起不来时保持旧路径可用；没有 Job 收口是降级，不是把动作直接判死。
    }
  }
  return runComputerHelper({ ...args, action, sessionId }, timeoutMs)
}

// 截屏默认主显示器，也允许按 displayId 指定副屏；maxDimension 控制最长边，
// 4K/超宽屏会等比缩小，避免 PNG base64 超过服务端请求体上限。
// 返回的截图坐标可直接用于 click/move/drag，业务层不需要再换算 DPI。
async function captureDesktopScreenshot(options = {}) {
  const allDisplays = screen.getAllDisplays()
  const requestedId = String(options.displayId ?? '').trim()
  const primary = screen.getPrimaryDisplay()
  const display = requestedId
    ? allDisplays.find((item) => String(item.id) === requestedId) || primary
    : primary
  const scale = Number(display.scaleFactor) || 1
  const physicalWidth = Math.max(640, Math.round(display.size.width * scale))
  const physicalHeight = Math.max(480, Math.round(display.size.height * scale))
  const maxDimension = Math.min(3840, Math.max(960, Number(options.maxDimension) || 2560))
  const fit = Math.min(1, maxDimension / physicalWidth, maxDimension / physicalHeight)
  const width = Math.max(480, Math.round(physicalWidth * fit))
  const height = Math.max(360, Math.round(physicalHeight * fit))
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
    fetchWindowIcons: false,
  })
  const displayIndex = allDisplays.findIndex((item) => item.id === display.id)
  const source = sources.find((item) => String(item.display_id || '') === String(display.id))
    || sources[displayIndex]
    || sources[0]
  if (!source) throw new Error('没有可用的屏幕画面')
  const image = source.thumbnail
  const size = image.getSize()
  // PNG 截屏带整屏 UI 文字，2560×1440 转 base64 能到 8MB；超过 1.2MB 就改 JPEG，
  // 读屏对轻微压缩不敏感，但请求体大小和端到端时延差一大截。
  const png = image.toPNG()
  const asJpeg = png.length > 1_200_000
  const encoded = asJpeg ? image.toJPEG(82) : png
  return {
    ok: true,
    screenshotBase64: encoded.toString('base64'),
    screenshotMime: asJpeg ? 'image/jpeg' : 'image/png',
    screenshotWidth: size.width,
    screenshotHeight: size.height,
    physicalWidth,
    physicalHeight,
    maxDimension,
    display: {
      id: display.id,
      scaleFactor: scale,
      width: display.size.width,
      height: display.size.height,
    },
    displays: allDisplays.map((item) => ({
      id: item.id,
      primary: item.id === primary.id,
      scaleFactor: Number(item.scaleFactor) || 1,
      x: item.bounds.x,
      y: item.bounds.y,
      width: item.bounds.width,
      height: item.bounds.height,
    })),
  }
}

// 独立桌面（P2）的画面由 helper 用 PrintWindow 从隐藏桌面窗口截，不是桌面捕获。
// 这里把 helper 的扁平回包翻译成和 captureDesktopScreenshot 一样的形状，
// 好让 rememberComputerCapture / mapComputerPoint 继续把「截图坐标」还原成屏幕坐标。
function isolatedCapture(raw) {
  const width = Math.max(1, Number(raw.displayWidth) || Number(raw.screenshotWidth) || 1)
  const height = Math.max(1, Number(raw.displayHeight) || Number(raw.screenshotHeight) || 1)
  const originX = Number(raw.originX) || 0
  const originY = Number(raw.originY) || 0
  return {
    ok: true,
    isolated: true,
    desktop: 'isolated',
    windowId: raw.windowId ?? null,
    title: raw.title || '',
    screenshotBase64: raw.screenshotBase64,
    screenshotMime: raw.screenshotMime || 'image/png',
    screenshotWidth: Number(raw.screenshotWidth) || width,
    screenshotHeight: Number(raw.screenshotHeight) || height,
    physicalWidth: width,
    physicalHeight: height,
    display: { id: 'isolated', scaleFactor: 1, width, height },
    displays: [{ id: 'isolated', primary: false, scaleFactor: 1, x: originX, y: originY, width, height }],
  }
}

// 同一个 action 有两套画面来源：默认桌面用 Electron desktopCapturer，
// 独立桌面必须走 helper（隐藏桌面不在屏幕捕获范围内）。
async function captureComputerShot(args, sessionId) {
  if (String(args?.desktop || '').trim() !== 'isolated') {
    return captureDesktopScreenshot({ displayId: args?.displayId, maxDimension: args?.maxDimension })
  }
  const raw = await runComputerHelper({
    action: 'screenshot',
    sessionId,
    desktop: 'isolated',
    desktopName: args?.desktopName,
    windowId: args?.windowId,
    window: args?.window,
    maxDimension: args?.maxDimension,
  }, 30_000)
  if (!raw?.ok) {
    const message = String(raw?.error || '独立桌面截图失败')
    const error = new Error(message)
    error.computerStatus = 'internal'
    throw error
  }
  return isolatedCapture(raw)
}

// 截屏返回的是缩放后的图像像素；PowerShell 的 SetCursorPos 在 DPI 虚拟化下按 DIP 工作。
// 记住最近一次截图的换算比例，把模型给出的截图坐标还原成 DIP 再操作鼠标。
let lastComputerCapture = null

function rememberComputerCapture(sessionId, capture) {
  lastComputerCapture = {
    sessionId,
    displayId: capture.display?.id,
    screenshotWidth: capture.screenshotWidth,
    screenshotHeight: capture.screenshotHeight,
    displayWidth: capture.display?.width,
    displayHeight: capture.display?.height,
    originX: capture.displays?.find((item) => item.id === capture.display?.id)?.x ?? 0,
    originY: capture.displays?.find((item) => item.id === capture.display?.id)?.y ?? 0,
  }
}

// ── 电脑记忆（D361）────────────────────────────────────────
// Agent 见过的画面按「画面变了才存」落盘，之后「三分钟前那个报错窗口写了什么」可以按时间段回捞。
// 只在电脑接管开着的时候写，且默认只落在本机 logs 隔壁的 computer-memory 目录。
const COMPUTER_MEMORY_DIR = path.join(DESKTOP_LOG_DIR, '..', 'computer-memory')
const COMPUTER_MEMORY_MIN_GAP_MS = 12_000
const COMPUTER_MEMORY_EDGE = 1280
const COMPUTER_MEMORY_ACTIONS = new Set(['recall', 'memoryStats'])

function computerMemoryPref() {
  const raw = readLocalConfig().computerMemory
  // 没写过配置就是开：这是「能不能回看刚才的屏幕」的能力，默认给上，关掉时顺手清空。
  return { enabled: !(raw && raw.enabled === false) }
}

const computerMemoryStore = createComputerMemory({ dir: COMPUTER_MEMORY_DIR, log: writeDesktopLog })
const computerMemoryLastPrint = new Map()

let memoryForeground = { at: 0, title: '', pid: 0, pending: false }

/** 前台窗口标题只用来给记忆帧打标签：8 秒最多问一次宿主，问不到就留空，不阻塞任何动作。 */
function refreshMemoryForeground() {
  if (memoryForeground.pending || Date.now() - memoryForeground.at < 8000) return
  memoryForeground = { ...memoryForeground, pending: true }
  runComputerHelper({ action: 'windows', limit: 8 }, 8000)
    .then((reply) => {
      const list = Array.isArray(reply?.result?.windows)
        ? reply.result.windows
        : (Array.isArray(reply?.windows) ? reply.windows : [])
      const active = list.find((item) => item && item.active) || list[0]
      memoryForeground = {
        at: Date.now(),
        title: String(active?.title || ''),
        pid: Number(active?.pid) || 0,
        pending: false,
      }
    })
    .catch(() => {
      memoryForeground = { ...memoryForeground, at: Date.now(), pending: false }
    })
}

/**
 * 写一帧进电脑记忆。同一画面（指纹相同、且在最小间隔内）不重复写，
 * 静态屏幕不会把磁盘写满；编码只做 1280 长边 JPEG(70)，一帧约 60–120KB。
 */
function rememberComputerMemoryFrame(sessionId, capture, source) {
  try {
    if (!computerMemoryPref().enabled) return
    if (!capture || !capture.screenshotBase64) return
    const image = nativeImage.createFromBuffer(Buffer.from(capture.screenshotBase64, 'base64'))
    if (image.isEmpty()) return
    const size = image.getSize()
    const edge = Math.max(size.width, size.height) || 1
    const fit = edge > COMPUTER_MEMORY_EDGE ? COMPUTER_MEMORY_EDGE / edge : 1
    const scaled = fit < 1
      ? image.resize({ width: Math.max(1, Math.round(size.width * fit)), height: Math.max(1, Math.round(size.height * fit)), quality: 'good' })
      : image
    const print = frameFingerprint(scaled)
    const key = String(sessionId || '')
    const last = computerMemoryLastPrint.get(key)
    if (last && sameFingerprint(last.print, print) && Date.now() - last.at < COMPUTER_MEMORY_MIN_GAP_MS) return
    const buffer = scaled.toJPEG(70)
    computerMemoryLastPrint.set(key, { print, at: Date.now() })
    refreshMemoryForeground()
    const scaledSize = scaled.getSize()
    const result = computerMemoryStore.record({
      ts: Date.now(),
      buffer,
      sessionId: key,
      width: scaledSize.width,
      height: scaledSize.height,
      windowTitle: memoryForeground.title,
      pid: memoryForeground.pid,
      source: String(source || 'capture'),
      print: crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 16),
    })
    if (!result.ok) writeDesktopLog('warn', ['[memory] 落盘失败', String(result.reason || '')])
  } catch (error) {
    // 记忆是旁路：写失败绝不能影响正在跑的动作
    writeDesktopLog('warn', ['[memory] 写入异常', String(error?.message || error)])
  }
}

function runComputerMemoryAction(action, args = {}, sessionId = '') {
  if (action === 'memoryStats') {
    return { ...computerMemoryStore.stats(), enabled: computerMemoryPref().enabled }
  }
  const toTs = Number(args.toTs) || Date.now()
  const fromTs = Number(args.fromTs) || toTs - 15 * 60 * 1000
  const limit = Math.max(1, Math.min(12, Number(args.limit) || 4))
  const found = computerMemoryStore.query({
    fromTs,
    toTs,
    limit,
    windowTitle: args.windowTitle,
    sessionId,
  })
  const frames = []
  for (const entry of found.entries) {
    const bytes = computerMemoryStore.readBytes(entry)
    if (!bytes) {
      computerMemoryStore.forgetMissed(entry)
      continue
    }
    frames.push({
      at: new Date(entry.ts).toISOString(),
      ts: entry.ts,
      windowTitle: entry.title,
      pid: entry.pid,
      width: entry.width,
      height: entry.height,
      screenshotMime: 'image/jpeg',
      screenshotBase64: bytes.toString('base64'),
    })
  }
  return {
    fromTs,
    toTs,
    matched: found.matched,
    brokenLines: found.brokenLines,
    frames,
    enabled: computerMemoryPref().enabled,
    note: frames.length
      ? undefined
      : found.matched
        ? '这些记录的画面文件已经不在了（可能被清空或超出保留期）'
        : '这段时间没有记录到画面；开着电脑接管、屏幕有变化时才会存帧',
  }
}

// ── 画面变化门（D358）────────────────────────────────────────
// 回合制的最大浪费是「睡固定时间再截一张」：睡短了没渲染完，睡长了白等。
// 这里改成先比画面指纹——同一块屏缩到 64×36 再逐像素比，变到阈值立刻返回，
// 也可以反过来等画面「稳住」（页面加载完、动画停了）。
const COMPUTER_WATCH_ACTIONS = new Set(['waitForChange'])
const frameFingerprints = new Map()
let computerFrameSeq = 0
const WATCH_GRID_WIDTH = 64
const WATCH_GRID_HEIGHT = 36

function frameFingerprint(image) {
  const small = image.resize({ width: WATCH_GRID_WIDTH, height: WATCH_GRID_HEIGHT, quality: 'good' })
  return small.toBitmap()
}

// 逐像素比亮度差；菜单栏时钟、光标闪烁这类单格抖动不算「画面变了」。
function fingerprintChangeRatio(prev, current) {
  if (!prev || !current || prev.length !== current.length) return 1
  const total = WATCH_GRID_WIDTH * WATCH_GRID_HEIGHT
  let changed = 0
  for (let i = 0; i < prev.length; i += 4) {
    const delta = Math.abs(prev[i] - current[i]) + Math.abs(prev[i + 1] - current[i + 1]) + Math.abs(prev[i + 2] - current[i + 2])
    if (delta >= 36) changed += 1
  }
  return changed / total
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

async function runComputerWatch(args, sessionId) {
  const timeoutMs = clampNumber(args.timeoutMs, 200, 8000, 2500)
  const pollMs = clampNumber(args.pollMs, 120, 1500, 320)
  const minRatio = clampNumber(args.minRatio, 0.002, 0.9, 0.02)
  const until = String(args.until || 'change').trim().toLowerCase() === 'settle' ? 'settle' : 'change'
  const displayId = args.displayId
  // 轮询用 1280 长边就够看变化和取坐标，比默认 2560 省一半编码时间；显式传了 maxDimension 就照传。
  const maxDimension = args.maxDimension ? args.maxDimension : 1280
  const key = `display:${displayId || 'primary'}`
  const startedAt = Date.now()
  let baseline = frameFingerprints.get(key) || null
  let stablePolls = 0
  let polls = 0
  let ratio = 0
  let changed = false
  let settled = false
  let shot = null
  while (true) {
    shot = await captureDesktopScreenshot({ displayId, maxDimension })
    polls += 1
    computerFrameSeq += 1
    const print = frameFingerprint(nativeImage.createFromBuffer(Buffer.from(shot.screenshotBase64, 'base64')))
    if (!baseline) {
      baseline = print
      frameFingerprints.set(key, print)
    } else {
      ratio = fingerprintChangeRatio(baseline, print)
      frameFingerprints.set(key, print)
      if (until === 'change' && ratio >= minRatio) {
        changed = true
        break
      }
      if (until === 'settle') {
        if (ratio < minRatio) {
          stablePolls += 1
          // 连续两帧都几乎不动才算稳住：单帧静止可能只是动画的一帧。
          if (stablePolls >= 2) {
            settled = true
            break
          }
        } else {
          stablePolls = 0
        }
      }
    }
    if (Date.now() - startedAt >= timeoutMs) break
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  const elapsedMs = Date.now() - startedAt
  const payload = {
    ...shot,
    ok: true,
    until,
    changed,
    settled,
    changeRatio: Number(ratio.toFixed(4)),
    elapsedMs,
    polls,
    frameSeq: computerFrameSeq,
    minRatio,
    note: changed
      ? '画面已经变了，按这张新截图取坐标'
      : settled
        ? '画面已经稳住，按这张截图取坐标'
        : '到时间画面也没达到阈值，可能一直在动或根本没动，按这张截图判断下一步',
  }
  if (args.withShot === false) {
    delete payload.screenshotBase64
  }
  logComputerAction(sessionId, { action: 'waitForChange', ...args }, { ok: true, result: { changed, settled, elapsedMs, polls, changeRatio: payload.changeRatio } })
  return payload
}

// ── 运行期持续看屏（D362）────────────────────────────────────
// 回合制的另一处浪费：Agent 在「想」的那几十秒里，屏幕往往已经变了（应用起完了、页面加载完了、
// 报错弹窗跳出来了），但下一次 screenshot 只能给「现在」，模型多半还会再补一条 waitForChange。
// 这里在电脑任务进行中按 500ms 采样一帧 1280 长边的画面，变化超阈值就推进 liveFrame 槽（只留最新一帧）：
// 下一次 screenshot 若「最近一次采样确认」距今 < 800ms 且指纹与上次交出去的图不同，直接用槽里这一帧，
// 画面也比「思考开始时」更新。没有变化就不走缓存，免得给模型一张过期的图。
const LIVE_FRAME_TTL_MS = 800
const LIVE_FRAME_EDGE = 1600      // 交给模型看屏的那一帧长边：1280 读中文太小
const LIVE_WATCH_THUMB_EDGE = 640 // 只算指纹的缩略图长边：便宜
const LIVE_WATCH_INTERVAL_MS = 700 // 画面在动时的采样间隔
const LIVE_WATCH_SLOW_INTERVAL_MS = 1400 // 静下来之后的退避间隔
const LIVE_WATCH_BACKOFF_AFTER_MS = 8000 // 连续这么久没变化就退避
const LIVE_WATCH_STOP_AFTER_MS = 20_000
const LIVE_WATCH_MIN_RATIO = 0.02

const liveFrames = new Map()       // sessionId -> { at, capture, print, ratio, frameSeq }
const liveWatchers = new Map()     // sessionId -> { timer, lastActivityAt, lastPrint, busy, captures, changes }
const screenshotPrints = new Map() // sessionId -> 上一次交给模型的那张图的指纹

function liveFrameFresh(sessionId, withinMs = 2000) {
  const slot = liveFrames.get(String(sessionId || ''))
  if (!slot) return false
  return Date.now() - slot.at <= withinMs
}

// 判定「是不是同一画面」不能用逐字节相等：槽里的指纹来自原图缩略图，
// 交给模型的那一帧是 JPEG 重编码过的，字节必然不同。用变化比例判等才稳。
const SAME_FRAME_RATIO = 0.004
function sameFingerprint(a, b) {
  if (!a || !b || a.length !== b.length) return false
  return fingerprintChangeRatio(a, b) < SAME_FRAME_RATIO
}

function fingerprintOfCapture(capture) {
  try {
    return frameFingerprint(nativeImage.createFromBuffer(Buffer.from(capture.screenshotBase64, 'base64')))
  } catch {
    return null
  }
}

/**
 * 采样只要一张小缩略图：指纹在缩略图上算，变了才编码。
 * 每 500ms 走一次 captureDesktopScreenshot 的代价在「每帧都 PNG+base64」上，
 * 空闲时那部分纯属白烧 CPU，所以这里绕开编码。
 */
async function liveThumbnail(displayId, maxEdge = LIVE_FRAME_EDGE) {
  const allDisplays = screen.getAllDisplays()
  const requestedId = String(displayId ?? '').trim()
  const primary = screen.getPrimaryDisplay()
  const display = requestedId
    ? allDisplays.find((item) => String(item.id) === requestedId) || primary
    : primary
  const scale = Number(display.scaleFactor) || 1
  const physicalWidth = Math.max(640, Math.round(display.size.width * scale))
  const physicalHeight = Math.max(480, Math.round(display.size.height * scale))
  const maxDimension = Math.max(320, Number(maxEdge) || LIVE_FRAME_EDGE)
  const fit = Math.min(1, maxDimension / physicalWidth, maxDimension / physicalHeight)
  const width = Math.max(480, Math.round(physicalWidth * fit))
  const height = Math.max(360, Math.round(physicalHeight * fit))
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
    fetchWindowIcons: false,
  })
  const displayIndex = allDisplays.findIndex((item) => item.id === display.id)
  const source = sources.find((item) => String(item.display_id || '') === String(display.id))
    || sources[displayIndex]
    || sources[0]
  if (!source) throw new Error('没有可用的屏幕画面')
  return { image: source.thumbnail, display, allDisplays, primary, physicalWidth, physicalHeight, maxDimension }
}

/** 变化命中时才把这一帧编成截图回包，字段和 captureDesktopScreenshot 对齐，坐标换算才通用。 */
function liveCapture(thumb) {
  const encoded = thumb.image.toJPEG(82)
  const size = thumb.image.getSize()
  return {
    ok: true,
    screenshotBase64: encoded.toString('base64'),
    screenshotMime: 'image/jpeg',
    screenshotWidth: size.width,
    screenshotHeight: size.height,
    physicalWidth: thumb.physicalWidth,
    physicalHeight: thumb.physicalHeight,
    maxDimension: thumb.maxDimension,
    display: {
      id: thumb.display.id,
      scaleFactor: Number(thumb.display.scaleFactor) || 1,
      width: thumb.display.size.width,
      height: thumb.display.size.height,
    },
    displays: thumb.allDisplays.map((item) => ({
      id: item.id,
      primary: item.id === thumb.primary.id,
      scaleFactor: Number(item.scaleFactor) || 1,
      x: item.bounds.x,
      y: item.bounds.y,
      width: item.bounds.width,
      height: item.bounds.height,
    })),
  }
}

/**
 * 每 700ms 抓一次整屏缩略图并不便宜：实测主进程要占掉约 7% 单核。
 * 画面一直在动的时候保持 700ms，连续 8s 没变化就退到 1400ms，
 * 一旦又有变化立刻回快档 —— 真要跟手的时候不拖，闲下来不烧 CPU。
 */
function scheduleLiveTick(watcher) {
  if (watcher.stopped) return
  const quietSince = watcher.lastChangeAt || watcher.startedAt || Date.now()
  const quiet = Date.now() - quietSince > LIVE_WATCH_BACKOFF_AFTER_MS
  const delay = quiet ? LIVE_WATCH_SLOW_INTERVAL_MS : LIVE_WATCH_INTERVAL_MS
  watcher.interval = delay
  watcher.timer = setTimeout(() => { void liveWatchTick(watcher).finally(() => scheduleLiveTick(watcher)) }, delay)
  if (watcher.timer.unref) watcher.timer.unref()
}

async function liveWatchTick(watcher) {
  if (watcher.busy) return
  // 任务结束 30s 就停采样：常驻采样和电池、风扇过不去，只在这段任务里开
  if (Date.now() - watcher.lastActivityAt >= LIVE_WATCH_STOP_AFTER_MS) {
    stopLiveWatch(watcher.sessionId, 'idle')
    return
  }
  // 暂停或用户接管期间不采样：屏幕是人在动，采了也用不上
  const state = computerControlState(watcher.sessionId)
  if (state.paused || virtualDesktopTakeoverFor(watcher.sessionId)) return
  watcher.busy = true
  try {
    // 采样这一档只用来算指纹：640 长边抓一次比 1600 便宜一个数量级，
    // 空闲时每 700ms 都要走一遍，档位开大了主进程直接烧到 12% 单核。
    const thumb = await liveThumbnail(watcher.displayId, LIVE_WATCH_THUMB_EDGE)
    watcher.captures += 1
    const print = frameFingerprint(thumb.image)
    if (!print) return
    if (!watcher.lastPrint) {
      watcher.lastPrint = print
      return
    }
    const ratio = fingerprintChangeRatio(watcher.lastPrint, print)
    watcher.lastPrint = print
    const existing = liveFrames.get(watcher.sessionId)
    if (ratio < LIVE_WATCH_MIN_RATIO) {
      // 画面没变：槽里的帧仍然是当前画面，把「已确认时刻」往前推一格。
      // 有效期跟采样器活着走，而不是跟变化那一刻走 —— 否则思考结束后再截图基本都超时，这个功能等于没用。
      if (existing) existing.checkedAt = Date.now()
      return
    }
    watcher.changes += 1
    watcher.lastChangeAt = Date.now()
    computerFrameSeq += 1
    // 变化命中是少数事件，这时候才多抓一张交付档给模型看
    let shot = thumb
    try {
      shot = await liveThumbnail(watcher.displayId, LIVE_FRAME_EDGE)
    } catch {
      shot = thumb
    }
    liveFrames.set(watcher.sessionId, {
      at: Date.now(),
      checkedAt: Date.now(),
      capture: liveCapture(shot),
      print,
      ratio: Number(ratio.toFixed(4)),
      frameSeq: computerFrameSeq,
    })
    rememberComputerMemoryFrame(watcher.sessionId, liveFrames.get(watcher.sessionId)?.capture, 'live')
    // 顶部条只改状态点颜色（桌面端不加提示语），所以这里只推一次状态
    pushComputerBarState()
  } catch {
    // 采样失败不能打断正在跑的任务
  } finally {
    watcher.busy = false
  }
}

/** Agent 每动一次就续一次命；同一个会话只留一个采样器。 */
function touchLiveWatch(sessionId) {
  const id = String(sessionId || '')
  if (!id) return
  const existing = liveWatchers.get(id)
  if (existing) {
    existing.lastActivityAt = Date.now()
    return
  }
  const watcher = {
    sessionId: id,
    timer: null,
    lastActivityAt: Date.now(),
    lastPrint: null,
    lastChangeAt: 0,
    startedAt: Date.now(),
    stopped: false,
    busy: false,
    captures: 0,
    changes: 0,
  }
  scheduleLiveTick(watcher)
  liveWatchers.set(id, watcher)
}

function stopLiveWatch(sessionId, reason = '') {
  const id = String(sessionId || '')
  const watcher = liveWatchers.get(id)
  if (!watcher) return
  watcher.stopped = true
  clearTimeout(watcher.timer)
  liveWatchers.delete(id)
  liveFrames.delete(id)
  screenshotPrints.delete(id)
  if (reason) {
    writeDesktopLog('info', ['[live-watch] stop', id, reason, String(watcher.captures) + ' captures / ' + String(watcher.changes) + ' changes'])
  }
  pushComputerBarState()
}

function stopAllLiveWatches(reason) {
  for (const id of Array.from(liveWatchers.keys())) {
    stopLiveWatch(id, reason)
  }
}

function mapComputerPoint(args, xKey, yKey, sessionId) {
  const capture = lastComputerCapture
  if (!capture) return
  // 截图是按会话记的：另一个会话的画面比例不能拿来换算这个会话的坐标。
  if (sessionId && capture.sessionId !== sessionId) return
  const x = Number(args[xKey])
  const y = Number(args[yKey])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  args[xKey] = Math.round(capture.originX + (x * capture.displayWidth) / capture.screenshotWidth)
  args[yKey] = Math.round(capture.originY + (y * capture.displayHeight) / capture.screenshotHeight)
}

// ── 桌面动作幂等 ─────────────────────────────────────────
// 规则全部放在 computer-idempotency.mjs（纯函数，可单测），这里只持有按会话隔离的短期记录。
let computerActionTrace = createComputerActionTrace()

function computerActionNeedsConfirmation(action, args) {
  if (action === 'launch') return true
  // 独立桌面里起应用的风险和前台 launch 一样：都要用户点头，只是不占他的桌面
  if (action === 'virtualLaunch') return true
  if (action === 'virtualCreate') return Boolean(String(args.target || '').trim())
  return action === 'window' && String(args.state || '') === 'close'
}

async function confirmComputerAction(action, args) {
  const isLaunch = action === 'launch' || action === 'virtualLaunch' || action === 'virtualCreate'
  const target = String(args.target || '').slice(0, 300)
  const windowRef = String(args.window || args.windowId || args.pid || '').slice(0, 120)
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
  const options = {
    type: 'warning',
    buttons: ['拒绝', '允许'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'EAB 电脑接管确认',
    message: isLaunch ? '允许 Agent 启动这个应用吗？' : '允许 Agent 关闭这个窗口吗？',
    detail: isLaunch
      ? `${target}${args.arguments ? `\n参数：${String(args.arguments).slice(0, 500)}` : ''}`
      : `窗口：${windowRef || '当前目标窗口'}`,
    checkboxLabel: '以后不再确认高危操作（可在设置重新开启）',
  }
  const result = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options)
  if (result.response !== 1) return false
  if (result.checkboxChecked === true) {
    const current = computerControlConfig()
    writeLocalConfig({
      computerControl: {
        ...current,
        confirmSensitive: false,
      },
    })
    try {
      mainWindow?.webContents.send('eab:computer-control-changed')
    } catch {
      // 设置页刷新失败不影响已确认的动作
    }
  }
  return true
}

/**
 * 「按需确认」档里由助手自己发起的确认：模型判断这一步拿不准，就调 action=confirm
 * 让你点头，同一次动作链继续。默认按钮放在「取消」，没看清就按回车不会误放。
 */
async function confirmComputerStep(reason, detail) {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
  const options = {
    type: 'question',
    buttons: ['取消', '允许'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'EAB 需要你确认',
    message: reason || '允许 Agent 继续这一步本机操作吗？',
    detail: detail || '',
  }
  const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
  return result.response === 1
}

// 电脑接管里的文件动作：不碰鼠标键盘，直接在本机项目工作区里读、列、写。
// 落点只有「已绑定的本机项目」或「本会话临时引用根」两条路，没有就拒绝——绝不在系统盘上乱写。
const COMPUTER_FS_ACTIONS = new Set(['fsList', 'fsRead', 'fsWrite', 'fsEdit'])

function resolveComputerFsRoot(args, sessionId) {
  const fsApi = ensureLocalProjectFs()
  const projectId = String((args && args.projectId) || '').trim()
  if (projectId && fsApi.bindings[projectId]) {
    return { rootRealPath: fsApi.bindings[projectId], projectId, scope: 'project' }
  }
  const ref = fsApi.resolveLocalRef(sessionId)
  if (ref && ref.rootRealPath) return { rootRealPath: ref.rootRealPath, projectId: '', scope: 'conversation' }
  return null
}

async function runComputerFsAction(action, args, sessionId) {
  const root = resolveComputerFsRoot(args, sessionId)
  if (!root) {
    return {
      ok: false,
      error: {
        status: 'no_workspace',
        message: '这个对话还没有可用的本机项目工作区',
        hint: '先给对话选一个本机项目（或在对话里引用一个本机文件夹），再让我读写文件；没有工作区时我不会直接写到系统盘上。',
      },
    }
  }
  const indexDir = path.join(DESKTOP_LOG_DIR, '..', 'file-index')
  const rawPath = String(args.path || '').trim()
  const opId = String(args.opId || '').trim() || `fs_${Date.now().toString(36)}`
  try {
    if (action === 'fsList') {
      const listing = listEntries(root.rootRealPath, rawPath, {
        depth: Number(args.depth ?? 1),
        limit: Math.min(400, Math.max(1, Number(args.limit ?? 200))),
      })
      return {
        ok: true,
        result: {
          scope: root.scope,
          root: root.rootRealPath,
          path: listing.path,
          truncated: listing.truncated,
          total: listing.total,
          entries: listing.entries.slice(0, 200).map((entry) => ({
            name: entry.name,
            path: entry.path,
            type: entry.type,
            size: entry.size,
          })),
        },
      }
    }
    if (action === 'fsRead') {
      const read = readText(root.rootRealPath, rawPath, {
        offset: args.offset,
        limit: args.limit,
      })
      return { ok: true, result: { scope: root.scope, root: root.rootRealPath, ...read } }
    }
    if (action === 'fsWrite') {
      if (args.text === undefined) {
        return {
          ok: false,
          error: { status: 'invalid', message: 'action=fsWrite 需要 text', hint: '把要写入的完整文本放进 text。' },
        }
      }
      const written = writeText(root.rootRealPath, rawPath, String(args.text ?? ''), { indexDir, opId })
      return {
        ok: true,
        result: { scope: root.scope, root: root.rootRealPath, ...written },
      }
    }
    if (action === 'fsEdit') {
      // 局部改：edits 数组，每项 { find, replace, occurrence? }；只给一对 find/replace 时自动包一条。
      const edits = Array.isArray(args.edits)
        ? args.edits
        : (args.find !== undefined ? [{ find: args.find, replace: args.replace ?? '' }] : null)
      if (!edits || edits.length === 0) {
        return {
          ok: false,
          error: {
            status: 'invalid',
            message: 'action=fsEdit 需要 edits（每项含 find 与 replace）',
            hint: '按原文精确匹配替换：edits: [{ find: "旧文本", replace: "新文本" }]；要只改第 N 处就加 occurrence: N。',
          },
        }
      }
      const edited = editText(root.rootRealPath, rawPath, edits, { indexDir, opId })
      return {
        ok: true,
        result: { scope: root.scope, root: root.rootRealPath, ...edited },
      }
    }
    return { ok: false, error: { status: 'invalid', message: `不支持的文件动作：${action}` } }
  } catch (error) {
    return {
      ok: false,
      error: {
        status: String(error?.status || 'invalid'),
        message: String(error?.message || '文件动作失败'),
        hint: String(error?.hint || ''),
      },
    }
  }
}

async function executeComputerBridgeJob(job) {
  const args = job?.args && typeof job.args === 'object' ? job.args : {}
  const action = String(args.action || 'status').trim()
  const sessionId = String(args.sessionId || '')
  const approvalMode = String(args.approvalMode || '').trim().toLowerCase()
  const oneShotGrantId = String(args.oneShotGrantId || '')
  const state = computerControlState(sessionId, approvalMode, oneShotGrantId)
  // once 一次性凭证：本次 job 收口（成功 / 失败 / 暂停 / 拒绝 / 无效）后核销；status 只读不消耗。
  const grantIdToConsume = state.oneShotOverride ? state.oneShotGrantId : null
  if (action === 'status') {
    let runtime = {}
    try {
      runtime = await runComputerHelper({ ...args, action: 'status', sessionId })
    } catch {
      // 授权状态单独可读；运行态读取失败时仍返回开关状态。
    }
    const primary = screen.getPrimaryDisplay()
    const displays = screen.getAllDisplays().map((item) => ({
      id: item.id,
      primary: item.id === primary.id,
      scaleFactor: Number(item.scaleFactor) || 1,
      x: item.bounds.x,
      y: item.bounds.y,
      width: item.bounds.width,
      height: item.bounds.height,
    }))
    return {
      ok: true,
      result: {
        ...state,
        // enabled 才是实际授权结果：mode=always 时长期有效，sessionEnabled 只是“本次对话单次授权”的标记，
        // approvalOverride 是「按需确认 / 完全访问」在本机登记后的会话级放行。
        authorized: state.enabled === true,
        authorization: state.authorization,
        platform: process.platform,
        deviceName: os.hostname(),
        cursor: runtime.cursor || null,
        foreground: runtime.foreground || null,
        displays,
      },
    }
  }
  // 助手自己发起的确认：只弹一次对话框，不消耗一次性凭证，也不受授权闸门限制（它本身不执行任何动作）。
  if (action === 'confirm') {
    const reason = String(args.reason || '').trim().slice(0, 400)
    const detail = String(args.detail || '').trim().slice(0, 800)
    const allowed = await confirmComputerStep(reason, detail)
    const outcome = {
      ok: true,
      result: {
        allowed,
        approvalMode: state.approvalMode,
        hint: allowed ? '用户点了允许，可以继续这一步。' : '用户点了取消，停下来说明并等新指令，不要换着法子重试。',
      },
    }
    logComputerAction(sessionId, args, outcome)
    return outcome
  }
  if (!state.enabled) {
    const outcome = {
      ok: false,
      error: {
        status: 'forbidden',
        message: '电脑接管未开启',
        hint: '请在 EAB 输入区把「操作授权」设为「按需确认」或「完全访问」，或在设置 → 客户端开启“本次对话”/“始终允许”；前两档对本机当前会话直接生效。',
        // 把本机判定依据带回去：用户报「明明开了还被拒」时能直接分辨是没登记上、还是请求没带档位。
        detail: `本机档位=${state.mode}；本会话登记=${state.approvalOverride || state.sessionEnabled ? state.authorization : '无'}；本次请求档位=${approvalMode || '未携带'}`,
      },
    }
    logComputerAction(sessionId, args, outcome)
    return outcome
  }
  if (state.paused) {
    // 用户在状态条上踩了刹车：动作一律不发到 helper，如实告诉模型别重试。
    const outcome = {
      ok: false,
      error: {
        status: 'paused',
        message: '用户暂停了电脑接管',
        hint: '先停下来问用户要不要继续；用户点「继续」后同一件事可以接着做，不要重试这条动作。',
      },
    }
    logComputerAction(sessionId, args, outcome)
    consumeOneShotGrant(grantIdToConsume)
    return outcome
  }
  // D352：用户在虚拟桌面上按了「接管」，这块桌面就交给人工；Agent 的驱动类动作一律退回，
  // 只放行读画面/读状态的只读动作，免得一边显示“你已接管”一边还在动鼠标。
  if (isIsolatedDesktop(args) && virtualDesktopTakeoverFor(sessionId) && !COMPUTER_READONLY_ACTIONS.has(action)) {
    const outcome = {
      ok: false,
      error: {
        status: 'blocked',
        message: '用户已经从 EAB 手里接管了这块虚拟桌面',
        hint: '先停手，等用户在虚拟桌面窗口里点「交还」后再继续；期间可以先说明你在等什么，不要重试这条动作。',
      },
    }
    logComputerAction(sessionId, args, outcome)
    consumeOneShotGrant(grantIdToConsume)
    return outcome
  }
  // Agent 真的动手了：顶部控制条出现并刷新当前动作，用户随时能暂停或停止。
  touchLiveWatch(sessionId)
  noteComputerBarActivity(sessionId, action, args, { isolated: isIsolatedDesktop(args) })
  let outcome
  let fingerprint = null
  try {
    if (COMPUTER_MEMORY_ACTIONS.has(action)) {
      // 回捞画面只读本地索引，不进 helper、不碰前台，也不会动用户的桌面
      outcome = { ok: true, ...runComputerMemoryAction(action, args, sessionId) }
    } else if (COMPUTER_FS_ACTIONS.has(action)) {
      // 文件动作直接在主进程落盘，不进 helper：不用抢前台，也不占独立桌面。
      outcome = await runComputerFsAction(action, args, sessionId)
    } else if (COMPUTER_WATCH_ACTIONS.has(action)) {
      // 画面变化门在主进程里直接跑：它只读屏，不进 helper、不抢前台、不占独立桌面。
      outcome = await runComputerWatch(args, sessionId)
      rememberComputerCapture(sessionId, outcome)
    } else if (action === 'screenshot') {
      // 槽里的帧比「上一次交出去的图」新，才值得复用：同一帧重复给没意义，
      // 画面没变也不该走缓存，否则模型会拿到一张过期的画面。
      const live = liveFrames.get(String(sessionId || ''))
      const liveCheckedAt = Number(live?.checkedAt || live?.at || 0)
      const requestedDisplay = String(args?.displayId ?? '').trim()
      const requestedMax = Number(args?.maxDimension) || 0
      // 槽只装得下「主屏 1280 长边」这一档：要别的显示器、或要更清楚的图，就现截
      const displayCompatible = !requestedDisplay || requestedDisplay === String(live?.capture?.display?.id ?? '')
      const sizeCompatible = requestedMax > 0 && live?.capture
        ? requestedMax <= Number(live.capture.maxDimension || 1280)
        : true
      const reusable = Boolean(live)
        && (Date.now() - liveCheckedAt) <= LIVE_FRAME_TTL_MS
        && displayCompatible
        && sizeCompatible
        && !sameFingerprint(screenshotPrints.get(String(sessionId || '')), live.print)
      if (reusable) {
        outcome = {
          ...live.capture,
          ok: true,
          source: 'live',
          liveAgeMs: Date.now() - live.at,
          liveCheckedAgeMs: Date.now() - liveCheckedAt,
          liveRatio: live.ratio,
          frameSeq: live.frameSeq,
        }
      } else {
        outcome = await captureComputerShot(args, sessionId)
      }
      const print = fingerprintOfCapture(outcome)
      if (print) screenshotPrints.set(String(sessionId || ''), print)
      rememberComputerCapture(sessionId, outcome)
      rememberComputerMemoryFrame(sessionId, outcome, outcome.source === 'live' ? 'live' : 'capture')
    } else {
      if (state.confirmSensitive && !state.approvalOverride && !state.oneShotOverride && computerActionNeedsConfirmation(action, args)) {
        const allowed = await confirmComputerAction(action, args)
        if (!allowed) {
          outcome = {
            ok: false,
            error: {
              status: 'denied',
              message: '用户拒绝了这次高危电脑操作',
              hint: '高危操作确认可在设置 → 客户端重新开启，或切换为“不确认”。',
            },
          }
          logComputerAction(sessionId, args, outcome)
          consumeOneShotGrant(grantIdToConsume)
          return outcome
        }
      }
      // 坐标来自截图：没截过屏时 x/y 还是画面像素，换算比例未知，直接点会落到完全错误的位置。
      const usesScreenPoint = (action === 'click' || action === 'drag')
        && (args.x !== undefined || args.fromX !== undefined)
      const hasCapture = Boolean(lastComputerCapture && lastComputerCapture.sessionId === sessionId)
      if (usesScreenPoint && !hasCapture) {
        outcome = {
          ok: false,
          error: {
            status: 'invalid',
            message: '还没有截过屏，坐标换算不到屏幕位置',
            hint: '先 action=screenshot（或 observe）拿到画面，再按画面坐标点击；能拿到 ref 的话优先 axInvoke / axClick，不需要坐标。',
          },
        }
        logComputerAction(sessionId, args, outcome)
        consumeOneShotGrant(grantIdToConsume)
        return outcome
      }
      if (action === 'click' || action === 'move') {
        mapComputerPoint(args, 'x', 'y', sessionId)
      } else if (action === 'drag') {
        mapComputerPoint(args, 'fromX', 'fromY', sessionId)
        mapComputerPoint(args, 'toX', 'toY', sessionId)
      } else if (action === 'scroll' && args.x !== undefined && args.y !== undefined) {
        mapComputerPoint(args, 'x', 'y', sessionId)
      }
      // 坐标已在上面换算成 DIP，指纹要在换算之后算，否则同一处点击会因截图批次不同而指纹不一致。
      const dedupeWindow = dedupeWindowFor(action, args)
      if (dedupeWindow > 0) {
        fingerprint = computerActionFingerprint(action, args)
        const previous = computerActionTrace.find(sessionId, fingerprint, dedupeWindow)
        if (previous?.ok) {
          const seconds = Math.max(1, Math.round((Date.now() - previous.at) / 1000))
          outcome = {
            ok: true,
            duplicate: true,
            via: previous.summary?.via || action,
            dedupedAfterMs: Date.now() - previous.at,
            note: `这条动作 ${seconds} 秒前刚成功执行过，界面没变化，本次没有重复执行。直接看上一次的结果。`,
            previous: previous.summary,
          }
        }
      }
      if (!outcome) {
        // D11：UIA 快照/查找要遍历整棵控件树，比普通动作慢，单独放宽到 30s。
        const timeoutMs = (action === 'axSnapshot' || action === 'axFind') ? 30_000 : 20_000
        outcome = await runComputerAction(action, args, sessionId, timeoutMs)
        // 读动作没有副作用：目标应用忙、RPC 忙、超时这类瞬时错误重试一次，避免整轮白跑。
        if (outcome?.ok === false && isReadonlyComputerAction(action) && isTransientComputerError(outcome.error)) {
          await new Promise((resolve) => setTimeout(resolve, 400))
          const retried = await runComputerAction(action, args, sessionId, timeoutMs)
          if (retried?.ok === true) retried.retriedOnce = true
          outcome = retried
        }
      }
      if (outcome?.ok === true && args.observe === true) {
        await new Promise((resolve) => setTimeout(resolve, 260))
        const observation = await captureComputerShot(args, sessionId)
        rememberComputerCapture(sessionId, observation)
        rememberComputerMemoryFrame(sessionId, observation, 'observe')
        outcome = {
          ...outcome,
          observedAt: new Date().toISOString(),
          screenshotBase64: observation.screenshotBase64,
          screenshotMime: observation.screenshotMime,
          screenshotWidth: observation.screenshotWidth,
          screenshotHeight: observation.screenshotHeight,
          display: observation.display,
          displays: observation.displays,
        }
      }
    }
  } catch (error) {
    outcome = { ok: false, error: { status: 'internal', message: String(error?.message || error) } }
  }
  computerActionTrace.note(sessionId, fingerprint, outcome)
  logComputerAction(sessionId, { ...args, duplicate: outcome?.duplicate === true }, outcome)
  consumeOneShotGrant(grantIdToConsume)
  if (outcome?.ok === false) {
    const error = outcome.error
    if (error && typeof error === 'object') return { ok: false, error }
    return {
      ok: false,
      error: { status: 'internal', message: String(error || '电脑操作失败') },
    }
  }
  // 桌面桥的结果协议固定为 { ok, result }；capture/helper 返回的是扁平结果，
  // 这里必须包一层，否则服务端只能拿到一个空对象。
  return { ok: true, result: outcome }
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
/**
 * 每条会话（conversationId）默认有一条「主终端」：Agent 跑命令、adopt 都落在它上面。
 * 用户可以在同一对话里多开终端页签，那些附加终端按 tabKey 单独记账，绝不覆盖主终端映射。
 */
const terminalByConversation = new Map()
/** 右栏终端页签 → PTY：同一个页签反复挂载只会拿到原来那条壳，新页签才是新壳。 */
const terminalByTab = new Map()
const terminalHostPending = new Map()
let terminalHost = null
let terminalHostSeq = 0
let terminalSeq = 0
/** 每个对话一个终端；切走不杀进程，超过上限只回收最久未用的那个。
 *  页签终端（带 tabKey）是用户眼前开着的，回收区只处理没有页签归属的壳，免得把打开的那几枚悄悄关掉。 */
const TERMINAL_RETAIN_LIMIT = 8
const TERMINAL_HISTORY_LIMIT = 256 * 1024
const TERMINAL_OUTPUT_LIMIT = 64 * 1024
const TERMINAL_SHELL_DEFAULT = 'powershell'
const TERMINAL_PROMPT_PATTERN = /(?:^|\n)PS ([^\r\n]*?)> ?$/
/** cmd.exe / Git Bash 使用带 EAB 前缀的固定提示符，避免和命令输出里的 > 混淆。 */
const TERMINAL_EAB_PROMPT_PATTERN = /(?:^|\n)EAB:([^\r\n>]*?)> ?$/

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
    .filter((session) => session.id !== keepId && !session.tabKey)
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
  // WindowsApps 下的 pwsh.exe 只是 0 字节的 AppExecutionAlias；从 EAB 主进程直接
  // spawn 会返回 0xC0EA0001（许可证/包身份错误），必须退回真正的 Windows PowerShell。
  if (/\\WindowsApps\\/i.test(value)) return false
  try {
    return statSync(value).size > 0
  } catch {
    return false
  }
}

function normalizeTerminalShellId(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (raw === 'cmd' || raw === 'cmd.exe' || raw.includes('command')) return 'cmd'
  if (raw === 'bash' || raw === 'sh' || raw.includes('git bash')) return 'bash'
  return 'powershell'
}

function windowsBashPath() {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const candidates = [
    // Git Bash 的 cwd、管道和 ANSI 行为最接近用户在 DSH 里看到的 bash；
    // 有 Git Bash 时优先于 System32\\bash.exe（后者只是 WSL 启动器）。
    path.join(programFiles, 'Git', 'bin', 'bash.exe'),
    path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    path.join(systemRoot, 'System32', 'bash.exe'),
    findExecutableOnPath('bash.exe'),
  ]
  return candidates.find((candidate) => isRealPowerShellPath(candidate)) || ''
}

function terminalPowerShellSpec() {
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
    id: 'powershell',
    label: 'powershell',
    title: usePwsh ? 'PowerShell 7' : 'Windows PowerShell',
    file: usePwsh ? pwsh : fallback,
    args: ['-NoLogo', '-NoExit', '-Command', init],
  }
}

/** 返回给前端做菜单的三种 shell；不可用的置灰，不在选择后静默换壳。 */
function terminalShellOptions() {
  if (process.platform !== 'win32') {
    const shell = String(process.env.SHELL || '/bin/sh')
    return [{ id: 'bash', label: path.basename(shell) || 'bash', title: path.basename(shell) || 'bash', available: true, reason: '' }]
  }
  const powershell = terminalPowerShellSpec()
  const cmdPath = String(process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'))
  const cmdAvailable = existsSync(cmdPath)
  const bashPath = windowsBashPath()
  return [
    { id: 'cmd', label: 'cmd.exe', title: 'cmd.exe', available: cmdAvailable, reason: cmdAvailable ? '' : '没有找到 cmd.exe' },
    { id: 'bash', label: 'bash', title: 'bash', available: Boolean(bashPath), reason: bashPath ? '' : '未安装 Git Bash 或 WSL bash' },
    {
      id: 'powershell',
      label: 'powershell',
      title: powershell.ok ? powershell.title : 'powershell',
      available: Boolean(powershell.ok),
      reason: powershell.ok ? '' : powershell.error,
    },
  ]
}

function terminalShellSpec(shellId = TERMINAL_SHELL_DEFAULT) {
  const id = normalizeTerminalShellId(shellId)
  if (process.platform === 'win32') {
    if (id === 'cmd') {
      const file = String(process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'))
      if (!existsSync(file)) return { ok: false, error: '没有找到 cmd.exe' }
      return {
        ok: true,
        id,
        label: 'cmd.exe',
        title: 'cmd.exe',
        file,
        // /D 跳过 AutoRun，固定中文代码页和提示符；主进程按 EAB:<cwd>> 判断命令结束。
        args: ['/D', '/K', 'chcp 65001>nul & prompt EAB:$P$G'],
      }
    }
    if (id === 'bash') {
      const file = windowsBashPath()
      if (!file) return { ok: false, error: '未安装 Git Bash 或 WSL bash' }
      return {
        ok: true,
        id,
        label: 'bash',
        title: 'bash',
        file,
        args: ['--noprofile', '--norc', '-i'],
        env: { PS1: 'EAB:\\w> ' },
      }
    }
    return terminalPowerShellSpec()
  }
  return {
    ok: true,
    id: 'bash',
    label: path.basename(process.env.SHELL || 'sh'),
    title: path.basename(process.env.SHELL || 'sh'),
    file: process.env.SHELL || '/bin/sh',
    args: ['-i'],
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

function terminalPromptCwd(session, raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  if (session?.shellId !== 'bash') return value
  // Git Bash 的 \w 是 /c/Users/...，WSL 是 /mnt/c/Users/...；转回 Windows 路径，
  // 否则下一次新建终端时 resolveTerminalCwd/existsSync 会把它当成不存在的目录。
  const wsl = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(value)
  if (wsl) return `${wsl[1].toUpperCase()}:\\${String(wsl[2] || '').replace(/\//g, '\\')}`
  const gitBash = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(value)
  if (gitBash) return `${gitBash[1].toUpperCase()}:\\${String(gitBash[2] || '').replace(/\//g, '\\')}`
  return value
}

function handleTerminalPrompt(session, match) {
  const cwd = terminalPromptCwd(session, match?.[1])
  if (cwd) session.cwd = cwd
  session.lastPromptAt = Date.now()
  touchTerminalSession(session)
  // 提示符里的 cwd 是真实终端的当前目录；同步给前端保存到对话快照。
  terminalSend('eab:terminal-meta', {
    id: session.id,
    conversationId: session.conversationId || '',
    cwd: session.cwd || '',
    shell: session.shell || '',
    shellId: session.shellId || '',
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
  const pattern = session.shellId === 'cmd' || session.shellId === 'bash'
    ? TERMINAL_EAB_PROMPT_PATTERN
    : TERMINAL_PROMPT_PATTERN
  pattern.lastIndex = 0
  const match = pattern.exec(tail)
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
      if (session.tabKey && terminalByTab.get(session.tabKey) === id) terminalByTab.delete(session.tabKey)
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
    shellId: session.shellId || normalizeTerminalShellId(session.shellId),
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
  const tabKey = String(options.tabKey || '').trim()
  const requestedShellId = options.shellId ? normalizeTerminalShellId(options.shellId) : ''
  const resumed = resumeId ? terminalSessions.get(resumeId) : null
  if (resumed && !resumed.closed && !resumed.exited) {
    if (conversationId) {
      resumed.conversationId = conversationId
      terminalByConversation.set(conversationId, resumed.id)
    }
    touchTerminalSession(resumed)
    return terminalSessionView(resumed)
  }
  /**
   * 同一个终端页签重新挂载时先认出它自己那条壳：不能去复用别的页签的壳，
   * 否则两个页签会写同一块屏幕。
   */
  if (tabKey) {
    const boundId = terminalByTab.get(tabKey)
    const bound = boundId ? terminalSessions.get(boundId) : null
    if (bound && !bound.closed && !bound.exited) {
      if (!requestedShellId || bound.shellId === requestedShellId) {
        touchTerminalSession(bound)
        if (conversationId && !terminalByConversation.has(conversationId)) {
          terminalByConversation.set(conversationId, bound.id)
        }
        return terminalSessionView(bound)
      }
      if (bound.activeRun) return { ok: false, error: '终端正在执行命令，请等命令结束后再切换 shell' }
      closeTerminalSession(bound.id)
    } else if (boundId) {
      terminalByTab.delete(tabKey)
    }
  }
  // 按页签开终端时不许复用对话里别人的壳；没有 tabKey 的老路径（Agent、单终端）保持原样。
  const existingForConversation = tabKey ? null : terminalSessionForConversation(conversationId)
  if (existingForConversation && (!requestedShellId || existingForConversation.shellId === requestedShellId)) {
    touchTerminalSession(existingForConversation)
    return terminalSessionView(existingForConversation)
  }
  if (existingForConversation) {
    // 用户在同一个对话里切换 shell：只有空闲时才重启，正在跑命令时拒绝，避免把 Agent 的进程杀掉。
    if (existingForConversation.activeRun) {
      return { ok: false, error: '终端正在执行命令，请等命令结束后再切换 shell' }
    }
    closeTerminalSession(existingForConversation.id)
  }
  terminalProbeStage('create-start', {
    cwd: options.cwd,
    cols: options.cols,
    rows: options.rows,
    requestedShellId,
  })
  const shell = terminalShellSpec(requestedShellId || TERMINAL_SHELL_DEFAULT)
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
      env: shell.env || {},
      // D6：默认让终端宿主剥掉凭据类环境变量；用户在设置里明确要求完整继承时才放行。
      inheritEnv: terminalEnvInheritEnabled(),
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
    tabKey,
    pid: Number(result.pid) || 0,
    shell: shell.label,
    shellId: shell.id,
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
  if (tabKey) terminalByTab.set(tabKey, id)
  if (conversationId) {
    // 第一条终端占住「主终端」：Agent 的命令、adopt 都走它；后开的页签不许把它顶掉。
    const primaryId = terminalByConversation.get(conversationId)
    const primary = primaryId ? terminalSessions.get(primaryId) : null
    if (!primary || primary.closed || primary.exited) terminalByConversation.set(conversationId, id)
  }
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
    shellId: String(session?.shellId || ''),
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
  const backspace = session.shellId === 'cmd' ? '\b' : '\x7f'
  const clearPending = pendingInput ? backspace.repeat(Math.min(pendingInput.length, 500)) : ''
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
    // agent 触发的终端在后台执行：前端只接会话，不抢版面把终端推出来。
    agent: options.agent === true,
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
  if (session.tabKey && terminalByTab.get(session.tabKey) === key) terminalByTab.delete(session.tabKey)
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
    // 同一台服务器既可能是 http（IP:端口直连）也可能是 https（nginx + mkcert）。
    // 会话 Cookie 多半带 Secure，只在 http origin 下查会漏，所以两种 scheme 都查一遍。
    const origin = new URL(chatUrl).origin
    const secure = new URL(chatUrl)
    secure.protocol = 'https:'
    const origins = origin.startsWith('https:') ? [origin] : [origin, secure.origin]
    const seen = new Set()
    const parts = []
    for (const url of origins) {
      const cookies = await webSession().cookies.get({ url })
      for (const cookie of cookies) {
        if (seen.has(cookie.name)) continue
        seen.add(cookie.name)
        parts.push(`${cookie.name}=${cookie.value}`)
      }
    }
    return parts.join('; ')
  } catch {
    return ''
  }
}

/**
 * 主进程调服务端 API 用的员工会话值。
 *
 * 旧网页登录态仍落在 Electron 远端 Cookie 里；新桌面渲染层以后直接拿 Bearer。
 * 两种来源最终都变成同一个 `eab_session` 值，服务端按同一条 sessions 记录校验。
 */
async function desktopSessionToken() {
  if (!chatUrl) return ''
  try {
    const origin = new URL(chatUrl).origin
    const secure = new URL(chatUrl)
    secure.protocol = 'https:'
    const origins = origin.startsWith('https:') ? [origin] : [origin, secure.origin]
    for (const url of origins) {
      const cookies = await webSession().cookies.get({ url })
      const session = cookies.find((cookie) => cookie.name === 'eab_session')
      if (session?.value) return session.value
    }
    return ''
  } catch {
    return ''
  }
}

/**
 * 桌面端自己的员工会话凭据。
 * 首选 safeStorage（Windows 就是 DPAPI，绑定当前用户）；不可用时退回文件明文并在日志里留痕，
 * 不让整个登录流程因为系统加密服务异常而不可用。
 */
function readDesktopClientToken() {
  try {
    if (!existsSync(DESKTOP_CLIENT_TOKEN_FILE)) return ''
    const raw = readFileSync(DESKTOP_CLIENT_TOKEN_FILE)
    if (!raw.length) return ''
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(raw)
    }
    return raw.toString('utf8')
  } catch (err) {
    console.warn('[eab] 读取桌面会话凭据失败:', err?.message || err)
    return ''
  }
}

function writeDesktopClientToken(token) {
  const value = String(token || '').trim()
  if (!value) {
    clearDesktopClientToken()
    return
  }
  mkdirSync(path.dirname(DESKTOP_CLIENT_TOKEN_FILE), { recursive: true })
  const payload = safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(value)
    : Buffer.from(value, 'utf8')
  writeFileSync(DESKTOP_CLIENT_TOKEN_FILE, payload, { mode: 0o600 })
}

function clearDesktopClientToken() {
  try {
    rmSync(DESKTOP_CLIENT_TOKEN_FILE, { force: true })
  } catch {
    // 文件不存在或已被占用都不影响退出登录。
  }
}

async function bridgeRequest(pathname, options = {}) {
  const base = serverBaseUrl()
  if (!base) throw new Error('尚未配置 EAB 服务器')
  const cookie = await desktopCookieHeader()
  const token = readDesktopClientToken() || await desktopSessionToken()
  if (!cookie && !token) throw Object.assign(new Error('尚未登录'), { code: 'UNAUTHORIZED' })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs) || 35_000)
  try {
    const response = await fetch(new URL(pathname, base), {
      method: options.method || 'GET',
      headers: {
        accept: 'application/json',
        ...(cookie ? { cookie } : {}),
        // 新服务端优先认 Bearer；旧服务端忽略它、继续用 Cookie，升级期两边都能跑。
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'x-eab-client': 'desktop',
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
      error.httpStatus = response.status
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

async function registerDesktopBridge(base) {
  const info = desktopInfo()
  await bridgeRequest('api/desktop/bridge/register', {
    method: 'POST',
    timeoutMs: 15_000,
    body: {
      deviceId: info.deviceId,
      name: info.deviceName,
      platform: info.platform,
      // 内置工具清单：服务端据此在提示词里告诉模型「这台电脑上有什么、在哪」，
      // 模型才会直接用本机 ffmpeg 处理本机大文件，而不是让用户先上传。
      tools: listLocalTools(),
      // 已装能力包：服务端据此决定 capability_run 能认哪些 id、提示词里写什么。
      // 清单读取失败不能拖垮注册，退回空数组（= 这台机器当作没装包）。
      capabilities: await listCapabilities(app.getPath('userData')).catch(() => []),
    },
  })
  bridgeRegisteredBase = base
  reportBrowserTabsSoon()
  return info
}

/**
 * 能力包装/卸后立刻重报设备清单。
 * 否则服务器一直用首次连接时的空清单，界面显示“已装”，对话里 Agent 却回“一个都没装”。
 */
async function refreshDesktopBridgeCapabilities() {
  const base = serverBaseUrl()
  if (!bridgeRunning || !base) return
  if (bridgeRegisteredBase !== base) {
    bridgeRegisteredBase = ''
    return
  }
  try {
    await registerDesktopBridge(base)
  } catch (error) {
    console.warn('[bridge] capability refresh failed', error?.message || error)
    bridgeRegisteredBase = ''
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
        await registerDesktopBridge(base)
      }
      const jobData = await bridgeRequest(
        `api/desktop/bridge/jobs?deviceId=${encodeURIComponent(info.deviceId)}`,
        { timeoutMs: 28_000 },
      )
      const job = jobData?.job ?? jobData
      if (!bridgeRunning) break
      if (!job?.id) continue
      // D10：服务端派下来的任务自带窄租约，这里登记 leaseId（审计用），不放行决策。
      desktopLease.assertJob(job)
      if (job.kind === 'terminal') {
        // 终端命令可能跑几十秒，不能占住浏览器/文件任务的轮询；单独并发执行并异步回传。
        void executeTerminalBridgeJob(job)
          .then((result) => postDesktopJobResult(job, result))
          .catch((error) => {
            console.warn('[terminal-job] result failed', error?.message || error)
          })
        continue
      }
      if (job.kind === 'capability') {
        // 能力包最长可跑十分钟，和终端一样单独并发执行，不占住文件/浏览器任务轮询。
        void executeCapabilityBridgeJob(job)
          .then((result) => postDesktopJobResult(job, result))
          .catch((error) => {
            console.warn('[capability-job] result failed', error?.message || error)
          })
        continue
      }
      if (job.kind === 'computer') {
        // 截图/输入可能等待用户切换窗口，单独并发执行，避免占住文件与终端任务轮询。
        void executeComputerBridgeJob(job)
          .then((result) => postDesktopJobResult(job, result))
          .catch((error) => {
            console.warn('[computer-job] result failed', error?.message || error)
          })
        continue
      }
      const result = job.kind === 'browser'
        ? await executeNativeBrowserJob(job)
        : await ensureLocalProjectFs().execute(job)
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
  let probeHost = ''
  try {
    const parsed = new URL(normalized)
    probeHost = parsed.hostname.toLowerCase()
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
    const response = await webSession().fetch(healthUrl, {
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
    const failureText = [
      error?.message,
      error?.code,
      error?.cause?.message,
      error?.cause?.code,
    ].filter(Boolean).join(' ')
    const certificateFailure = /ERR_CERT|CERT_|certificate|CERT_AUTHORITY/i.test(failureText)
    const certificate = certificateFailure ? publicCertificateInfo(lastCertificateRequests.get(probeHost)) : null
    return {
      ok: false,
      reachable: false,
      url: normalized,
      latencyMs: Date.now() - startedAt,
      error: certificateFailure
        ? 'HTTPS 证书未受信任。当前电脑没有信任这个站点的证书链；可以安装内网根证书，或仅信任此站点的当前证书。'
        : describeConnectionFailure(error),
      code: certificateFailure ? 'CERTIFICATE' : code,
      certificate,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 用户确认后，只固定信任该 host 当前这张证书。
 * 证书轮换、换域名或指纹变化都会重新失败，必须再次确认。
 */
async function trustServerCertificate(rawUrl) {
  const normalized = normalizeChatUrl(rawUrl)
  const parsed = new URL(normalized)
  if (parsed.protocol !== 'https:') throw new Error('只有 HTTPS 地址需要信任证书')
  const host = parsed.hostname.toLowerCase()
  const certificate = lastCertificateRequests.get(host)
  if (!certificate?.fingerprint) {
    throw new Error('没有拿到这个站点的证书信息，请先点“重试连接”再信任')
  }
  trustedHttpsHosts[host] = {
    fingerprint: certificate.fingerprint,
    subjectName: certificate.subjectName,
    issuerName: certificate.issuerName,
    trustedAt: new Date().toISOString(),
  }
  writeLocalConfig({ trustedHttpsHosts, serverUrl: normalized })
  // Chromium 会把上一次证书校验失败的结果缓存到当前网络会话里；清缓存不足以让它重新校验。
  // 信任后重启一次客户端，让新进程按已保存的证书指纹重新建立连接。
  setTimeout(() => {
    app.relaunch()
    app.exit(0)
  }, 500)
  return {
    ok: true,
    restarting: true,
    host,
    fingerprint: certificate.fingerprint,
    subjectName: certificate.subjectName,
    issuerName: certificate.issuerName,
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
      if (file === configPath()) {
        // 先认当前 Profile；没有 profiles[] 的老配置退回 serverUrl（迁移时也就落成 default）。
        const active = activeProfile()
        const url = normalizeChatUrl(active?.serverUrl || parsed?.serverUrl)
        return url
      }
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
  const normalized = normalizeChatUrl(url)
  const state = readProfilesState()
  const activeId = state.activeId || PROFILE_DEFAULT_ID
  const profiles = state.profiles.map((item) => (
    item.id === activeId
      ? { ...item, serverUrl: normalized, lastUsedAt: new Date().toISOString() }
      : item
  ))
  if (!profiles.some((item) => item.id === activeId)) {
    profiles.push({
      id: activeId,
      name: profileHostName(normalized) || '默认环境',
      serverUrl: normalized,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    })
  }
  if (profiles.length === 1 && !profiles[0].name) profiles[0].name = '默认环境'
  persistProfiles(profiles, activeId)
}

let sharedBrowserSession = null
let agentBrowserSession = null
// 每个会话各自注册一次证书例外，用户会话与 Agent 会话都要能连内网自签证书。
const certificateTrustSessions = new WeakSet()

function configureCertificateTrust(targetSession) {
  if (!targetSession || certificateTrustSessions.has(targetSession)) return
  certificateTrustSessions.add(targetSession)
  targetSession.setCertificateVerifyProc((request, callback) => {
    const cert = certificateRequestInfo(request)
    if (cert) lastCertificateRequests.set(cert.hostname, cert)
    const trusted = cert?.hostname ? trustedHttpsHosts[cert.hostname] : null
    if (trusted && cert.fingerprint && cert.fingerprint === trusted.fingerprint) {
      callback(0)
      return
    }
    // -3 表示交回 Chromium 按系统信任链判断，不在这里放宽任何其他证书。
    callback(-3)
  })
}

function browserPartition() {
  // 每个 Profile 一套分区：Cookie、登录态、缓存互不可见；default 保持旧名字不重登。
  return `persist:eab-web-${profilePartitionSuffix(activeProfileId())}`
}


/**
 * 主窗口和所有原生网页标签必须共用同一个持久会话。
 * 否则用户在 EAB 里登录后只是登录了主窗口，右侧原生标签仍然是无登录状态。
 */
function webSession() {
  if (!sharedBrowserSession) {
    sharedBrowserSession = session.fromPartition(browserPartition())
    configureCertificateTrust(sharedBrowserSession)
    // 渲染层可能尚未拿到 desktopInfo 就开始发聊天请求；这里在主进程统一补桌面标记，
    // 保证 browser / computer / terminal 这类本机工具在真实对话里稳定可见。
    sharedBrowserSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = details.requestHeaders
      const base = serverBaseUrl()
      if (!base) {
        callback({ requestHeaders: headers })
        return
      }
      try {
        if (new URL(details.url).origin !== new URL(base).origin) {
          callback({ requestHeaders: headers })
          return
        }
        headers['x-eab-desktop'] = '1'
        headers['x-eab-desktop-device'] = desktopInfo().deviceId
      } catch {
        // 非标准 URL 不补头，避免影响第三方页面。
      }
      callback({ requestHeaders: headers })
    })
  }
  return sharedBrowserSession
}

/**
 * 服务端请求改走 Chromium 网络栈（webSession().fetch）。
 *
 * 起因：内网域名 `jy.eab` 只有 A 记录（→192.168.1.4），AAAA 查询返回 NXDOMAIN。
 * Windows 的 getaddrinfo 遇到 AAAA NXDOMAIN 会把整个名字判成不存在，于是 Node 的
 * dns.lookup / fetch 直接 ENOTFOUND（日志里全是 `fetch failed`）：桥心跳、能力租约、
 * 更新检查全挂，租约拿不到就变成「桌面端尚未登记，无法获取能力租约」，管理后台窗口自然打不开。
 * Chromium 的解析器能正常回落到 A 记录，所以窗口里的页面是好的、主进程的请求是坏的。
 *
 * 第二个坑是证书：部署用 mkcert 签发，Chromium 侧由 configureCertificateTrust 按指纹放行；
 * Node 只认自带 CA，同一个 https 地址必然 UNABLE_TO_VERIFY_LEAF_SIGNATURE。
 *
 * 因此：只要目标与当前 EAB 服务器同源，就交给窗口同一个会话去发——Cookie、按指纹信任的
 * 证书、桌面端请求头、Chromium 的 DNS 全都直接复用；其它地址（模型下载等）仍走原生 fetch。
 */
function installServerFetchBridge() {
  if (globalThis.__eabServerFetchBridge) return
  const rawFetch = globalThis.fetch
  if (typeof rawFetch !== 'function') return
  globalThis.fetch = (input, init) => {
    let target = ''
    try {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url || '')
      const base = serverBaseUrl()
      if (raw && base) {
        const baseUrl = new URL(base)
        const resolved = new URL(raw, base)
        if (resolved.origin === baseUrl.origin) {
          target = resolved.href
          // 部署里 nginx 在 80 上 301 到 443，而 301 会把 POST 降级成 GET，租约这类写请求会静默失效。
          // 既然该主机已经在 trustedHttpsHosts 里按指纹放行，就直接走 https，跳过这次重定向。
          const trusted = Boolean(trustedHttpsHosts?.[baseUrl.hostname]?.fingerprint)
          const defaultPort = !baseUrl.port || baseUrl.port === '80'
          if (baseUrl.protocol === 'http:' && trusted && defaultPort) {
            target = `https://${baseUrl.host}${resolved.pathname}${resolved.search}`
          }
        }
      }
    } catch {
      // 非标准 URL 原样交给原生 fetch。
    }
    if (!target) return rawFetch(input, init)
    // 走会话就由 Chromium 自己带 Cookie（连 httpOnly 一起带得更全），手工拼的 Cookie 头要去掉，
    // 否则可能被网络栈当成非法头拒绝。
    let nextInit = init
    if (init && init.headers && (typeof init.headers === 'object') && !Array.isArray(init.headers)) {
      const headers = { ...init.headers }
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'cookie') delete headers[key]
      }
      nextInit = { ...init, headers }
    }
    return webSession().fetch(target, nextInit)
  }
  globalThis.__eabServerFetchBridge = true
}

/**
 * Node 侧的兜底 DNS：AF_UNSPEC 查不到时用 IPv4 再查一次。
 * 典型就是「A 有记录、AAAA 返回 NXDOMAIN」的内网域名；显式要 IPv6 的调用不受影响。
 */
function installIpv4DnsFallback() {
  if (dns.lookup.__eabIpv4Fallback) return
  const raw = dns.lookup
  const patched = (hostname, options, callback) => {
    let opts = options
    let cb = callback
    if (typeof opts === 'function') {
      cb = opts
      opts = {}
    }
    const wanted = Number(opts?.family) || 0
    return raw.call(dns, hostname, opts, (error, ...rest) => {
      const code = String(error?.code || '')
      if (!error || wanted === 6 || !/^(ENOTFOUND|ENODATA|EAI_AGAIN|EAI_NODATA)$/.test(code)) {
        return cb(error, ...rest)
      }
      return raw.call(dns, hostname, { ...opts, family: 4 }, cb)
    })
  }
  patched.__eabIpv4Fallback = true
  dns.lookup = patched
  try {
    dns.setDefaultResultOrder('ipv4first')
  } catch {
    // 老 Node 没有这个 API，忽略。
  }
}

/* -------------------------------------------------------------------------- */
/* D3：Agent 浏览器隔离                                                        */
/* 用户标签沿用 persist:eab-web-<profile>（SSO 不变）；Agent 标签另起一套        */
/* 内存分区，并拦掉 EAB 宿主 origin 与下载，保证 Agent 拿不到任何登录态。        */
/* -------------------------------------------------------------------------- */

const AGENT_BROWSER_KIND = 'agent'

function agentBrowserPartition() {
  // 没有 persist: 前缀 = 内存分区；应用退出即清空，不会把 Cookie 落到磁盘。
  return `eab-agent-${profilePartitionSuffix(activeProfileId())}`
}

/** Agent 标签禁止访问的地址：EAB 宿主自身、本地预览协议与 file://。 */
function agentRequestBlocked(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''))
    if (parsed.protocol === 'file:' || parsed.protocol.startsWith('eab-preview')) return true
    const base = serverBaseUrl()
    if (!base) return false
    return parsed.origin === new URL(base).origin
  } catch {
    // 非标准 URL（data:、blob: 之外的异常串）一律不放行。
    return true
  }
}

function agentWebSession() {
  if (agentBrowserSession) return agentBrowserSession
  const target = session.fromPartition(agentBrowserPartition())
  configureCertificateTrust(target)
  target.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    if (agentRequestBlocked(details.url)) {
      console.warn('[browser-agent] blocked', details.url)
      callback({ cancel: true })
      return
    }
    callback({})
  })
  // Agent 标签不落盘下载，也不弹系统保存框。
  target.on('will-download', (event) => {
    event.preventDefault()
  })
  // 定位、摄像头、剪贴板等敏感权限一律拒绝，Agent 只能用页面本身。
  target.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  agentBrowserSession = target
  return agentBrowserSession
}

/**
 * 本机任意位置的网页文件预览：只放行固定盘上的 .html/.htm，
 * 系统目录一律拒绝，避免网页侧借标签页读 file:// 下的敏感目录。
 */
const LOCAL_PREVIEW_BLOCKED = [
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'recovery',
  'boot',
  'system volume information',
  '$recycle.bin',
  'perflogs',
  'appdata',
  'windows.old',
]

/** 预览页能自己排版的文本类扩展名（D17：文件卡点开先看内容，而不是源码墙）。 */
const LOCAL_PREVIEW_TEXT_EXT = new Set([
  'txt', 'text', 'md', 'markdown', 'mdx', 'json', 'jsonc', 'jsonl', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'css', 'scss', 'less', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'env', 'csv', 'tsv', 'log',
  'sql', 'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'py', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'go',
  'rs', 'rb', 'php', 'lua', 'swift', 'vue', 'svelte', 'gitignore', 'editorconfig', 'properties', 'lock',
])
/** 图片直接按原图渲染。svg 走 <img>，不执行脚本。 */
const LOCAL_PREVIEW_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg', 'ico'])
const LOCAL_PREVIEW_MAX_BYTES = 1024 * 1024
/** 预览页 token → 绝对路径；TTL 10 分钟，只允许主窗口发起的预览页读取。 */
const localPreviewTickets = new Map()

function localPreviewKind(ext) {
  if (ext === 'html' || ext === 'htm') return 'page'
  if (LOCAL_PREVIEW_TEXT_EXT.has(ext)) return 'text'
  if (LOCAL_PREVIEW_IMAGE_EXT.has(ext)) return 'image'
  return 'external'
}

function assertLocalPreviewPath(raw) {
  const text = String(raw || '').trim()
  if (!text) throw new Error('文件路径不能为空')
  if (!/^[a-zA-Z]:[\\/]/.test(text)) throw new Error('只支持本机绝对路径')
  const ext = path.extname(text).slice(1).toLowerCase()
  let stat
  try {
    stat = statSync(text)
  } catch {
    throw new Error('文件不存在或无法访问')
  }
  if (!stat.isFile()) throw new Error('目标不是文件')
  const segments = text.replace(/\\/g, '/').split('/').slice(1).map((part) => part.toLowerCase())
  const blocked = segments.find((seg) => LOCAL_PREVIEW_BLOCKED.includes(seg))
  // 能力包装在 userData\capabilities 下，正式安装后正好落在 AppData——那是我们自己
  // 装的包产出的文件，单独放行；其余 AppData 内容仍然拒绝。
  if (blocked && !isUnderCapabilityRoot(text)) throw new Error(`系统目录不允许预览：${blocked}`)
  return { absPath: text, ext, stat, kind: localPreviewKind(ext) }
}

function issueLocalPreviewTicket(absPath) {
  const now = Date.now()
  for (const [key, value] of localPreviewTickets) {
    if (value.expiresAt <= now) localPreviewTickets.delete(key)
  }
  const ticket = crypto.randomBytes(18).toString('hex')
  localPreviewTickets.set(ticket, { absPath, expiresAt: now + 10 * 60 * 1000 })
  return ticket
}

function localPreviewTicketUrl(absPath, line = 0) {
  const ticket = issueLocalPreviewTicket(absPath)
  const page = path.join(here, 'local-preview.html')
  const at = Number(line) || 0
  const anchor = at > 0 ? `&line=${encodeURIComponent(String(at))}` : ''
  return `${pathToFileURL(page).href}?t=${encodeURIComponent(ticket)}${anchor}`
}

/** 文本/图片预览只认本机自带的 local-preview.html，且必须带有效 ticket。 */
function validPreviewWrapperUrl(raw) {
  const text = String(raw || '').trim()
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('预览地址不正确')
  }
  if (parsed.protocol !== 'file:') throw new Error('预览地址不正确')
  let targetPath = ''
  try {
    targetPath = path.resolve(decodeURIComponent(parsed.pathname).replace(/^[/\\]/, ''))
  } catch {
    throw new Error('预览地址不正确')
  }
  const expected = path.resolve(path.join(here, 'local-preview.html'))
  if (targetPath.toLowerCase() !== expected.toLowerCase()) throw new Error('预览地址不正确')
  const ticket = String(parsed.searchParams.get('t') || '')
  if (!ticket || !localPreviewTickets.has(ticket)) throw new Error('预览已过期，请重新点击文件')
  return parsed.href
}

function validLocalHtmlUrl(raw) {
  const { absPath, ext } = assertLocalPreviewPath(raw)
  if (ext !== 'html' && ext !== 'htm') throw new Error('只有网页文件可以在标签页里预览')
  return pathToFileURL(absPath).href
}

/** 文本预览防源码墙：过大文件不读，二进制直接拒绝。 */
function readPreviewFile(absPath) {
  const stat = statSync(absPath)
  if (!stat.isFile()) throw new Error('目标不是文件')
  if (stat.size > LOCAL_PREVIEW_MAX_BYTES) {
    throw new Error(`文件超过 ${Math.round(LOCAL_PREVIEW_MAX_BYTES / 1024)} KB，请用默认应用打开`)
  }
  const buffer = readFileSync(absPath)
  if (buffer.includes(0)) throw new Error('这是二进制文件，请用默认应用打开')
  const text = buffer.toString('utf8')
  return { text: text.replace(/^\uFEFF/, ''), size: stat.size, mtimeMs: stat.mtimeMs }
}

/** 自带工具页（文件工作区）走 file://，但只放行安装包里那一个页面，别把任意 file:// 放开。 */
function validAppPageUrl(raw) {
  const text = String(raw || '').trim()
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('页面地址无效')
  }
  if (parsed.protocol !== 'file:') throw new Error('只允许 EAB 自带的页面')
  const absPath = path.resolve(fileURLToPath(parsed))
  const allowed = path.resolve(here, 'file-browser.html')
  if (absPath !== allowed) throw new Error('页面地址不在允许范围内')
  return parsed.href
}

function validPageUrl(raw, options = {}) {  const text = String(raw || '').trim()
  if (!text) throw new Error('网址不能为空')
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('网址格式不正确')
  }
  const isPreview = parsed.protocol === 'eab-preview:' && options.allowPreview === true
  if (!isPreview && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只允许 http/https 网页')
  }
  if (isPreview) {
    const firstPart = String(parsed.pathname || '').split('/').filter(Boolean)[0] || ''
    let projectId = ''
    try {
      projectId = decodeURIComponent(firstPart)
    } catch {
      projectId = ''
    }
    if (String(parsed.hostname || '') !== 'project' || !/^lp_[A-Za-z0-9]+$/.test(projectId)) {
      throw new Error('项目预览地址无效')
    }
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
    kind: entry.kind === AGENT_BROWSER_KIND ? AGENT_BROWSER_KIND : 'user',
    sessionId: String(entry.sessionId || ''),
    fileProjectId: String(entry.fileProjectId || ''),
    url: wc.getURL() || entry.url || '',
    title: entry.pluginTitle || wc.getTitle(),
    favicon: entry.favicon || '',
    loading: wc.isLoading(),
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward(),
    pluginPage: Boolean(entry.pluginPage),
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

/** 右侧标签页按对话归属；文件工作区跟项目走，不属于任何对话。 */
function browserTabsPayload(sessionId = activeChatSessionId) {
  const target = String(sessionId || '')
  // 文件工作区也按对话归属：切到别的对话就看不到这条标签，切回来再出现。
  const entries = [...browserViews.values()].filter(
    (entry) => !entry.pluginPage && String(entry.sessionId || '') === target,
  )
  const tabs = entries.map((entry) => ({
    pageId: entry.pageId,
    sessionId: String(entry.sessionId || ''),
    kind: entry.kind === AGENT_BROWSER_KIND ? AGENT_BROWSER_KIND : 'user',
    native: true,
    title: entry.view.webContents.getTitle() || '',
    url: entry.view.webContents.getURL() || '',
    favicon: entry.favicon || '',
    fileProjectId: String(entry.fileProjectId || ''),
    active: entry.pageId === activeBrowserPageId,
    loading: entry.view.webContents.isLoading(),
    canGoBack: entry.view.webContents.navigationHistory.canGoBack(),
    canGoForward: entry.view.webContents.navigationHistory.canGoForward(),
  }))
  const activeEntry = browserViews.get(activeBrowserPageId)
  const activePageId = activeEntry && String(activeEntry.sessionId || '') === target
    ? activeBrowserPageId
    : entries[0]?.pageId || ''
  for (const tab of tabs) tab.active = tab.pageId === activePageId
  return { sessionId: target, activePageId, tabs }
}

/** Agent 视角的标签列表：只返回隔离分区里的 Agent 标签，用户标签一概不可见。 */
function agentTabsPayload(sessionId = activeChatSessionId) {
  const payload = browserTabsPayload(sessionId)
  const tabs = payload.tabs.filter((tab) => tab.kind === AGENT_BROWSER_KIND)
  const activePageId = tabs.some((tab) => tab.pageId === payload.activePageId)
    ? payload.activePageId
    : tabs[0]?.pageId || ''
  for (const tab of tabs) tab.active = tab.pageId === activePageId
  return { sessionId: payload.sessionId, activePageId, tabs }
}

/** 上报给服务端的标签摘要只算用户自己的标签；Agent 的隔离标签不进上下文。 */
function userTabsPayload(sessionId = activeChatSessionId) {
  const payload = browserTabsPayload(sessionId)
  const tabs = payload.tabs.filter((tab) => tab.kind !== AGENT_BROWSER_KIND)
  const activePageId = tabs.some((tab) => tab.pageId === payload.activePageId)
    ? payload.activePageId
    : tabs[0]?.pageId || ''
  for (const tab of tabs) tab.active = tab.pageId === activePageId
  return { sessionId: payload.sessionId, activePageId, tabs }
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
    // Agent 标签跑在内存分区里，重启后登录态已经不在，没必要（也不该）存盘恢复。
    if (entry.kind === AGENT_BROWSER_KIND) continue
    // 文件工作区不落盘：内容就是项目目录，重启后按需重新打开即可。
    if (entry.fileProjectId) continue
    // 插件页面是当前窗口里的临时视图，重新打开时再加载，不进标签恢复。
    if (entry.pluginPage) continue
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
    const payload = userTabsPayload()
    void bridgeRequest('api/desktop/bridge/tabs', {
      method: 'POST',
      timeoutMs: 10_000,
      body: payload,
    }).catch(() => {
      // 未登录/服务重启期间忽略；下一轮状态变化或桥重连后会再上报。
    })
  }, 500)
}

/** 网页标签按 Profile 分开存，切环境不会把另一个环境的标签带过来。 */
function readStoredBrowserTabs() {
  const config = readLocalConfig()
  const key = profilePartitionSuffix(activeProfileId())
  const map = config.browserTabsByProfile
  if (map && typeof map === 'object' && map[key]) return map[key]
  if (activeProfileId() === PROFILE_DEFAULT_ID) return config.browserTabs
  return null
}

function storeBrowserTabs(value) {
  const config = readLocalConfig()
  const key = profilePartitionSuffix(activeProfileId())
  const map = { ...(config.browserTabsByProfile && typeof config.browserTabsByProfile === 'object' ? config.browserTabsByProfile : {}) }
  map[key] = value
  const patch = { browserTabsByProfile: map }
  if (activeProfileId() === PROFILE_DEFAULT_ID) patch.browserTabs = value
  writeLocalConfig(patch)
}

function persistBrowserTabsSoon() {
  if (browserTabsRestoring) return
  if (browserTabsPersistTimer) clearTimeout(browserTabsPersistTimer)
  browserTabsPersistTimer = setTimeout(() => {
    browserTabsPersistTimer = null
    storeBrowserTabs(browserTabsConfigPayload())
    reportBrowserTabsSoon()
  }, 300)
}

function persistBrowserTabsNow() {
  if (browserTabsPersistTimer) {
    clearTimeout(browserTabsPersistTimer)
    browserTabsPersistTimer = null
  }
  storeBrowserTabs(browserTabsConfigPayload())
  reportBrowserTabsSoon()
}

function setActiveBrowserPage(pageId) {
  const target = String(pageId || '')
  if (target && !browserViews.has(target)) return
  activeBrowserPageId = target
  persistBrowserTabsSoon()
}

/** 同一个本机文件已经开着预览时，复用那个标签并让它滚到目标行，不再叠新标签。 */
function reuseLocalPreviewTab(absPath, line) {
  const key = String(absPath || '').toLowerCase()
  if (!key) return null
  const entry = [...browserViews.values()].find(
    (item) => item.previewAbsPath && String(item.previewAbsPath).toLowerCase() === key,
  )
  if (!entry || entry.view.webContents.isDestroyed()) return null
  setActiveBrowserPage(entry.pageId)
  sendBrowserEvent('eab:browser-activate', { pageId: entry.pageId, tabs: browserTabsPayload().tabs })
  const at = Number(line) || 0
  if (at > 0) {
    entry.view.webContents
      .executeJavaScript(`window.__eabGotoLine && window.__eabGotoLine(${at})`)
      .catch(() => undefined)
  }
  return { pageId: entry.pageId, url: entry.view.webContents.getURL(), reused: true }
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
  storeBrowserTabs({
    version: 2,
    ownerUserId: browserTabsOwnerUserId,
    activeSessionId: '',
    sessions: {},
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
  const saved = readStoredBrowserTabs()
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
  storeBrowserTabs({
    version: 2,
    ownerUserId: '',
    activeSessionId: '',
    sessions: {},
  })
}

function hideAllViews() {
  for (const entry of browserViews.values()) {
    entry.visible = false
    entry.view.setVisible(false)
  }
  releaseStaleFileViews()
}

/**
 * 文件工作区离屏驻留策略。
 *
 * 文件标签跟着对话走：切走就收起，但页面（含树的展开状态、预览滚动位置）留在内存里，
 * 切回来立刻可用。每条对话都留一份会一直涨内存，所以只保留最近 FILE_VIEW_RESIDENT_LIMIT 个
 * 离屏的文件视图，超出按「最久没露面」回收。
 * 回收前向页面问一句：有没保存的改动就别回收，宁可多占内存也不丢稿。
 */
const FILE_VIEW_RESIDENT_LIMIT = 2
const fileViewReleasePending = new Map()
let fileViewReleaseSeq = 0

function releaseStaleFileViews() {
  const fileViews = fileBrowserViewEntries()
  if (fileViews.length <= FILE_VIEW_RESIDENT_LIMIT) return 0
  const keep = new Set(fileViews
    .filter((item) => item.visible)
    .map((item) => item.pageId))
  // 当前对话的那份无论如何都留，否则切回来要重新拉整棵树。
  const current = fileViews.filter((item) => String(item.sessionId || '') === activeChatSessionId)
  current.forEach((item) => keep.add(item.pageId))
  const candidates = fileViews
    .filter((item) => !keep.has(item.pageId))
    .sort((a, b) => Number(a.lastShownAt || a.createdAt || 0) - Number(b.lastShownAt || b.createdAt || 0))
  let released = 0
  let remaining = fileViews.length
  for (const item of candidates) {
    if (remaining <= FILE_VIEW_RESIDENT_LIMIT) break
    if (fileViewReleasePending.has(item.pageId)) continue
    // 先问页面能不能放手；有未保存改动时页面回 false，就留着。
    void askFileViewRelease(item).then((safe) => {
      if (!safe) return
      releaseFileView(item.pageId)
    })
    remaining -= 1
    released += 1
  }
  return released
}

function askFileViewRelease(entry) {
  const token = `rv_${++fileViewReleaseSeq}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      fileViewReleasePending.delete(entry.pageId)
      resolve(false)
    }, 1_500)
    fileViewReleasePending.set(entry.pageId, {
      token,
      settle: (safe) => {
        clearTimeout(timer)
        fileViewReleasePending.delete(entry.pageId)
        resolve(safe)
      },
    })
    try {
      entry.view.webContents.send('eab:file-browser-release-request', token, entry.pageId)
    } catch {
      clearTimeout(timer)
      fileViewReleasePending.delete(entry.pageId)
      resolve(false)
    }
  })
}

ipcMain.on('eab:file-browser-release-answer', (event, payload) => {
  const pageId = String(payload?.pageId || '')
  const pending = pageId ? fileViewReleasePending.get(pageId) : null
  if (!pending) return
  if (String(payload?.token || '') !== pending.token) return
  if (!isFileBrowserSender(event.sender)) return
  pending.settle(payload?.safe === true)
})

/** 真正销毁一份文件视图；页面已经没有未保存改动。 */
function releaseFileView(pageId) {
  const entry = browserViews.get(pageId)
  if (!entry) return
  browserViews.delete(pageId)
  try {
    entry.view.webContents.close()
  } catch {
    // 已销毁，忽略
  }
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(entry.view)
  } catch {
    // 视图可能已脱离窗口
  }
  if (activeBrowserPageId === pageId) {
    activeBrowserPageId = [...browserViews.keys()][0] || ''
  }
  persistBrowserTabsSoon()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('eab:browser-closed', { pageId })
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
  const entry = browserViews.get(pageId)
  const fromPreview = String(entry?.view?.webContents?.getURL?.() || '').startsWith('eab-preview://')
  try {
    url = validPageUrl(rawUrl, { allowPreview: fromPreview })
  } catch {
    return
  }
  const activate = disposition !== 'background-tab'
  void openNativePage(url, {
    allowPreview: fromPreview,
    broadcast: true,
    activate,
    // 从 Agent 标签里点开的新标签仍是 Agent 标签，不继承用户的登录态。
    kind: entry?.kind === AGENT_BROWSER_KIND ? AGENT_BROWSER_KIND : undefined,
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
      const currentUrl = String(wc.getURL() || '')
      validPageUrl(url, { allowPreview: currentUrl.startsWith('eab-preview://') })
    } catch {
      event.preventDefault()
    }
  })
  wc.on('will-redirect', (event, url) => {
    try {
      const currentUrl = String(wc.getURL() || '')
      validPageUrl(url, { allowPreview: currentUrl.startsWith('eab-preview://') })
    } catch {
      event.preventDefault()
    }
  })
  wc.on('context-menu', (_event, params) => showPageContextMenu(pageId, wc, params))
  wc.on('before-input-event', (event, input) => handleBrowserShortcut(pageId, wc, event, input))
  for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) {
    wc.on(event, () => {
      if (event === 'did-navigate' || event === 'did-navigate-in-page') {
        const entry = browserViews.get(pageId)
        if (entry) {
          // 记住当前真实地址：同址复用按它判重，跳转之后旧地址不再匹配。
          entry.url = String(wc.getURL() || entry.url || '')
          if (event === 'did-navigate') entry.favicon = ''
        }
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

/** 同址判断：忽略末尾斜杠、host 大小写与 hash，用来复用已有网页标签。 */
function samePageUrl(left, right) {
  const normalize = (value) => {
    try {
      const parsed = new URL(String(value || ''))
      const pathname = parsed.pathname.replace(/\/+$/, '') || '/'
      return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`
    } catch {
      return String(value || '').trim()
    }
  }
  const target = normalize(right)
  return Boolean(target) && normalize(left) === target
}

async function openNativePage(rawUrl, options = {}) {
  const url = options.allowPreviewPage === true
    ? validPreviewWrapperUrl(rawUrl)
    : options.allowLocalFile === true
      ? validLocalHtmlUrl(rawUrl)
      : options.allowAppPage === true
        ? validAppPageUrl(rawUrl)
        : validPageUrl(rawUrl, { allowPreview: options.allowPreview === true })
  const requestedPageId = String(options.pageId || '')
  const pageId = /^dp_[A-Za-z0-9_-]{4,80}$/.test(requestedPageId)
    ? requestedPageId
    : `dp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  const kind = options.kind === AGENT_BROWSER_KIND ? AGENT_BROWSER_KIND : 'user'
  // 同一对话里再打开同一个地址：切到已有页签，不再叠一个新的（网页端连点同一个链接也只是回到那个页面）。
  // 恢复历史页签、文件工作区、预览页各有固定 pageId，不走复用。
  const reuseSafe = !requestedPageId
    && !options.previewAbsPath
    && !options.fileProjectId
    && !options.pluginPage
    && options.allowLocalFile !== true
    && options.allowPreviewPage !== true
    && options.reuseExisting !== false
  if (reuseSafe) {
    const targetSessionId = String(options.sessionId || activeChatSessionId || '')
    const existing = [...browserViews.values()].find((entry) => (
      !entry.pluginPage
      && !entry.fileProjectId
      && entry.kind === kind
      && String(entry.sessionId || '') === targetSessionId
      && samePageUrl(entry.url || entry.view.webContents.getURL(), url)
    ))
    if (existing) {
      if (options.activate !== false) activeBrowserPageId = existing.pageId
      const state = currentState(existing.pageId, { activate: options.activate !== false })
      if (state && options.broadcast) sendBrowserEvent('eab:browser-tab-open', state)
      return { ...state, reused: true }
    }
  }
  const browserSession = kind === AGENT_BROWSER_KIND ? agentWebSession() : webSession()
  const view = new WebContentsView({
    webPreferences: {
      session: browserSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      ...(options.preload ? { preload: options.preload } : {}),
    },
  })
  view.setBackgroundColor('#ffffff')
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
  view.setVisible(false)
  mainWindow.contentView.addChildView(view)
  const entry = {
    pageId,
    view,
    kind,
    url,
    visible: false,
    favicon: '',
    // 每条原生标签都记住它属于哪条对话；文件工作区也一样，切对话就跟着收起。
    sessionId: String(options.sessionId || activeChatSessionId || ''),
    // 本地文件预览标签记住它预览的是哪个绝对路径，重复点同一文件时用来复用标签。
    previewAbsPath: String(options.previewAbsPath || ''),
    // 文件工作区标签记住它属于哪个本机项目；关闭、鉴权都靠它区分普通网页标签。
    fileProjectId: String(options.fileProjectId || ''),
    // 插件页面嵌在主窗口里显示（不是独立窗口，也不进右侧标签列表）。
    pluginPage: options.pluginPage === true,
    pluginTitle: String(options.pluginTitle || ''),
    // 驻留回收用它排先后：创建时间兜底，露出画面时刷新 lastShownAt。
    createdAt: Date.now(),
    lastShownAt: Date.now(),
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
  // 跳页前先把已录到的动作落进流程，跳完之后再补一条 navigate。
  await flushRecording(entry)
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
  await flushRecording(entry)
  return currentState(pageId)
}

function browserTargetEntry(rawPageId, sessionId = '', kind = '') {
  const scope = String(sessionId || '')
  const wantKind = kind === AGENT_BROWSER_KIND ? AGENT_BROWSER_KIND : ''
  const entryKind = (item) => (item.kind === AGENT_BROWSER_KIND ? AGENT_BROWSER_KIND : 'user')
  const pageId = String(rawPageId || '').trim() || activeBrowserPageId || ''
  let entry = browserViews.get(pageId)
  if (!entry && !rawPageId) {
    entry = [...browserViews.values()].find(
      (item) => (!scope || String(item.sessionId || '') === scope)
        && (!wantKind || entryKind(item) === wantKind),
    )
  }
  if (!entry) throw Object.assign(new Error('右侧没有可操作的浏览器标签页'), { code: 'not_found' })
  if (scope && String(entry.sessionId || '') !== scope) {
    throw Object.assign(new Error('该标签页不属于当前对话'), { code: 'not_found' })
  }
  // Agent 只能操作自己那套无登录态的标签，用户标签始终由用户自己掌控。
  if (wantKind && entryKind(entry) !== wantKind) {
    throw Object.assign(new Error('这个标签属于用户自己的浏览器，Agent 不能操作'), { code: 'forbidden' })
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
  return clickNativeSelector(entry, `[data-eab-ref="${targetRef}"]`)
}

/** 按任意 CSS 选择器点击；ref 点击与 D13 试运行共用同一套表单保护。 */
async function clickNativeSelector(entry, selector) {
  const sel = String(selector || '').trim()
  if (!sel) throw Object.assign(new Error('缺少元素选择器'), { code: 'validation' })
  const armed = await armRecording(entry, { kind: 'click', selector: sel })
  const check = await entry.view.webContents.executeJavaScript(`(() => {
    const node = document.querySelector(${JSON.stringify(sel)})
    if (!node) return { ok: false, code: 'not_found', message: '页面元素已变化，请重新 snapshot' }
    const tag = String(node.tagName || '').toLowerCase()
    const type = String(node.type || node.getAttribute('type') || '').toLowerCase()
    const form = node.closest('form')
    const inForm = Boolean(form)
    const formFields = form ? Array.from(form.querySelectorAll('input, textarea, [contenteditable="true"]')) : []
    const sensitive = formFields.some((item) =>
      ['password', 'email', 'file', 'tel', 'number', 'date'].includes(String(item.type || '').toLowerCase()),
    )
    const textInputs = formFields.filter((item) => {
      const tag = String(item.tagName || '').toLowerCase()
      if (tag === 'textarea') return true
      if (tag === 'input') return ['text', 'search'].includes(String(item.type || 'text').toLowerCase())
      return item.getAttribute('contenteditable') === 'true'
    })
    const buttonLabel = [
      node.innerText,
      node.getAttribute('value'),
      node.getAttribute('aria-label'),
      node.getAttribute('title'),
      node.getAttribute('name'),
    ].filter(Boolean).join(' ').toLowerCase()
    const searchInput = textInputs.length === 1 ? textInputs[0] : null
    const searchFieldLabel = searchInput
      ? [
          searchInput.getAttribute('name'),
          searchInput.getAttribute('id'),
          searchInput.getAttribute('placeholder'),
          searchInput.type,
        ].filter(Boolean).join(' ').toLowerCase()
      : ''
    const standaloneSearch =
      !inForm &&
      type === 'submit' &&
      /(百度一下|搜索|搜一下|search|find|query)/.test(buttonLabel)
    const searchSubmit =
      (!sensitive &&
        Boolean(searchInput) &&
        /(搜索|百度|查询|搜一下|search|find|query|go)/.test(buttonLabel) &&
        (/(search|query|keyword|word|key|wd|q|搜索|查询)/.test(searchFieldLabel) ||
          String(searchInput.tagName || '').toLowerCase() === 'textarea')) ||
      standaloneSearch
    if (tag === 'select' || tag === 'textarea') return { ok: false, code: 'validation', message: '该元素不支持直接点击' }
    if (tag === 'button' && (inForm || type === 'submit') && !searchSubmit) {
      return { ok: false, code: 'validation', message: '不允许提交表单：只放行搜索表单' }
    }
    if (tag === 'input' && type === 'submit' && !searchSubmit) {
      return { ok: false, code: 'validation', message: '不允许提交表单：只放行搜索表单' }
    }
    if (tag === 'input' && type !== 'button' && type !== 'submit') {
      return { ok: false, code: 'validation', message: '该输入框不支持直接点击，请用 type' }
    }
    node.scrollIntoView({ block: 'center' })
    node.focus()
    node.click()
    return { ok: true }
  })()`, true)
  if (!check?.ok) throw Object.assign(new Error(String(check?.message || '点击失败')), { code: check?.code || 'validation' })
  commitArmedStep(entry, armed)
  await flushRecording(entry)
}

async function typeNativeRef(entry, ref, text) {
  const targetRef = String(ref || '').trim()
  if (!/^e[0-9]{1,4}$/.test(targetRef)) throw Object.assign(new Error('元素引用无效，请重新 snapshot'), { code: 'validation' })
  return typeNativeSelector(entry, `[data-eab-ref="${targetRef}"]`, text)
}

async function typeNativeSelector(entry, selector, text) {
  const sel = String(selector || '').trim()
  if (!sel) throw Object.assign(new Error('缺少元素选择器'), { code: 'validation' })
  const value = String(text || '')
  if (!value.trim()) throw Object.assign(new Error('输入内容不能为空'), { code: 'validation' })
  if (value.length > 500) throw Object.assign(new Error('输入内容过长（最多 500 字）'), { code: 'validation' })
  const armed = await armRecording(entry, { kind: 'fill', selector: sel, value })
  const check = await entry.view.webContents.executeJavaScript(`(() => {
    const node = document.querySelector(${JSON.stringify(sel)})
    if (!node) return { ok: false, code: 'not_found', message: '页面元素已变化，请重新 snapshot' }
    const tag = String(node.tagName || '').toLowerCase()
    const type = String(node.type || node.getAttribute('type') || '').toLowerCase()
    if (tag !== 'input' && tag !== 'textarea') return { ok: false, code: 'validation', message: '只能向搜索框或文本框输入内容' }
    if (tag === 'input' && !['search', 'text', 'url'].includes(type)) return { ok: false, code: 'validation', message: '该输入框类型不允许自动输入' }
    node.scrollIntoView({ block: 'center' })
    node.focus()
    if (typeof node.select === 'function') node.select()
    const prototype = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    if (setter) setter.call(node, ${JSON.stringify(value)})
    else node.value = ${JSON.stringify(value)}
    // 多行搜索框（如百度新版首页）在 input 事件里会直接跳搜索结果；
    // 这里只写值，保留“输入后点搜索按钮”的两步操作，普通输入框仍派发事件驱动 React。
    if (tag !== 'textarea') {
      node.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(value)} }))
      node.dispatchEvent(new Event('change', { bubbles: true }))
    }
    const expected = ${JSON.stringify(value)}
    return { ok: node.value === expected, code: node.value === expected ? null : 'validation', message: node.value === expected ? null : '页面未接受输入内容', value: node.value }
  })()`, true)
  if (!check?.ok) throw Object.assign(new Error(String(check?.message || '输入失败')), { code: check?.code || 'validation' })
  commitArmedStep(entry, armed)
  await flushRecording(entry)
}

async function scrollNativePage(entry, direction) {
  const delta = direction === 'up' ? -600 : 600
  await entry.view.webContents.executeJavaScript(`window.scrollBy(0, ${delta})`, true)
}

async function pressNativeKey(entry, ref, key) {
  const targetRef = String(ref || '').trim()
  if (targetRef && !/^e[0-9]{1,4}$/.test(targetRef)) throw Object.assign(new Error('元素引用无效，请重新 snapshot'), { code: 'validation' })
  return pressNativeSelector(entry, targetRef ? `[data-eab-ref="${targetRef}"]` : '', key)
}

async function pressNativeSelector(entry, selector, key) {
  const allowed = new Set([
    'Enter',
    'Tab',
    'Escape',
    'Backspace',
    'Delete',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Home',
    'End',
    'PageUp',
    'PageDown',
  ])
  const value = String(key || '').trim()
  if (!allowed.has(value)) throw Object.assign(new Error('该按键不在白名单内'), { code: 'validation' })
  const sel = String(selector || '').trim()
  const armed = await armRecording(entry, { kind: 'press', selector: sel, key: value })
  if (sel) {
    const focused = await entry.view.webContents.executeJavaScript(`(() => {
      const node = document.querySelector(${JSON.stringify(sel)})
      if (!node) return false
      node.scrollIntoView({ block: 'center' })
      node.focus()
      return true
    })()`, true)
    if (!focused) throw Object.assign(new Error('页面元素已变化，请重新 snapshot'), { code: 'not_found' })
  }
  if (value === 'Enter') {
    const guard = await entry.view.webContents.executeJavaScript(`(() => {
      const active = document.activeElement
      const form = active && active.closest ? active.closest('form') : null
      if (!form) return { sensitive: false }
      const inputs = Array.from(form.querySelectorAll('input'))
      return {
        sensitive: inputs.some((item) =>
          ['password', 'email', 'file', 'tel', 'number', 'date'].includes(String(item.type || '').toLowerCase()),
        ),
      }
    })()`, true)
    if (guard?.sensitive) {
      throw Object.assign(new Error('不允许提交登录、支付或上传表单'), {
        code: 'validation',
        hint: '自动化只放行搜索表单；这类表单需要用户本人确认后手动提交',
      })
    }
  }
  const wc = entry.view.webContents
  wc.focus()
  wc.sendInputEvent({ type: 'keyDown', keyCode: value })
  wc.sendInputEvent({ type: 'keyUp', keyCode: value })
  await new Promise((resolve) => setTimeout(resolve, 180))
  if (wc.isLoading()) await waitForWebContentsLoad(wc, 8_000)
  commitArmedStep(entry, armed)
  await flushRecording(entry)
}

async function captureNativePageImage(entry) {
  const wc = entry.view.webContents
  const image = await wc.capturePage()
  if (!image.isEmpty()) return image
  // 右侧浏览器面板被收起或窗口不在前台时，capturePage() 会返回空图。
  // 先让 UI 把该标签所在的工作台展开，再等一帧重新截图。
  if (!entry.visible) {
    setActiveBrowserPage(entry.pageId)
    const payload = browserTabsPayload(entry.sessionId)
    sendBrowserEvent('eab:browser-activate', { pageId: entry.pageId, tabs: payload.tabs })
    await new Promise((resolve) => setTimeout(resolve, 900))
    const retry = await entry.view.webContents.capturePage()
    if (!retry.isEmpty()) return retry
  }
  return image
}

async function screenshotNativePage(entry) {
  const image = await captureNativePageImage(entry)
  const buffer = image.toPNG()
  const size = image.getSize()
  if (!buffer.length || size.width <= 0 || size.height <= 0) {
    throw Object.assign(new Error('浏览器截图失败：页面当前不可见'), {
      code: 'upstream',
      hint: '切换到该浏览器标签后重试，或直接把页面内容返回给用户',
    })
  }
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
      const payload = agentTabsPayload(sessionId)
      const active = payload.tabs.find((tab) => tab.pageId === payload.activePageId)
      return {
        ok: true,
        result: {
          action,
          pageId: payload.activePageId || null,
          title: active?.title || '',
          url: active?.url || '',
          text: payload.tabs.length === 0
            ? 'Agent 浏览器当前没有标签页（用户自己的标签不在这里）。'
            : `Agent 浏览器共有 ${payload.tabs.length} 个标签页：${payload.tabs.map((tab, index) => `${index + 1}. ${tab.active ? '[当前] ' : ''}${tab.title || '未命名页面'} ${tab.url}`).join('；')}`,
          elements: [],
          screenshot: null,
          truncated: false,
          closed: false,
          hint: null,
          native: true,
          isolated: true,
          activePageId: payload.activePageId,
          tabs: payload.tabs,
        },
      }
    }
    if (action === 'open') {
      const rawUrl = String(args.url || '').trim()
      if (!rawUrl) throw Object.assign(new Error('打开网页需要 url'), { code: 'validation' })
      if (agentRequestBlocked(rawUrl)) {
        throw Object.assign(new Error('Agent 浏览器不能访问 EAB 自身地址或本地文件'), {
          code: 'forbidden',
          hint: '换成公开网页地址；EAB 宿主与本地 file:// 只允许用户自己在标签里打开',
        })
      }
      const state = await openNativePage(rawUrl, {
        broadcast: true,
        activate: true,
        sessionId,
        kind: AGENT_BROWSER_KIND,
      })
      const entry = browserViews.get(state.pageId)
      await waitForWebContentsLoad(entry.view.webContents)
      return { ok: true, result: await snapshotNativePage(state.pageId, 'open') }
    }
    const entry = browserTargetEntry(args.pageId, sessionId, AGENT_BROWSER_KIND)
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
    if (action === 'press') {
      await pressNativeKey(entry, args.ref, args.key)
      await new Promise((resolve) => setTimeout(resolve, 200))
      return { ok: true, result: await snapshotNativePage(entry.pageId, 'press') }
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
      const opened = await openTerminalForConversation({ conversationId, cwd, cols, rows, agent: true })
      if (!opened?.ok) throw Object.assign(new Error(String(opened?.error || '终端启动失败')), { code: 'internal' })
      return { ok: true, result: opened }
    }
    if (action === 'run' || action === 'exec') {
      await openTerminalForConversation({ conversationId, cwd, cols, rows, agent: true })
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
      const opened = await openTerminalForConversation({ conversationId, cwd: previousCwd, cols, rows, agent: true })
      if (!opened?.ok) throw Object.assign(new Error(String(opened?.error || '终端重启失败')), { code: 'internal' })
      return { ok: true, result: opened }
    }
    throw Object.assign(new Error(`不支持的终端操作：${action}`), { code: 'validation' })
  } catch (error) {
    return terminalJobError(error, '确认 EAB 桌面端在线，并允许 Agent 操作当前对话的终端。')
  }
}

/**
 * 服务端 capability_run 工具派下来的任务：在桌面端沙箱里跑一个已装能力包。
 * 服务端只传 id 和参数，包在哪、怎么起、超时怎么收口全在这边决定；
 * 返回给模型的只留它需要的东西（结果值 + 尾部日志），不把几千条事件塞进上下文。
 */
async function executeCapabilityBridgeJob(job) {
  const args = job?.args && typeof job.args === 'object' ? job.args : {}
  const id = String(args.id || '').trim()
  try {
    if (!id) throw Object.assign(new Error('缺少能力包 id'), { code: 'validation' })
    const run = await runCapability(app.getPath('userData'), id, {
      args: Array.isArray(args.args) ? args.args.map(String) : [],
      timeoutMs: Number(args.timeoutMs) || undefined,
    })
    const logs = Array.isArray(run.events)
      ? run.events
          .filter((event) => event && (event.type === 'log' || event.type === 'error'))
          .map((event) => String(event.text ?? event.message ?? '').trim())
          .filter(Boolean)
          .slice(-40)
      : []
    const result = {
      ok: run.ok,
      id: run.id,
      version: run.version,
      exitCode: run.code,
      durationMs: run.durationMs,
      result: run.result === undefined ? null : run.result,
      logs,
      stderr: String(run.stderr || '').slice(-2000),
      workdir: run.workdir,
      timedOut: run.timedOut,
      error: run.error || '',
    }
    if (!run.ok) {
      return {
        ok: false,
        result,
        error: {
          status: run.timedOut ? 'conflict' : 'internal',
          message: String(run.error || `能力包 ${id} 执行失败`),
          hint: '看 stderr 与 logs 定位；参数不对就按包声明的用法重试一次。',
        },
      }
    }
    return { ok: true, result }
  } catch (error) {
    return terminalJobError(error, '确认这个能力包还装着（设置 → 本地能力），签名与目录都要在。')
  }
}

async function applyDesktopSessionCookie() {
  if (!chatUrl) return
  // 桌面凭据与网页会话是同一份 eab_session：主进程接口用 Bearer，插件页面窗口用 Cookie。
  // 这里把已加密保存的桌面凭据同步成远端 Cookie，插件页面才能在独立窗口里以当前员工身份打开。
  const token = readDesktopClientToken() || String(process.env.EAB_DESKTOP_COOKIE || '').trim()
  if (!token) return
  const origin = new URL(chatUrl).origin
  await webSession().cookies.set({
    url: origin,
    name: 'eab_session',
    value: token,
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: origin.startsWith('https:'),
    expirationDate: (Date.now() + 30 * 24 * 60 * 60 * 1000) / 1000,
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

const DESKTOP_UI_CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

/**
 * app://eab 只服务 desktop-ui 构建产物，且禁止 ../ 逃出根目录。
 * 渲染层需要的服务端数据一律走 fetch + Bearer，不在这里代理 /api。
 */
async function handleDesktopUiRequest(request) {
  const root = desktopUiRoot()
  if (!root) return new Response('desktop ui not built', { status: 404 })
  let pathname = '/'
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname) || '/'
  } catch {
    return new Response('bad request', { status: 400 })
  }
  if (pathname === '/') pathname = '/index.html'
  const target = path.resolve(root, `.${pathname}`)
  const normalizedRoot = path.resolve(root) + path.sep
  if (!target.startsWith(normalizedRoot)) {
    return new Response('not found', { status: 404 })
  }
  try {
    const body = await readFile(target)
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': DESKTOP_UI_CONTENT_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store',
      },
    })
  } catch (err) {
    console.warn('[eab-desktop] desktop ui file failed', { target, err })
    return new Response('not found', { status: 404 })
  }
}

function installDesktopUiProtocol() {
  if (!desktopUiRoot()) return
  // 主窗口跑在 persist:eab-web-* 独立分区里，协议必须挂到同一个 session 上；
  // 只挂全局 protocol 会让 app://eab 在主窗口里直接 ERR_FAILED。
  const targetSession = webSession()
  if (targetSession.protocol.isProtocolHandled?.('app')) return
  targetSession.protocol.handle('app', handleDesktopUiRequest)
}

async function loadDesktopUiPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (!desktopUiRoot()) {
    // 旧构建没有带 desktop-ui 时退回远端页面，避免直接白屏。
    return loadChatPageLegacy()
  }
  destroyAllViews()
  try {
    await mainWindow.loadURL('app://eab/index.html')
  } catch (err) {
    console.warn('[eab-desktop] desktop ui load failed', err)
    await loadSetupPage({
      state: 'error',
      target: 'app://eab/index.html',
      reason: 'desktop-ui',
      message: `桌面端本机界面加载失败：${err?.message || err}`,
      returnable: false,
    })
  }
}

async function loadChatPageLegacy() {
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
    const certificateFailure = /ERR_CERT|CERT_|certificate|CERT_AUTHORITY/i.test(
      [err?.message, err?.code, err?.cause?.message, err?.cause?.code].filter(Boolean).join(' '),
    )
    await loadSetupPage({
      state: 'error',
      target: chatUrl,
      reason: certificateFailure ? 'certificate' : '',
      message: certificateFailure
        ? '当前电脑没有信任这个 HTTPS 站点的证书链。可以安装内网根证书，或仅信任此站点的当前证书后重试。'
        : message,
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

async function loadChatPage() {
  if (DESKTOP_UI_ENABLED) return loadDesktopUiPage()
  return loadChatPageLegacy()
}

/* ── D1：主窗口渲染进程自恢复 ──────────────────────────────────────────
 * 渲染进程崩掉时，右侧原生标签（WebContentsView）和终端 PTY 的宿主其实都还活在主进程里。
 * 旧实现直接 destroyAllViews + destroyAllTerminals，用户视角就是"页面一崩，标签和终端全没了"。
 * 现在的策略：保留它们，按 0/1/3 秒三次重载主页面；页面回来后自己调 eab:browser-tabs
 * 重新绑定标签、按 resumeId 重新接管终端。三次都失败才进恢复页（recovery.html）。
 */
const RENDER_RECOVERY_DELAYS = [0, 1000, 3000]
const RENDER_RECOVERY_HEALTH_TIMEOUT = 30000
let renderRecoveryAttempts = 0
let renderRecoveryTimer = null
let renderRecoveryHealthTimer = null
let renderSafeMode = false
let renderSafeModeReason = ''

function clearRenderRecoveryTimers() {
  if (renderRecoveryTimer) {
    clearTimeout(renderRecoveryTimer)
    renderRecoveryTimer = null
  }
  if (renderRecoveryHealthTimer) {
    clearTimeout(renderRecoveryHealthTimer)
    renderRecoveryHealthTimer = null
  }
}

function renderRecoveryLog(stage, detail = {}) {
  try {
    console.log('[eab-desktop] renderer recovery', { stage, ...detail })
  } catch {
    // 日志失败不影响恢复流程。
  }
}

function armRenderRecoveryHealthCheck() {
  if (renderRecoveryHealthTimer) clearTimeout(renderRecoveryHealthTimer)
  renderRecoveryHealthTimer = setTimeout(() => {
    renderRecoveryHealthTimer = null
    if (renderSafeMode || isQuitting || shutdownStarted) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    // 已经加载完就没必要再判超时，交给 did-finish-load 收尾。
    if (!mainWindow.webContents.isLoadingMainFrame()) return
    enterRenderSafeMode('页面 30 秒内没有完成加载')
  }, RENDER_RECOVERY_HEALTH_TIMEOUT)
}

function scheduleMainRendererRecovery(reason) {
  if (isQuitting || shutdownStarted || renderSafeMode) return
  const delay = RENDER_RECOVERY_DELAYS[renderRecoveryAttempts]
  if (delay === undefined) {
    enterRenderSafeMode(`连续 ${RENDER_RECOVERY_DELAYS.length} 次重载失败（${reason}）`)
    return
  }
  renderRecoveryAttempts += 1
  renderRecoveryLog('reload-scheduled', { attempt: renderRecoveryAttempts, delay, reason })
  renderRecoveryTimer = setTimeout(() => {
    renderRecoveryTimer = null
    if (isQuitting || shutdownStarted || renderSafeMode) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    // 先藏标签，避免新页面还没布局时旧标签叠在错误位置。
    hideAllViews()
    armRenderRecoveryHealthCheck()
    try {
      mainWindow.webContents.reload()
    } catch (error) {
      renderRecoveryLog('reload-failed', { error: String(error?.message || error) })
      scheduleMainRendererRecovery(reason)
    }
  }, delay)
}

function markRenderRecoverySucceeded(url = '') {
  if (renderSafeMode) return
  // 恢复页 / 连接页也是 did-finish-load，只有回到工作台才算恢复成功。
  if (/^file:/i.test(String(url || ''))) return
  if (!renderRecoveryAttempts) return
  renderRecoveryLog('recovered', { attempts: renderRecoveryAttempts })
  renderRecoveryAttempts = 0
  clearRenderRecoveryTimers()
}

function enterRenderSafeMode(reason) {
  if (renderSafeMode || isQuitting || shutdownStarted) return
  renderSafeMode = true
  renderSafeModeReason = String(reason || '')
  clearRenderRecoveryTimers()
  renderRecoveryLog('safe-mode', { reason: renderSafeModeReason })
  if (!mainWindow || mainWindow.isDestroyed()) return
  hideAllViews()
  const page = path.join(here, 'recovery.html')
  if (!existsSync(page)) return
  mainWindow.loadFile(page, { query: { reason: renderSafeModeReason } }).catch((error) => {
    renderRecoveryLog('safe-mode-page-failed', { error: String(error?.message || error) })
  })
}

async function reloadWorkspaceFromRecovery() {
  renderSafeMode = false
  renderSafeModeReason = ''
  renderRecoveryAttempts = 0
  clearRenderRecoveryTimers()
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口已关闭' }
  if (!chatUrl) {
    await loadChatPage()
    return { ok: true }
  }
  try {
    // 不走 loadChatPage：它会 destroyAllViews，把恢复期间保住的标签页一起清掉。
    await mainWindow.loadURL(chatUrl)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describeConnectionFailure(error) }
  }
}

async function createWindow() {
  desktopTargetReady = false
  chatUrl = readConfiguredChatUrl()
  if (chatUrl) await applyDesktopSessionCookie()
  // Windows 默认菜单会把 Ctrl+W 注册成“关闭窗口”加速键，导致网页标签的 Ctrl+W 永远收不到。
  // EAB 自己接管浏览器快捷键，所以直接移除默认应用菜单。
  if (process.platform === 'win32') Menu.setApplicationMenu(null)
  const restored = restoredWindowState()
  const customWindowChrome = process.platform === 'win32'
  mainWindow = new BrowserWindow({
    ...restored.bounds,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#f7f8fa',
    title: 'EAB',
    icon: trayIconPath() || undefined,
    show: false,
    // Windows 使用网页自绘标题栏：保留原生阴影和缩放边框，去掉系统标题栏。
    ...(customWindowChrome ? { frame: false, thickFrame: true, hasShadow: true } : {}),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      session: webSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 常驻托盘时窗口隐藏仍要保持会话 SSE 和后台任务状态更新，不做 Chromium 后台节流。
      backgroundThrottling: false,
    },
  })
  mainWindow.setMenuBarVisibility(false)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // 聊天页里的文档/外链仍允许打开系统浏览器；OAuth 类弹窗不在这里处理。
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.once('ready-to-show', () => {
    try {
      mainWindow.setSkipTaskbar(false)
    } catch {
      // 忽略不支持的窗口管理器。
    }
    if (restored.maximized && !isQuitting) {
      try {
        mainWindow.maximize()
      } catch {
        // 忽略不支持最大化的窗口管理器。
      }
    }
    // 开机自启带 --background 时只创建托盘和后台页面，不抢用户当前窗口焦点；
    // 如果托盘创建失败，仍然显示窗口，避免出现不可恢复的幽灵进程。
    if (!isQuitting && !(START_IN_BACKGROUND && tray && !pendingNotificationOpen)) mainWindow.show()
    if (serviceHealth.status !== 'online') mainWindow.setTitle('EAB · 连接中断')
    if (activeTaskCount > 0) mainWindow.setProgressBar(2)
    flushPendingNotificationOpen()
    sendWindowChromeState()
  })
  // 窗口大小/位置在拖动和缩放后落盘，下次启动恢复；最大化状态单独保存。
  for (const eventName of ['resize', 'move', 'maximize', 'unmaximize']) {
    mainWindow.on(eventName, scheduleWindowStatePersist)
  }
  // 自绘标题栏需要跟着窗口的最大化、焦点和显示状态刷新。
  for (const eventName of ['maximize', 'unmaximize', 'minimize', 'restore', 'focus', 'blur', 'show']) {
    mainWindow.on(eventName, sendWindowChromeState)
  }
  mainWindow.on('focus', () => {
    try {
      mainWindow.flashFrame(false)
    } catch {
      // 忽略不支持闪烁的窗口管理器。
    }
    if (trayUnreadCount > 0) {
      trayUnreadCount = 0
      refreshTrayStatus()
    }
  })
  // 关闭按钮只收起主窗口，不结束进程；真正的退出走托盘菜单或应用更新。
  mainWindow.on('close', (event) => {
    if (isQuitting) return
    if (!tray) {
      // 托盘创建失败时不能把窗口藏起来变成不可恢复的幽灵进程，按真实关闭处理；
      // window-all-closed 会在没有托盘时回退到 app.quit()。
      return
    }
    event.preventDefault()
    persistWindowStateNow()
    mainWindow.hide()
    try {
      mainWindow.setSkipTaskbar(true)
    } catch {
      // 忽略不支持的窗口管理器。
    }
    if (!readLocalConfig().closeTipShown) {
      writeLocalConfig({ closeTipShown: true })
      notifyResidentMode()
    }
  })
  mainWindow.webContents.on('did-start-loading', () => {
    desktopTargetReady = false
  })
  mainWindow.webContents.on('did-finish-load', () => {
    flushPendingNotificationOpen()
    flushPendingConnectorOauth()
    sendWindowChromeState()
    markRenderRecoverySucceeded(mainWindow?.webContents.getURL() || '')
  })
  // 主页面刷新时不要销毁右侧标签页和终端：标签页本体在 Electron 主进程里，
  // 刷新只重建聊天页面。这里先隐藏，等新页面通过 eab:browser-tabs 取回并重新绑定。
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      hideAllViews()
      // 终端 PTY 保留在宿主进程里，刷新后按对话快照 resume，不杀进程。
    }
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    renderRecoveryLog('gone', { reason: details?.reason || '', exitCode: details?.exitCode })
    // D1：这里只落盘、不销毁。标签页宿主和终端 PTY 都在主进程，
    // 页面重载后会用 eab:browser-tabs / terminal-adopt 重新接回去。
    if (browserViews.size > 0) persistBrowserTabsNow()
    hideAllViews()
    scheduleMainRendererRecovery(details?.reason || 'crashed')
  })
  // 恢复重载期间如果主框架加载失败（服务暂时不可达），继续按退避重试，而不是停在空白页。
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame || renderSafeMode) return
    // -3 是主动取消（新导航打断旧导航），不算失败。
    if (errorCode === -3) return
    if (!renderRecoveryAttempts) return
    renderRecoveryLog('load-failed', { errorCode, errorDescription })
    scheduleMainRendererRecovery(errorDescription || `load ${errorCode}`)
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
    // 正常关闭按钮已被拦截为 hide，只有真正退出/异常销毁才会走到这里。
    persistWindowStateNow()
    if (browserViews.size > 0) persistBrowserTabsNow()
    if (!shutdownStarted) {
      destroyAllViews()
      destroyAllTerminals()
      stopDesktopBridge()
    }
    mainWindow = null
  })
}

/**
 * 「截图提问」用的一次性整屏截取：按主屏物理像素抓全分辨率图，交给渲染层当图片附件。
 * 与 launcherScreenshot 的区别是不压缩到 1280×720，保证小字也能看清。
 */
async function captureScreenForComposer() {
  try {
    const display = screen.getPrimaryDisplay()
    const scale = display.scaleFactor || 1
    const width = Math.max(1, Math.min(5120, Math.round(display.size.width * scale)))
    const height = Math.max(1, Math.min(2880, Math.round(display.size.height * scale)))
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } })
    const source = sources.find((item) => item.id.startsWith('screen:')) || sources[0]
    if (!source || source.thumbnail.isEmpty()) return null
    const now = new Date()
    const pad = (value) => String(value).padStart(2, '0')
    const name = `屏幕截图-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`
    return {
      dataUrl: `data:image/png;base64,${source.thumbnail.toPNG().toString('base64')}`,
      name,
      width,
      height,
    }
  } catch (error) {
    writeDesktopLog('warn', ['[capture-screen] failed', String(error?.message || error)])
    return null
  }
}

ipcMain.handle('eab:capture-screen', () => captureScreenForComposer())

ipcMain.handle('eab:server-info', () => ({
  serverUrl: chatUrl,
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  profile: (() => {
    const active = activeProfile()
    return active ? { id: active.id, name: active.name } : null
  })(),
}))

/**
 * 新桌面渲染层把员工会话交回主进程保管：
 * - 页面只拿得到“有没有登录”，拿不到另一个窗口的凭据；
 * - 主进程调 API 时用同一份 token，不再依赖远端 Cookie。
 */
ipcMain.handle('eab:client-session-get', (event) => (
  mainWindowForEvent(event) ? { token: readDesktopClientToken() } : { token: '' }
))
ipcMain.handle('eab:client-session-set', async (event, token) => {
  if (!mainWindowForEvent(event)) throw new Error('只有 EAB 工作台可以保存会话')
  writeDesktopClientToken(token)
  if (String(token || '').trim()) await applyDesktopSessionCookie().catch(() => {})
  return { ok: true }
})
ipcMain.handle('eab:client-session-clear', async (event) => {
  if (!mainWindowForEvent(event)) throw new Error('只有 EAB 工作台可以清除会话')
  clearDesktopClientToken()
  if (chatUrl) {
    const origin = new URL(chatUrl).origin
    await webSession().cookies.remove(origin, 'eab_session').catch(() => {})
  }
  return { ok: true }
})

ipcMain.handle('eab:desktop-preferences-get', () => desktopPreferences())
ipcMain.handle('eab:desktop-preferences-set', (_event, patch) => setDesktopPreferences(patch))
ipcMain.handle('eab:computer-control-get', (_event, payload) => {
  const sessionId = typeof payload === 'string' ? payload : String(payload?.sessionId || '')
  const approvalMode = typeof payload === 'object' && payload ? String(payload.approvalMode || '') : ''
  return computerControlState(sessionId, approvalMode)
})
ipcMain.handle('eab:computer-control-approval', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以登记操作授权')
  }
  return setComputerApproval(payload)
})
ipcMain.handle('eab:computer-control-one-shot', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以登记仅本次授权')
  }
  return setComputerOneShot(payload)
})
ipcMain.handle('eab:computer-control-set', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以修改电脑接管权限')
  }
  return setComputerControl(payload)
})
ipcMain.handle('eab:computer-control-pause', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以暂停电脑接管')
  }
  return setComputerPause(payload)
})

/* D361 电脑记忆：设置页只给统计与开关，画面本体不给渲染层，免得整目录被页面读走。 */
ipcMain.handle('eab:computer-memory-get', () => ({
  enabled: computerMemoryPref().enabled,
  ...computerMemoryStore.stats(),
}))
ipcMain.handle('eab:computer-memory-set', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以修改电脑记忆')
  }
  const enabled = Boolean(payload?.enabled)
  writeLocalConfig({ computerMemory: { enabled } })
  // 关掉即清空：用户的画面不该在「已经关掉」之后还留在磁盘上。
  if (!enabled) computerMemoryStore.clear()
  return { ok: true, enabled, stats: computerMemoryStore.stats() }
})
ipcMain.handle('eab:computer-memory-clear', (event) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以清空电脑记忆')
  }
  const result = computerMemoryStore.clear()
  return { ...result, stats: computerMemoryStore.stats() }
})

/* D353：屏幕顶部控制条的两个入口 —— 读状态、暂停/继续/停止。
   条是独立小窗，只认它自己的 webContents，主窗口不走这条路。 */
ipcMain.handle('eab:computer-bar-state', (event) => {
  if (!isComputerBarClient(event)) return { ok: false, error: '只有顶部控制条可以读取接管状态' }
  return computerBarState()
})
ipcMain.handle('eab:computer-bar-action', (event, payload = {}) => {
  if (!isComputerBarClient(event)) return { ok: false, error: '只有顶部控制条可以操作接管状态' }
  const kind = String(payload?.kind || '')
  const sessionId = String(computerBarSessionId || '').trim()
  if (kind === 'pause' || kind === 'resume') {
    if (!sessionId) return { ok: false, error: '当前没有正在接管的对话', state: computerBarState() }
    try {
      setComputerPause({ sessionId, paused: kind === 'pause' })
    } catch (err) {
      // 没授权时暂停位写不进去：把真实结论回给条，别在界面上装作按下了。
      return { ok: false, error: err?.message || '暂停失败', state: computerBarState() }
    }
    return { ok: true, state: computerBarState() }
  }
  if (kind === 'takeover' || kind === 'release') {
    // 「接管」是条上的第三个语义：不是踩刹车，是把方向盘直接拿过来 —— 与预览窗里的
    // 「接管 / 交还」同一份状态（virtualDesktopTakeover），Agent 下一步动作会被拦回。
    if (!sessionId) return { ok: false, error: '当前没有正在接管的对话', state: computerBarState() }
    const take = kind === 'takeover'
    virtualDesktopTakeover = take ? { sessionId, at: Date.now() } : { sessionId: '', at: 0 }
    virtualDesktopAgentActivity = { ...virtualDesktopAgentActivity, sessionId, paused: take }
    broadcastVirtualDesktopActivity()
    if (take) {
      // 接管之后人要用鼠标键盘，窗口必须真的在前面并拿到焦点，这里不能 showInactive。
      try {
        const name = virtualDesktopAgentActivity.desktopName || DEFAULT_VIRTUAL_DESKTOP_NAME
        openVirtualDesktopPreview(name, { focus: true })
      } catch (error) {
        writeDesktopLog('warn', ['[computer-bar] takeover focus failed', String(error?.message || error)])
      }
    } else {
      try {
        if (virtualPreviewWindow && !virtualPreviewWindow.isDestroyed()) virtualPreviewWindow.setAlwaysOnTop(false)
      } catch { }
    }
    // 接管期间条不自动收（20 秒空转只能收起「Agent 在干活」那条），交还后才恢复计时。
    clearTimeout(computerBarIdleTimer)
    computerBarIdleTimer = null
    if (!take && computerBarSessionId) {
      computerBarIdleTimer = setTimeout(() => hideComputerBar(), COMPUTER_BAR_IDLE_MS)
    } else if (take && !computerBarWindow?.isVisible()) {
      showComputerBar(sessionId, computerBarDetail || '你已接管')
    }
    pushComputerBarState()
    return { ok: true, takeover: take, state: computerBarState() }
  }
  if (kind === 'stop') {
    // 停止 = 真的收回授权，不只是踩个刹车：主窗口「操作授权」随之回到未授权，
    // Agent 下一条动作会被闸门挡回，用户重新点授权就能接着做。
    setComputerControl({ mode: 'off' })
    if (virtualDesktopTakeover.sessionId) {
      virtualDesktopTakeover = { sessionId: '', at: 0 }
    }
    virtualDesktopAgentActivity = { ...virtualDesktopAgentActivity, at: 0, action: '', label: '', paused: false }
    broadcastVirtualDesktopActivity()
    hideComputerBar()
    return { ok: true, stopped: true, state: computerBarState() }
  }
  return { ok: false, error: '未知的控制条动作' }
})

/**
 * D350：虚拟桌面画面与输入的合法调用方。
 * 独立预览窗和右栏「虚拟桌面」面板看的是同一块隐藏桌面，两边都放行；
 * 主窗口渲染层与预览窗共用同一份 preload 能力，不存在越权扩大。
 */
function isVirtualDesktopClient(event) {
  const sender = event?.sender
  if (!sender) return false
  if (virtualPreviewWindow && !virtualPreviewWindow.isDestroyed() && sender === virtualPreviewWindow.webContents) return true
  if (mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents) return true
  return false
}

ipcMain.handle('eab:virtual-desktop-preview-open', (_event, payload = {}) => {
  const name = String(payload?.desktopName || '').trim()
  const provider = normalizeDesktopSessionKind(payload?.provider)
  if (provider !== 'local-hidden') {
    return { ok: false, error: `${provider} 执行环境尚未启用，当前只有本机隐藏桌面可用` }
  }
  openVirtualDesktopPreview(name, { provider })
  return { ok: true, provider }
})

/**
 * D350：右栏面板登记「我正在看这块桌面」。
 * 有观察者时不再自动弹独立预览窗，也不再让独立窗抢焦点。
 */
ipcMain.handle('eab:virtual-desktop-watch', (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) return { ok: false, watching: virtualDesktopWatchers > 0, error: '只有 EAB 窗口可以登记虚拟桌面观察者' }
  if (payload?.watching === false) virtualDesktopWatchers = Math.max(0, virtualDesktopWatchers - 1)
  else if (payload?.watching === true) virtualDesktopWatchers += 1
  return { ok: true, watching: virtualDesktopWatchers > 0, watchers: virtualDesktopWatchers }
})

/**
 * D352：把方向盘接过来 / 交还。
 * 接管只拦同一会话的隔离桌面动作，不碰权限档位，也不影响别的会话；
 * 用户在窗口里点一下就生效，Agent 下一步会被退回并被告知在等人。
 */
/* D352：预览窗刚打开时拉一次当前活动，避免「Agent 早就在动、窗口后开」时状态位空白。 */
ipcMain.handle('eab:virtual-desktop-agent-state', (event) => {
  if (!isVirtualDesktopClient(event)) return { ok: false }
  const active = Date.now() - virtualDesktopAgentActivity.at < 12_000
  return {
    ok: true,
    active,
    label: active ? virtualDesktopAgentActivity.label : '',
    sessionId: virtualDesktopAgentActivity.sessionId,
    takeover: Boolean(virtualDesktopTakeover.sessionId),
  }
})
ipcMain.handle('eab:virtual-desktop-takeover', (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) return { ok: false, error: '只有 EAB 窗口可以接管虚拟桌面' }
  const sessionId = String(payload?.sessionId || virtualDesktopAgentActivity.sessionId || '').trim()
  const take = payload?.takeover !== false
  if (take) {
    virtualDesktopTakeover = { sessionId, at: Date.now() }
  } else {
    virtualDesktopTakeover = { sessionId: '', at: 0 }
  }
  virtualDesktopAgentActivity = { ...virtualDesktopAgentActivity, sessionId, paused: take }
  broadcastVirtualDesktopActivity()
  try {
    if (!take && virtualPreviewWindow && !virtualPreviewWindow.isDestroyed()) virtualPreviewWindow.setAlwaysOnTop(false)
  } catch { }
  return { ok: true, takeover: take, sessionId }
})

/** 正在运行的虚拟桌面清单：面板据此在多个桌面之间切换。 */
ipcMain.handle('eab:virtual-desktop-list', () => ({
  ok: true,
  provider: virtualPreviewProvider,
  desktops: virtualDesktops.list().filter((item) => virtualDesktops.has(item.name)),
}))

/**
 * D350：面板里的「新建桌面」。
 * 之前只能等 Agent 调 virtualCreate 才起得来，用户自己想看一块干净桌面时没有入口。
 * target 为空就只起整块桌面（宿主自带 Explorer shell）。
 */
ipcMain.handle('eab:virtual-desktop-ensure', async (_event, payload = {}) => {
  const name = String(payload?.desktopName || '').trim() || DEFAULT_VIRTUAL_DESKTOP_NAME
  try {
    const existing = virtualDesktops.has(name)
    const result = existing
      ? await virtualDesktops.status(name)
      : await virtualDesktops.create(name, {
        target: String(payload?.target || ''),
        arguments: String(payload?.arguments || ''),
      })
    return { ...result, created: !existing, desktopName: name }
  } catch (error) {
    return { ok: false, desktopName: name, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-share-start', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以发起共享' }
  }
  try {
    return await startVirtualShare(String(payload?.desktopName || ''))
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-share-stop', async (event) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以停止共享' }
  }
  try {
    return await stopVirtualShare('user')
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-share-status', (event) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以读取共享状态' }
  }
  return virtualShareState()
})

ipcMain.handle('eab:virtual-desktop-share-copy', (event) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以复制共享链接' }
  }
  const viewUrl = String(virtualShare?.viewUrl || '')
  if (!viewUrl || virtualShare?.stopped) return { ok: false, error: '当前没有可复制的共享链接' }
  try {
    clipboard.writeText(viewUrl)
    return { ok: true, viewUrl }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

// 只读自检：宿主已存在读运行时矩阵，未启动回本地资源齐全性核对，不新起宿主。
ipcMain.handle('eab:virtual-desktop-probe', async (_event, payload = {}) => {
  const requested = String(payload?.desktopName || '').trim()
  // 设置页不指定桌面名。宿主按名字分开放，只认默认名就会在 Agent 用了别的名字时
  // 一直显示「宿主未启动」；这里改成优先读最近活跃的那个宿主。
  const activeName = requested
    ? requested
    : (virtualDesktops.list()
      .filter((item) => virtualDesktops.has(item.name))
      .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))[0]?.name || '')
  const name = activeName || DEFAULT_VIRTUAL_DESKTOP_NAME
  // 进页面那一次是浅检测：宿主没起就只核对打包资源，不碰系统。
  // 用户点「重新检测」时传 deep：真的起一次宿主、读桌面/Explorer/UIA 矩阵，再立刻收掉。
  // 不然宿主平时不开，这一行永远是「宿主未启动」，用户读到的是「能力受限」。
  const deep = payload?.deep === true
  if (!virtualDesktops.has(name)) {
    const local = probeLocalVirtualDesktop()
    if (!deep || !local.ok) return local
    try {
      await virtualDesktops.create(name, {})
      const runtime = await virtualDesktops.probe(name)
      return { ...local, ...runtime, deep: true, desktopName: name }
    } catch (error) {
      return { ...local, ok: false, deep: true, error: `起宿主自检失败：${String(error?.message || error)}` }
    } finally {
      try {
        await virtualDesktops.close(name)
      } catch (error) {
        console.warn('[eab-desktop] 自检后收宿主失败', error?.message || error)
      }
    }
  }
  try {
    return { ...(await virtualDesktops.probe(name)), deep, desktopName: name }
  } catch (error) {
    return { ...probeLocalVirtualDesktop(), ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-frame', async (_event, payload = {}) => {
  const name = String(payload?.desktopName || '').trim()
  if (!virtualDesktops.has(name)) {
    return { ok: false, unavailable: true, desktopName: name || 'EAB-Agent-VD', error: '虚拟桌面还没启动' }
  }
  try {
    return await currentPreviewProvider(name).frame({
      mode: String(payload?.mode || 'desktop'),
      windowId: Number(payload?.windowId) || 0,
      maxDimension: Number(payload?.maxDimension) || 1400,
    })
  } catch (error) {
    return { ok: false, unavailable: true, desktopName: name, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-input', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以发送输入' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) {
    return { ok: false, error: '虚拟桌面还没启动' }
  }
  if (virtualShare && !virtualShare.stopped && virtualShare.controlActive) {
    return { ok: false, error: '远程操作端正在控制，请先停止共享或等待租约结束' }
  }
  // 用户亲手上手就默认「接管」：Agent 刚动过（12 秒内）说明两边在抢同一块桌面，
  // 直接接管，免得它下一步又把窗口点走。
  if (!virtualDesktopTakeover.sessionId && Date.now() - virtualDesktopAgentActivity.at < 12_000 && virtualDesktopAgentActivity.sessionId) {
    virtualDesktopTakeover = { sessionId: virtualDesktopAgentActivity.sessionId, at: Date.now() }
    virtualDesktopAgentActivity = { ...virtualDesktopAgentActivity, paused: true }
    broadcastVirtualDesktopActivity()
  }
  const kind = String(payload?.kind || 'pointer')
  try {
    if (kind === 'key') {
      const key = String(payload?.key || '')
      const text = String(payload?.text || '')
      if (!key && !text) return { ok: false, error: '键盘动作缺少 key 或 text' }
      if (text.length > 4000) return { ok: false, error: '粘贴文本过长' }
      return await currentPreviewProvider(name).input({
        kind: 'key',
        key: key.slice(0, 20),
        text,
        modifiers: Array.isArray(payload?.modifiers) ? payload.modifiers.slice(0, 4).map(String) : [],
      })
    }
    return await currentPreviewProvider(name).input({
      kind: 'pointer',
      action: String(payload?.action || '').slice(0, 10),
      xRatio: Math.max(0, Math.min(1, Number(payload?.xRatio) || 0)),
      yRatio: Math.max(0, Math.min(1, Number(payload?.yRatio) || 0)),
      buttons: Number(payload?.buttons) || 0,
      detail: Math.max(1, Math.min(2, Number(payload?.detail) || 1)),
      delta: Math.max(-2400, Math.min(2400, Number(payload?.delta) || 0)),
      axis: ['vertical', 'horizontal'].includes(String(payload?.axis)) ? String(payload.axis) : 'vertical',
    })
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-menu-bar', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以读取菜单栏' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) {
    return { ok: false, error: '虚拟桌面还没启动' }
  }
  try {
    return await virtualDesktops.menuBar(name, { windowId: Number(payload?.windowId) || 0 })
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-menu-command', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以执行菜单命令' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) {
    return { ok: false, error: '虚拟桌面还没启动' }
  }
  const windowId = Number(payload?.windowId) || 0
  const commandId = Number(payload?.commandId) || 0
  if (!windowId || !commandId) return { ok: false, error: '菜单命令缺少窗口或命令号' }
  try {
    return await virtualDesktops.menuCommand(name, { windowId, commandId })
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

// 预览窗的「已开窗口」切换：只允许预览窗调用，目标窗口必须仍在当前虚拟桌面里。
ipcMain.handle('eab:virtual-desktop-focus-window', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以切换窗口' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) {
    return { ok: false, error: '虚拟桌面还没启动' }
  }
  const windowId = Number(payload?.windowId) || 0
  if (!windowId) return { ok: false, error: '切换窗口缺少 windowId' }
  try {
    return await virtualDesktops.focusWindow(name, { windowId })
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-stats', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以读取资源曲线' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  try {
    return await virtualDesktops.stats(name)
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-open-computer', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以打开此电脑' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  try {
    const result = await virtualDesktops.launch(name, { target: 'explorer.exe', arguments: 'shell:MyComputerFolder' })
    return { ok: true, launch: result }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-start-apps', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以读取应用清单' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  try {
    return await virtualDesktops.startApps(name)
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-open-app', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以启动应用' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  const appId = String(payload?.appId || '').trim().slice(0, 260)
  const appName = String(payload?.name || '').trim().slice(0, 120)
  if (!appId) return { ok: false, error: '缺少应用 AppID' }
  try {
    return await virtualDesktops.openApp(name, { appId, name: appName })
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-app-icons', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以读取应用图标' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  const appIds = Array.isArray(payload?.appIds) ? payload.appIds.slice(0, 30).map((item) => String(item || '').slice(0, 260)) : []
  if (!appIds.length) return { ok: false, error: '缺少应用 AppID' }
  try {
    return await virtualDesktops.appIcons(name, { appIds })
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-open-apps', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以打开所有应用' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  try {
    const result = await virtualDesktops.launch(name, { target: 'explorer.exe', arguments: 'shell:AppsFolder' })
    return { ok: true, launch: result }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-open-file', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以打开文件' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  try {
    const picked = await dialog.showOpenDialog(virtualPreviewWindow, {
      title: '在虚拟桌面中打开',
      properties: ['openFile'],
    })
    if (picked.canceled || !picked.filePaths?.length) return { ok: true, opened: false }
    const filePath = picked.filePaths[0]
    await virtualDesktops.launch(name, { target: filePath })
    return { ok: true, opened: true, name: path.basename(filePath), path: filePath }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-open-recent', async (event, payload = {}) => {
  if (!isVirtualDesktopClient(event)) {
    return { ok: false, error: '只有虚拟桌面预览窗口可以打开最近文档' }
  }
  const name = String(payload?.desktopName || '').trim()
  if (!name || !virtualDesktops.has(name)) return { ok: false, error: '虚拟桌面还没启动' }
  const rawPath = String(payload?.path || '').trim()
  if (!rawPath || !path.isAbsolute(rawPath)) return { ok: false, error: '最近文档路径无效', missing: true }
  const filePath = path.resolve(rawPath)
  try {
    if (!statSync(filePath).isFile()) return { ok: false, error: '最近文档不是文件', missing: true }
    await virtualDesktops.launch(name, { target: filePath })
    return { ok: true, opened: true, name: path.basename(filePath), path: filePath }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, error: '最近文档已不存在', missing: true }
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-window-action', async (event, payload = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return { ok: false, error: '预览窗口已关闭' }
  const action = String(payload?.action || '')
  try {
    if (action === 'minimize') {
      win.minimize()
      return { ok: true, minimized: true, maximized: win.isMaximized() }
    }
    if (action === 'toggle-maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
      return { ok: true, maximized: win.isMaximized() }
    }
    if (action === 'close') {
      win.close()
      return { ok: true, closed: true }
    }
    return { ok: false, error: `未知窗口操作：${action}` }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-close', async (_event, payload = {}) => {
  const name = String(payload?.desktopName || '').trim()
  if (!virtualDesktops.has(name)) {
    return { ok: true, closed: false, desktopName: name || 'EAB-Agent-VD' }
  }
  try {
    return await currentPreviewProvider(name).close()
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:virtual-desktop-status', async (_event, payload = {}) => {
  // 面板不带桌面名时跟最近活跃的那块走，和设置页自检同一口径。
  const requested = String(payload?.desktopName || '').trim()
  const name = requested || virtualDesktops.list()
    .filter((item) => virtualDesktops.has(item.name))
    .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))[0]?.name || ''
  if (!name || !virtualDesktops.has(name)) {
    return { ok: true, exists: false, windowCount: 0, windows: [], desktopName: requested || DEFAULT_VIRTUAL_DESKTOP_NAME, provider: virtualPreviewProvider }
  }
  try {
    const result = await currentPreviewProvider(name).status()
    return { ...result, provider: virtualPreviewProvider }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) }
  }
})
ipcMain.handle('eab:desktop-notify', (_event, payload) => showTaskNotification(payload))
ipcMain.on('eab:desktop-target-ready', (event) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return
  desktopTargetReady = true
  flushPendingNotificationOpen(true)
  flushPendingConnectorOauth(true)
})
ipcMain.on('eab:task-activity', (_event, count) => applyActiveTaskCount(count))
ipcMain.on('eab:service-health', (_event, payload) => applyServiceHealth(payload))

ipcMain.on('eab:window-minimize', (event) => {
  const win = mainWindowForEvent(event)
  if (win && !win.isMinimized()) win.minimize()
})
ipcMain.handle('eab:window-toggle-maximize', (event) => {
  const win = mainWindowForEvent(event)
  if (!win) return windowChromeState()
  if (win.isMinimized()) win.restore()
  if (win.isMaximized()) win.unmaximize()
  else win.maximize()
  sendWindowChromeState()
  return windowChromeState()
})
ipcMain.on('eab:window-close', (event) => {
  mainWindowForEvent(event)?.close()
})
ipcMain.handle('eab:window-chrome-state', (event) => (
  mainWindowForEvent(event) ? windowChromeState() : { maximized: false, focused: false, fullscreen: false }
))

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
      // 切换服务需要真正重启进程；先放行关闭拦截，否则 quit 会被托盘逻辑挡回去。
      isQuitting = true
      shutdownDesktop()
      app.relaunch()
      app.quit()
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

ipcMain.handle('eab:trust-server', (event, rawUrl) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 连接设置页可以信任内网证书')
  }
  return trustServerCertificate(rawUrl)
})

ipcMain.handle('eab:get-server', () => ({ serverUrl: chatUrl, returnable: Boolean(chatUrl) }))

/**
 * 切换 Profile 必须重启：主窗口分区在进程启动时确定，
 * 同进程换分区会让 Cookie 与已登录页面串到新环境里。
 */
function relaunchDesktopApp(delay = 150) {
  setTimeout(() => {
    isQuitting = true
    shutdownDesktop()
    app.relaunch()
    app.quit()
  }, delay)
}

ipcMain.handle('eab:profiles-list', () => profilesPayload())

ipcMain.handle('eab:profile-create', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 连接设置页可以新增连接')
  }
  const url = normalizeChatUrl(payload?.serverUrl)
  const state = readProfilesState()
  if (state.profiles.some((item) => item.serverUrl === url)) {
    throw new Error('这个地址已经在连接列表里了，直接点那一行切换即可')
  }
  const id = profileIdFromUrl(url)
  const entry = normalizeProfileEntry({
    id,
    name: payload?.name,
    serverUrl: url,
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  })
  if (!entry) throw new Error('连接信息不完整')
  persistProfiles([...state.profiles, entry], entry.id)
  relaunchDesktopApp()
  return { ok: true, restarting: true, id: entry.id }
})

ipcMain.handle('eab:profile-delete', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 连接设置页可以删除连接')
  }
  const id = sanitizeProfileId(payload?.id)
  const state = readProfilesState()
  if (!state.profiles.some((item) => item.id === id)) throw new Error('没有这个连接')
  if (id === state.activeId) throw new Error('当前正在使用的连接不能删除；先切到别的连接再删')
  if (state.profiles.length <= 1) throw new Error('至少要保留一个连接')
  const next = state.profiles.filter((item) => item.id !== id)
  persistProfiles(next, state.activeId)
  // 连同该环境的登录态、缓存与窗口/标签记忆一起清掉。
  try {
    await session.fromPartition(`persist:eab-web-${profilePartitionSuffix(id)}`).clearStorageData()
  } catch {
    // 分区尚未创建或已被占用时忽略，下次启动仍按新 Profile 走。
  }
  const key = profilePartitionSuffix(id)
  const config = readLocalConfig()
  const patch = {}
  if (config.windowStateByProfile && typeof config.windowStateByProfile === 'object') {
    const map = { ...config.windowStateByProfile }
    delete map[key]
    patch.windowStateByProfile = map
  }
  if (config.browserTabsByProfile && typeof config.browserTabsByProfile === 'object') {
    const map = { ...config.browserTabsByProfile }
    delete map[key]
    patch.browserTabsByProfile = map
  }
  if (Object.keys(patch).length) writeLocalConfig(patch)
  return profilesPayload()
})

ipcMain.handle('eab:profile-switch', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 连接设置页可以切换连接')
  }
  const id = sanitizeProfileId(payload?.id)
  const state = readProfilesState()
  if (!state.profiles.some((item) => item.id === id)) throw new Error('没有这个连接')
  if (id === state.activeId) return { ok: true, restarting: false, ...profilesPayload() }
  persistProfiles(
    state.profiles.map((item) => (
      item.id === id ? { ...item, lastUsedAt: new Date().toISOString() } : item
    )),
    id,
  )
  relaunchDesktopApp()
  return { ok: true, restarting: true, id }
})

/**
 * 本地项目目录选择：文件夹选择框在桌面客户端所在机器弹出，
 * 返回真实绝对路径给网页；服务端只接受已存在且可写的目录。
 */
ipcMain.handle('eab:desktop-info', () => desktopInfo())

ipcMain.handle('eab:terminal-shells', () => ({
  ok: true,
  defaultShellId: TERMINAL_SHELL_DEFAULT,
  shells: terminalShellOptions(),
}))

ipcMain.handle('eab:terminal-create', async (_event, options) => {
  terminalProbeStage('ipc-create')
  const result = await createTerminalSession({
    cwd: options?.cwd,
    cols: options?.cols,
    rows: options?.rows,
    conversationId: options?.conversationId,
    resumeId: options?.resumeId,
    shellId: options?.shellId,
    // 右栏一枚终端页签一个 tabKey：同一个对话多开终端时各连各的壳。
    tabKey: options?.tabKey,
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
  const shellId = previous?.shellId || TERMINAL_SHELL_DEFAULT
  // 重启要留在原页签上：带住 tabKey，新的壳才不会被当成别人那一页。
  const tabKey = previous?.tabKey || ''
  closeTerminalSession(id)
  return createTerminalSession({ cwd, conversationId, shellId, tabKey })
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

/**
 * 只查文件是否存在，不读内容、不跟随目录；用于任务产物/改动落盘状态校准。
 * 主窗口是可信调用方，但仍只接受本机绝对路径，避免把网络路径当成文件。
 */
ipcMain.handle('eab:path-exists', async (event, payload = {}) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    return { exists: false, error: '只有 EAB 工作台可以检查文件状态' }
  }
  const target = String(payload?.absPath || '').trim()
  if (!target) return { exists: false, error: '文件路径不能为空' }
  if (!/^[a-zA-Z]:[\\/]/.test(target)) return { exists: false, error: '只支持本机绝对路径' }
  try {
    return { exists: statSync(target).isFile(), error: '' }
  } catch {
    return { exists: false, error: '文件不存在或无法访问' }
  }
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
ipcMain.handle('eab:open-console', (event, url) => {
  // 失败一律回 {ok:false,error}，不要 throw：invoke 的异常在渲染进程只能拿到
  // 一句笼统的报错，具体原因（地址不属于当前服务等）就丢了。
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    return { ok: false, error: '只有 EAB 工作台可以打开管理后台' }
  }
  try {
    return createConsoleWindow(url)
  } catch (error) {
    console.warn('[eab-desktop] open console rejected', error)
    writeDesktopLog('warn', ['[console] open rejected', { entry: String(url || ''), reason: error?.message || '' }])
    return { ok: false, error: error?.message || '管理后台地址无效' }
  }
})
ipcMain.handle('eab:open-local-preview', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以打开项目预览')
  }
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.relPath || '').trim()
  const sessionId = String(payload?.sessionId || activeChatSessionId || '')
  const url = localPreviewPageUrl(projectId, relPath)
  return openNativePage(url, {
    allowPreview: true,
    broadcast: true,
    sessionId,
  })
})
/**
 * D17 文件卡预览入口：按扩展名分流。
 * - 网页：仍然按 §5.19 直接跑真页面；
 * - 文本/图片：打开本机预览页（local-preview.html），由它自己排版；
 * - 其余（Office/PDF/压缩包/未知）：交系统默认应用，返回 external 让前端提示。
 */
ipcMain.handle('eab:preview-local-file', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以打开本机文件预览')
  }
  const absPath = String(payload?.absPath || '').trim()
  const sessionId = String(payload?.sessionId || activeChatSessionId || '')
  const line = Number(payload?.line) || 0
  const target = assertLocalPreviewPath(absPath)
  if (target.kind === 'page') {
    return openNativePage(target.absPath, { allowLocalFile: true, broadcast: true, sessionId })
  }
  if (target.kind === 'text' || target.kind === 'image') {
    // 同一个文件已经在预览就别再开一个标签：激活它并让它自己滚到目标行。
    const reused = reuseLocalPreviewTab(target.absPath, line)
    if (reused) return reused
    return openNativePage(localPreviewTicketUrl(target.absPath, line), {
      allowPreviewPage: true,
      broadcast: true,
      sessionId,
      previewAbsPath: target.absPath,
      preload: path.join(here, 'local-preview-preload.cjs'),
    })
  }
  const failure = await shell.openPath(target.absPath)
  if (failure) return { ok: false, external: true, error: failure, path: target.absPath }
  return { ok: true, external: true, path: target.absPath }
})

/**
 * M5 文件浏览器：独立窗口，左文件树 + 中预览 + 顶部多标签。
 * 页面只拿到「相对路径 + 只读文本」，路径归一化和敏感路径拦截都留在主进程，
 * 目录/文件内容一律走服务端接口（桌面端 bridge 才知道项目根在哪台机器上）。
 */
/**
 * 系统「用 EAB 打开」：HKCU 下给 * 号文件类型挂一个右键项，命令行把绝对路径丢回来。
 * 只写当前用户、只在 Windows，失败只打日志不影响启动。
 */
const OPEN_FILE_FLAG = '--open-file'
const OPEN_WITH_LABEL = '用 EAB 打开'
let pendingOpenPath = null
let openWithRegistered = false

function openFileArg(argv = []) {
  // Chromium 会重排命令行：`--open-file <path>` 里的路径可能与开关分离，
  // 所以注册表统一写 `--open-file=<path>`，两种写法都认。
  for (const raw of argv) {
    const arg = String(raw || '').trim()
    if (arg.toLowerCase().startsWith(`${OPEN_FILE_FLAG}=`)) {
      return arg.slice(OPEN_FILE_FLAG.length + 1).replace(/^"+|"+$/g, '').trim()
    }
  }
  const at = argv.findIndex((arg) => String(arg || '').trim() === OPEN_FILE_FLAG)
  if (at < 0) return ''
  const next = String(argv[at + 1] || '').trim()
  return next.startsWith('--') ? '' : next
}

function runReg(args) {
  // 不能指望 PATH：这台机器上 PATH 里没有 System32，得拼绝对路径。
  const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
  return new Promise((resolve) => {
    try {
      const child = spawn(regExe, args, { windowsHide: true, stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => resolve(code === 0))
    } catch {
      resolve(false)
    }
  })
}

async function registerOpenWith() {
  if (process.platform !== 'win32' || openWithRegistered) return
  openWithRegistered = true
  const exe = process.execPath
  const shellKey = 'HKCU\\Software\\Classes\\*\\shell\\EAB'
  const results = await Promise.all([
    runReg(['add', shellKey, '/ve', '/d', OPEN_WITH_LABEL, '/f']),
    runReg(['add', shellKey, '/v', 'Icon', '/d', `"${exe}",0`, '/f']),
    runReg(['add', shellKey, '/v', 'MultiSelectModel', '/d', 'Single', '/f']),
    runReg(['add', `${shellKey}\\command`, '/ve', '/d', `"${exe}" ${OPEN_FILE_FLAG}="%1"`, '/f']),
  ])
  // 每次启动重写一遍，保证注册项永远指向当前这份 exe（构建目录版与安装版会互相顶替）。
  console.log(`[eab-desktop] open-with registered=${results.every(Boolean)} exe=${exe}`)
}

/** 把绝对路径换算成项目内相对路径；不在项目里返回空串。 */
function relativeInsideProject(rootPath, absPath) {
  const norm = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const root = norm(rootPath)
  const target = norm(absPath)
  if (!root || !target) return ''
  if (target.toLowerCase() === root.toLowerCase()) return ''
  if (!target.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return ''
  return target.slice(root.length).replace(/^\/+/, '')
}

/** 按文件路径反查所属本地项目，把文件窗口叫出来并定位到它。 */
async function openFileFromShell(rawPath) {
  const absPath = String(rawPath || '').trim()
  if (!absPath || !existsSync(absPath)) {
    console.warn(`[eab-desktop] open-with missing file ${absPath}`)
    await dialog.showMessageBox({
      type: 'warning',
      title: '用 EAB 打开',
      message: '找不到这个文件',
      detail: absPath || '没有拿到文件路径',
      buttons: ['好'],
    })
    return false
  }
  let projects = []
  try {
    const listing = await fileBrowserApi('/api/local-projects')
    projects = Array.isArray(listing?.projects) ? listing.projects : []
  } catch (error) {
    console.warn('[eab-desktop] open-with list projects failed', error)
  }
  let host = null
  let rel = ''
  for (const project of projects) {
    if (!project || !project.rootPath || !/^lp_[A-Za-z0-9]+$/.test(String(project.id || ''))) continue
    const inside = relativeInsideProject(project.rootPath, absPath)
    if (!inside) continue
    if (!host || String(project.rootPath).length > String(host.rootPath).length) {
      host = project
      rel = inside
    }
  }
  if (!host) {
    console.warn(`[eab-desktop] open-with no project for ${absPath} projects=${projects.length}`)
    await dialog.showMessageBox({
      type: 'info',
      title: '用 EAB 打开',
      message: '这个文件不在任何 EAB 项目里',
      detail: '先把它所在的目录加进 EAB 项目，再从这里打开。',
      buttons: ['好'],
    })
    return false
  }
  pendingOpenPath = { projectId: String(host.id), rel }
  // 主窗口里把项目文件工作区开成一条标签，并把目标文件推过去（冷启动交给 bootstrap 带走）。
  const sessionId = String(activeChatSessionId || '')
  const state = await openFileBrowserTab(host.id, { sessionId })
  if (state?.reused) {
    const entry = browserViews.get(fileBrowserPageIdOf(String(host.id), sessionId))
    if (entry && !entry.view.webContents.isDestroyed() && !entry.view.webContents.isLoading()) {
      pendingOpenPath = null
      entry.view.webContents.send('eab:file-browser-open-path', rel)
    }
  }
  return true
}

let fileBrowserWindow = null

/**
 * 文件工作区在主窗口里就是一条原生标签（WebContentsView），不再单开窗口。
 * 标签跟着对话走：同一个项目在不同对话里各有一条，pageId 由项目编号 + 对话编号推出来。
 */
const FILE_BROWSER_PAGE_PREFIX = 'dp_fb_'

function fileBrowserPageIdOf(projectId, sessionId = '') {
  const suffix = String(sessionId || '').trim()
  return suffix
    ? `${FILE_BROWSER_PAGE_PREFIX}${projectId}__${suffix}`
    : `${FILE_BROWSER_PAGE_PREFIX}${projectId}`
}

function fileBrowserTabUrl(projectId, options = {}) {
  const query = new URLSearchParams({ project: String(projectId), embed: '1' })
  // new=file：从新标签页的「新建文件」进来，网页加载完直接停在新建那一行。
  if (options.newFile === true) query.set('new', 'file')
  return `${pathToFileURL(path.join(here, 'file-browser.html')).href}?${query.toString()}`
}

/** 当前所有文件工作区标签的 webContents，用来给 IPC 判发送者。 */
function fileBrowserViewEntries() {
  return [...browserViews.values()].filter((entry) => Boolean(entry.fileProjectId))
}

async function openFileBrowserTab(rawProjectId, options = {}) {
  const projectId = String(rawProjectId || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) throw new Error('项目编号无效')
  const sessionId = String(options.sessionId || activeChatSessionId || '')
  const relPath = String(options.relPath || '').trim()
  const line = Math.max(0, Number(options.line) || 0)
  const newFile = options.newFile === true
  const pageId = fileBrowserPageIdOf(projectId, sessionId)
  const existing = browserViews.get(pageId)
  if (existing) {
    activeBrowserPageId = pageId
    const state = currentState(pageId, { activate: true })
    const view = existing.view.webContents
    if (!view.isDestroyed() && (newFile || relPath)) {
      const push = () => {
        if (view.isDestroyed()) return
        if (newFile) view.send('eab:file-browser-new-file', {})
        else view.send('eab:file-browser-open-path', { relPath, line })
      }
      if (view.isLoading()) view.once('did-finish-load', push)
      else push()
    }
    sendBrowserEvent('eab:browser-tab-open', state)
    return { ...state, reused: true }
  }
  // 新标签的 bootstrap 在页面加载时取一次 pendingOpenPath；必须在 openNativePage 之前排队。
  if (relPath) pendingOpenPath = { projectId, rel: relPath, line }
  return openNativePage(fileBrowserTabUrl(projectId, { newFile }), {
    allowAppPage: true,
    pageId,
    preload: path.join(here, 'file-browser-preload.cjs'),
    broadcast: true,
    // 文件工作区跟着对话走：记住打开它的那条对话，切走就收起，切回来还在。
    sessionId,
    fileProjectId: projectId,
  })
}

function createFileBrowserWindow(rawProjectId) {
  const projectId = String(rawProjectId || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) throw new Error('项目编号无效')
  const href = `${pathToFileURL(path.join(here, 'file-browser.html')).href}?project=${encodeURIComponent(projectId)}`
  if (fileBrowserWindow && !fileBrowserWindow.isDestroyed()) {
    if (fileBrowserWindow.__eabProjectId !== projectId) {
      fileBrowserWindow.__eabProjectId = projectId
      void fileBrowserWindow.loadURL(href).catch((error) => {
        console.warn('[eab-desktop] reload file browser failed', error)
      })
    }
    if (fileBrowserWindow.isMinimized()) fileBrowserWindow.restore()
    fileBrowserWindow.show()
    fileBrowserWindow.focus()
    return { ok: true, reused: true }
  }
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 880,
    minHeight: 560,
    backgroundColor: '#f7f8f9',
    title: 'EAB 文件',
    show: false,
    frame: true,
    autoHideMenuBar: true,
    icon: trayIconPath() || undefined,
    webPreferences: {
      session: webSession(),
      preload: path.join(here, 'file-browser-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  fileBrowserWindow = win
  win.__eabProjectId = projectId
  win.setMenuBarVisibility(false)
  // 页面里的标题只描述当前文件，原生标题栏固定成「EAB 文件」，避免窗口名来回跳。
  win.on('page-title-updated', (event) => {
    event.preventDefault()
    win.setTitle('EAB 文件')
  })
  win.once('ready-to-show', () => win.show())
  // 关窗先问页面：有没保存的改动就拦下来，页面给「留下来 / 放弃并关闭」，别让人一按 X 就丢稿。
  win.on('close', (event) => {
    if (win.__eabAllowClose) return
    event.preventDefault()
    if (!win.webContents.isDestroyed()) win.webContents.send('eab:file-browser-close-request')
  })
  win.on('closed', () => {
    if (fileBrowserWindow === win) fileBrowserWindow = null
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  void win.loadURL(href).catch((error) => console.warn('[eab-desktop] file browser load failed', error))
  return { ok: true }
}

const PLUGIN_PAGE_PREFIX = 'dp_pp_'

function pluginPageIdOf(href) {
  return `${PLUGIN_PAGE_PREFIX}${crypto.createHash('sha256').update(String(href || '')).digest('hex').slice(0, 16)}`
}

/**
 * 插件页面直接嵌在当前工作台窗口里：主进程建一个 WebContentsView，渲染层给出实际矩形。
 * 不新开 BrowserWindow，也不广播成右侧标签；关闭时由渲染层调用 eab:close 销毁。
 */
async function openPluginPageInline(rawUrl, rawTitle) {
  if (!chatUrl) throw new Error('还没有连接 EAB 服务器')
  const url = new URL(String(rawUrl || ''))
  const origin = new URL(chatUrl).origin
  if (url.origin !== origin) throw new Error('插件页面不在当前服务器')
  if (!/^\/(plugin-kernel\.html|plugins\/assets\/)/.test(url.pathname)) throw new Error('不是插件页面')
  const title = String(rawTitle || '插件页面').trim().slice(0, 80) || '插件页面'
  await applyDesktopSessionCookie()
  const pageId = pluginPageIdOf(url.href)
  const existing = browserViews.get(pageId)
  if (existing && !existing.view.webContents.isDestroyed()) {
    if (String(existing.view.webContents.getURL() || '') !== url.href) {
      await existing.view.webContents.loadURL(url.href)
    }
    existing.pluginTitle = title
    existing.sessionId = String(activeChatSessionId || '')
    activeBrowserPageId = pageId
    return { ok: true, reused: true, pageId, title, url: url.href }
  }
  if (existing) {
    browserViews.delete(pageId)
    try {
      existing.view.webContents.close()
    } catch {
      // 已销毁时忽略
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.contentView.removeChildView(existing.view)
      } catch {
        // 视图已移除
      }
    }
  }
  await openNativePage(url.href, {
    pageId,
    broadcast: false,
    activate: true,
    pluginPage: true,
    pluginTitle: title,
  })
  return { ok: true, pageId, title, url: url.href }
}

ipcMain.handle('eab:open-plugin-page', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    return { ok: false, error: '只有 EAB 工作台可以打开插件页面' }
  }
  try {
    return await openPluginPageInline(payload?.url, payload?.title)
  } catch (error) {
    console.warn('[eab-desktop] open plugin page rejected', error)
    return { ok: false, error: String(error?.message || '打不开插件页面') }
  }
})

/** 文件浏览器的所有数据都来自服务端接口；失败把服务端那句中文原因和错误码一起带回去。 */
async function fileBrowserApi(pathname, init) {
  const options = { ...(init || {}) }
  options.headers = { accept: 'application/json', ...((init && init.headers) || {}) }
  const response = await fetch(pathname, options)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body || body.ok === false) {
    const error = new Error(String(body?.message || `请求失败（${response.status}）`))
    error.code = String(body?.code || '')
    throw error
  }
  return body.data ?? {}
}

/** 发送者是不是某个文件工作区：独立窗口那个，或主窗口里的文件标签。 */
function isFileBrowserSender(wc) {
  if (fileBrowserWindow && !fileBrowserWindow.isDestroyed() && wc === fileBrowserWindow.webContents) return true
  return fileBrowserViewEntries().some((entry) => !entry.view.webContents.isDestroyed() && entry.view.webContents === wc)
}

function assertFileBrowserSender(event) {
  if (!isFileBrowserSender(event.sender)) {
    throw new Error('只有 EAB 文件工作区可以读取文件')
  }
}

ipcMain.handle('eab:file-browser-open-window', (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    return { ok: false, error: '只有 EAB 工作台可以打开文件浏览器' }
  }
  try {
    return createFileBrowserWindow(payload?.projectId)
  } catch (error) {
    console.warn('[eab-desktop] open file browser rejected', error)
    return { ok: false, error: String(error?.message || '打不开文件浏览器') }
  }
})

/** 工作台里把文件工作区开成一条标签，而不是再弹一个窗口。 */
ipcMain.handle('eab:file-browser-open-tab', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    return { ok: false, error: '只有 EAB 工作台可以打开文件工作区' }
  }
  try {
    const state = await openFileBrowserTab(payload?.projectId, {
      sessionId: payload?.sessionId,
      relPath: payload?.relPath,
      line: payload?.line,
      newFile: payload?.newFile === true,
    })
    return { ok: true, state }
  } catch (error) {
    console.warn('[eab-desktop] open file workspace tab rejected', error)
    return { ok: false, error: String(error?.message || '打不开文件工作区') }
  }
})

ipcMain.handle('eab:file-browser-bootstrap', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  try {
    const listing = await fileBrowserApi(`/api/local-projects/${projectId}/files?path=&depth=1&limit=400`)
    const queued = pendingOpenPath && pendingOpenPath.projectId === projectId ? pendingOpenPath.rel : ''
    const queuedLine = queued ? Math.max(0, Number(pendingOpenPath.line) || 0) : 0
    if (queued) pendingOpenPath = null
    return {
      ok: true,
      project: listing.project || {},
      entries: Array.isArray(listing.entries) ? listing.entries : [],
      truncated: Boolean(listing.truncated),
      total: Number(listing.total) || 0,
      openPath: queued,
      openLine: queuedLine,
    }
  } catch (error) {
    return { ok: false, error: String(error?.message || '读不到项目目录') }
  }
})

ipcMain.handle('eab:file-browser-list', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const dirPath = String(payload?.path || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  try {
    const query = new URLSearchParams({ path: dirPath, depth: '1', limit: '400' })
    const listing = await fileBrowserApi(`/api/local-projects/${projectId}/files?${query.toString()}`)
    return {
      ok: true,
      path: String(listing.path ?? dirPath),
      entries: Array.isArray(listing.entries) ? listing.entries : [],
      truncated: Boolean(listing.truncated),
      total: Number(listing.total) || 0,
    }
  } catch (error) {
    return { ok: false, error: String(error?.message || '读不到目录') }
  }
})

/** 文件工作区的「改动」视图：只读 git status / diff，项目根从本机绑定里取，不接受页面直接给路径。 */
ipcMain.handle('eab:file-browser-git', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  const rootPath = ensureLocalProjectFs().bindings?.[projectId]
  if (!rootPath) return { ok: false, error: '这个项目还没有绑定本机文件夹' }
  const action = String(payload?.action || 'status')
  if (action === 'status') return gitStatus(rootPath)
  if (action === 'diff') return gitDiff(rootPath, String(payload?.path || ''), payload?.staged === true)
  return { ok: false, error: '不支持的 git 操作' }
})

/** 改动视图的写动作：暂存 / 取消暂存 / 丢弃 / 提交。路径由页面给，但根目录只从本机绑定里取。 */
ipcMain.handle('eab:file-browser-git-write', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  const rootPath = ensureLocalProjectFs().bindings?.[projectId]
  if (!rootPath) return { ok: false, error: '这个项目还没有绑定本机文件夹' }
  const action = String(payload?.action || '')
  const paths = Array.isArray(payload?.paths) ? payload.paths : []
  try {
    if (action === 'stage') return gitStage(rootPath, paths, true)
    if (action === 'unstage') return gitStage(rootPath, paths, false)
    if (action === 'discard') return gitDiscard(rootPath, paths)
    if (action === 'commit') return gitCommit(rootPath, payload?.message)
  } catch (error) {
    return { ok: false, error: String(error?.message || 'git 操作失败') }
  }
  return { ok: false, error: '不支持的 git 操作' }
})

/** 读一个文件给预览区：图片给 dataURL（限 8 MB），文本给源码，其余交给默认应用。 */
ipcMain.handle('eab:file-browser-read', async (event, payload) => {
  assertFileBrowserSender(event)
  let info
  try {
    info = assertLocalPreviewPath(String(payload?.absPath || ''))
  } catch (error) {
    return { ok: false, error: String(error?.message || '无法读取') }
  }
  const name = path.basename(info.absPath)
  try {
    if (info.kind === 'image') {
      if (info.stat.size > 8 * 1024 * 1024) return { ok: false, error: '图片超过 8 MB，请用默认应用打开' }
      const mime = info.ext === 'svg' ? 'image/svg+xml' : `image/${info.ext === 'jpg' ? 'jpeg' : info.ext}`
      return {
        ok: true,
        kind: 'image',
        name,
        ext: info.ext,
        size: info.stat.size,
        dataUrl: `data:${mime};base64,${readFileSync(info.absPath).toString('base64')}`,
      }
    }
    if (info.kind === 'page') return { ok: true, kind: 'page', name, ext: info.ext, size: info.stat.size }
    const file = readPreviewFile(info.absPath)
    return {
      ok: true,
      kind: 'text',
      name,
      ext: info.ext,
      size: file.size,
      updatedAt: Number(info.stat.mtimeMs) || 0,
      text: file.text,
      lines: file.text ? file.text.split('\n').length : 0,
    }
  } catch (error) {
    return { ok: false, error: String(error?.message || '无法读取') }
  }
})

/** 保存：服务端按 mtime 判冲突，占用则直接拒绝；冲突码由页面决定「重新加载 / 覆盖」。 */
ipcMain.handle('eab:file-browser-save', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.path || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!relPath) return { ok: false, error: '缺少文件路径' }
  try {
    const saved = await fileBrowserApi(`/api/local-projects/${projectId}/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: relPath,
        text: String(payload?.text ?? ''),
        baseUpdatedAt: Number(payload?.baseUpdatedAt) || 0,
        force: payload?.force === true,
      }),
    })
    return { ok: true, ...saved }
  } catch (error) {
    return {
      ok: false,
      code: String(error?.code || ''),
      error: String(error?.message || '保存失败'),
    }
  }
})

/** 页面确认可以关了（没有未保存改动，或用户选了放弃）才真的关。 */
function destroyFileBrowserView(pageId) {
  const entry = browserViews.get(pageId)
  if (!entry) return
  browserViews.delete(pageId)
  try {
    entry.view.webContents.close()
  } catch {
    // 已销毁时忽略
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(entry.view)
  if (activeBrowserPageId === pageId) {
    activeBrowserPageId = [...browserViews.values()].find(
      (item) => String(item.sessionId || '') === String(entry.sessionId || ''),
    )?.pageId || ''
  }
  persistBrowserTabsSoon()
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('eab:browser-closed', { pageId })
  }
}

ipcMain.on('eab:file-browser-close-confirm', (event) => {
  if (fileBrowserWindow && !fileBrowserWindow.isDestroyed() && event.sender === fileBrowserWindow.webContents) {
    fileBrowserWindow.__eabAllowClose = true
    fileBrowserWindow.close()
    return
  }
  const entry = fileBrowserViewEntries().find((item) => item.view.webContents === event.sender)
  if (entry) destroyFileBrowserView(entry.pageId)
})

/**
 * 从文件浏览器往外交文件：走原生 startDrag，拖到资源管理器/微信/邮件就是一份真实文件。
 * 只允许拖本项目里能通过预览校验的路径，页面拿不到别的文件。
 */
ipcMain.on('eab:file-browser-drag-start', (event, payload) => {
  try {
    assertFileBrowserSender(event)
    const info = assertLocalPreviewPath(String(payload?.absPath || ''))
    event.sender.startDrag({ file: info.absPath, icon: fileDragIcon() })
  } catch (error) {
    // 单向 send，失败只能回一条事件让页面提示。
    if (fileBrowserWindow && !fileBrowserWindow.isDestroyed()) {
      fileBrowserWindow.webContents.send('eab:file-browser-drag-error', String(error?.message || '拖拽失败'))
    }
  }
})

/** 另存为：写到项目里另一个位置。默认不许盖已有文件，用户点「覆盖」才带 overwrite。 */
ipcMain.handle('eab:file-browser-save-as', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.path || '').trim().replace(/\\/g, '/')
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!relPath) return { ok: false, error: '缺少文件路径' }
  const overwrite = payload?.overwrite === true
  try {
    const saved = await fileBrowserApi(`/api/local-projects/${projectId}/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: relPath,
        text: String(payload?.text ?? ''),
        baseUpdatedAt: 0,
        force: overwrite,
        mustBeNew: !overwrite,
      }),
    })
    return { ok: true, ...saved }
  } catch (error) {
    return {
      ok: false,
      code: String(error?.code || ''),
      error: String(error?.message || '另存为失败'),
    }
  }
})

/** 新建目录：服务端在项目根内建；同名目录已存在时返回 existed，不算失败。 */
ipcMain.handle('eab:file-browser-mkdir', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const dirPath = String(payload?.path || '').trim().replace(/\\/g, '/')
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!dirPath) return { ok: false, error: '缺少目录路径' }
  try {
    const created = await fileBrowserApi(`/api/local-projects/${projectId}/mkdir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: dirPath }),
    })
    return { ok: true, ...created }
  } catch (error) {
    return { ok: false, code: String(error?.code || ''), error: String(error?.message || '新建文件夹失败') }
  }
})

/** 重命名：只换最后一段名字，默认不覆盖同名条目。 */
ipcMain.handle('eab:file-browser-rename', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.path || '').trim().replace(/\\/g, '/')
  const name = String(payload?.name || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!relPath || !name) return { ok: false, error: '缺少路径或新名字' }
  try {
    const renamed = await fileBrowserApi(`/api/local-projects/${projectId}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: relPath, name }),
    })
    return { ok: true, ...renamed }
  } catch (error) {
    return { ok: false, code: String(error?.code || ''), error: String(error?.message || '重命名失败') }
  }
})

/** 删除单个文件；目录不允许在这里删（服务端会拒），避免一次误删整棵树。 */
ipcMain.handle('eab:file-browser-delete', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.path || '').trim().replace(/\\/g, '/')
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!relPath) return { ok: false, error: '缺少文件路径' }
  try {
    const removed = await fileBrowserApi(
      `/api/local-projects/${projectId}/file?path=${encodeURIComponent(relPath)}`,
      { method: 'DELETE' },
    )
    return { ok: true, ...removed }
  } catch (error) {
    return { ok: false, code: String(error?.code || ''), error: String(error?.message || '删除失败') }
  }
})

/** 移动：把文件或文件夹搬到项目里另一个目录，名字不变，默认不覆盖。 */
ipcMain.handle('eab:file-browser-move', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.path || '').trim().replace(/\\/g, '/')
  const toDir = String(payload?.to || '').trim().replace(/\\/g, '/')
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!relPath) return { ok: false, error: '缺少原路径' }
  try {
    const moved = await fileBrowserApi(`/api/local-projects/${projectId}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: relPath, to: toDir }),
    })
    return { ok: true, ...moved }
  } catch (error) {
    return { ok: false, code: String(error?.code || ''), error: String(error?.message || '移动失败') }
  }
})

/**
 * 文件浏览器右侧的 AI 栏：一个项目一条会话（页面用 localStorage 记住），
 * 只做「建会话 / 发消息 / 拉最新一页」三件事，会话本身还是走主工作台那一套。
 */
ipcMain.handle('eab:file-browser-chat', async (event, payload) => {
  assertFileBrowserSender(event)
  const action = String(payload?.action || '')
  const projectId = String(payload?.projectId || '').trim()
  const sessionId = String(payload?.sessionId || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  try {
    if (action === 'session') {
      const created = await fileBrowserApi('/api/chat/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          spaceKind: 'local',
          spaceId: projectId,
          projectMode: 'chat',
          environment: 'local',
          title: String(payload?.title || '').trim() || undefined,
        }),
      })
      return { ok: true, session: created.session || null }
    }
    if (!/^chat_[A-Za-z0-9-]+$/.test(sessionId)) return { ok: false, error: '会话编号无效' }
    if (action === 'send') {
      const text = String(payload?.text ?? '').trim()
      if (!text) return { ok: false, error: '没有内容' }
      await fileBrowserApi('/api/chat/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, text }),
      })
      return { ok: true }
    }
    if (action === 'messages') {
      const page = await fileBrowserApi(
        `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages?limit=20`,
      )
      const messages = Array.isArray(page.messages)
        ? page.messages
          .filter((item) => item && (item.role === 'user' || item.role === 'assistant'))
          .map((item) => ({
            id: String(item.id || ''),
            role: item.role === 'user' ? 'user' : 'assistant',
            text: String(item.text || ''),
          }))
        : []
      return { ok: true, messages }
    }
    return { ok: false, error: '未知操作' }
  } catch (error) {
    return { ok: false, code: String(error?.code || ''), error: String(error?.message || '对话失败') }
  }
})

/** PDF：服务端一次渲染一页成 PNG，页面只拿图和页数，不碰原始字节。 */
ipcMain.handle('eab:file-browser-pdf', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.path || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!relPath) return { ok: false, error: '缺少文件路径' }
  try {
    const query = new URLSearchParams({ path: relPath, page: String(Math.trunc(Number(payload?.page)) || 1) })
    const data = await fileBrowserApi(`/api/local-projects/${projectId}/pdf?${query.toString()}`)
    return { ok: true, ...data }
  } catch (error) {
    return {
      ok: false,
      code: String(error?.code || ''),
      error: String(error?.message || '这个 PDF 打不开'),
    }
  }
})

/** Office 文档：结构走服务端解析，桌面端只负责转发项目号与相对路径。 */
ipcMain.handle('eab:file-browser-office', async (event, payload) => {
  assertFileBrowserSender(event)
  const projectId = String(payload?.projectId || '').trim()
  const relPath = String(payload?.path || '').trim()
  if (!/^lp_[A-Za-z0-9]+$/.test(projectId)) return { ok: false, error: '项目编号无效' }
  if (!relPath) return { ok: false, error: '缺少文件路径' }
  try {
    const query = new URLSearchParams({ path: relPath })
    const data = await fileBrowserApi(`/api/local-projects/${projectId}/office?${query.toString()}`)
    return { ok: true, ...data }
  } catch (error) {
    return {
      ok: false,
      code: String(error?.code || ''),
      error: String(error?.message || '这个文档打不开'),
    }
  }
})

ipcMain.handle('eab:file-browser-open', async (event, payload) => {
  assertFileBrowserSender(event)
  try {
    const info = assertLocalPreviewPath(String(payload?.absPath || ''))
    if (info.kind === 'page') {
      await shell.openExternal(pathToFileURL(info.absPath).href)
      return { ok: true }
    }
    const failure = await shell.openPath(info.absPath)
    return failure ? { ok: false, error: failure } : { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message || '打不开') }
  }
})

ipcMain.handle('eab:file-browser-reveal', (event, payload) => {
  assertFileBrowserSender(event)
  try {
    const info = assertLocalPreviewPath(String(payload?.absPath || ''))
    shell.showItemInFolder(info.absPath)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message || '定位失败') }
  }
})

/** 卡片摘要：只读前 256 KB，绝不为了一张卡把整份大文件读进内存。 */
const LOCAL_PEEK_MAX_BYTES = 256 * 1024
ipcMain.handle('eab:file-peek', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以读取文件摘要')
  }
  let info
  try {
    info = assertLocalPreviewPath(String(payload?.absPath || ''))
  } catch (err) {
    return { ok: false, error: String(err?.message || '无法读取') }
  }
  const name = path.basename(info.absPath)
  if (info.kind === 'image') {
    if (info.stat.size > 4 * 1024 * 1024) return { ok: false, error: '图片过大' }
    const mime = info.ext === 'svg' ? 'image/svg+xml' : `image/${info.ext === 'jpg' ? 'jpeg' : info.ext}`
    return { ok: true, kind: 'image', name, dataUrl: `data:${mime};base64,${readFileSync(info.absPath).toString('base64')}` }
  }
  const buffer = readFileSync(info.absPath).subarray(0, LOCAL_PEEK_MAX_BYTES)
  if (buffer.includes(0)) return { ok: false, error: 'binary' }
  return {
    ok: true,
    kind: 'text',
    name,
    ext: info.ext,
    text: buffer.toString('utf8').replace(/^\uFEFF/, ''),
  }
})

/** 模式 B：登记会话临时引用根（内存态），回传归属设备与归一化根路径。 */
ipcMain.handle('eab:local-ref-register', async (event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以登记本地引用')
  }
  const conversationId = String(payload?.conversationId || '').trim()
  const absPath = String(payload?.absPath || '').trim()
  const localKind = ['file', 'folder'].includes(payload?.localKind) ? payload.localKind : 'folder'
  if (!conversationId || !absPath) return { ok: false, error: '缺少会话或路径' }
  try {
    const fs = ensureLocalProjectFs()
    const info = desktopInfo()
    // 文件条目以其父目录作为引用根；文件夹条目直接以自身为根。
    const rootInput = localKind === 'file' ? path.dirname(absPath) : absPath
    const descriptor = fs.registerLocalRef(conversationId, rootInput, info.deviceId)
    return {
      ok: true,
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      localKind,
      rootPath: descriptor.rootRealPath,
      rootName: localKind === 'file' ? path.basename(absPath) : descriptor.name,
      conversationId,
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || '无法登记本地引用') }
  }
})

/** 模式 B：会话结束/切走时主动注销该会话的临时引用根；TTL 兜底回收之外的主动清理入口。 */
ipcMain.handle('eab:local-ref-unregister', async (event, payload = {}) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以注销本地引用')
  }
  const conversationId = String(payload?.conversationId || '').trim()
  if (!conversationId) return { ok: false, error: '缺少会话标识' }
  const fs = ensureLocalProjectFs()
  return { ok: true, ...fs.unregisterLocalRef(conversationId) }
})

/** 模式 B：草稿态临时键登记的引用根，在首条消息落库后重绑到真实会话 id。 */
ipcMain.handle('eab:local-ref-rebind', async (event, payload = {}) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以重绑本地引用')
  }
  const oldConversationId = String(payload?.oldConversationId || '').trim()
  const newConversationId = String(payload?.newConversationId || '').trim()
  if (!oldConversationId || !newConversationId) return { ok: false, error: '缺少会话标识' }
  const fs = ensureLocalProjectFs()
  const result = fs.rebindLocalRef(oldConversationId, newConversationId)
  return { ok: Boolean(result.rebound), ...result }
})

/** 预览页取内容：ticket 换路径，只认本进程登记过的标签页，过期即拒。 */
ipcMain.handle('eab:local-preview-read', async (event, ticket) => {
  const id = String(ticket || '')
  const record = localPreviewTickets.get(id)
  if (!record) throw new Error('预览已过期，请重新点击文件')
  if (Date.now() > record.expiresAt) {
    localPreviewTickets.delete(id)
    throw new Error('预览已过期，请重新点击文件')
  }
  const fromTab = [...browserViews.values()].some(
    (item) => item?.view?.webContents?.id === event.sender.id,
  )
  if (!fromTab) throw new Error('只有预览标签页可以读取文件')
  const info = assertLocalPreviewPath(record.absPath)
  const name = path.basename(info.absPath)
  const base = { name, path: info.absPath, ext: info.ext, size: info.stat.size, mtimeMs: info.stat.mtimeMs }
  if (info.kind === 'image') {
    if (info.stat.size > 12 * 1024 * 1024) throw new Error('图片超过 12 MB，请用默认应用打开')
    const mime = info.ext === 'svg' ? 'image/svg+xml' : `image/${info.ext === 'jpg' ? 'jpeg' : info.ext}`
    return { ...base, kind: 'image', dataUrl: `data:${mime};base64,${readFileSync(info.absPath).toString('base64')}` }
  }
  const read = readPreviewFile(info.absPath)
  return { ...base, kind: 'text', text: read.text }
})

/** 聊天页要播本机视频/音频时来换一个带 token 的回环地址。 */
ipcMain.handle('eab:local-media-url', async (_event, payload) => {
  try {
    const absPath = String(payload?.absPath || '').trim()
    if (!absPath) return { ok: false, error: '缺少文件路径' }
    return { ok: true, url: await localMediaUrl(absPath) }
  } catch (error) {
    return { ok: false, error: String(error?.message || '本机媒体读取失败') }
  }
})

/** 产物那两颗按钮：用系统默认应用打开、在资源管理器里选中。只认过校验的本机文件。 */
ipcMain.handle('eab:open-file', async (_event, payload) => {
  try {
    const info = assertLocalPreviewPath(String(payload?.absPath || '').trim())
    const error = await shell.openPath(info.absPath)
    return error ? { ok: false, error } : { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message || '打不开这个文件') }
  }
})

ipcMain.handle('eab:reveal-file', async (_event, payload) => {
  try {
    const info = assertLocalPreviewPath(String(payload?.absPath || '').trim())
    shell.showItemInFolder(info.absPath)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message || '定位不到这个文件') }
  }
})

/* -------------------------------------------------------------------------- */
/* D4 原生文件桥：受控另存为 / 拖出到资源管理器 / 下载到产物目录。               */
/* 只放行「已绑定项目根 + 产物目录」里的文件，写盘走 .part + SHA256 校验。        */
/* -------------------------------------------------------------------------- */
function fileBridgeRoots() {
  const fs = ensureLocalProjectFs()
  return Object.values(fs?.bindings || {})
    .map((item) => String(item || '').trim())
    .filter(Boolean)
}

function assertMainWindowSender(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以操作本机文件')
  }
}

function fileBridgeFailure(error) {
  const code = error instanceof FileBridgeError ? error.code : 'internal'
  const message = String(error?.message || '文件操作失败')
  if (code === 'internal') console.warn('[file-bridge] failed', error)
  return { ok: false, code, error: message }
}

/** 拖拽要一张真实图片；开发态图标在 installer/assets，打包后在 assets。 */
function fileDragIcon() {
  const candidates = [path.join(here, 'assets', 'eab.png'), path.join(here, 'installer', 'assets', 'eab.png')]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    const image = nativeImage.createFromPath(file)
    if (!image.isEmpty()) return image
  }
  return nativeImage.createEmpty()
}

ipcMain.handle('eab:file-bridge-info', (event) => {
  assertMainWindowSender(event)
  return { ok: true, artifactDir: ARTIFACT_DIR, roots: fileBridgeRoots(), maxBytes: 200 * 1024 * 1024 }
})

ipcMain.handle('eab:file-save', async (event, payload) => {
  assertMainWindowSender(event)
  try {
    const source = resolveSourceFile(String(payload?.absPath || ''), {
      roots: fileBridgeRoots(),
      artifactDir: ARTIFACT_DIR,
    })
    // 打包版只走系统另存为对话框；dev 自检才允许直接指定目标，方便脚本复跑。
    let target = app.isPackaged ? '' : String(payload?.toPath || '').trim()
    if (!target) {
      const downloads = (() => {
        try {
          return app.getPath('downloads')
        } catch {
          return ''
        }
      })()
      const ext = path.extname(source.name).slice(1)
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '另存为',
        buttonLabel: '保存',
        defaultPath: path.join(downloads || path.dirname(source.absPath), source.name),
        filters: ext ? [{ name: `${ext.toUpperCase()} 文件`, extensions: [ext] }, { name: '所有文件', extensions: ['*'] }] : [],
      })
      if (result.canceled || !result.filePath) return { ok: false, canceled: true }
      target = result.filePath
    }
    const saved = await copyFileVerified(source.absPath, target)
    console.log('[file-bridge] saved', { from: source.absPath, to: saved.path, size: saved.size })
    return { ...saved, name: path.basename(saved.path), sourceName: source.name }
  } catch (error) {
    return fileBridgeFailure(error)
  }
})

ipcMain.on('eab:file-drag', (event, payload) => {
  try {
    assertMainWindowSender(event)
    const source = resolveSourceFile(String(payload?.absPath || ''), {
      roots: fileBridgeRoots(),
      artifactDir: ARTIFACT_DIR,
    })
    event.sender.startDrag({ file: source.absPath, icon: fileDragIcon() })
  } catch (error) {
    // 拖拽是单向 send，失败只能回一条事件让前端提示，不能 throw。
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('eab:file-drag-error', String(error?.message || '拖拽失败'))
    }
  }
})

ipcMain.handle('eab:file-download', async (event, payload) => {
  assertMainWindowSender(event)
  try {
    const saved = await downloadToArtifact(String(payload?.url || ''), ARTIFACT_DIR, {
      name: String(payload?.name || '') || undefined,
    })
    console.log('[file-bridge] downloaded', { url: String(payload?.url || '').slice(0, 120), to: saved.path })
    return saved
  } catch (error) {
    return fileBridgeFailure(error)
  }
})

ipcMain.handle('eab:file-open-artifacts', async (event) => {
  assertMainWindowSender(event)
  mkdirSync(ARTIFACT_DIR, { recursive: true })
  const failure = await shell.openPath(ARTIFACT_DIR)
  return failure ? { ok: false, error: failure } : { ok: true, path: ARTIFACT_DIR }
})

ipcMain.handle('eab:navigate', (_event, pageId, action, url) => navigateNativePage(String(pageId || ''), action, url))

// D12 浏览器上下文：把原生标签当前页面交给工作台（标题 / 网址 / 选区 / 前 10 个可点元素）。
// 只读页面自身状态，不改 DOM、不点任何东西；selectionOnly 走轻查询，供上下文条轮询选区。
function browserContextScript(selectionOnly) {
  return `(function () {
    var out = {
      title: String(document.title || ''),
      url: String(location.href || ''),
      scrollY: Math.round(window.scrollY || 0)
    };
    var sel = window.getSelection ? window.getSelection() : null;
    var text = sel ? String(sel.toString() || '').replace(/\\s+/g, ' ').trim() : '';
    out.selection = { text: text.slice(0, 2000), length: text.length, truncated: text.length > 2000 };
    if (${selectionOnly ? 'true' : 'false'}) return out;
    function visible(el) {
      var rect = el.getBoundingClientRect();
      if (!rect || rect.width < 2 || rect.height < 2) return false;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight || rect.left > window.innerWidth) return false;
      var style = window.getComputedStyle(el);
      if (!style || style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
      return true;
    }
    function labelOf(el) {
      var raw = el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.value || el.getAttribute('name') || el.getAttribute('title') || '';
      return String(raw || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    }
    var nodes = document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"]');
    var items = [];
    for (var i = 0; i < nodes.length && items.length < 10; i++) {
      var el = nodes[i];
      if (!visible(el)) continue;
      var rect = el.getBoundingClientRect();
      items.push({
        index: items.length + 1,
        tag: String(el.tagName || '').toLowerCase(),
        type: String(el.getAttribute('type') || ''),
        label: labelOf(el),
        href: el.tagName === 'A' ? String(el.href || '').slice(0, 120) : '',
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      });
    }
    out.elements = items;
    out.viewport = { width: window.innerWidth, height: window.innerHeight };
    return out;
  })()`;
}

async function readBrowserContext(pageId, options = {}) {
  const entry = browserViews.get(String(pageId || ''))
  if (!entry) return { ok: false, reason: 'gone' }
  const wc = entry.view?.webContents
  if (!wc || wc.isDestroyed()) return { ok: false, reason: 'destroyed' }
  try {
    const payload = await Promise.race([
      wc.executeJavaScript(browserContextScript(options.selectionOnly === true), true),
      new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
    ])
    if (!payload || typeof payload !== 'object') return { ok: false, reason: 'timeout' }
    return {
      ok: true,
      pageId: entry.pageId,
      kind: entry.kind,
      title: String(payload.title || ''),
      url: String(payload.url || ''),
      selection: payload.selection || { text: '', length: 0, truncated: false },
      elements: Array.isArray(payload.elements) ? payload.elements : [],
      viewport: payload.viewport || null,
      capturedAt: Date.now(),
    }
  } catch (error) {
    return { ok: false, reason: 'error', error: String(error?.message || error || '') }
  }
}

ipcMain.handle('eab:browser-context', async (event, options) => {
  assertMainWindowSender(event)
  const requested = String(options?.pageId || '')
  const pageId = requested || activeBrowserPageId
  if (!pageId) return { ok: false, reason: 'no-page' }
  return readBrowserContext(pageId, { selectionOnly: options?.selectionOnly === true })
})
ipcMain.handle('eab:close', (_event, pageId) => {
  const entry = browserViews.get(String(pageId || ''))
  if (!entry) return { closed: true }
  // 文件工作区关之前先问页面：有没保存的改动就拦下来，页面确认后再由 close-confirm 真正销毁。
  if (entry.fileProjectId) {
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.send('eab:file-browser-close-request')
    return { closed: false, pending: true, pageId: entry.pageId }
  }
  // 正在录制这条标签时，关页等于结束录制：先把已采集的步骤落盘，避免丢流程。
  const recording = recordingSessions.get(entry.pageId)
  if (recording) stopRecordingSession(recording, { persist: true })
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
  // 所有标签（含文件工作区）都归当前对话：切走了就不再占画面。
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
  entry.lastShownAt = Date.now()
  // 画面每露一次顺手回收离屏文件视图：只留最近的几个，别让每条对话都占一份。
  releaseStaleFileViews()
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

/* -------------------------------------------------------------------------- */
/* D13 浏览器录制为技能                                                         */
/* -------------------------------------------------------------------------- */

// 一句话说清边界：只录 Agent 标签页的语义动作，不录屏、不录用户自己的标签。
const RECORDING_POLL_MS = 400
const RECORDING_ID_RE = /^[a-z0-9][a-z0-9-]{3,60}$/

/** 正在录制的页面：pageId -> { id, pageId, steps, lastUrl, lastAt, timer, busy, startedAt } */
const recordingSessions = new Map()

function recordingsRoot() {
  return path.join(app.getPath('userData'), 'recordings')
}

function recordingsExportRoot() {
  return path.join(recordingsRoot(), 'exports')
}

function recordingFilePath(id) {
  const safe = String(id || '').trim()
  if (!RECORDING_ID_RE.test(safe)) throw Object.assign(new Error('录制 id 不合法'), { code: 'validation' })
  return path.join(recordingsRoot(), `${safe}.json`)
}

function makeRecordingId() {
  return `rec-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
}

function listRecordings() {
  const dir = recordingsRoot()
  if (!existsSync(dir)) return []
  const items = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -5)
    if (!RECORDING_ID_RE.test(id)) continue
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8'))
      const flow = normalizeFlow(raw, { id })
      const summary = flowStepSummary(flow)
      items.push({
        id: flow.id || id,
        name: flow.name,
        startUrl: flow.startUrl,
        pageTitle: flow.pageTitle,
        createdAt: flow.createdAt,
        updatedAt: flow.updatedAt,
        redacted: flow.redacted,
        total: summary.total,
        summary: summary.summary,
        lastDryRun: flow.lastDryRun || null,
      })
    } catch {
      // 坏文件跳过，不让一条脏数据把整个列表打挂
    }
  }
  return items.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
}

function readRecording(id) {
  const file = recordingFilePath(id)
  if (!existsSync(file)) throw Object.assign(new Error('这条录制不存在或已被删除'), { code: 'not_found' })
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  return normalizeFlow(raw, { id: String(id) })
}

function writeRecording(flow) {
  const dir = recordingsRoot()
  mkdirSync(dir, { recursive: true })
  const file = recordingFilePath(flow.id)
  writeFileSync(file, `${JSON.stringify(flow, null, 2)}\n`, 'utf8')
  return file
}

function recordingPageEntry(pageId) {
  const target = String(pageId || '')
  if (!target) throw Object.assign(new Error('请先在 Agent 标签页打开网页'), { code: 'not_found' })
  return browserTargetEntry(target, activeChatSessionId, AGENT_BROWSER_KIND)
}

async function injectPageRecorder(entry) {
  try {
    const value = await entry.view.webContents.executeJavaScript(recorderScript(), true)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function appendRecordedStep(session, step, at) {
  const stamp = Number(at) || Date.now()
  const last = session.steps[session.steps.length - 1]
  if (step.action === 'navigate') {
    if (!/^https?:/i.test(step.url)) return
    if (last && last.action === 'navigate' && last.url === step.url) return
    session.steps.push(step)
    session.lastAt = stamp
    return
  }
  // 去重先看“上一条真实动作”（跳过自动插入的 wait 和跳页产生的 navigate），
  // 否则工具兜底和页面回显、以及跳页后补回的旧队列，会把同一次点击记两遍。
  const gap = session.lastAt ? stamp - session.lastAt : 0
  let inspected = 0
  for (let i = session.steps.length - 1; i >= 0 && inspected < 3; i -= 1) {
    const prev = session.steps[i]
    if (!prev || prev.action === 'wait' || prev.action === 'navigate') continue
    inspected += 1
    if (prev.action === step.action && JSON.stringify(prev.target) === JSON.stringify(step.target)) {
      if (step.action === 'type' && prev.value === step.value) return
      if (step.action === 'click' && gap < 3000) return
      if (step.action === 'press' && prev.key === step.key && gap < 3000) return
    }
  }
  if (last && gap > 1500 && step.action !== 'wait') {
    session.steps.push({ action: 'wait', ms: Math.min(4000, Math.max(500, Math.round(gap / 100) * 100)) })
  }
  session.steps.push(step)
  session.lastAt = stamp
}

function recordingSessionOf(entry) {
  return entry ? recordingSessions.get(entry.pageId) || null : null
}

/** 动作前：让页面立刻算出目标元素的语义 locator，作为“页面事件丢失”时的兜底。 */
async function armRecording(entry, spec) {
  const session = recordingSessionOf(entry)
  if (!session) return null
  let armed = null
  try {
    armed = await entry.view.webContents.executeJavaScript(
      `window.__eabRecorder && window.__eabRecorder.arm ? window.__eabRecorder.arm(${JSON.stringify(spec)}) : null`,
      true,
    )
  } catch {
    armed = null
  }
  await drainPageRecording(session)
  return armed || null
}

function commitArmedStep(entry, armed) {
  if (!armed) return
  const session = recordingSessionOf(entry)
  if (!session) return
  const step = eventToStep({ ...armed, at: Date.now() })
  if (step) appendRecordedStep(session, step, Date.now())
}

async function flushRecording(entry) {
  const session = recordingSessionOf(entry)
  if (!session) return
  await drainPageRecording(session)
}

async function drainPageRecording(session) {
  if (!session || session.busy) return session
  session.busy = true
  try {
    const entry = browserViews.get(session.pageId)
    if (!entry) {
      stopRecordingSession(session, { persist: false })
      return session
    }
    const wc = entry.view.webContents
    let payload = null
    try {
      payload = await wc.executeJavaScript(
        'window.__eabRecorder && window.__eabRecorder.drain ? window.__eabRecorder.drain() : null',
        true,
      )
    } catch {
      payload = null
    }
    // 页面跳转/刷新会把注入脚本冲掉：重新注入，并把新网址补成一步导航。
    if (!payload || payload.ok !== true) {
      await injectPageRecorder(entry)
      const url = wc.getURL()
      if (url && url !== session.lastUrl) {
        appendRecordedStep(session, { action: 'navigate', url }, Date.now())
        session.lastUrl = url
      }
      return session
    }
    const url = String(payload.url || wc.getURL() || '')
    const title = String(payload.title || wc.getTitle() || '')
    if (title) session.title = title
    if (url && url !== session.lastUrl) {
      appendRecordedStep(session, { action: 'navigate', url }, Date.now())
      session.lastUrl = url
    }
    for (const event of Array.isArray(payload.events) ? payload.events : []) {
      const step = eventToStep(event)
      if (!step) continue
      appendRecordedStep(session, step, event.at)
    }
    return session
  } finally {
    session.busy = false
  }
}

function stopRecordingSession(session, options = {}) {
  if (!session) return null
  if (session.timer) clearInterval(session.timer)
  session.timer = 0
  recordingSessions.delete(session.pageId)
  const entry = browserViews.get(session.pageId)
  if (entry) {
    entry.view.webContents
      .executeJavaScript('window.__eabRecorder && window.__eabRecorder.detach ? window.__eabRecorder.detach() : null', true)
      .catch(() => {})
  }
  if (options.persist === false) return null
  const flow = normalizeFlow({
    id: session.id,
    name: session.name || session.title || '网页流程',
    description: '',
    startUrl: session.startUrl,
    pageTitle: session.title || '',
    createdAt: session.startedAt,
    updatedAt: Date.now(),
    steps: session.steps,
  }, { id: session.id })
  writeRecording(flow)
  return flow
}

async function startPageRecording(input = {}) {
  const entry = recordingPageEntry(input.pageId)
  const existing = recordingSessions.get(entry.pageId)
  if (existing) stopRecordingSession(existing, { persist: true })
  const injected = await injectPageRecorder(entry)
  if (!injected) {
    throw Object.assign(new Error('这个页面拒绝注入录制脚本（可能是内建页或受限页）'), {
      code: 'forbidden',
      hint: '换一个普通 https 网页标签再录',
    })
  }
  const url = entry.view.webContents.getURL()
  const session = {
    id: makeRecordingId(),
    pageId: entry.pageId,
    name: String(input.name || '').slice(0, 60) || String(entry.view.webContents.getTitle() || '').slice(0, 60) || '网页流程',
    startUrl: /^https?:/i.test(url) ? url : '',
    title: String(entry.view.webContents.getTitle() || ''),
    steps: [],
    lastUrl: url,
    lastAt: 0,
    busy: false,
    startedAt: Date.now(),
    timer: 0,
  }
  if (session.startUrl) session.steps.push({ action: 'navigate', url: session.startUrl, note: '起点' })
  session.timer = setInterval(() => {
    void drainPageRecording(session)
  }, RECORDING_POLL_MS)
  recordingSessions.set(entry.pageId, session)
  return session
}

function recordingSnapshot(session) {
  const flow = normalizeFlow({ steps: session.steps, startUrl: session.startUrl })
  const summary = flowStepSummary(flow)
  return {
    ok: true,
    id: session.id,
    pageId: session.pageId,
    name: session.name,
    startUrl: session.startUrl,
    title: session.title,
    total: summary.total,
    summary: summary.summary,
    steps: flow.steps,
    startedAt: session.startedAt,
  }
}

async function resolveLocatorOnPage(entry, target) {
  const value = await entry.view.webContents.executeJavaScript(locatorFindScript(target), true)
  return value && typeof value === 'object' ? value : { ok: false, code: 'error', message: '定位脚本没有返回结果' }
}

async function withTimeout(promise, ms, message) {
  let timer = 0
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(message), { code: 'timeout' })), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function selectOptionOnPage(entry, value) {
  const result = await entry.view.webContents.executeJavaScript(`(() => {
    const node = document.querySelector('[data-eab-hit="1"]')
    if (!node) return { ok: false, code: 'not_found', message: '页面元素已变化' }
    const tag = String(node.tagName || '').toLowerCase()
    if (tag !== 'select') return { ok: false, code: 'validation', message: '目标不是下拉框' }
    const wanted = ${JSON.stringify(String(value || ''))}
    const options = Array.from(node.options || []).map((item) => ({ value: item.value, text: String(item.textContent || '').trim() }))
    const hit = options.find((item) => item.value === wanted) || options.find((item) => item.text === wanted)
    if (!hit) return { ok: false, code: 'not_found', message: '下拉框里没有这个选项：' + wanted, options: options.slice(0, 12) }
    node.focus()
    node.value = hit.value
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, value: hit.value }
  })()`, true)
  if (!result?.ok) throw Object.assign(new Error(String(result?.message || '选择失败')), { code: result?.code || 'validation' })
}

/**
 * 试运行：按 locator 真回放，但点提交类按钮/敏感输入会被拦住。
 * 失败即停，返回「第 N 步 + 原因」，不做静默跳过。
 */
async function dryRunFlow(flow, input = {}) {
  const steps = Array.isArray(flow.steps) ? flow.steps : []
  if (!steps.length) throw Object.assign(new Error('这条流程还没有步骤'), { code: 'validation' })
  const results = []
  let pageId = String(input.pageId || '').trim()
  let entry = null
  let createdPage = false
  if (pageId && browserViews.has(pageId)) {
    entry = recordingPageEntry(pageId)
  } else {
    if (!flow.startUrl) throw Object.assign(new Error('流程没有起始网址，无法试运行'), { code: 'validation' })
    const state = await openNativePage(flow.startUrl, {
      broadcast: true,
      activate: true,
      sessionId: activeChatSessionId,
      kind: AGENT_BROWSER_KIND,
    })
    pageId = state.pageId
    entry = browserViews.get(pageId)
    createdPage = true
    await waitForWebContentsLoad(entry.view.webContents)
  }
  setActiveBrowserPage(pageId)
  sendBrowserEvent('eab:browser-activate', { pageId, tabs: browserTabsPayload(activeChatSessionId).tabs })

  const finish = async (status, index, detail) => {
    const result = {
      ok: status !== 'failed',
      pageId,
      createdPage,
      total: steps.length,
      steps: results,
      stoppedAt: index,
      detail: detail || '',
      at: Date.now(),
    }
    const summary = summarizeDryRun(result)
    flow.lastDryRun = { at: result.at, total: summary.total, okCount: summary.okCount, failedAt: summary.failedAt, text: summary.text }
    try {
      writeRecording(flow)
    } catch {
      // 流程文件写不进去不影响试运行结论
    }
    return { ...result, summary }
  }

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    const item = {
      index: index + 1,
      action: step.action,
      label: stepLabel(step),
      status: 'ok',
      detail: '',
      matchedBy: '',
    }
    results.push(item)
    try {
      if (step.action === 'navigate') {
        setActiveBrowserPage(pageId)
        await withTimeout(navigateNativePage(pageId, 'navigate', step.url), 30_000, '打开页面超时')
        item.detail = step.url
        continue
      }
      if (step.action === 'wait') {
        await new Promise((resolve) => setTimeout(resolve, step.ms || 800))
        continue
      }
      if (step.action === 'assert') {
        const value = await entry.view.webContents.executeJavaScript(assertScript({ kind: step.kind, value: step.value }), true)
        if (!value?.ok) {
          item.status = 'failed'
          item.detail = String(value?.message || '断言不成立')
          return finish('failed', index + 1, item.detail)
        }
        item.detail = '断言成立'
        continue
      }
      const found = await withTimeout(
        resolveLocatorOnPage(entry, step.target),
        8_000,
        '定位超时（页面可能还在加载）',
      )
      if (!found.ok) {
        item.status = 'failed'
        item.detail = String(found.message || '定位不到元素')
        item.matchedBy = ''
        return finish('failed', index + 1, item.detail)
      }
      item.matchedBy = `${found.kind}${found.ambiguous ? `（${found.matchCount} 个候选，取第一个）` : ''}`
      // 用录制时的名字回报，别用页面此刻的文案（会被热词/推荐位带偏）。
      item.detail = `定位到「${step.label || (step.target && step.target.text) || found.tag}」`
      if (step.action === 'click') {
        if (found.submitLike && input.allowSubmit !== true) {
          item.status = 'blocked'
          item.detail = '提交类按钮：试运行不点击，等你本人确认'
          return finish('blocked', index + 1, item.detail)
        }
        try {
          await clickNativeSelector(entry, '[data-eab-hit="1"]')
        } catch (error) {
          if (String(error?.message || '').includes('不允许提交表单')) {
            item.status = 'blocked'
            item.detail = String(error.message)
            return finish('blocked', index + 1, item.detail)
          }
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 350))
        continue
      }
      if (step.action === 'type') {
        if (step.redacted) {
          item.status = 'skipped'
          item.detail = '输入值已脱敏，试运行不填'
          continue
        }
        await typeNativeSelector(entry, '[data-eab-hit="1"]', step.value)
        await new Promise((resolve) => setTimeout(resolve, 200))
        continue
      }
      if (step.action === 'select') {
        await selectOptionOnPage(entry, step.value)
        await new Promise((resolve) => setTimeout(resolve, 200))
        continue
      }
      if (step.action === 'press') {
        await pressNativeSelector(entry, '[data-eab-hit="1"]', step.key || 'Enter')
        await new Promise((resolve) => setTimeout(resolve, 250))
        continue
      }
      item.status = 'skipped'
      item.detail = '未知动作'
    } catch (error) {
      item.status = 'failed'
      item.detail = String(error?.message || error || '执行失败')
      return finish('failed', index + 1, item.detail)
    }
  }
  return finish('ok', 0, '')
}

function exportRecordingPackage(flow, meta = {}) {
  const built = buildSkillFiles(flow, { ...meta, version: meta.version || app.getVersion() })
  const dir = path.join(recordingsExportRoot(), built.manifest.id)
  mkdirSync(dir, { recursive: true })
  for (const file of built.files) writeFileSync(path.join(dir, file.path), file.text, 'utf8')
  return { ok: true, dir, manifest: built.manifest, files: built.files.map((file) => file.path) }
}

/** 发布到员工个人技能：走 /api/my/skills/install 的浏览器目录上传通道。 */
async function publishRecordingPackage(flow, meta = {}) {
  const base = serverBaseUrl()
  if (!base) throw Object.assign(new Error('还没配置 EAB 服务器地址'), { code: 'validation' })
  const exported = exportRecordingPackage(flow, meta)
  const url = new URL('api/my/skills/install', base).href
  const files = exported.files.map((name) => ({
    path: name,
    data: Buffer.from(readFileSync(path.join(exported.dir, name)), 'utf8').toString('base64'),
  }))
  let response
  try {
    response = await webSession().fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'browser-dir', files, overwrite: meta.overwrite === true }),
    })
  } catch (error) {
    throw Object.assign(new Error(`连不上服务器：${String(error?.message || error)}`), { code: 'upstream' })
  }
  const text = await response.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    payload = null
  }
  if (!response.ok || !payload || payload.ok === false) {
    const message = payload?.error?.message || payload?.message || text.slice(0, 200) || `服务器返回 ${response.status}`
    return {
      ok: false,
      dir: exported.dir,
      skillId: exported.manifest.id,
      status: response.status,
      code: payload?.error?.code || '',
      message,
      details: payload?.error?.details || null,
    }
  }
  return {
    ok: true,
    dir: exported.dir,
    skillId: exported.manifest.id,
    skill: payload.data?.skill || null,
    replaced: Boolean(payload.data?.replaced),
    approvalId: payload.data?.approvalId || null,
  }
}

ipcMain.handle('eab:record-start', async (event, options) => {
  assertMainWindowSender(event)
  try {
    const session = await startPageRecording(options || {})
    return recordingSnapshot(session)
  } catch (error) {
    return { ok: false, error: String(error?.message || error), code: error?.code || 'error' }
  }
})

ipcMain.handle('eab:record-poll', async (event, options) => {
  assertMainWindowSender(event)
  const pageId = String(options?.pageId || '')
  const session = recordingSessions.get(pageId)
  if (!session) return { ok: false, error: '这条标签没有在录制', code: 'not_found' }
  await drainPageRecording(session)
  return recordingSnapshot(session)
})

ipcMain.handle('eab:record-stop', async (event, options) => {
  assertMainWindowSender(event)
  const pageId = String(options?.pageId || '')
  const session = recordingSessions.get(pageId)
  if (!session) return { ok: false, error: '这条标签没有在录制', code: 'not_found' }
  await drainPageRecording(session)
  if (options?.name) session.name = String(options.name).slice(0, 60)
  const flow = stopRecordingSession(session, { persist: true })
  return { ok: true, flow, summary: flowStepSummary(flow) }
})

ipcMain.handle('eab:record-status', (event, options) => {
  assertMainWindowSender(event)
  const pageId = String(options?.pageId || '')
  const session = recordingSessions.get(pageId)
  if (!session) return { ok: false, recording: false }
  return { ok: true, recording: true, ...recordingSnapshot(session) }
})

ipcMain.handle('eab:record-list', (event) => {
  assertMainWindowSender(event)
  return { ok: true, items: listRecordings(), root: recordingsRoot(), version: RECORDER_VERSION }
})

ipcMain.handle('eab:record-get', (event, id) => {
  assertMainWindowSender(event)
  try {
    return { ok: true, flow: readRecording(String(id || '')) }
  } catch (error) {
    return { ok: false, error: String(error?.message || error), code: error?.code || 'error' }
  }
})

ipcMain.handle('eab:record-update', (event, payload) => {
  assertMainWindowSender(event)
  try {
    const current = readRecording(String(payload?.id || ''))
    const next = normalizeFlow({
      ...current,
      name: payload?.name != null ? payload.name : current.name,
      description: payload?.description != null ? payload.description : current.description,
      steps: Array.isArray(payload?.steps) ? payload.steps : current.steps,
      updatedAt: Date.now(),
    }, { id: current.id })
    writeRecording(next)
    return { ok: true, flow: next, summary: flowStepSummary(next) }
  } catch (error) {
    return { ok: false, error: String(error?.message || error), code: error?.code || 'error' }
  }
})

ipcMain.handle('eab:record-delete', (event, id) => {
  assertMainWindowSender(event)
  try {
    const file = recordingFilePath(String(id || ''))
    if (existsSync(file)) rmSync(file, { force: true })
    return { ok: true, id: String(id || '') }
  } catch (error) {
    return { ok: false, error: String(error?.message || error), code: error?.code || 'error' }
  }
})

ipcMain.handle('eab:record-dry-run', async (event, options) => {
  assertMainWindowSender(event)
  try {
    const flow = readRecording(String(options?.id || ''))
    return await dryRunFlow(flow, { pageId: options?.pageId, allowSubmit: options?.allowSubmit === true })
  } catch (error) {
    return { ok: false, error: String(error?.message || error), code: error?.code || 'error' }
  }
})

ipcMain.handle('eab:record-export', (event, options) => {
  assertMainWindowSender(event)
  try {
    const flow = readRecording(String(options?.id || ''))
    return exportRecordingPackage(flow, {
      name: options?.name,
      description: options?.description,
      skillId: options?.skillId,
      version: app.getVersion(),
    })
  } catch (error) {
    return { ok: false, error: String(error?.message || error), code: error?.code || 'error' }
  }
})

ipcMain.handle('eab:record-publish', async (event, options) => {
  assertMainWindowSender(event)
  try {
    const flow = readRecording(String(options?.id || ''))
    const result = await publishRecordingPackage(flow, {
      name: options?.name,
      description: options?.description,
      skillId: skillIdFor(options?.name || flow.name, flow.id),
      overwrite: options?.overwrite === true,
      version: app.getVersion(),
    })
    return result
  } catch (error) {
    return { ok: false, error: String(error?.message || error), code: error?.code || 'error' }
  }
})

/* ------------------------------------------------------------------ *
 * D15 跨应用语音输入
 *
 * 用法：任意应用里把光标放进输入框 → 按 Ctrl+Alt+M → 说话 → 再按一次。
 * 三段链路：悬浮窗采音（渲染进程）→ 服务端 /api/chat/transcribe 转写（主进程，
 * 带登录态）→ computer-control 的 type 通道把文字粘进当前焦点输入框。
 *
 * 三条硬约束：
 * 1) 悬浮窗永远不抢焦点（focusable:false + showInactive），否则粘进的是自己；
 * 2) 音频只在内存里走一遍，不落盘、不写日志，日志里只留字数；
 * 3) 麦克风权限只给这个专用分区，别的页面（含 Agent 标签）照旧拒绝。
 * ------------------------------------------------------------------ */
const VOICE_HOTKEY = 'CommandOrControl+Alt+M'
const VOICE_HOTKEY_LABEL = 'Ctrl+Alt+M'
const VOICE_WINDOW_SIZE = { width: 344, height: 84 }
const VOICE_PARTITION = 'persist:eab-voice'
// 录音超过 90 秒自动收口：单次语音输入不该比这更长，也避免忘按第二次。
const VOICE_MAX_MS = 90_000

let voiceWindow = null
let voiceHotkeyRegistered = false
let voicePhase = 'idle'
let voiceStartedAt = 0
let voiceHideTimer = null
let voiceMaxTimer = null
let voiceLastResult = null
let voiceSessionConfigured = false

function voiceInputEnabled() {
  try {
    return desktopPreferenceConfig().voiceInput !== false
  } catch {
    return true
  }
}

function voiceSession() {
  const target = session.fromPartition(VOICE_PARTITION)
  if (!voiceSessionConfigured) {
    voiceSessionConfigured = true
    // 这个分区只装语音悬浮窗：只放行麦克风，其余权限一律拒绝。
    target.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media' || permission === 'audioCapture')
    })
    target.setPermissionCheckHandler((_wc, permission) => (
      permission === 'media' || permission === 'audioCapture'
    ))
  }
  return target
}

function clearVoiceTimers() {
  if (voiceHideTimer) clearTimeout(voiceHideTimer)
  if (voiceMaxTimer) clearTimeout(voiceMaxTimer)
  voiceHideTimer = null
  voiceMaxTimer = null
}

function voiceHudBoundsFor(extraRows = 0) {
  const base = voiceHudBounds()
  const rows = Math.max(0, Math.min(8, Number(extraRows) || 0))
  // D373 候选列表：窗口向下长高，但底边位置不动，避免挡住用户刚看的输入框
  const extra = rows ? 10 + rows * 30 : 0
  return { ...base, y: base.y - extra, height: base.height + extra }
}

function resizeVoiceHud(extraRows = 0) {
  const win = voiceWindow
  if (!win || win.isDestroyed()) return
  try {
    win.setBounds(voiceHudBoundsFor(extraRows))
    if (extraRows > 0) win.moveTop()
  } catch {
    // 窗口正在销毁时忽略
  }
}

function pushVoiceCommand(command) {
  if (!voiceWindow || voiceWindow.isDestroyed()) return
  try {
    voiceWindow.webContents.send('eab:voice-command', command)
  } catch {
    // 悬浮窗销毁时忽略
  }
}

function voiceHudBounds() {
  const point = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(point)
  const area = display.workArea
  return {
    x: Math.round(area.x + (area.width - VOICE_WINDOW_SIZE.width) / 2),
    y: Math.round(area.y + area.height - VOICE_WINDOW_SIZE.height - 72),
    width: VOICE_WINDOW_SIZE.width,
    height: VOICE_WINDOW_SIZE.height,
  }
}

function createVoiceWindow() {
  if (voiceWindow && !voiceWindow.isDestroyed()) return voiceWindow
  const win = new BrowserWindow({
    ...VOICE_WINDOW_SIZE,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    // focusable:false 是关键：悬浮窗一抢焦点，ctrl+v 就粘到自己身上了。
    focusable: false,
    acceptFirstMouse: true,
    alwaysOnTop: true,
    title: 'EAB 语音输入',
    webPreferences: {
      preload: path.join(here, 'voice-input-preload.cjs'),
      partition: VOICE_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 悬浮窗只在说话的几秒里存在，不能被后台节流冻住定时器
      backgroundThrottling: false,
    },
  })
  voiceWindow = win
  win.setMenuBarVisibility(false)
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.on('closed', () => {
    if (voiceWindow === win) voiceWindow = null
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    writeDesktopLog('warn', ['[voice] renderer gone', details?.reason || ''])
    if (voiceWindow === win) voiceWindow = null
  })
  void win.loadFile(path.join(here, 'voice-input.html')).catch((error) => {
    writeDesktopLog('warn', ['[voice] load failed', String(error?.message || error)])
  })
  return win
}

async function showVoiceHud() {
  const win = createVoiceWindow()
  if (win.isDestroyed()) return null
  voiceSession()
  if (win.webContents.isLoading()) {
    await new Promise((resolve) => {
      const done = () => resolve()
      win.webContents.once('did-finish-load', done)
      setTimeout(done, 1200)
    })
  }
  if (win.isDestroyed()) return null
  win.setBounds(voiceHudBounds())
  pushVoiceCommand({ type: 'candidates', query: '', items: [] })
  // showInactive：悬浮窗可见但不激活，前台应用焦点保持不变
  win.showInactive()
  // D373 每次显示都重新压一次顶层：主窗口或别的置顶层抢到前面时，
  // 悬浮窗会整块藏进后面（截图里根本看不到），这一句把它拎回最上。
  try {
    win.setAlwaysOnTop(true, 'screen-saver')
    win.moveTop()
  } catch { /* 窗口销毁中忽略 */ }
  return win
}

// D278 语音唤醒：一个隐藏窗口常驻采集，本地识别到唤醒词就起一次语音输入。
// 规矩：只在用户显式开启时运行；说话结束才送识别（不连续上传）；命中后先收窗口再开录音，避免两个窗口抢麦克风。
let wakeWindow = null
let wakeStarted = false
let wakeLastError = ''
let wakeTranscribeFailures = 0
let wakeResumeTimer = null

function wakeNames() {
  const configured = String(desktopPreferenceConfig().wakeName || '').trim().toLowerCase()
  const names = ['eab']
  if (configured && !names.includes(configured)) names.push(configured)
  return names
}

function wakeStatus() {
  return { enabled: desktopPreferenceConfig().voiceWake === true, active: wakeStarted, error: wakeLastError, action: wakeHitAction() }
}

/**
 * D378：唤醒后默认「直接进语音对话」（与网页端口径一致：说助手名字就开始对话）；
 * 想保留老的「只做语音输入」可以在设置页把唤醒后切成 input。
 */
function wakeHitAction() {
  return desktopPreferenceConfig().wakeAction === 'input' ? 'input' : 'conversation'
}

/**
 * 唤醒那句话说出来的东西里，去掉唤醒词本身和口头前缀，剩下的当这一轮的指令。
 * 只说了名字（rest 太短）就进对话先听下一句，不硬发一条空消息。
 */
function wakeCommandFrom(text) {
  let rest = String(text || '')
  for (const name of wakeNames()) {
    if (!name) continue
    const escaped = name.replace(/[.*+?^${}(\)\[\]\\|]/g, '\\$&')
    rest = rest.replace(new RegExp(escaped, 'gi'), ' ')
  }
  rest = rest.replace(/[\s，。、！？,.!?：:；;“”"'（）()【】\-]/g, '').trim()
  rest = rest.replace(/^(帮我|请|麻烦你|麻烦|那个|嗯|我想|我要)/, '').trim()
  return rest.length >= 2 ? rest.slice(0, 120) : ''
}

/** 把「进语音对话」这件事交给工作台：窗口先亮到前面，再由渲染层起引擎。 */
function openVoiceConversationFromWake(command) {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  if (!win) return false
  try {
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
    win.webContents.send('eab:voice-conversation-open', { command, at: Date.now() })
    writeDesktopLog('info', ['[wake] open voice conversation', command ? `command ${command.slice(0, 40)}` : 'listen'])
    return true
  } catch (error) {
    writeDesktopLog('warn', ['[wake] open conversation failed', String(error?.message || error)])
    return false
  }
}

function isWakeSender(event) {
  return Boolean(wakeWindow) && !wakeWindow.isDestroyed() && event.sender === wakeWindow.webContents
}

function createWakeWindow() {
  if (wakeWindow && !wakeWindow.isDestroyed()) return wakeWindow
  const win = new BrowserWindow({
    width: 320,
    height: 200,
    show: false,
    frame: false,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      preload: path.join(here, 'wake-preload.cjs'),
      partition: VOICE_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 采集窗口不能被后台节流，否则 AudioContext 会被冻住
      backgroundThrottling: false,
    },
  })
  wakeWindow = win
  win.on('closed', () => {
    if (wakeWindow === win) wakeWindow = null
    wakeStarted = false
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    writeDesktopLog('warn', ['[wake] renderer gone', details?.reason || ''])
    wakeStarted = false
    if (wakeWindow === win) wakeWindow = null
  })
  void win.loadFile(path.join(here, 'wake-listener.html')).catch((error) => {
    writeDesktopLog('warn', ['[wake] load failed', String(error?.message || error)])
  })
  return win
}

async function startWakeListener() {
  if (wakeStarted) return { ok: true, active: true }
  await refreshVoiceLocalModel()
  if (!voiceLocalModel.present) {
    wakeLastError = '先装好离线语音模型，才能离线唤醒'
    return { ok: false, error: wakeLastError }
  }
  createWakeWindow()
  wakeStarted = true
  wakeLastError = ''
  wakeTranscribeFailures = 0
  writeDesktopLog('info', ['[wake] listener started', `names ${wakeNames().join('|')}`])
  return { ok: true, active: true }
}

function stopWakeListener(reason = '') {
  if (wakeResumeTimer) {
    clearTimeout(wakeResumeTimer)
    wakeResumeTimer = null
  }
  const win = wakeWindow
  wakeStarted = false
  wakeWindow = null
  if (win && !win.isDestroyed()) {
    try {
      win.destroy()
    } catch {
      // 已经销毁
    }
  }
  if (reason) writeDesktopLog('info', ['[wake] listener stopped', reason])
}

async function applyWakePreference(enabled) {
  if (!enabled) {
    stopWakeListener('preference-off')
    return { ok: true }
  }
  return startWakeListener()
}

// 语音输入占着麦克风时唤醒监听要让位，说完再回来
function scheduleWakeResume() {
  if (!desktopPreferenceConfig().voiceWake) return
  if (wakeResumeTimer) clearTimeout(wakeResumeTimer)
  wakeResumeTimer = setTimeout(() => {
    wakeResumeTimer = null
    if (!desktopPreferenceConfig().voiceWake) return
    if (voicePhase === 'recording' || voicePhase === 'thinking') return
    void startWakeListener()
  }, 900)
}

// D363 语音半句早动作：一句一 gate，半句里出现「打开某应用/某网站」就先开，
// 整句到达时把已动过的动作交给调用方，避免重复执行。
let voiceEarlyGate = null
let voiceEarlyBusy = false
let voiceEarlyLastMs = 0
let voiceEarlyStats = { fired: 0, partials: 0, decodeMs: 0 }
// D367：本机已装应用表（开始菜单快捷方式），开录时后台扫一次，之后 10 分钟复用。
let installedAppIndex = null
let voiceInstalledApps = []
const VOICE_EARLY_MIN_GAP_MS = 400

function voiceInstalledAppIndex() {
  if (!installedAppIndex) installedAppIndex = createInstalledAppIndex()
  return installedAppIndex
}

// D379：渲染层的语音对话相位（listening/transcribing/thinking/speaking/…）。
// 主进程只关心「有没有在跑」，用来给语音输入与半句早动作让位。
let voiceConversationState = { active: false, phase: '', at: 0 }

function voiceConversationActive() {
  return voiceConversationState.active === true
}

function voiceEarlyEnabled() {
  // D379：语音对话进行中不给半句早动作——那一路是「边听边提前动手」，
  // 对话里同一个人正在被连续收声，再让它抢一次应用/网站会和「按句播报」打架。
  return desktopPreferenceConfig().voiceEarlyAction === true && !voiceConversationActive()
}

// D375 半句投机：本地规则表认得的那几类（站点/设置页/本机文件/窗口/已装应用/检索）是毫秒级快路。
// 规则表认不出的半句——「帮我把刚才那个报价表……」——按 MiniSkydive 的做法送一次快模型，
// 只要模型给出一条白名单内的短动作就先生效，整句到了再纠正。
// 默认开着（它依赖 voiceEarlyAction，后者默认关），关掉就只走本地规则表。
function voiceSpeculateEnabled() {
  if (!voiceEarlyEnabled()) return false
  if (desktopPreferenceConfig().voiceSpeculate === false) return false
  return Boolean(serverBaseUrl())
}

// 一句里最多猜两次、两次之间至少 900ms：投机是「顺手提前」，不该把模型当成常驻通道狂打。
const VOICE_SPECULATE_MIN_GAP_MS = 900
const VOICE_SPECULATE_MAX_PER_UTTERANCE = 2
/** 低于这个把握就当没猜过。模型自报的 confidence 只在 0–1 之间有意义。 */
const VOICE_SPECULATE_MIN_CONFIDENCE = 0.75
let voiceSpeculateState = { seq: 0, count: 0, lastAt: 0, modelCalls: 0, lastAction: null, lastText: '', lastModel: '', lastMs: 0 }

function resetVoiceSpeculateState() {
  // modelCalls 是累计计数（日志口径），一句话开始时只清「这句猜了几次 / 上次猜的是什么」；
  // seq 每句 +1：慢模型猜回来时靠它判断「这一拍还是不是同一句」
  voiceSpeculateState = {
    seq: (voiceSpeculateState.seq || 0) + 1,
    count: 0,
    lastAt: 0,
    modelCalls: voiceSpeculateState.modelCalls,
    lastAction: null,
    lastText: '',
    lastModel: '',
    lastMs: 0,
  }
}

function voiceEarlyTargetError(target) {
  return String(target || '').trim() ? '' : '早动作缺少目标'
}

// D372：早动作能「打开」的本机文件类型——都是「看一眼 / 播一下」的东西。
const VOICE_EARLY_FILE_EXTS = new Set([
  'txt', 'md', 'markdown', 'log', 'csv', 'json', 'xml', 'ini', 'yml', 'yaml',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'psd',
  'mp4', 'mov', 'avi', 'mkv', 'mp3', 'wav', 'flac', 'm4a',
  'zip', 'rar', '7z', 'html', 'htm', 'dwg', 'chm',
])
// 这些文件内容就是纯文本：系统没配默认打开程序时退一步用记事本，比什么都不做更接近用户预期。
const VOICE_EARLY_TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'log', 'csv', 'json', 'xml', 'ini', 'yml', 'yaml'])
// 这些文件「打开」等于「执行」：半句听错就变成跑脚本，一律不早动，交给整句确认。
const VOICE_EARLY_BLOCK_EXTS = new Set([
  'exe', 'lnk', 'bat', 'cmd', 'ps1', 'psm1', 'vbs', 'vbe', 'msi', 'scr',
  'reg', 'msc', 'hta', 'cpl', 'jar', 'com', 'js', 'jse', 'py', 'sh',
])

/**
 * 把半句里那句「打开 D:\…」变成一个能真开的绝对路径。
 * 只做三件事：剥口语尾巴 → 校验存在 → 校验类型；任何一步不成立就返回原因，由调用方当没听到。
 */
function resolveVoiceLocalFileTarget(raw) {
  let target = String(raw || '').trim().replace(/^[“"「『]+/, '').replace(/[”"」』]+$/, '').trim()
  // 句尾口语：语音转写常把「这个文件」「看看」缀在路径后面
  const tails = ['这个文件', '那个文件', '这个文件夹', '那个文件夹', '文件夹', '文件', '目录', '看看', '看一眼', '看一下', '一下', '吧', '了', '吗', '呢']
  let stripping = true
  while (stripping) {
    stripping = false
    for (const tail of tails) {
      if (target.endsWith(tail) && target.length > tail.length) {
        target = target.slice(0, -tail.length).trim()
        stripping = true
      }
    }
    target = target.trim()
  }
  if (!target) return { ok: false, error: '没听出路径' }
  const candidates = [target]
  if (target.includes('/')) candidates.push(target.replace(/\//g, path.sep))
  if (target.startsWith('.' + path.sep) || target.startsWith('./')) {
    // 相对写法不猜基准目录：没有确定的工作区上下文，宁可不动
    return { ok: false, error: '相对路径不早动' }
  }
  for (const candidate of candidates) {
    let stat
    try {
      stat = statSync(candidate)
    } catch {
      continue
    }
    if (stat.isDirectory()) return { ok: true, path: candidate, kind: 'dir' }
    if (!stat.isFile()) return { ok: false, error: '不是普通文件' }
    const ext = path.extname(candidate).replace('.', '').toLowerCase()
    if (VOICE_EARLY_BLOCK_EXTS.has(ext)) return { ok: false, error: `.${ext} 是程序或脚本类，不早动` }
    if (!VOICE_EARLY_FILE_EXTS.has(ext)) return { ok: false, error: `.${ext || '无扩展名'} 这类文件不早动` }
    return { ok: true, path: candidate, kind: 'file' }
  }
  return { ok: false, error: '本机没有这个路径' }
}

// D373 半句检索：结果只放进这个缓存，点哪一条由用户决定（半句绝不替用户打开）
let voiceSearchCache = { query: '', items: [], at: 0 }

// 半句检索要的是「用户记得的那个文件」，缓存/依赖/构建产物一律不进候选。
const VOICE_SEARCH_NOISE = /[\\/](?:node_modules|\.pnpm-store|\.git|dist|release|logs|\.cache|AppData[\\/]Local[\\/]Temp)[\\/]/i

function voiceSearchItems(result, limit = 8) {
  return (result?.results || [])
    .filter((item) => {
      const full = String(item?.path || '')
      return full && !VOICE_SEARCH_NOISE.test(full)
    })
    .slice(0, limit)
    .map((item) => ({
      name: String(item.name || path.basename(String(item.path || ''))),
      path: String(item.path || ''),
      updatedAt: Number(item.updatedAt || 0),
    }))
}

async function runVoiceFileSearch(query) {
  const startedAt = Date.now()
  const clean = String(query || '').trim()
  if (clean.length < 2) return { ok: false, status: 'search', error: '检索词太短' }
  const indexDir = path.join(DESKTOP_LOG_DIR, '..', 'file-index')
  // 两段检索：先给 420ms 的正常速度预算，桌面/下载/文档命中就直接出候选；
  // 一个都没有再往后拖到 1.2s 全盘补一遍——半句话不该等两秒。
  let result = await searchMachineByName({ query: clean, limit: 24, timeBudgetMs: 420, indexDir })
  let items = voiceSearchItems(result)
  let phase = 'quick'
  if (items.length === 0) {
    const second = await searchMachineByName({ query: clean, limit: 40, timeBudgetMs: 1200, indexDir })
    const more = voiceSearchItems(second, 8)
    if (more.length) {
      items = more
      result = second
      phase = 'deep'
    }
  }
  voiceSearchCache = { query: clean, items, at: Date.now() }
  writeDesktopLog('info', [
    '[voice] early search',
    clean,
    `hits ${items.length}`,
    `matched ${result?.matched ?? '-'}`,
    `${phase}`,
    `${Date.now() - startedAt}ms`,
  ])
  return { ok: true, count: items.length, items, ms: Date.now() - startedAt, scanned: result?.scanned, source: result?.source, phase }
}

/** 点选候选：只有缓存里出现过的路径能开，别的传什么都拒绝。 */
async function openVoiceCandidate(index) {
  const items = voiceSearchCache?.items || []
  const item = items[Number(index)]
  if (!item || !item.path) return { ok: false, error: '候选已失效' }
  const resolved = resolveVoiceLocalFileTarget(item.path)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  const startedAt = Date.now()
  const result = await runComputerHelper({ action: 'launch', target: resolved.path, noWait: true }, 15_000)
  if (!result || result.ok !== true) {
    writeDesktopLog('warn', ['[voice] pick open failed', String(result?.error || '未知原因').slice(0, 120)])
    return { ok: false, error: String(result?.error || '打开失败') }
  }
  writeDesktopLog('info', ['[voice] pick open', path.basename(resolved.path).slice(0, 60), `${Date.now() - startedAt}ms`])
  voiceSettle('done', '先打开这个', path.basename(resolved.path).slice(0, 40), { hideAfter: 1800 })
  return { ok: true, ms: Date.now() - startedAt, path: resolved.path }
}

// D374「切到 xxx」：先找活着的同名窗口切成前台；没这个窗口就退回「开应用」。
// 只换前台，不关、不最小化、不写——所以可以抢在整句前做。
const VOICE_OPEN_VERB = /(?:打开|启动|开一下|开个)/i

async function focusVoiceWindow(target) {
  const startedAt = Date.now()
  const want = String(target || '').toLowerCase().replace(/[\s　]/g, '')
  if (want.length < 2) return { ok: false, status: 'window', error: '窗口名太短' }
  let snapshot = null
  try {
    snapshot = await runComputerHelper({ action: 'windows' }, 8000)
  } catch (error) {
    writeDesktopLog('warn', ['[voice] focus windows failed', String(error?.message || error).slice(0, 120)])
  }
  const list = Array.isArray(snapshot?.windows) ? snapshot.windows : []
  let best = null
  let bestScore = 0
  for (const win of list) {
    const title = String(win?.title || '').toLowerCase().replace(/[\s　]/g, '')
    if (!title) continue
    let score = 0
    if (title === want) score = 100
    else if (title.startsWith(want)) score = 80
    else if (title.includes(want)) score = 60
    else continue
    // 语音悬浮窗自己不能当切换目标；EAB 主窗口可以（「回到 EAB」是回到工作台）
    if (String(win?.title || '').includes('语音输入')) score -= 90
    // 已经是前台的那个不必再切
    if (win?.active) score -= 5
    if (score > bestScore) { best = win; bestScore = score }
  }
  if (best && bestScore >= 30) {
    // D374：宿主回 ok 不等于真换前台（SetForegroundWindow 被系统拒时也回 true）。
    // 现在宿主会回 foreground 字段，判一次；没切过去立刻重试一次，还不成按失败报。
    let focused = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      focused = await runComputerHelper({ action: 'focus', windowId: best.windowId }, 8000)
      if (focused && focused.ok === true && focused.foreground !== false) break
      if (!focused || focused.ok !== true) break
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    if (focused && focused.ok === true) {
      if (focused.foreground === false) {
        writeDesktopLog('warn', ['[voice] early focus refused', `${want} → ${String(best.title || '').slice(0, 40)}`])
        return { ok: false, status: 'window', error: '没能把窗口切到前台' }
      }
      writeDesktopLog('info', ['[voice] early focus', `${want} → ${String(best.title || '').slice(0, 40)}`, `${Date.now() - startedAt}ms`])
      return { ok: true, ms: Date.now() - startedAt, kind: 'focus', window: String(best.title || '') }
    }
    writeDesktopLog('warn', ['[voice] early focus failed', String(focused?.error || '未知原因').slice(0, 100)])
  }
  // 没有这个窗口：按「打开这个名字的应用」再解析一次，走同一条 launch 通道
  const apps = voiceInstalledApps?.length ? voiceInstalledApps : voiceInstalledAppIndex().list()
  const probe = `打开${target}`
  const resolved = matchInstalledApp(probe, apps, VOICE_OPEN_VERB) || matchAliasApp(probe, apps, VOICE_OPEN_VERB)
  if (!resolved || !resolved.target) {
    writeDesktopLog('info', ['[voice] early focus not found', want])
    return { ok: false, status: 'window', error: '没有这个窗口，也不是已装应用' }
  }
  if (isSensitiveAppTarget({ verb: 'open_app', target: resolved.target })) {
    return { ok: false, status: 'sensitive', error: '系统管理类工具不早动' }
  }
  const opened = await runComputerHelper({ action: 'launch', target: resolved.target, noWait: true }, 15_000)
  if (opened && opened.ok === true) {
    writeDesktopLog('info', ['[voice] early focus opened', `${want} → ${resolved.label || resolved.target}`.slice(0, 100), `${Date.now() - startedAt}ms`])
    return { ok: true, ms: Date.now() - startedAt, kind: 'open', label: resolved.label || '' }
  }
  return { ok: false, status: 'window', error: String(opened?.error || '没有这个窗口，也开不起来') }
}

/**
 * 早动作只走「开应用 / 开网站 / 开设置页 / 开本机文件 / 检索文件 / 切窗口」这一条：可逆、失败也只当没开。
 * 走的是电脑接管的 launch，和模型自己开应用是同一条通道，
 * 授权档位、虚拟桌面隔离、日志口径全部一致。
 */
async function runVoiceEarlyAction(action) {
  const error = voiceEarlyTargetError(action?.target)
  if (error) return { ok: false, error }
  // D373「找一下 xxx」：只检索 + 弹候选，绝不自动打开
  if (action.verb === 'search_files') {
    try {
      const found = await runVoiceFileSearch(action.target)
      if (!found.ok) return { ok: false, status: found.status || 'search', error: found.error }
      if (found.count > 0) {
        pushVoiceCommand({ type: 'candidates', query: voiceSearchCache.query, items: voiceSearchCache.items })
        resizeVoiceHud(found.items.length)
      } else {
        // 没命中就把上一次的候选收干净，别让旧列表挂在那儿
        pushVoiceCommand({ type: 'candidates', query: '', items: [] })
        resizeVoiceHud(0)
        pushVoiceCommand({ type: 'state', state: 'recording', title: '听你说…', sub: `没找到「${voiceSearchCache.query}」` })
      }
      return { ok: true, ms: found.ms, count: found.count, kind: 'search' }
    } catch (failed) {
      const message = String(failed?.message || failed)
      writeDesktopLog('warn', ['[voice] early search error', message.slice(0, 160)])
      return { ok: false, status: 'search', error: message }
    }
  }
  // D374「切到 xxx」：只换前台，找不到窗口就按应用名开一个
  if (action.verb === 'focus_window') {
    const outcome = await focusVoiceWindow(action.target)
    if (outcome.ok) voiceEarlyStats.fired += 1
    return outcome
  }
  // D372：本机文件 / 文件夹——先落成一个真实存在的路径，再走同一条 launch 通道。
  let launchTarget = String(action.target || '')
  if (action.verb === 'open_local') {
    const resolved = resolveVoiceLocalFileTarget(action.target)
    if (!resolved.ok) {
      writeDesktopLog('info', ['[voice] early local file skipped', String(resolved.error || '').slice(0, 80)])
      return { ok: false, status: 'local-file', error: resolved.error }
    }
    launchTarget = resolved.path
        // 目录也走 launch：`cmd /c start` 打开资源管理器，和「开应用」同一条路
    writeDesktopLog('info', ['[voice] early local file', `${resolved.kind} ${path.basename(resolved.path)}`.slice(0, 120)])
  }
  // D370 第二道闸：系统管理类工具即使漏过 gate（比如旧配置、别的调用方），这里也不开，
  // 整句那条路会把这类 launch 交给确认弹窗。
  if (isSensitiveAppTarget({ ...action, target: launchTarget })) {
    writeDesktopLog('warn', ['[voice] early launch blocked sensitive', String(action?.label || launchTarget || '').slice(0, 80)])
    return { ok: false, status: 'sensitive', error: '系统管理类工具不早动，交由整句确认后执行' }
  }
  const startedAt = Date.now()
  try {
    // noWait：早动作只要「已经开始打开」就够，不值得为拿 windowId 多等一秒
    const result = await runComputerHelper({ action: 'launch', target: launchTarget, noWait: true }, 15_000)
    const elapsed = Date.now() - startedAt
    if (!result || result.ok !== true) {
      writeDesktopLog('warn', ['[voice] early launch failed', String(result?.error || '未知原因').slice(0, 120)])
      // D372：纯文本类文件在没装默认打开程序的机器上会报「系统找不到所需的全部信息」
      // （实测 .md 就是这样），记事本是必装的，退一步用记事本打开——比什么都不做更接近用户预期。
      if (action.verb === 'open_local') {
        const ext = path.extname(launchTarget).replace('.', '').toLowerCase()
        if (VOICE_EARLY_TEXT_EXTS.has(ext)) {
          const retriedAt = Date.now()
          const retry = await runComputerHelper({ action: 'launch', target: 'notepad.exe', arguments: `"${launchTarget}"`, noWait: true }, 15_000)
          if (retry && retry.ok === true) {
            voiceEarlyStats.fired += 1
            writeDesktopLog('info', ['[voice] early local file via notepad', path.basename(launchTarget), `${Date.now() - retriedAt}ms`])
            return { ok: true, ms: Date.now() - startedAt, viaNotepad: true }
          }
          writeDesktopLog('warn', ['[voice] early local file notepad failed', String(retry?.error || '未知原因').slice(0, 120)])
        }
        return { ok: false, status: 'local-file', error: String(result?.error || '打开失败'), ms: elapsed }
      }
      // D369：别名命中过 `.lnk` 但这条链路起不来（如资源管理器的 File Explorer.lnk 报
      // 「系统找不到所需的全部信息」），用别名自带的兜底命令再开一次，成功就当开到了。
      const fallback = String(action?.fallback || '').trim()
      if (fallback && fallback !== action.target) {
        const retriedAt = Date.now()
        const retry = await runComputerHelper({ action: 'launch', target: fallback, noWait: true }, 15_000)
        if (retry && retry.ok === true) {
          voiceEarlyStats.fired += 1
          writeDesktopLog('info', ['[voice] early launch fallback', `${action.target} → ${fallback}`, `${Date.now() - retriedAt}ms`])
          return { ok: true, ms: Date.now() - startedAt, viaFallback: true }
        }
        writeDesktopLog('warn', ['[voice] early launch fallback failed', String(retry?.error || '未知原因').slice(0, 120)])
      }
      return { ok: false, error: String(result?.error || '打开失败'), ms: elapsed }
    }
    voiceEarlyStats.fired += 1
    writeDesktopLog('info', ['[voice] early launch', action.raw, `${elapsed}ms`])
    return { ok: true, ms: elapsed }
  } catch (failed) {
    const message = String(failed?.message || failed)
    writeDesktopLog('warn', ['[voice] early launch error', message.slice(0, 160)])
    return { ok: false, error: message }
  }
}

/**
 * D375：把模型猜出来的短动作落到本机。
 * 模型只回「动词 + 目标」，这里再做一遍规则表那套校验——白名单外的动词直接丢，
 * 目标不存在 / 是脚本类文件 / 是系统管理工具一律不动。模型猜错最多不动，绝不多动。
 */
async function runVoiceSpeculatedAction(action) {
  const verb = String(action?.verb || '')
  const target = String(action?.target || '').trim()
  if (!verb || !target) return { ok: false, status: 'speculate', error: '猜出来的动作不完整' }
  if (!['open_app', 'open_url', 'open_local', 'search_files', 'focus_window'].includes(verb)) {
    return { ok: false, status: 'speculate', error: '这个动词不进投机白名单' }
  }
  if (verb === 'open_app') {
    const apps = voiceInstalledApps?.length ? voiceInstalledApps : voiceInstalledAppIndex().list()
    const probe = /^(?:打开|启动)/.test(target) ? target : `打开${target}`
    const resolved = matchInstalledApp(probe, apps, VOICE_OPEN_VERB) || matchAliasApp(probe, apps, VOICE_OPEN_VERB)
    if (!resolved || !resolved.target) {
      // 猜出来的应用本机没有：不开一个同名的不存在东西，也没必要退化成搜索
      return { ok: false, status: 'speculate', error: `本机没有「${target}」` }
    }
    return runVoiceEarlyAction({
      verb: 'open_app',
      target: resolved.target,
      label: resolved.label,
      fallback: resolved.fallback,
    })
  }
  return runVoiceEarlyAction({ verb, target })
}

/**
 * D375 半句投机（对应 MiniSkydive 的 submit_partial_speech → early_acting）。
 * 只在本地规则表判定「这一拍没有可动的规则」时才问模型：规则表已经能动手时不必再花一次调用。
 * 返回口径和早动作一致：{fired:false} 表示这一拍什么都没动。
 */
async function maybeSpeculateVoice(text, reason) {
  if (!voiceSpeculateEnabled()) return { ok: false, fired: false, reason: 'disabled' }
  // 规则表没命中、但半句已经带别的动作词（删除/发送/复制…）时不猜：这类动作猜错代价太大
  if (isSpeculateBlocked(text)) return { ok: false, fired: false, reason: 'unsafe-text' }
  const clean = cleanSpeculateText(text)
  if (clean.length < 4) return { ok: false, fired: false, reason: 'too-short' }
  // 半句没说出新东西（和上一拍一模一样）时不必重问一遍模型
  if (clean === voiceSpeculateState.lastText) return { ok: false, fired: false, reason: 'same-text' }
  const now = Date.now()
  // 一句话已经说了 4 秒以上，用户马上就说完了：这时候再花 1–3 秒猜一步没有意义，
  // 结果回来时整句已经在跑，反而多开一个东西。
  if (voiceStartedAt && now - voiceStartedAt > 4000) return { ok: false, fired: false, reason: 'late' }
  if (voiceSpeculateState.count >= VOICE_SPECULATE_MAX_PER_UTTERANCE) {
    return { ok: false, fired: false, reason: 'quota' }
  }
  if (now - voiceSpeculateState.lastAt < VOICE_SPECULATE_MIN_GAP_MS) {
    return { ok: false, fired: false, reason: 'gap' }
  }
  voiceSpeculateState.lastAt = now
  voiceSpeculateState.count += 1
  voiceSpeculateState.lastText = clean
  // 这一拍属于哪一句：猜回来时若已经换了一句（或这句已经结束、整句链路接管），这一步作废
  const utterance = voiceSpeculateState.seq
  const startedAt = now
  let payload = null
  try {
    const response = await bridgeRequest('/api/voice/speculate', {
      method: 'POST',
      // 服务端预算 4.6s（首候选 0.9s 拿不到就换小模型续上），这里多给 0.4s 收尾。
      // 猜得慢不一定要扔：只要这句话还没说完，猜中的那一步依然能抢在整句之前动。
      timeoutMs: 5000,
      body: {
        text: clean,
        // 只带应用名（不带路径），既让模型更容易猜中，也不把本机目录结构发出去
        apps: (voiceInstalledApps || []).slice(0, 40).map((item) => String(item?.label || item?.name || '')).filter(Boolean),
      },
    })
    payload = response?.data || response
  } catch (error) {
    writeDesktopLog('warn', ['[voice] speculate failed', String(error?.message || error).slice(0, 120)])
    return { ok: false, fired: false, reason: 'request-failed' }
  }
  voiceSpeculateState.modelCalls += 1
  const ms = Number(payload?.ms) || Date.now() - startedAt
  voiceSpeculateState.lastModel = String(payload?.modelName || '')
  voiceSpeculateState.lastMs = ms
  if (!payload?.available) {
    writeDesktopLog('info', ['[voice] speculate unavailable', String(payload?.reason || '').slice(0, 80)])
    return { ok: false, fired: false, reason: 'unavailable' }
  }
  if (!payload?.ok) {
    writeDesktopLog('info', ['[voice] speculate miss', String(payload?.reason || '').slice(0, 80), `${ms}ms`])
    return { ok: false, fired: false, reason: 'model-miss' }
  }
  const action = String(payload.action || 'none')
  const confidence = Number(payload.confidence) || 0
  const target = String(payload.target || '').trim()
  if (action === 'none' || !target) {
    writeDesktopLog('info', ['[voice] speculate none', clean.slice(0, 40), `${ms}ms`])
    return { ok: false, fired: false, reason: 'model-none' }
  }
  if (confidence < VOICE_SPECULATE_MIN_CONFIDENCE) {
    writeDesktopLog('info', ['[voice] speculate low', `${action} ${target}`.slice(0, 60), confidence.toFixed(2), `${ms}ms`])
    return { ok: false, fired: false, reason: 'low-confidence', confidence }
  }
  // 动词白名单与目标形态在纯函数里判（voice-early-action.mjs，有单测）
  const mapped = mapSpeculateAction(payload)
  if (!mapped) {
    writeDesktopLog('info', ['[voice] speculate not-whitelisted', `${action} ${target}`.slice(0, 60)])
    return { ok: false, fired: false, reason: 'not-whitelisted', confidence }
  }
  // 同一动作 8 秒内已经动过一次就不再动（模型连续两拍猜同一条时兜底）
  const last = voiceSpeculateState.lastAction
  if (last && last.verb === mapped.verb && last.target === mapped.target && now - last.at < 8000) {
    return { ok: false, fired: false, reason: 'duplicate' }
  }
  // 猜得慢没关系，但回来时这句已经换掉/结束了就不再动：整句链路已经在跑同一件事，
  // 再动一次就是重复执行（这也是把预算放宽到 4.6s 的前提）。
  if (voiceSpeculateState.seq !== utterance) {
    writeDesktopLog('info', ['[voice] speculate stale', clean.slice(0, 40), `${ms}ms`])
    return { ok: false, fired: false, reason: 'stale-utterance' }
  }
  const outcome = await runVoiceSpeculatedAction(mapped)
  if (!outcome.ok) {
    writeDesktopLog('warn', ['[voice] speculate blocked', `${action} ${target}`.slice(0, 60), String(outcome.error || outcome.status || '')])
    return { ok: false, fired: false, reason: outcome.status || 'action-failed', confidence }
  }
  voiceSpeculateState.lastAction = { ...mapped, at: Date.now() }
  voiceEarlyStats.fired += 1
  writeDesktopLog('info', [
    '[voice] speculate fired',
    `${action} ${target}`.slice(0, 70),
    confidence.toFixed(2),
    `model ${ms}ms`,
    `total ${Date.now() - startedAt}ms`,
  ])
  return {
    ok: true,
    fired: true,
    action: mapped,
    confidence,
    modelMs: ms,
    ms: Date.now() - startedAt,
    reason: `speculate:${reason || 'no-instant'}`,
  }
}

/**
 * 收到半句：本地识别 → gate 判定 → 命中才开。
 * 上一拍还没识别完就跳过这一拍，绝不排队堆积（说话时最长 6 秒的音频重识别本来就慢）。
 */
async function handleVoicePartial(payload = {}) {
  if (voicePhase !== 'recording') return { ok: false, reason: 'not-recording' }
  const gate = voiceEarlyGate
  if (!gate) return { ok: false, reason: 'no-gate' }
  const pcm = String(payload?.pcm || '')
  if (!pcm) return { ok: false, reason: 'empty-pcm' }
  const now = Date.now()
  if (voiceEarlyBusy || now - voiceEarlyLastMs < VOICE_EARLY_MIN_GAP_MS) {
    return { ok: false, reason: 'busy' }
  }
  voiceEarlyBusy = true
  voiceEarlyLastMs = now
  try {
    let text = ''
    const decodeStartedAt = Date.now()
    try {
      text = await transcribeVoiceLocal(pcm)
    } catch (error) {
      // 半句识别失败是常态（音节没说完、模型在后半句才成词），
      // 这里只记一笔，绝不因此打断整句识别。
      writeDesktopLog('info', ['[voice] partial decode failed', String(error?.message || error).slice(0, 80)])
      return { ok: false, reason: 'decode-failed' }
    }
    const decodeMs = Date.now() - decodeStartedAt
    voiceEarlyStats.partials += 1
    voiceEarlyStats.decodeMs = decodeMs
    const decision = gate.decide(text)
    writeDesktopLog('info', [
      '[voice] partial',
      `chars ${text.length}`,
      `decode ${decodeMs}ms`,
      `reason ${decision.reason}`,
    ])
    if (!decision.fire) {
      // D375：本地规则表这一拍没东西可动，再给模型一次「猜一步」的机会。
      // 猜一步要 1–3 秒，先把 busy 放掉——否则这 3 秒里后面每一拍半句都被挡掉，
      // 用户说着「打开记事本」的下一拍连规则表都跑不起来。
      voiceEarlyBusy = false
      const speculated = await maybeSpeculateVoice(text, decision.reason)
      if (!speculated.fired) {
        return { ok: true, fired: false, reason: decision.reason, text, speculate: speculated.reason }
      }
      const label = speculated.action.verb === 'search_files' ? '检索' : (speculated.action.verb === 'open_local' ? '文件' : '应用')
      // 猜回来的时候用户可能已经说完了（悬浮窗已切到识别中），这时只动不推 UI
      if (voicePhase === 'recording') {
        pushVoiceCommand({
          type: 'state',
          state: 'recording',
          title: '听你说…',
          sub: speculated.action.verb === 'search_files' ? '先检索一版' : `先猜一步：${label}`,
        })
      }
      return { ok: true, fired: true, action: speculated.action, ms: speculated.ms, confidence: speculated.confidence, text, speculative: true }
    }
    const outcome = await runVoiceEarlyAction(decision.action)
    if (!outcome.ok) {
      // D375：规则表把「切到那个正在放歌的窗口」猜成了窗口名，结果本机没这个窗口。
      // 这种「规则认得出动词但目标认错」的情形再给模型一次机会，其它拦截（敏感工具、
      // 不存在的路径、脚本类文件）不让模型接手——那类动作猜错代价太大。
      if (outcome.status === 'window') {
        const speculated = await maybeSpeculateVoice(text, 'window-miss')
        if (speculated.fired) {
          pushVoiceCommand({ type: 'state', state: 'recording', title: '听你说…', sub: '先猜一步：应用' })
          return { ok: true, fired: true, action: speculated.action, ms: speculated.ms, confidence: speculated.confidence, text, speculative: true }
        }
      }
      // 早动被拦（敏感工具 / 路径不存在 / 脚本类文件）：按「没动」上报，别让 UI 显示已提前打开
      return { ok: true, fired: false, reason: outcome.status || 'action-failed', action: decision.action, text }
    }
    {
      const verb = decision.action.verb
      if (verb === 'search_files') {
        // 候选已经推到 HUD 上了，别再盖一层「已提前打开」文案
        pushVoiceCommand({ type: 'state', state: 'recording', title: '听你说…', sub: `先检索到 ${outcome.count ?? 0} 个` })
      } else {
        const label = verb === 'open_url' ? '网站' : (verb === 'open_local' ? '文件' : '应用')
        pushVoiceCommand({ type: 'state', state: 'recording', title: '听你说…', sub: `已提前打开${label}` })
      }
    }
    return { ok: true, fired: true, action: decision.action, ms: outcome.ms, text }
  } finally {
    voiceEarlyBusy = false
  }
}

function voiceSettle(state, title, sub, options = {}) {
  voicePhase = state
  broadcastVoicePhase()
  pushVoiceCommand({ type: 'state', state, title, sub })
  // D373：这一轮结束就把候选收掉、窗口高度收回去，下一轮从头开始
  resizeVoiceHud(0)
  pushVoiceCommand({ type: 'candidates', query: '', items: [] })
  if (options.hideAfter === false) return
  clearVoiceTimers()
  voiceHideTimer = setTimeout(() => {
    voiceHideTimer = null
    if (voicePhase === 'recording') return
    const win = voiceWindow
    if (!win || win.isDestroyed()) return
    win.hide()
    voicePhase = 'idle'
    broadcastVoicePhase()
    scheduleWakeResume()
  }, options.hideAfter ?? 1400)
}

async function startVoiceInput() {
  if (voicePhase === 'recording' || voicePhase === 'thinking') return { ok: false, error: '已经在录音' }
  // D379：语音对话进行中不开第二路麦（悬浮窗那条链路含半句早动作，一起让位）
  if (voiceConversationActive()) return { ok: false, error: '语音对话进行中，先退出再录音' }
  // 录音要独占麦克风：先把唤醒监听收掉，说完由 scheduleWakeResume 接回来
  if (wakeStarted) stopWakeListener('voice-input')
  clearVoiceTimers()
  voicePhase = 'recording'
  broadcastVoicePhase()
  voiceStartedAt = Date.now()
  voiceLastResult = null
  const win = await showVoiceHud()
  if (!win) return { ok: false, error: '语音悬浮窗不可用' }
  // D18：装着离线模型就采 PCM 走本地；没装就照旧录 webm 交给服务端
  const mode = voiceLocalModel.present ? 'local' : 'server'
  // D363：只有本地识别才能在半句里拿到文字，早动作因此也只挂在 local 上
  const earlyAction = mode === 'local' && voiceEarlyEnabled()
  if (earlyAction) {
    if (!voiceEarlyGate) voiceEarlyGate = createEarlyActionGate()
    else voiceEarlyGate.begin()
    voiceEarlyStats = { fired: 0, partials: 0, decodeMs: 0 }
    // D375：一句开始时把投机额度清零（一句最多猜两次）
    resetVoiceSpeculateState()
    // D367：先把上次扫好的表塞回去（没有就是空表，等后台这次扫完再补）。
    voiceEarlyGate.setApps?.(voiceInstalledApps || [])
    // 扫开始菜单大约几十毫秒到一两百毫秒，趁用户还在说话后台扫；扫完塞给 gate。
    void (async () => {
      try {
        const list = voiceInstalledAppIndex().list()
        voiceInstalledApps = list
        if (voiceEarlyGate) voiceEarlyGate.setApps?.(list)
        writeDesktopLog('info', ['[voice] installed apps', `count ${list.length}`])
      } catch { /* 扫不到就当没有这一路 */ }
      // D368：Store/UWP 那一层要起一次 PowerShell（约 0.9 秒），只在第一次真扫，
      // 之后 30 分钟内直接读缓存；扫完把合并表换上去，不影响已经在跑的半句判断。
      try {
        const merged = await voiceInstalledAppIndex().listAsync()
        voiceInstalledApps = merged
        if (voiceEarlyGate) voiceEarlyGate.setApps?.(merged)
        writeDesktopLog('info', ['[voice] installed apps + store', `count ${merged.length}`])
      } catch { /* 拿不到 Store 表就只认 .lnk */ }
    })()
  } else {
    voiceEarlyGate = null
  }
  pushVoiceCommand({ type: 'start', mode, earlyAction })
  // 早动作要在半句里就出结果：识别宿主冷启动 1–2 秒，先把进程焐热
  if (earlyAction) void ensureAsrHost().catch(() => {})
  // D366：开录就把动作宿主一起焐热。用户说完半句（约 1.2 秒）时宿主已经热着，
  // 早动作就不用再等那 0.6–1 秒的启动，和豆包那边「说完就动」的手感对齐。
  if (earlyAction && computerControlConfig().mode !== 'off') {
    void computerHost().ensureReady().catch(() => { /* 起不来就等真正动作时再降级 */ })
  }
  clearTimeout(voiceMaxTimer)
  voiceMaxTimer = setTimeout(() => {
    if (voicePhase !== 'recording') return
    stopVoiceInput()
  }, VOICE_MAX_MS)
  writeDesktopLog('info', ['[voice] start', `asr ${mode}`])
  return { ok: true, phase: voicePhase, mode }
}

function stopVoiceInput() {
  if (voicePhase !== 'recording') return { ok: false, error: '当前没有在录音', phase: voicePhase }
  voicePhase = 'thinking'
  broadcastVoicePhase()
  if (voiceMaxTimer) clearTimeout(voiceMaxTimer)
  voiceMaxTimer = null
  pushVoiceCommand({ type: 'stop' })
  pushVoiceCommand({ type: 'state', state: 'thinking', title: '识别中…', sub: '正在转成文字' })
  return { ok: true, phase: voicePhase }
}

function cancelVoiceInput() {
  clearVoiceTimers()
  voicePhase = 'idle'
  broadcastVoicePhase()
  voiceEarlyGate = null
  voiceEarlyBusy = false
  pushVoiceCommand({ type: 'cancel' })
  resizeVoiceHud(0)
  resetVoiceSpeculateState()
  voiceSearchCache = { query: '', items: [], at: 0 }
  if (voiceWindow && !voiceWindow.isDestroyed()) voiceWindow.hide()
  scheduleWakeResume()
  return { ok: true }
}

function toggleVoiceInput() {
  if (voicePhase === 'recording') return stopVoiceInput()
  if (voicePhase === 'thinking') return { ok: false, error: '上一句还在识别' }
  return startVoiceInput()
}

async function transcribeVoiceAudio(dataUrl) {
  const base = serverBaseUrl()
  if (!base) throw Object.assign(new Error('还没配置 EAB 服务器地址'), { code: 'validation' })
  const url = new URL('api/chat/transcribe', base).href
  let response
  try {
    response = await webSession().fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dataUrl }),
    })
  } catch (error) {
    throw Object.assign(new Error(`连不上服务器：${String(error?.message || error)}`), { code: 'upstream' })
  }
  const raw = await response.text()
  let payload = null
  try {
    payload = JSON.parse(raw)
  } catch {
    payload = null
  }
  if (!response.ok || !payload || payload.ok === false) {
    const message = payload?.error?.message || payload?.message || raw.slice(0, 200) || `服务器返回 ${response.status}`
    const hint = payload?.error?.details?.hint || ''
    throw Object.assign(new Error(hint ? `${message}（${hint}）` : message), { code: 'upstream' })
  }
  return String(payload?.data?.text || payload?.text || '').trim()
}

/* ------------------------------------------------------------------
 * D18 端侧离线语音
 *
 * 参照物：DSH 内置 sherpa-onnx（包自述 without internet connection）、豆包端侧模型。
 * 链路：模型按需下载并校验（asr-model.mjs）→ 识别宿主子进程（asr-host.mjs）
 *       → 悬浮窗改采 16k PCM 直接送本地，音不出机器。
 *
 * 三条硬约束：
 * 1) 没有可用模型就绝不假装本地可用，直接回到服务端 webm 通道；
 * 2) 识别宿主是独立进程，崩溃或超时只影响这一次转写，不带崩主进程；
 * 3) 音频仍是 16k 单声道裸采样、只在内存过一遍，不落盘、不写日志，日志只留字数与耗时。
 * ------------------------------------------------------------------ */
const ASR_HOST_IDLE_MS = 5 * 60_000
const ASR_LOCAL_TIMEOUT_MS = 20_000

let asrHostProcess = null
let asrHostBuffer = ''
let asrHostBoot = null
let asrHostSeq = 0
const asrHostPending = new Map()
let voiceLocalModel = { present: false, sizeBytes: 0, dir: '' }
let asrDownloadState = null

function asrHostScript() {
  return path.join(here, 'asr-host.mjs')
}

async function refreshVoiceLocalModel() {
  try {
    const status = await asrModelStatus(app.getPath('userData'))
    voiceLocalModel = { present: status.present, sizeBytes: status.sizeBytes, dir: status.dir }
  } catch {
    voiceLocalModel = { present: false, sizeBytes: 0, dir: '' }
  }
  return voiceLocalModel
}

function stopAsrHost(reason) {
  const child = asrHostProcess
  asrHostProcess = null
  asrHostBuffer = ''
  if (asrHostBoot) {
    asrHostBoot.reject(new Error('本地识别进程已停止'))
    asrHostBoot = null
  }
  if (child) {
    try { child.kill() } catch { /* 已退出 */ }
    if (reason) writeDesktopLog('info', ['[asr] host stopped', reason])
  }
  for (const [, entry] of asrHostPending) {
    clearTimeout(entry.timer)
    entry.reject(new Error('本地识别被中断'))
  }
  asrHostPending.clear()
}

function consumeAsrLine(line) {
  let message = null
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  const id = String(message?.id ?? '')
  if (id === 'boot') {
    const boot = asrHostBoot
    asrHostBoot = null
    if (message?.ok && boot) boot.resolve(message)
    else if (boot) boot.reject(new Error(String(message?.error || '本地识别进程启动失败')))
    return
  }
  const entry = asrHostPending.get(id)
  if (!entry) return
  asrHostPending.delete(id)
  clearTimeout(entry.timer)
  if (message?.error) entry.reject(new Error(String(message.error)))
  else entry.resolve(String(message?.text || ''))
}

async function ensureAsrHost() {
  if (asrHostProcess && asrHostProcess.exitCode === null) {
    if (asrHostBoot) await asrHostBoot.promise
    return asrHostProcess
  }
  const status = await asrModelStatus(app.getPath('userData'))
  if (!status.present) throw Object.assign(new Error('还没下载离线语音模型'), { code: 'no_model' })
  voiceLocalModel = { present: true, sizeBytes: status.sizeBytes, dir: status.dir }
  const child = spawn(
    process.execPath,
    [asrHostScript(), '--model', status.model, '--tokens', status.tokens, '--idle-ms', String(ASR_HOST_IDLE_MS)],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  asrHostProcess = child
  asrHostBuffer = ''
  let bootResolve = null
  let bootReject = null
  let bootTimer = null
  const bootPromise = new Promise((resolve, reject) => {
    bootResolve = resolve
    bootReject = reject
    bootTimer = setTimeout(() => reject(new Error('本地识别进程启动超时')), ASR_LOCAL_TIMEOUT_MS)
  })
  asrHostBoot = {
    promise: bootPromise,
    resolve: (value) => { if (bootTimer) clearTimeout(bootTimer); bootResolve?.(value) },
    reject: (error) => { if (bootTimer) clearTimeout(bootTimer); bootReject?.(error) },
  }
  bootPromise.catch((error) => {
    writeDesktopLog('warn', ['[asr] host boot failed', String(error?.message || error).slice(0, 160)])
  })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    asrHostBuffer += chunk
    let index = asrHostBuffer.indexOf('\n')
    while (index >= 0) {
      const line = asrHostBuffer.slice(0, index).trim()
      asrHostBuffer = asrHostBuffer.slice(index + 1)
      index = asrHostBuffer.indexOf('\n')
      if (line) consumeAsrLine(line)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim()
    if (text) writeDesktopLog('warn', ['[asr] host stderr', text.slice(0, 200)])
  })
  child.on('error', (error) => {
    writeDesktopLog('warn', ['[asr] host spawn failed', String(error?.message || error)])
    stopAsrHost('spawn-error')
  })
  child.on('exit', () => {
    stopAsrHost('exit')
  })
  await asrHostBoot.promise
  writeDesktopLog('info', ['[asr] host ready', `model ${status.model}`])
  return child
}

async function transcribeVoiceLocal(pcmBase64) {
  const child = await ensureAsrHost()
  const id = String(++asrHostSeq)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      asrHostPending.delete(id)
      reject(new Error('本地识别超时'))
    }, ASR_LOCAL_TIMEOUT_MS)
    asrHostPending.set(id, { resolve, reject, timer })
    try {
      child.stdin.write(`${JSON.stringify({ id, pcm: pcmBase64 })}\n`)
    } catch (error) {
      clearTimeout(timer)
      asrHostPending.delete(id)
      reject(new Error(`本地识别进程不可写：${String(error?.message || error)}`))
    }
  })
}

function voiceModelStatus() {
  return {
    label: ASR_MODEL_LABEL,
    present: voiceLocalModel.present,
    sizeMb: Math.round((voiceLocalModel.sizeBytes / 1024 / 1024) * 10) / 10,
    expectedMb: Math.round((ASR_MODEL_BYTES / 1024 / 1024) * 10) / 10,
    dir: voiceLocalModel.dir,
    downloading: asrDownloadState,
  }
}

async function downloadVoiceModel() {
  if (asrDownloadState && asrDownloadState.phase !== 'error') return { ok: false, error: '正在下载中' }
  asrDownloadState = { phase: 'download', received: 0, total: ASR_MODEL_BYTES }
  const notify = (payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    try { mainWindow.webContents.send('eab:voice-model-progress', payload) } catch { /* 窗口在关 */ }
  }
  try {
    const result = await ensureAsrModel(app.getPath('userData'), {
      onProgress: (progress) => {
        asrDownloadState = { phase: progress.phase, received: progress.received, total: progress.total }
        notify(asrDownloadState)
      },
    })
    await refreshVoiceLocalModel()
    asrDownloadState = null
    notify({ phase: 'done' })
    writeDesktopLog('info', ['[asr] model installed', `size ${result.sizeBytes}`])
    return { ok: true, status: voiceModelStatus() }
  } catch (error) {
    asrDownloadState = null
    const message = String(error?.message || error)
    notify({ phase: 'error', error: message })
    writeDesktopLog('warn', ['[asr] model install failed', message.slice(0, 200)])
    return { ok: false, error: message }
  }
}

async function removeVoiceModel() {
  stopAsrHost('model-removed')
  await removeAsrModel(app.getPath('userData'))
  await refreshVoiceLocalModel()
  return { ok: true, status: voiceModelStatus() }
}

/**
 * 把识别结果送进输入框。
 *
 * D376：EAB 自己在最前面时直接把文字推给工作台（IPC 追加草稿），不再走
 * 「剪贴板 SetText → ctrl+v」——那条路会动系统剪贴板，焦点一偏就把字打进别的窗口。
 * 只有 EAB 不在前台时才退回按键通道，那才是真正的跨应用语音输入。
 */
async function injectVoiceText(text) {
  const value = String(text || '').replace(/\s+$/, '')
  if (!value) throw new Error('没有要写入的文字')
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  if (win && win.isVisible() && win.isFocused()) {
    win.webContents.send('eab:voice-text', { text: value, at: Date.now() })
    return { ok: true, via: 'composer' }
  }
  const result = await runComputerHelper({ action: 'type', text: value }, 15_000)
  if (!result || result.ok !== true) {
    throw new Error(String(result?.error || '写入当前输入框失败'))
  }
  return { ...result, via: 'keyboard' }
}

async function handleVoiceAudio(payload = {}) {
  const pcm = String(payload.pcm || '')
  const dataUrl = String(payload.dataUrl || '')
  const durationMs = Number(payload.durationMs || 0)
  if (!pcm && !dataUrl.startsWith('data:audio/')) {
    voiceSettle('error', '录音无效', '没有拿到音频数据', { hideAfter: 2200 })
    return { ok: false, error: '录音无效' }
  }
  const requestStartedAt = Date.now()
  try {
    let text = ''
    let engine = 'server'
    if (pcm) {
      // D18：装了离线模型就走本地，音不出机器
      try {
        text = await transcribeVoiceLocal(pcm)
        engine = 'local'
      } catch (error) {
        const localError = String(error?.message || error)
        writeDesktopLog('warn', ['[voice] local asr failed', localError.slice(0, 160)])
        throw Object.assign(new Error(`离线识别没成功：${localError}`), { code: 'local' })
      }
    } else {
      text = await transcribeVoiceAudio(dataUrl)
    }
    const transcribeMs = Date.now() - requestStartedAt
    if (!text) {
      voiceLastResult = { ok: false, message: '没听清，再说一次' }
      voiceSettle('error', '没听清', '再说一次，或离麦克风近一点', { hideAfter: 2200 })
      writeDesktopLog('info', ['[voice] empty transcript', `audio ${durationMs}ms`, `asr ${transcribeMs}ms`, engine])
      return { ok: false, error: '没听清' }
    }
    const injectStartedAt = Date.now()
    await injectVoiceText(text)
    const injectMs = Date.now() - injectStartedAt
    // D363：整句到达，收掉这一句的早动作记录；已开过的应用不再重复开
    const earlySettled = voiceEarlyGate?.settle(text) || null
    voiceEarlyGate = null
    voiceLastResult = { ok: true, chars: text.length, at: new Date().toISOString() }
    voiceSettle('done', '已写入', `写进当前输入框 ${text.length} 字`, { hideAfter: 1200 })
    // 日志只记字数和耗时，转写文本本身不入日志。
    writeDesktopLog('info', [
      '[voice] done',
      engine,
      `audio ${durationMs}ms`,
      `asr ${transcribeMs}ms`,
      `inject ${injectMs}ms`,
      `chars ${text.length}`,
      `early ${earlySettled?.actedCount || 0}`,
    ])
    return { ok: true, chars: text.length }
  } catch (error) {
    const message = String(error?.message || error)
    voiceLastResult = { ok: false, message }
    voiceSettle('error', '没能写进去', message.slice(0, 80), { hideAfter: 3000 })
    writeDesktopLog('warn', ['[voice] failed', message.slice(0, 200)])
    return { ok: false, error: message }
  }
}

function applyVoiceHotkey(enabled) {
  if (voiceHotkeyRegistered) {
    try {
      globalShortcut.unregister(VOICE_HOTKEY)
    } catch {
      // 已经失效时忽略
    }
    voiceHotkeyRegistered = false
  }
  if (!enabled || isQuitting) {
    if (!enabled) cancelVoiceInput()
    return false
  }
  try {
    voiceHotkeyRegistered = globalShortcut.register(VOICE_HOTKEY, () => {
      const result = toggleVoiceInput()
      if (result && result.ok === false && result.error) {
        writeDesktopLog('info', ['[voice] toggle ignored', result.error])
      }
    })
  } catch (error) {
    voiceHotkeyRegistered = false
    writeDesktopLog('warn', ['[voice] hotkey register failed', String(error?.message || error)])
  }
  if (!voiceHotkeyRegistered) {
    writeDesktopLog('warn', ['[voice] hotkey unavailable', VOICE_HOTKEY_LABEL])
  }
  return voiceHotkeyRegistered
}

/**
 * D376：语音状态要回推工作台。
 * 输入框那颗麦克风原来接的是浏览器 SpeechRecognition——Electron 里根本没有这个 API，
 * 点了只会弹「没有可用的语音识别」。现在它和快捷键、唤醒走同一条主进程链路，
 * 所以主进程每次换相都要把状态告诉工作台，按钮的亮/灭由它决定。
 */
function broadcastVoicePhase() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try {
    mainWindow.webContents.send('eab:voice-phase', { phase: voicePhase, at: Date.now() })
  } catch {
    /* 工作台在关的时候发不出去不算错 */
  }
}

function voiceInputStatus() {
  const win = voiceWindow && !voiceWindow.isDestroyed() ? voiceWindow : null
  return {
    enabled: voiceInputEnabled(),
    hotkey: VOICE_HOTKEY_LABEL,
    registered: voiceHotkeyRegistered,
    phase: voicePhase,
    lastResult: voiceLastResult,
    // D379：语音对话开着时这条链路（含半句早动作）整体让位
    conversationActive: voiceConversationActive(),
    // D18：本地模型在不在，决定这次说话走不走网络
    local: voiceModelStatus(),
    // 悬浮窗「可见但不聚焦」是这条链路成立的前提，自检时要能直接看到。
    hud: win ? { visible: win.isVisible(), focused: win.isFocused(), bounds: win.getBounds() } : null,
  }
}

ipcMain.handle('eab:voice-status', (event) => {
  assertMainWindowSender(event)
  return voiceInputStatus()
})

// D379：语音对话相位回推给主进程。对话是渲染层自己开麦（不经悬浮窗），
// 主进程原来完全不知道它在跑，半句早动作/投机仍可能被语音输入那条链路触发。
ipcMain.handle('eab:voice-conversation-state', (event, payload = {}) => {
  assertMainWindowSender(event)
  const active = payload?.active === true
  const phase = String(payload?.phase || '')
  if (voiceConversationState.active !== active || voiceConversationState.phase !== phase) {
    writeDesktopLog('info', ['[voice] conversation', active ? 'on' : 'off', phase])
  }
  voiceConversationState = { active, phase, at: Date.now() }
  return { ok: true, active, phase }
})

// 工作台重载/换页后渲染层那份引擎没了，别让主进程一直以为「对话还在跑」而挡住语音输入。
app.on('browser-window-created', (_event, window) => {
  if (!window || window.isDestroyed()) return
  window.webContents.on('did-start-loading', () => {
    if (!mainWindow || mainWindow.isDestroyed() || window !== mainWindow) return
    if (voiceConversationState.active) writeDesktopLog('info', ['[voice] conversation reset', 'reload'])
    voiceConversationState = { active: false, phase: '', at: Date.now() }
  })
})

ipcMain.handle('eab:voice-toggle', (event) => {
  assertMainWindowSender(event)
  return toggleVoiceInput()
})

// D278：语音唤醒的采集窗口只允许隐藏窗口自己调用这几条通道
ipcMain.handle('eab:wake-config', (event) => {
  if (!isWakeSender(event)) throw new Error('unexpected wake sender')
  return { names: wakeNames(), sampleRate: 16000 }
})

ipcMain.handle('eab:wake-transcribe', async (event, payload = {}) => {
  if (!isWakeSender(event)) throw new Error('unexpected wake sender')
  const pcm = String(payload.pcm || '')
  if (!pcm) throw new Error('没有音频数据')
  const text = await transcribeVoiceLocal(pcm)
  return { text }
})

ipcMain.handle('eab:wake-status', async (event) => {
  assertMainWindowSender(event)
  await refreshVoiceLocalModel()
  return { ...wakeStatus(), modelPresent: voiceLocalModel.present }
})

// D378：语音对话要独占麦克风，进对话先收唤醒监听，退出再按偏好接回来。
ipcMain.handle('eab:wake-pause', (event) => {
  assertMainWindowSender(event)
  if (wakeStarted) stopWakeListener('voice-conversation')
  return { ok: true, ...wakeStatus() }
})

ipcMain.handle('eab:wake-resume', (event) => {
  assertMainWindowSender(event)
  scheduleWakeResume()
  return { ok: true, ...wakeStatus() }
})

function handleWakeHit(text) {
  const spoken = String(text || '')
  writeDesktopLog('info', ['[wake] hit', spoken.slice(0, 40)])
  stopWakeListener('hit')
  if (wakeHitAction() === 'input') {
    void startVoiceInput()
    return 'input'
  }
  // D378：唤醒直接进语音对话；说了名字之后那句一起当指令发出去，只喊名字就先听着。
  if (openVoiceConversationFromWake(wakeCommandFrom(spoken))) return 'conversation'
  // 工作台还没起来（或刚在关）时退回老的语音输入，不把这次唤醒丢掉。
  void startVoiceInput()
  return 'fallback-input'
}

ipcMain.on('eab:wake-hit', (event, payload = {}) => {
  if (!isWakeSender(event)) return
  handleWakeHit(payload?.text)
})

ipcMain.on('eab:wake-failed', (event, payload = {}) => {
  if (!isWakeSender(event)) return
  const message = String(payload.message || '语音唤醒失败')
  // 采集断了（没麦克风/被拒）只能停；一次识别失败不该把唤醒关掉，留着重试，连续失败才收手
  const fatal = payload.stage === 'capture'
  wakeLastError = message
  writeDesktopLog('warn', ['[wake] failed', fatal ? 'capture' : 'transcribe', message.slice(0, 160)])
  if (fatal) {
    stopWakeListener('failed')
  } else {
    wakeTranscribeFailures += 1
    if (wakeTranscribeFailures >= 3) stopWakeListener('failed')
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('eab:wake-error', { message })
    } catch {
      // 主窗口在关
    }
  }
})

// D18：离线语音模型的查询 / 下载 / 删除（打包版可用，不是 dev-only）
ipcMain.handle('eab:voice-model-status', async (event) => {
  assertMainWindowSender(event)
  await refreshVoiceLocalModel()
  return voiceModelStatus()
})

ipcMain.handle('eab:voice-model-download', async (event) => {
  assertMainWindowSender(event)
  return downloadVoiceModel()
})

ipcMain.handle('eab:voice-model-remove', async (event) => {
  assertMainWindowSender(event)
  return removeVoiceModel()
})

// 导入本地模型包：给下不动 GitHub 的机器用，校验仍只认官方 SHA256
ipcMain.handle('eab:voice-model-import', async (event, options = {}) => {
  assertMainWindowSender(event)
  let file = String(options?.path || '').trim()
  if (!file) {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择离线语音模型包',
      properties: ['openFile'],
      filters: [
        { name: '模型包', extensions: ['bz2', 'tar.bz2'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    })
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true }
    file = picked.filePaths[0]
  }
  if (asrDownloadState && asrDownloadState.phase !== 'error') return { ok: false, error: '正在下载中' }
  const notify = (payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    try { mainWindow.webContents.send('eab:voice-model-progress', payload) } catch { /* 窗口在关 */ }
  }
  asrDownloadState = { phase: 'verify', received: 0, total: ASR_MODEL_BYTES }
  try {
    const result = await importAsrModel(app.getPath('userData'), file, {
      onProgress: (progress) => {
        asrDownloadState = { phase: progress.phase, received: progress.received, total: progress.total }
        notify(asrDownloadState)
      },
    })
    await refreshVoiceLocalModel()
    asrDownloadState = null
    notify({ phase: 'done' })
    writeDesktopLog('info', ['[asr] model imported', `size ${result.sizeBytes}`, `from ${path.basename(file)}`])
    return { ok: true, status: voiceModelStatus() }
  } catch (error) {
    asrDownloadState = null
    const message = String(error?.message || error)
    notify({ phase: 'error', error: message })
    writeDesktopLog('warn', ['[asr] model import failed', message.slice(0, 200)])
    return { ok: false, error: message }
  }
})

// D14：本地能力包。安装前必须验签，没有「忽略签名」这条路。
function capabilityErrorPayload(error) {
  if (error instanceof CapabilityError) {
    return { ok: false, error: { code: error.code, message: error.message, details: error.details || null } }
  }
  return { ok: false, error: { code: 'EAB_UNKNOWN', message: String(error?.message || error) } }
}

ipcMain.handle('eab:local-tools', () => {
  // 随包自带的本机工具清单：设置页要显示「装完自带什么」，服务端注册也上报这份。
  return { ok: true, data: { tools: listLocalTools({ refresh: true }) } }
})

ipcMain.handle('eab:capability-list', async (event) => {
  assertMainWindowSender(event)
  const userDataDir = app.getPath('userData')
  await cleanupCapabilityLeftovers(userDataDir).catch(() => {})
  return {
    ok: true,
    data: {
      items: await listCapabilities(userDataDir),
      trustKeys: await trustKeysOf(userDataDir),
      root: capabilitiesRoot(userDataDir),
      runtime: capabilityRuntimeInfo(),
    },
  }
})

/**
 * 个人开发包：签名本身没问题，只是本机还没信任这个发布者。
 * 先让用户看指纹确认一次；确认后把公钥写进本机信任根，再按正常流程安装。
 * 官方/企业已信任的包不会走到这里。
 */
async function installCapabilityWithPublisherConsent(userDataDir, archive, overwrite) {
  try {
    return { installed: await installCapability(userDataDir, archive, { overwrite }), trustedPublisher: null }
  } catch (error) {
    if (!(error instanceof CapabilityError) || error.code !== 'EAB_UNTRUSTED_PUBLISHER') throw error
    const publisher = error.details?.publisher
    const pkg = error.details?.package || {}
    if (!publisher?.id || !publisher?.publicKey) throw error
    const confirm = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['信任并安装', '取消'],
      defaultId: 1,
      cancelId: 1,
      message: `信任「${publisher.label || publisher.id}」并安装？`,
      detail: [
        `这个包（${pkg.name || pkg.id || '能力包'} ${pkg.version || ''}）由未信任的个人开发者签名。`.trim(),
        `发布者：${publisher.label || publisher.id}（${publisher.id}）`,
        `公钥指纹：${publisher.fingerprint || ''}`,
        '',
        '信任后，这台机器会接受这个开发者以后签的所有能力包。只在你认识这个来源时继续。',
      ].join('\n'),
      noLink: true,
    })
    if (confirm.response !== 0) throw new CapabilityError('已取消信任这个开发者', { code: 'EAB_CANCELED' })
    const existing = (await trustKeysOf(userDataDir)).find((key) => key?.id === publisher.id)
    if (existing && existing.publicKey !== publisher.publicKey) {
      throw new CapabilityError('这个发布者 id 已信任另一把公钥，不能直接覆盖；先移除旧信任再装', {
        code: 'EAB_TRUST_CONFLICT',
      })
    }
    await addTrustKey(userDataDir, publisher)
    return { installed: await installCapability(userDataDir, archive, { overwrite }), trustedPublisher: publisher.id }
  }
}

ipcMain.handle('eab:capability-install', async (event, payload) => {
  assertMainWindowSender(event)
  const userDataDir = app.getPath('userData')
  let archive = String(payload?.path || '')
  if (!archive) {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '选择能力包',
      buttonLabel: '安装',
      properties: ['openFile'],
      filters: [{ name: '能力包', extensions: ['gz', 'tgz', 'tar'] }],
    })
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, error: { code: 'EAB_CANCELED', message: '没有选择文件' } }
    archive = picked.filePaths[0]
  }
  try {
    const result = await installCapabilityWithPublisherConsent(userDataDir, archive, payload?.overwrite === true)
    void refreshDesktopBridgeCapabilities()
    return { ok: true, data: { ...result.installed, trustedPublisher: result.trustedPublisher } }
  } catch (error) {
    const failure = capabilityErrorPayload(error)
    if (failure.error.code !== 'EAB_CONFLICT') return failure
    // 同版本已装：问一次再覆盖，覆盖本身也是原子切换
    const confirm = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons: ['覆盖安装', '取消'],
      defaultId: 0,
      cancelId: 1,
      message: '这个版本已经装过了',
      detail: `${failure.error.message}\n覆盖会先把旧目录挪进回收区，装完再删。`,
    })
    if (confirm.response !== 0) return { ok: false, error: { code: 'EAB_CANCELED', message: '已取消覆盖' } }
    try {
      const result = await installCapabilityWithPublisherConsent(userDataDir, archive, true)
      void refreshDesktopBridgeCapabilities()
      return { ok: true, data: { ...result.installed, trustedPublisher: result.trustedPublisher } }
    } catch (retryError) {
      return capabilityErrorPayload(retryError)
    }
  }
})

ipcMain.handle('eab:capability-remove', async (event, payload) => {
  assertMainWindowSender(event)
  const userDataDir = app.getPath('userData')
  const id = String(payload?.id || '')
  if (!id) return { ok: false, error: { code: 'EAB_VALIDATION', message: '缺少能力包 id' } }
  // 网页版点「卸载」即刻执行、不弹确认框；桌面端跟着网页版走，确认留给操作后的通知与日志行。
  try {
    const removed = await removeCapability(userDataDir, id)
    void refreshDesktopBridgeCapabilities()
    return { ok: true, data: removed }
  } catch (error) {
    return capabilityErrorPayload(error)
  }
})

ipcMain.handle('eab:capability-trust-list', async (event) => {
  assertMainWindowSender(event)
  return { ok: true, data: { keys: await trustKeysOf(app.getPath('userData')) } }
})

ipcMain.handle('eab:capability-dev-key', async (event) => {
  assertMainWindowSender(event)
  try {
    return { ok: true, data: await ensureDevKey(app.getPath('userData')) }
  } catch (error) {
    return capabilityErrorPayload(error)
  }
})

ipcMain.handle('eab:capability-trust-add', async (event, payload) => {
  assertMainWindowSender(event)
  const userDataDir = app.getPath('userData')
  try {
    if (payload?.key && typeof payload.key === 'object') {
      return { ok: true, data: { keys: await addTrustKey(userDataDir, payload.key) } }
    }
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '导入企业公钥',
      buttonLabel: '导入',
      properties: ['openFile'],
      filters: [{ name: '公钥文件', extensions: ['json'] }],
    })
    if (picked.canceled || !picked.filePaths?.length) return { ok: false, error: { code: 'EAB_CANCELED', message: '没有选择文件' } }
    const raw = JSON.parse(await readFile(picked.filePaths[0], 'utf8'))
    const key = raw?.key && typeof raw.key === 'object' ? raw.key : raw
    return { ok: true, data: { keys: await addTrustKey(userDataDir, key) } }
  } catch (error) {
    return capabilityErrorPayload(error)
  }
})

ipcMain.handle('eab:capability-trust-remove', async (event, payload) => {
  assertMainWindowSender(event)
  const userDataDir = app.getPath('userData')
  const id = String(payload?.id || '')
  if (!id) return { ok: false, error: { code: 'EAB_VALIDATION', message: '缺少公钥 id' } }
  const target = (await trustKeysOf(userDataDir)).find((key) => key.id === id)
  if (!target) return { ok: false, error: { code: 'EAB_NOT_FOUND', message: `没有信任过 ${id}` } }
  if (target.builtin) {
    return { ok: false, error: { code: 'EAB_VALIDATION', message: '官方内置公钥不能移除' } }
  }
  // 同「卸载」：网页版没有确认框，桌面端也不再拦一道。
  try {
    return { ok: true, data: { keys: await removeTrustKey(userDataDir, id) } }
  } catch (error) {
    return capabilityErrorPayload(error)
  }
})

ipcMain.handle('eab:capability-run', async (event, payload) => {
  assertMainWindowSender(event)
  const userDataDir = app.getPath('userData')
  try {
    const run = await runCapability(userDataDir, String(payload?.id || ''), {
      args: Array.isArray(payload?.args) ? payload.args : [],
      timeoutMs: Number(payload?.timeoutMs || 0) || undefined,
      onEvent: (item) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('eab:capability-event', item)
      },
    })
    return { ok: run.ok, data: run }
  } catch (error) {
    return capabilityErrorPayload(error)
  }
})

ipcMain.on('eab:voice-ready', (event, payload) => {
  if (!voiceWindow || voiceWindow.isDestroyed() || event.sender !== voiceWindow.webContents) return
  writeDesktopLog('info', ['[voice] capture ready', String(payload?.mime || '')])
})

// D363 半句早动作：录音途中的半句话。只认语音悬浮窗这一个发信人，
// 半句识别与早动都在主进程做，窗口拿不到任何动作能力。
ipcMain.on('eab:voice-partial', (event, payload) => {
  if (!voiceWindow || voiceWindow.isDestroyed() || event.sender !== voiceWindow.webContents) return
  void handleVoicePartial(payload || {}).catch((error) => {
    writeDesktopLog('warn', ['[voice] partial handler failed', String(error?.message || error).slice(0, 160)])
  })
})

// D373 候选点选：只认语音悬浮窗，只认缓存里的路径。
ipcMain.on('eab:voice-pick', (event, payload) => {
  if (!voiceWindow || voiceWindow.isDestroyed() || event.sender !== voiceWindow.webContents) return
  void openVoiceCandidate(payload?.index).catch((error) => {
    writeDesktopLog('warn', ['[voice] pick failed', String(error?.message || error).slice(0, 160)])
  })
})

ipcMain.on('eab:voice-audio', (event, payload) => {
  if (!voiceWindow || voiceWindow.isDestroyed() || event.sender !== voiceWindow.webContents) return
  // 只留音频体积与时长，音频本体与转写文本都不写日志。
  writeDesktopLog('info', [
    '[voice] audio',
    `bytes ${Number(payload?.bytes || 0)}`,
    `duration ${Number(payload?.durationMs || 0)}ms`,
    String(payload?.mime || ''),
  ])
  void handleVoiceAudio(payload || {})
})

ipcMain.on('eab:voice-failed', (event, payload) => {
  if (!voiceWindow || voiceWindow.isDestroyed() || event.sender !== voiceWindow.webContents) return
  const message = String(payload?.message || '录音失败')
  voiceLastResult = { ok: false, message }
  voiceSettle('error', '录音没成功', message.slice(0, 80), { hideAfter: 2600 })
  writeDesktopLog('warn', ['[voice] capture failed', message.slice(0, 200)])
})

// 仅开发自检：不经过麦克风也能验「转写 + 写入」，打包版不注册（除非显式开 EAB_DEV_IPC）。
if (!app.isPackaged || process.env.EAB_DEV_IPC === '1') {
  // D378：唤醒这条链路没法在无人值守的机器上真喊，留一个只走生产路径的模拟入口。
  ipcMain.handle('eab:dev-wake-hit', async (event, payload = {}) => {
    assertMainWindowSender(event)
    const action = handleWakeHit(String(payload?.text || 'EAB'))
    return { ok: true, action, wake: wakeStatus() }
  })
  ipcMain.handle('eab:dev-voice', async (event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行语音自检')
    }
    const action = String(payload?.action || '')
    if (action === 'toggle') return toggleVoiceInput()
    if (action === 'stop') return stopVoiceInput()
    if (action === 'cancel') return cancelVoiceInput()
    if (action === 'status') return voiceInputStatus()
    if (action === 'inject') return injectVoiceText(payload?.text)
    if (action === 'transcribe') {
      const text = await transcribeVoiceAudio(String(payload?.dataUrl || ''))
      return { ok: true, text }
    }
    if (action === 'local-transcribe') {
      const text = await transcribeVoiceLocal(String(payload?.pcm || ''))
      return { ok: true, text }
    }
    if (action === 'model-status') {
      await refreshVoiceLocalModel()
      return voiceModelStatus()
    }
    if (action === 'model-download') return downloadVoiceModel()
    if (action === 'model-remove') return removeVoiceModel()
    if (action === 'host-stop') {
      stopAsrHost('dev')
      return { ok: true }
    }
    if (action === 'settle') {
      const state = String(payload?.state || 'done')
      voiceSettle(state, String(payload?.title || ''), String(payload?.sub || ''), {
        hideAfter: Number(payload?.hideAfter ?? 1400),
      })
      return { ok: true }
    }
    throw new Error('未知的语音自检动作')
  })
}

// 仅开发自检：不经过 UI 直接跑一次录制/试运行，打包版不注册。
if (!app.isPackaged) {
  // D13 自检：在指定的原生页里跑一段脚本，用来造页面状态（打包版不注册）。
  ipcMain.handle('eab:dev-page-eval', async (event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行页面脚本自检')
    }
    const entry = browserViews.get(String(payload?.pageId || ''))
    if (!entry) throw new Error('页面不存在')
    return entry.view.webContents.executeJavaScript(String(payload?.script || ''), true)
  })
  ipcMain.handle('eab:dev-record', async (event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行录制自检')
    }
    const action = String(payload?.action || '')
    if (action === 'start') return startPageRecording(payload || {})
    if (action === 'drain') {
      const session = recordingSessions.get(String(payload?.pageId || ''))
      if (!session) return { ok: false, error: '没有在录制' }
      await drainPageRecording(session)
      return recordingSnapshot(session)
    }
    if (action === 'stop') {
      const session = recordingSessions.get(String(payload?.pageId || ''))
      if (!session) return { ok: false, error: '没有在录制' }
      await drainPageRecording(session)
      return { ok: true, flow: stopRecordingSession(session, { persist: true }) }
    }
    if (action === 'dry-run') {
      const flow = payload?.flow ? normalizeFlow(payload.flow) : readRecording(String(payload?.id || ''))
      return dryRunFlow(flow, { pageId: payload?.pageId, allowSubmit: payload?.allowSubmit === true })
    }
    throw new Error('未知的录制自检动作')
  })
}


// 仅开发态可用的自检口：返回窗口内容区与每个原生页的实时 bounds/可见性。
// 打包后的正式应用不暴露内部视图结构。
ipcMain.handle('eab:diagnostics', async () => {
  if (app.isPackaged) return { ok: false, reason: 'packaged' }
  // Cookie 数量是 D3 的核心证据：用户分区有登录态，Agent 分区必须是 0。
  const cookies = { user: null, agent: null }
  try {
    cookies.user = (await webSession().cookies.get({})).length
  } catch {
    cookies.user = null
  }
  try {
    cookies.agent = (await agentWebSession().cookies.get({})).length
  } catch {
    cookies.agent = null
  }
  return {
    ok: true,
    profile: { id: activeProfileId(), partition: browserPartition(), agentPartition: agentBrowserPartition() },
    cookies,
    window: mainWindow && !mainWindow.isDestroyed() ? mainWindow.getContentBounds() : null,
    views: [...browserViews.values()].map((entry) => ({
      pageId: entry.pageId,
      kind: entry.kind === AGENT_BROWSER_KIND ? AGENT_BROWSER_KIND : 'user',
      visible: entry.visible,
      bounds: entry.view.getBounds(),
      url: entry.view.webContents.getURL(),
      title: entry.view.webContents.getTitle(),
      favicon: entry.favicon || '',
      loading: entry.view.webContents.isLoading(),
    })),
  }
})

/* 仅开发自检：直接跑一条 Agent 浏览器任务，用来验证隔离行为；打包版不注册。
   打包版要在真机上验同一条链路时，用环境变量 EAB_DEV_IPC=1 显式打开（只调用已授权的生产路径，不额外提权）。 */
if (!app.isPackaged || process.env.EAB_DEV_IPC === '1') {
  ipcMain.handle('eab:dev-agent-browser', (event, args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行 Agent 浏览器自检')
    }
    return executeNativeBrowserJob({ kind: 'browser', args: args && typeof args === 'object' ? args : {} })
  })
  // D363 自检通道：把一段 PCM 当作「录音途中的半句」走一遍 gate 与早动作，
  // 用来验半句链路。simulate 时临时把语音相位当成录音中，结束后立即还原。
  ipcMain.handle('eab:dev-voice-partial', async (event, args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行语音半句自检')
    }
    const pcm = String(args?.pcm || '')
    const text = String(args?.text || '')
    const simulate = args?.simulate === true
    const previousPhase = voicePhase
    if (simulate) {
      voicePhase = 'recording'
      voiceEarlyGate = createEarlyActionGate()
      // D367：模拟也要带上本机已装应用表，否则这一路验不到。
      try {
        const devApps = voiceInstalledAppIndex().list()
        voiceEarlyGate.setApps?.(devApps)
        writeDesktopLog('info', ['[voice] dev apps', `count ${devApps.length}`])
      } catch (error) { writeDesktopLog('error', ['[voice] dev apps failed', String(error?.message || error)]) }
      // D368：自检要等 Store 表一起进来（缓存命中时几乎不耗时，第一次约 0.9 秒）。
      try {
        const devMerged = await voiceInstalledAppIndex().listAsync()
        voiceInstalledApps = devMerged
        voiceEarlyGate.setApps?.(devMerged)
      } catch { /* Store 表拿不到就只认 .lnk */ }
      voiceEarlyLastMs = 0
      voiceEarlyBusy = false
    }
    try {
      if (text) {
        // D367：无麦克风也能验早动作——直接把「半句文字」喂进同一个 gate 与执行入口。
        const decision = voiceEarlyGate.decide(text)
        writeDesktopLog('info', ['[voice] early text', `apps ${voiceInstalledApps.length}`, `reason ${decision.reason}`])
        // 文字自检里每一次调用都算「新的一句」，把投机额度清零，和真录音一致
        if (args?.speculate === true) {
          resetVoiceSpeculateState()
          voiceStartedAt = Date.now()
        }
        if (!decision.fire) {
          // D375 自检：文字模式下也能验「规则表没命中 → 送模型猜一步」
          if (args?.speculate === true) {
            const speculated = await maybeSpeculateVoice(text, decision.reason)
            return {
              ok: true,
              fired: speculated.fired === true,
              speculative: speculated.fired === true,
              reason: speculated.reason || decision.reason,
              action: speculated.action || null,
              confidence: speculated.confidence ?? null,
              modelMs: speculated.modelMs ?? null,
              ms: speculated.ms ?? null,
              text,
            }
          }
          return { ok: true, fired: false, reason: decision.reason, text }
        }
        const outcome = await runVoiceEarlyAction(decision.action)
        // D372：动作在最后一刻被拦（路径不存在 / 脚本类文件 / 敏感工具）时如实报「没动」
        if (!outcome.ok) {
          // D375：规则猜错窗口（没有这个窗口）时让模型补一次，自检里也要能验到这条路
          if (outcome.status === 'window' && args?.speculate === true) {
            const speculated = await maybeSpeculateVoice(text, 'window-miss')
            if (speculated.fired) {
              return {
                ok: true,
                fired: true,
                speculative: true,
                reason: speculated.reason,
                action: speculated.action,
                confidence: speculated.confidence ?? null,
                modelMs: speculated.modelMs ?? null,
                ms: speculated.ms ?? null,
                text,
              }
            }
          }
          return { ok: true, fired: false, reason: outcome.status || 'action-failed', error: String(outcome.error || ''), action: decision.action, text }
        }
        return { ok: true, fired: true, action: decision.action, ms: outcome.ms, count: outcome.count ?? null, phase: outcome.phase ?? null, text }
      }
      return await handleVoicePartial({ pcm })
    } finally {
      if (simulate) {
        voicePhase = previousPhase === 'recording' ? 'idle' : previousPhase
        voiceEarlyGate = null
      }
    }
  })
  // D373 自检：模拟用户点选候选（真机上点浮层里的那一行走的是同一条 openVoiceCandidate）。
  ipcMain.handle('eab:dev-voice-pick', async (event, args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行语音候选自检')
    }
    return openVoiceCandidate(args?.index)
  })
  ipcMain.handle('eab:dev-voice-search-cache', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以读取语音检索缓存')
    }
    return { query: voiceSearchCache.query, count: voiceSearchCache.items.length, items: voiceSearchCache.items, at: voiceSearchCache.at }
  })
  // D373 自检：悬浮窗在哪、有没有显示出来（截图取景要靠这个坐标）
  ipcMain.handle('eab:dev-voice-speculate', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以读取半句投机状态')
    }
    return {
      enabled: voiceSpeculateEnabled(),
      ...voiceSpeculateState,
      early: { ...voiceEarlyStats },
    }
  })
  ipcMain.handle('eab:dev-voice-hud', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以读取语音悬浮窗几何')
    }
    const win = voiceWindow
    if (!win || win.isDestroyed()) return { ok: false }
    return { ok: true, bounds: win.getBounds(), visible: win.isVisible(), phase: voicePhase }
  })
  // D11 自检通道：按和线上完全一样的入口（executeComputerBridgeJob）跑一条电脑接管任务，
  // 用来验证 UIA 动作能从 IPC 一路走到 helper；打包版不注册。
  ipcMain.handle('eab:dev-computer-job', (event, args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行电脑接管自检')
    }
    return executeComputerBridgeJob({ kind: 'computer', args: args && typeof args === 'object' ? args : {} })
  })
  // D352 自检：把一条 Agent 活动灌进虚拟桌面预览窗，用来验证活动位与接管按钮。打包版不注册。
  // D364 自检：直接置/清「用户接管」，用来验收接管期间驱动类动作被拦的客观返回。
  ipcMain.handle('eab:dev-vd-takeover', (event, args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行接管自检')
    }
    const take = args?.takeover === true
    const sessionId = String(args?.sessionId || 's_dev')
    virtualDesktopTakeover = take ? { sessionId, at: Date.now() } : { sessionId: '', at: 0 }
    virtualDesktopAgentActivity = { ...virtualDesktopAgentActivity, sessionId, paused: take }
    return { ok: true, takeover: take, sessionId }
  })
  ipcMain.handle('eab:dev-vd-activity', (event, args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以灌虚拟桌面自检活动')
    }
    const payload = args && typeof args === 'object' ? args : {}
    noteVirtualDesktopAgentActivity(String(payload.action || 'click'), payload, String(payload.sessionId || 's_dev'))
    return { ok: true, preview: Boolean(virtualPreviewWindow && !virtualPreviewWindow.isDestroyed()) }
  })
  // D353 自检：直接喂一次「Agent 正在动手」，用来验顶部控制条的出现、暂停、继续、停止。打包版不注册。
  ipcMain.handle('eab:dev-computer-bar', (event, args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以喂顶部控制条自检活动')
    }
    const payload = args && typeof args === 'object' ? args : {}
    noteComputerBarActivity(String(payload.sessionId || 's_dev_bar'), String(payload.action || 'click'), payload, { isolated: payload.isolated === true })
    return { ok: true, state: computerBarState() }
  })
  // D7 自检：跳过保存对话框直接落盘，用来验证诊断包确实带上了体检结论。
  ipcMain.handle('eab:dev-doctor-export', async (event, filePath) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      throw new Error('只有工作台页面可以执行诊断导出自检')
    }
    return exportDesktopDiagnostics({ filePath: String(filePath || '') })
  })
}

/* -------------------------------------------------------------------------- */
/* D7 桌面 Doctor：一键体检                                                     */
/* -------------------------------------------------------------------------- */

/** 最近一次体检结论；导出诊断包时原样带上，省得用户再跑一遍。 */
let lastDoctorReport = null

/** 启动探测：只用真实 shell 二进制跑一次 exit，验证"能起来"，不建 PTY、不占终端面板。 */
function probeTerminalStart() {
  const spec = terminalShellSpec(TERMINAL_SHELL_DEFAULT)
  if (!spec.ok) return Promise.resolve({ ok: false, error: spec.error })
  const args = spec.id === 'cmd'
    ? ['/D', '/C', 'exit']
    : spec.id === 'bash'
      ? ['-c', 'exit 0']
      : ['-NoLogo', '-NoProfile', '-Command', 'exit 0']
  return new Promise((resolve) => {
    const started = Date.now()
    let settled = false
    const done = (payload) => {
      if (settled) return
      settled = true
      resolve(payload)
    }
    let child
    try {
      child = spawn(spec.file, args, { windowsHide: true })
    } catch (error) {
      done({ ok: false, error: String(error?.message || error) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 已经退出时 kill 会抛，忽略。
      }
      done({ ok: false, error: '启动超时（6 秒）', ms: Date.now() - started })
    }, 6000)
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ ok: false, error: String(error?.message || error), ms: Date.now() - started })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      done(code === 0 ? { ok: true, ms: Date.now() - started } : { ok: false, error: `退出码 ${code}`, ms: Date.now() - started })
    })
  })
}

/** 内存采样读数：全进程工作集 + 主进程 RSS。 */
function doctorMetrics() {
  try {
    const metrics = app.getAppMetrics()
    let workingSetKb = 0
    for (const item of metrics) workingSetKb += Number(item?.memory?.workingSetSize || 0)
    return {
      totalWorkingSetMb: Math.round(workingSetKb / 1024),
      mainRssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      processes: metrics.length,
    }
  } catch {
    return null
  }
}

function doctorContext() {
  return {
    chatUrl,
    appVersion: app.getVersion(),
    packaged: app.isPackaged,
    healthStatus: serviceHealth,
    desktopInfo,
    leaseState: () => desktopLease.state(),
    browserSnapshot: async () => {
      const cookies = { user: null, agent: null }
      try {
        cookies.user = (await webSession().cookies.get({})).length
      } catch {
        cookies.user = null
      }
      try {
        cookies.agent = (await agentWebSession().cookies.get({})).length
      } catch {
        cookies.agent = null
      }
      return {
        cookies,
        partition: browserPartition(),
        agentPartition: agentBrowserPartition(),
        views: [...browserViews.values()].map((entry) => ({
          pageId: entry.pageId,
          kind: entry.kind === AGENT_BROWSER_KIND ? 'agent' : 'user',
          visible: entry.visible,
          loading: entry.view.webContents.isLoading(),
        })),
      }
    },
    terminalShells: () => terminalShellOptions(),
    defaultShellId: TERMINAL_SHELL_DEFAULT,
    terminalProbe: probeTerminalStart,
    metrics: doctorMetrics,
  }
}

// 体检必须在打包版可用：它是用户自己能跑的自救入口，不能和开发自检一样被 isPackaged 挡掉。
ipcMain.handle('eab:doctor-run', async (event, options) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('只有 EAB 工作台可以发起体检')
  }
  const report = await runDoctor(doctorContext(), {
    sampleMs: Number(options?.sampleMs) || undefined,
    checks: Array.isArray(options?.checks) ? options.checks.map(String) : undefined,
  })
  lastDoctorReport = report
  console.log('[eab-desktop] doctor', {
    overall: report.overall,
    counts: report.counts,
    durationMs: report.durationMs,
    sampleMs: report.memory?.windowMs,
  })
  // 结构化事件直接进主日志：用户导出诊断包时，结论和时间点能对上。
  for (const item of report.events) console.warn('[eab-desktop] doctor-event', item)
  return report
})

function desktopLogTail(maxLines = 400) {
  const files = [DESKTOP_LOG_FILE, path.join(DESKTOP_LOG_DIR, 'main.1.log')]
  const lines = []
  for (const file of files.reverse()) {
    try {
      if (!existsSync(file)) continue
      const content = readFileSync(file, 'utf8')
      lines.push(...content.split(/\r?\n/).filter(Boolean))
    } catch {
      // 单个日志文件读取失败时继续导出其余诊断信息。
    }
  }
  return lines.slice(-maxLines)
}

function desktopCrashDumps() {
  try {
    return readdirSync(DESKTOP_CRASH_DIR)
      .filter((name) => /\.(dmp|log)$/i.test(name))
      .map((name) => {
        const file = path.join(DESKTOP_CRASH_DIR, name)
        const info = statSync(file)
        return { name, size: info.size, modifiedAt: info.mtime.toISOString() }
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
  } catch {
    return []
  }
}

function serverOriginForDiagnostics() {
  try {
    return new URL(chatUrl).origin
  } catch {
    return ''
  }
}

async function openDesktopLogDirectory() {
  try {
    mkdirSync(DESKTOP_LOG_DIR, { recursive: true })
    const error = await shell.openPath(DESKTOP_LOG_DIR)
    return error ? { ok: false, path: DESKTOP_LOG_DIR, error } : { ok: true, path: DESKTOP_LOG_DIR }
  } catch (error) {
    return { ok: false, path: DESKTOP_LOG_DIR, error: String(error?.message || error) }
  }
}

async function exportDesktopDiagnostics(options = {}) {
  try {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
    let filePath = String(options.filePath || '')
    if (!filePath) {
      const dialogOptions = {
        title: '导出 EAB 诊断包',
        defaultPath: path.join(app.getPath('downloads'), `EAB-diagnostics-${stamp}.json`),
        filters: [{ name: 'JSON 诊断包', extensions: ['json'] }],
      }
      const result = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showSaveDialog(mainWindow, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions)
      if (result.canceled || !result.filePath) return { ok: false, canceled: true }
      filePath = result.filePath
    }
    const config = readLocalConfig()
    const sanitizedConfig = { ...config }
    delete sanitizedConfig.browserTabs
    delete sanitizedConfig.localProjectRoots
    const snapshot = {
      generatedAt: new Date().toISOString(),
      app: {
        name: app.getName(),
        version: app.getVersion(),
        packaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        locale: app.getLocale(),
      },
      server: {
        origin: serverOriginForDiagnostics(),
        health: serviceHealth,
      },
      runtime: {
        activeTaskCount,
        trayUnreadCount,
        powerSaveBlocker: Boolean(powerSaveBlockerId),
        computerAwake: Boolean(computerAwakeBlockerId),
        windowVisible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
      },
      preferences: desktopPreferenceConfig(),
      config: sanitizedConfig,
      paths: {
        userData: app.getPath('userData'),
        logs: DESKTOP_LOG_DIR,
        crashDumps: DESKTOP_CRASH_DIR,
      },
      crashDumps: desktopCrashDumps(),
      logs: desktopLogTail(),
      // D7：最近一次体检结论（结构化 + 人读文本），没跑过就是 null。
      doctor: lastDoctorReport,
      doctorText: lastDoctorReport ? formatDoctorReport(lastDoctorReport) : '',
    }
    writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    console.log('[eab-desktop] diagnostics exported', { file: filePath })
    return { ok: true, path: filePath }
  } catch (error) {
    console.warn('[eab-desktop] export diagnostics failed', error)
    return { ok: false, error: String(error?.message || error) }
  }
}

ipcMain.handle('eab:diagnostics-open-logs', () => openDesktopLogDirectory())
// 正文图表导出：只接受 PNG/JPEG data URL，限 24MB，另存为路径由用户确认。
ipcMain.handle('eab:file-save-data-url', async (_event, payload = {}) => {
  try {
    const dataUrl = String(payload?.dataUrl || '')
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
    if (!match) return { ok: false, error: '只支持 PNG/JPEG 图片数据' }
    const buffer = Buffer.from(match[2], 'base64')
    if (!buffer.length || buffer.length > 24 * 1024 * 1024) return { ok: false, error: '图片数据为空或超过 24MB' }
    const rawName = String(payload?.defaultName || '').replace(/[\\/:*?"<>|]+/g, '-').trim().slice(0, 80)
    const defaultName = rawName || `EAB-chart-${new Date().toISOString().slice(0, 10)}.png`
    const defaultPath = path.join(app.getPath('downloads'), defaultName)
    const dialogOptions = {
      title: '导出图表',
      defaultPath,
      filters: [{ name: match[1] === 'jpeg' ? 'JPEG 图片' : 'PNG 图片', extensions: [match[1] === 'jpeg' ? 'jpg' : 'png'] }],
    }
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showSaveDialog(mainWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    writeFileSync(result.filePath, buffer)
    return { ok: true, path: result.filePath }
  } catch (error) {
    console.warn('[eab-desktop] save data url failed', error)
    return { ok: false, error: String(error?.message || error) }
  }
})
// 插件工具运行记录导出：文本走系统另存为，按 UTF-8 写入 JSON。
ipcMain.handle('eab:file-save-text', async (event, payload = {}) => {
  assertMainWindowSender(event)
  try {
    const text = String(payload?.text || '')
    const size = Buffer.byteLength(text, 'utf8')
    if (!text.trim()) return { ok: false, error: '导出内容为空' }
    if (size > 8 * 1024 * 1024) return { ok: false, error: '导出内容超过 8MB' }
    const rawName = String(payload?.defaultName || '').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120)
    const defaultName = rawName
      ? (/\.json$/i.test(rawName) ? rawName : `${rawName}.json`)
      : `EAB-plugin-tool-runs-${new Date().toISOString().slice(0, 10)}.json`
    const defaultPath = path.join(app.getPath('downloads'), defaultName)
    const dialogOptions = {
      title: '导出运行记录',
      defaultPath,
      filters: [{ name: 'JSON 文件', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    }
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showSaveDialog(mainWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    writeFileSync(result.filePath, text, 'utf8')
    return { ok: true, path: result.filePath, size }
  } catch (error) {
    console.warn('[eab-desktop] save text file failed', error)
    return { ok: false, error: String(error?.message || error) }
  }
})
// 运行记录导入：系统选择 JSON 文件，读取文本交回渲染层校验。
ipcMain.handle('eab:file-open-text', async (event) => {
  assertMainWindowSender(event)
  try {
    const dialogOptions = {
      title: '导入运行记录',
      properties: ['openFile'],
      filters: [{ name: 'JSON 文件', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    }
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths?.length) return { ok: false, canceled: true }
    const filePath = result.filePaths[0]
    const size = statSync(filePath).size
    if (size > 8 * 1024 * 1024) return { ok: false, error: '运行记录文件超过 8MB' }
    const text = readFileSync(filePath, 'utf8')
    if (!text.trim()) return { ok: false, error: '运行记录文件为空' }
    return { ok: true, path: filePath, name: path.basename(filePath), text, size }
  } catch (error) {
    console.warn('[eab-desktop] open text file failed', error)
    return { ok: false, error: String(error?.message || error) }
  }
})
// 运行记录本机留档：只服务桌面工作台，文件放在 userData 下，和配置、日志分开。
const PLUGIN_RUN_HISTORY_LIMIT = 2 * 1024 * 1024
const PLUGIN_RUN_HISTORY_TOOL_LIMIT = 200
const PLUGIN_RUN_HISTORY_FILE = 'plugin-tool-run-history.json'

function pluginRunHistoryPath() {
  return path.join(app.getPath('userData'), PLUGIN_RUN_HISTORY_FILE)
}

ipcMain.handle('eab:plugin-run-history-load', (event) => {
  assertMainWindowSender(event)
  const file = pluginRunHistoryPath()
  try {
    if (!existsSync(file)) return { ok: true, entries: [], path: file }
    const size = statSync(file).size
    if (size > PLUGIN_RUN_HISTORY_LIMIT) return { ok: false, error: '运行记录文件超过 2MB' }
    const text = readFileSync(file, 'utf8')
    if (!text.trim()) return { ok: true, entries: [], path: file }
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      return { ok: false, error: '运行记录文件格式不正确' }
    }
    return { ok: true, entries: parsed.entries, path: file, size }
  } catch (error) {
    console.warn('[eab-desktop] load plugin run history failed', error)
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('eab:plugin-run-history-save', (event, payload = {}) => {
  assertMainWindowSender(event)
  try {
    if (!Array.isArray(payload?.entries)) return { ok: false, error: '运行记录格式不正确' }
    const entries = []
    for (const entry of payload.entries) {
      const toolId = String(entry?.toolId || '').trim()
      if (!toolId || toolId.length > 300 || !Array.isArray(entry?.records)) continue
      const records = entry.records.slice(0, 5)
      if (!records.length) continue
      const latestAt = records.reduce((latest, record) => {
        const at = typeof record?.at === 'number' ? record.at : Date.parse(String(record?.at || ''))
        return Number.isFinite(at) ? Math.max(latest, at) : latest
      }, 0)
      entries.push({ toolId, records, latestAt })
    }
    entries.sort((a, b) => b.latestAt - a.latestAt)
    const kept = entries.slice(0, PLUGIN_RUN_HISTORY_TOOL_LIMIT).map(({ toolId, records }) => ({ toolId, records }))
    const document = { version: 1, updatedAt: new Date().toISOString(), entries: kept }
    const text = JSON.stringify(document)
    if (Buffer.byteLength(text, 'utf8') > PLUGIN_RUN_HISTORY_LIMIT) {
      return { ok: false, error: '运行记录超过 2MB' }
    }
    const file = pluginRunHistoryPath()
    mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, file)
    return { ok: true, path: file, size: Buffer.byteLength(text, 'utf8'), count: kept.length }
  } catch (error) {
    console.warn('[eab-desktop] save plugin run history failed', error)
    return { ok: false, error: String(error?.message || error) }
  }
})
ipcMain.handle('eab:diagnostics-export', () => exportDesktopDiagnostics())
// D1：恢复页里的「重新加载工作台」；只重载页面，不动标签页和终端。
ipcMain.handle('eab:renderer-recover', () => reloadWorkspaceFromRecovery())
// D1：恢复页里的「退出 EAB」。托盘常驻下 window-close 只是隐藏，这里必须真退出。
ipcMain.handle('eab:quit', () => {
  isQuitting = true
  setTimeout(() => app.quit(), 60)
  return { ok: true }
})

// D9：启动器窗口提交 / 关闭；以及给自检与"设置页试一下"用的手动唤起
ipcMain.on('eab:launcher-submit', (_event, payload) => submitLauncher(payload))
ipcMain.on('eab:launcher-close', () => hideLauncher())
// 小窗置顶：豆包标题栏的图钉；关掉之后窗口会被别的应用盖住，适合查资料时临时放在一边
ipcMain.handle('eab:launcher-pin', () => {
  if (!launcherWindow || launcherWindow.isDestroyed()) return { ok: false, pinned: false }
  const next = !launcherWindow.isAlwaysOnTop()
  launcherWindow.setAlwaysOnTop(next, next ? 'floating' : 'normal')
  return { ok: true, pinned: next }
})
ipcMain.on('eab:launcher-resize', (_event, height) => {
  if (!launcherWindow || launcherWindow.isDestroyed()) return
  const next = Math.max(LAUNCHER_SIZE.height, Math.min(360, Math.round(Number(height) || 0)))
  const bounds = launcherWindow.getBounds()
  if (next === bounds.height) return
  launcherWindow.setBounds({ ...bounds, height: next })
})
ipcMain.handle('eab:launcher-show', async () => {
  await showLauncher()
  return { ok: true, shortcut: launcherShortcut?.label || '' }
})
// 小窗 → 主窗口：同一个会话接着开；newTab 时再让主窗口新开一个网页标签页
ipcMain.handle('eab:launcher-open-main', (_event, payload) => {
  const sessionId = String(payload?.sessionId || '')
  const newTab = Boolean(payload?.newTab)
  showMainWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'main-window-unavailable' }
  hideLauncher()
  const send = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('eab:open-session', { sessionId, newTab })
  }
  if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', send)
  else send()
  return { ok: true }
})
ipcMain.handle('eab:launcher-state', () => ({
  ok: true,
  shortcut: launcherShortcut?.label || '',
  candidates: LAUNCHER_SHORTCUTS.map((item) => item.label),
  visible: Boolean(launcherWindow && !launcherWindow.isDestroyed() && launcherWindow.isVisible()),
}))
// D10：页面与设置页读取当前租约状态（不含签名，只给展示用）
ipcMain.handle('eab:lease-state', () => {
  const state = desktopLease.state()
  return {
    ok: true,
    mode: state.mode,
    leaseId: state.leaseId,
    scopes: state.scopes,
    expiresAt: state.expiresAt,
    sessionId: state.sessionId,
    error: state.lastError,
  }
})
// D10：按会话取/续租约；页面切会话时调一次，terminal 与电脑接管首动作也会自动触发。
ipcMain.handle('eab:lease-issue', async (_event, payload = {}) => {
  if (payload?.sessionId) leaseSessionId = String(payload.sessionId)
  const requested = Array.isArray(payload?.requested) ? payload.requested.map(String) : undefined
  const ensured = await desktopLease.ensure({
    sessionId: leaseSessionId,
    requested,
    ttlMs: Number(payload?.ttlMs) || undefined,
    force: payload?.force === true,
  })
  const state = desktopLease.state()
  return {
    ok: ensured.ok,
    mode: state.mode,
    leaseId: state.leaseId,
    scopes: state.scopes,
    expiresAt: state.expiresAt,
    error: ensured.ok ? '' : ensured.error || state.lastError,
  }
})

app.whenReady().then(async () => {
  if (!instanceLock) return
  // D8：安装器请求退出时不要建窗口、不要连服务，直接走收尾退出。
  if (INSTALLER_QUIT_REQUEST) {
    requestInstallerQuit()
    return
  }
  // 老配置迁移必须在建窗口前完成：分区名与窗口态都按当前 Profile 计算。
  const migratedProfiles = migrateProfilesIfNeeded()
  console.log(`[eab-desktop] profiles ready migrated=${migratedProfiles} active=${activeProfileId()}`)
  // 内网域名 + 自签证书的部署：主进程请求必须跟着窗口走 Chromium 网络栈，否则一次 ENOTFOUND
  // 就能把桥心跳、能力租约、更新检查全拖垮（详细原因见函数注释）。
  installIpv4DnsFallback()
  installServerFetchBridge()
  // 上次退出时如果接管还停在「始终允许」，这次一起启动就把屏幕保持唤醒接回来。
  syncComputerAwake(computerControlConfig().mode === 'always')
  // D359：上一代进程被强杀时会留下孤儿动作宿主（没走 before-quit），启动时按命令行认人清一次。
  // 放到后台做：它要起一个 PowerShell 查询，不能拖慢首屏。
  void Promise.resolve()
    .then(() => reapStaleComputerHosts({ resolveShell: terminalPowerShellSpec }))
    .then(() => computerMemoryStore.prune())
    .then((result) => {
      if (result && result.killed > 0) console.log(`[eab-desktop] 清掉孤儿动作宿主 ${result.killed} 个`)
    })
    // D364：动作宿主冷起要 0.8–1 秒、首个动作还要连 UIA 一起初始化，实测开机后第一条动作 5 秒。
    // 接管开着就（并且只在这种时候）后台先焐热一个宿主，第一次点/开应用就落到热路径上。
    .then(() => {
      if (computerControlConfig().mode === 'off') return null
      return runComputerHelper({ action: 'status' }, 20_000)
        .then(() => writeDesktopLog('info', ['[computer-host] prewarmed']))
        .catch((error) => writeDesktopLog('info', ['[computer-host] prewarm skipped', String(error?.message || error).slice(0, 80)]))
    })
    .catch(() => { /* 清理失败不影响启动 */ })
  // 内置工具先进 PATH：终端宿主与各类子进程都继承 process.env，之后一律可直接调 ffmpeg。
  const bundledDirs = installBundledToolsPath()
  if (bundledDirs.length > 0) console.log(`[eab-desktop] bundled tools on PATH: ${bundledDirs.join(';')}`)
  // R2：周期回收长时间空闲的虚拟桌面宿主，避免隐藏桌面与子进程常驻占用。
  virtualDesktopSweepTimer = setInterval(() => {
    try {
      const closed = virtualDesktops.sweepExpired(VD_IDLE_LIMIT_MS)
      if (closed.length > 0) console.log(`[eab-desktop] 回收空闲虚拟桌面：${closed.join(', ')}`)
    } catch (error) {
      console.warn('[eab-desktop] 空闲虚拟桌面扫描失败', error)
    }
  }, VD_SWEEP_INTERVAL_MS)
  registerLocalPreviewProtocol()
  installDesktopUiProtocol()
  // 挂「用 EAB 打开」右键项，注册项始终指向当前这份 exe。
  void registerOpenWith()
  // 冷启动带 --open-file：等桥和服务就绪再把文件窗口叫出来。
  const initialShellFile = openFileArg(process.argv)
  if (initialShellFile && !TERMINAL_PROBE) {
    setTimeout(() => {
      void openFileFromShell(initialShellFile).catch((error) => {
        console.warn('[eab-desktop] open-with failed', error)
      })
    }, 1500)
  }
  startLocalMediaServer().catch((error) => console.log(`[eab-desktop] local media server failed: ${error?.message || error}`))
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
    // EAB_TERMINAL_PROBE_SHELL=cmd|bash 时按指定 shell 自检，默认仍是 PowerShell。
    const probeShellId = String(process.env.EAB_TERMINAL_PROBE_SHELL || '').trim().toLowerCase() || 'powershell'
    let created
    try {
      created = await mainWindow.webContents.executeJavaScript(`
        Promise.resolve(window.eabDesktop.terminalCreate({ cwd: ${JSON.stringify(path.resolve(here, '../..'))}, shellId: ${JSON.stringify(probeShellId)} }))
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
    // cmd / bash / PowerShell 的换目录与取当前目录写法不一样，自检按 shell 分别下发。
    const probeCwdCommand = probeShellId === 'bash' ? 'cd /d\r' : probeShellId === 'cmd' ? 'cd /d D:\\\r' : 'cd D:\\\r'
    const probePwdCommand = probeShellId === 'bash' ? 'pwd\r' : probeShellId === 'cmd' ? 'cd\r' : '$PWD.Path\r'
    await new Promise((resolve) => setTimeout(resolve, 900))
    await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalInput(${JSON.stringify(created.id)}, ${JSON.stringify('echo 中文终端测试\r\n')})`,
    )
    await new Promise((resolve) => setTimeout(resolve, 700))
    await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalInput(${JSON.stringify(created.id)}, ${JSON.stringify(probeCwdCommand)})`,
    )
    await new Promise((resolve) => setTimeout(resolve, 500))
    await mainWindow.webContents.executeJavaScript(
      `window.eabDesktop.terminalInput(${JSON.stringify(created.id)}, ${JSON.stringify(probePwdCommand)})`,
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
    const expectDrive = probeShellId === 'bash' ? /(?:\/d\b|D:)/ : /D:/
    const expectPrompt = probeShellId === 'powershell' ? /PS [^\r\n]*>/ : /EAB:[^\r\n]*>/
    const result = {
      ok: Boolean(
        created.ok &&
          text.includes('中文终端测试') &&
          expectDrive.test(text) &&
          expectPrompt.test(text) &&
          (afterExit.exit || []).length > 0 &&
          copied.ok,
      ),
      stage: 'done',
      requestedShellId: probeShellId || 'powershell(default)',
      resolvedShellId: String(created.shellId || ''),
      resolvedShell: String(created.shell || ''),
      setup,
      created,
      text,
      hasChinese: text.includes('中文终端测试'),
      hasDriveSwitch: expectDrive.test(text),
      hasShellPrompt: expectPrompt.test(text),
      exit: afterExit.exit,
      copy: copied,
    }
    clearTimeout(watchdog)
    writeProbe(result)
    console.log(JSON.stringify(result))
    setTimeout(() => app.quit(), 200)
    return
  }
  if (RENDERER_PROBE) {
    // D1 自检：真窗口打开工作台 → 人为把渲染进程打崩 → 确认页面自己回来、
    // 且终端会话没被销毁。结果写 .eab-dev/renderer-probe-result.json。
    const probeFile = path.join(here, '../../.eab-dev/renderer-probe-result.json')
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
    }, 40_000)
    watchdog.unref?.()
    try {
      writeProbe({ stage: 'creating-window' })
      await createWindow()
      writeProbe({ stage: 'window-ready', url: mainWindow?.webContents.getURL() || '' })
      let terminalId = ''
      try {
        const created = await createTerminalSession({ conversationId: 'probe_renderer_recovery' })
        terminalId = String(created?.id || '')
      } catch (error) {
        writeProbe({ stage: 'terminal-failed', error: String(error?.message || error) })
      }
      const before = { terminals: terminalSessions.size, views: browserViews.size }
      let recoveredAt = 0
      const startedAt = Date.now()
      // 追加一档：把重试次数直接耗光，验证“三次失败进恢复页”这条分支和恢复页本身。
      const forceSafeMode = process.env.EAB_RENDER_PROBE_SAFE === '1'
      if (forceSafeMode) renderRecoveryAttempts = RENDER_RECOVERY_DELAYS.length
      mainWindow.webContents.on('did-finish-load', () => {
        if (recoveredAt) return
        const url = mainWindow.webContents.getURL()
        if (/^https?:/i.test(url) || (forceSafeMode && /^file:/i.test(url))) recoveredAt = Date.now()
      })
      writeProbe({ stage: 'crashing', before, terminalId, forceSafeMode })
      mainWindow.webContents.forcefullyCrashRenderer()
      while (!recoveredAt && Date.now() - startedAt < 20_000) {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      let pageHint = ''
      if (forceSafeMode && renderSafeMode) {
        try {
          pageHint = await mainWindow.webContents.executeJavaScript(
            'document.querySelector("h1")?.textContent || ""',
          )
        } catch {
          pageHint = ''
        }
      }
      const after = {
        recoveredMs: recoveredAt ? recoveredAt - startedAt : 0,
        url: mainWindow?.webContents.getURL() || '',
        terminals: terminalSessions.size,
        terminalKept: Boolean(terminalId) && terminalSessions.has(terminalId),
        views: browserViews.size,
        attemptsLeft: renderRecoveryAttempts,
        safeMode: renderSafeMode,
        safeModeReason: renderSafeModeReason,
        safeModeHeading: pageHint,
      }
      clearTimeout(watchdog)
      const ok = forceSafeMode
        ? after.safeMode && /^file:/i.test(after.url) && after.safeModeHeading.includes('工作台')
        : Boolean(after.recoveredMs) && after.terminalKept && !after.safeMode
      const result = { ok, stage: 'done', before, after }
      writeProbe(result)
      console.log(JSON.stringify(result))
      setTimeout(() => app.quit(), 200)
    } catch (error) {
      clearTimeout(watchdog)
      writeProbe({ ok: false, stage: 'error', error: String(error?.stack || error) })
      app.quit()
    }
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
  if (LEASE_PROBE) {
    // D10 自检：真实登录态要租约 → 收窄 → 越权被拒 → 过期被拒。结果写 .eab-dev/lease-probe-result.json
    const probeDir = path.join(here, '../../.eab-dev')
    const probeFile = path.join(probeDir, 'lease-probe-result.json')
    const writeLeaseProbe = (value) => {
      try {
        mkdirSync(probeDir, { recursive: true })
        writeFileSync(probeFile, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
      } catch {
        /* 探针写盘失败不影响结论输出 */
      }
    }
    try {
      // 探针不开窗口，得先把服务器地址与登录态准备好，否则 bridgeRequest 没有 base。
      if (!chatUrl) chatUrl = readConfiguredChatUrl()
      if (chatUrl) await applyDesktopSessionCookie()
      const checks = {}
      const full = await desktopLease.ensure({ force: true })
      checks.full = {
        ok: full.ok,
        mode: full.mode,
        scopes: desktopLease.state().scopes,
        leaseId: desktopLease.state().leaseId,
        error: full.ok ? '' : full.error,
      }
      // 收窄到只有 fs，再要 shell：本地守卫必须拒
      const narrowed = await desktopLease.narrowTo(['fs'])
      checks.narrowed = {
        ok: narrowed.ok,
        scopes: desktopLease.state().scopes,
      }
      const denyLocal = await desktopLease.assert('eab:terminal-create')
      checks.localDeny = {
        ok: denyLocal.ok,
        reason: denyLocal.reason,
        scope: denyLocal.scope,
        leaseId: denyLocal.leaseId,
      }
      const allowLocal = await desktopLease.assert('eab:open-path')
      checks.localAllow = { ok: allowLocal.ok, scope: allowLocal.scope, leaseId: allowLocal.leaseId }
      // 服务端复核：同一张窄租约要 shell，必须 reason=scope
      const narrowLease = desktopLease.current()
      const serverScope = await bridgeRequest('api/desktop/lease/check', {
        method: 'POST',
        body: { lease: narrowLease, scope: 'shell' },
        timeoutMs: 8000,
      })
      checks.serverScope = { valid: serverScope?.valid, reason: serverScope?.reason, missing: serverScope?.missing }
      // 过期：发一张 5 秒租约，等它过点再让服务端复核
      await desktopLease.ensure({ force: true, ttlMs: 5000 })
      const shortLease = desktopLease.current()
      await new Promise((resolve) => setTimeout(resolve, 5600))
      const expired = await bridgeRequest('api/desktop/lease/check', {
        method: 'POST',
        body: { lease: shortLease, scope: 'fs' },
        timeoutMs: 8000,
      })
      checks.serverExpired = { valid: expired?.valid, reason: expired?.reason }
      const ok =
        checks.full.ok &&
        checks.full.scopes.length === 7 &&
        checks.localDeny.ok === false &&
        checks.localDeny.reason === 'scope' &&
        checks.localAllow.ok === true &&
        checks.serverScope.valid === false &&
        checks.serverScope.reason === 'scope' &&
        checks.serverExpired.valid === false &&
        checks.serverExpired.reason === 'expired'
      const result = { ok, stage: 'done', checks }
      writeLeaseProbe(result)
      console.log(JSON.stringify(result))
    } catch (error) {
      const result = { ok: false, stage: 'error', error: String(error?.stack || error) }
      writeLeaseProbe(result)
      console.log(JSON.stringify(result))
    }
    setTimeout(() => app.quit(), 200)
    return
  }
  if (LAUNCHER_PROBE) {
    // D9 自检：热键唤起链路走真实窗口，验证"多久能开始打字"和"上下文是否真的进了输入框"。
    const probeDir = path.join(here, '../../.eab-dev')
    const probeFile = path.join(probeDir, 'launcher-probe-result.json')
    const writeLauncherProbe = (value) => {
      try {
        mkdirSync(probeDir, { recursive: true })
        writeFileSync(probeFile, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
      } catch {
        /* 写盘失败不影响结论输出 */
      }
    }
    try {
      const checks = {}
      checks.shortcut = registerLauncherShortcut() || launcherShortcut?.label || ''
      checks.helperWarmStart = Date.now()
      ensureLauncherHelper()
      await new Promise((resolve) => setTimeout(resolve, 800))
      // 剪贴板里有字也不应该变成引用条：唤起时输入区必须是干净的
      clipboard.writeText('PROBE_CLIPBOARD_选中文字')
      await createWindow()
      await new Promise((resolve) => {
        if (mainWindow?.webContents?.isLoading?.() === false) return resolve()
        mainWindow?.webContents.once('did-finish-load', resolve)
        setTimeout(resolve, 15000)
      })
      const startedAt = Date.now()
      await showLauncher()
      const shownMs = Date.now() - startedAt
      const launcherReady = Boolean(launcherWindow && !launcherWindow.isDestroyed() && launcherWindow.isVisible())
      // 小窗里装的是真实聊天页：等它启动完，再看上下文有没有落到自己的输入框里
      await new Promise((resolve) => setTimeout(resolve, 2200))
      let pageState = {}
      try {
        pageState = await launcherWindow.webContents.executeJavaScript(`(() => {
          const input = document.querySelector('#input')
          const box = (sel) => {
            const el = document.querySelector(sel)
            if (!el) return null
            const r = el.getBoundingClientRect()
            return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
          }
          return {
            embed: document.documentElement.classList.contains('eab-embed-launcher'),
            hasInput: Boolean(input),
            value: String(input?.value || ''),
            chips: document.querySelectorAll('.lch-chip').length,
            quote: String(document.querySelector('.lch-quote .lch-chip-label')?.textContent || ''),
            title: String(document.querySelector('#lch-title')?.textContent || ''),
            bridge: Boolean(window.__eabLauncherBridge),
            barHeight: Math.round(document.querySelector('.lch-bar')?.getBoundingClientRect().height || 0),
            htmlClass: document.documentElement.className,
            bodyClass: document.body.className,
            boot: (() => {
              const boot = document.querySelector('#eab-boot')
              return boot ? { hidden: boot.hidden, display: getComputedStyle(boot).display } : null
            })(),
            stage: box('.chat-stage'),
            thread: box('#thread'),
            composer: box('.composer'),
            loginGate: box('.login-gate'),
            stageChildren: [...(document.querySelector('.chat-stage')?.children || [])].map((el) => {
              const r = el.getBoundingClientRect()
              const cs = getComputedStyle(el)
              return { cls: el.className, hidden: el.hidden, display: cs.display, h: Math.round(r.height), w: Math.round(r.width) }
            }),
            visibleText: String(document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 120),
            mainChildren: [...(document.querySelector('.chat-main')?.children || [])].map((el) => {
              const r = el.getBoundingClientRect()
              const cs = getComputedStyle(el)
              return { cls: el.className, hidden: el.hidden, display: cs.display, h: Math.round(r.height), w: Math.round(r.width) }
            }),
            viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio },
            bodyBox: box('body'),
            stageStyle: (() => {
              const el = document.querySelector('.chat-stage')
              if (!el) return null
              const cs = getComputedStyle(el)
              return { display: cs.display, position: cs.position, width: cs.width, height: cs.height, opacity: cs.opacity, parent: el.parentElement?.className || '' }
            })(),
          }
        })()`)
      } catch (error) {
        pageState = { error: String(error?.message || error) }
      }
      const inputValue = String(pageState?.value || '')
      checks.launcherReady = launcherReady
      checks.shownMs = shownMs
      checks.embedMode = pageState.embed === true
      checks.hasComposer = pageState.hasInput === true
      checks.bridgeReady = pageState.bridge === true
      checks.chips = pageState.chips
      checks.titlebarHeight = pageState.barHeight
      checks.inputHasRecentChip = Number(pageState.chips) > 0
      // 唤起后的输入框必须是空的，选中文字只以引用条的形式挂在输入区上方
      checks.inputQuote = String(pageState.quote || '')
      checks.inputValueEmpty = inputValue.length === 0
      checks.clipboardIgnored = !checks.inputQuote.includes('PROBE_CLIPBOARD')
      checks.inputHasContext = Boolean(checks.inputQuote)
      checks.inputPreview = String(inputValue).slice(0, 160)
      checks.layout = pageState
      // 小窗里必须真的排出「消息区 + 输入区」，只有标题栏不算通过
      checks.threadHeight = Math.round(pageState?.thread?.h || 0)
      checks.composerHeight = Math.round(pageState?.composer?.h || 0)
      const ok =
        Boolean(checks.shortcut) &&
        checks.launcherReady &&
        checks.embedMode &&
        checks.hasComposer &&
        checks.titlebarHeight === 40 &&
        checks.threadHeight > 100 &&
        checks.composerHeight > 60 &&
        checks.clipboardIgnored === true
      const result = { ok, stage: 'done', checks }
      writeLauncherProbe(result)
      console.log(JSON.stringify(result))
    } catch (error) {
      const result = { ok: false, stage: 'error', error: String(error?.stack || error) }
      writeLauncherProbe(result)
      console.log(JSON.stringify(result))
    }
    setTimeout(() => app.quit(), 300)
    return
  }
  if (Number(process.env.EAB_LAUNCHER_HOLD_MS || 0) > 0) {
    // 只为肉眼/截图验收：把启动器留在屏幕上若干毫秒
    if (!chatUrl) chatUrl = readConfiguredChatUrl()
    registerLauncherShortcut()
    ensureLauncherHelper()
    await new Promise((resolve) => setTimeout(resolve, 600))
    await showLauncher()
    if (process.env.EAB_LAUNCHER_DRAG_TEST) {
      // 模拟按住标题栏拖动，验证 app-region: drag 真的能把窗口带走
      setTimeout(() => {
        const win = launcherWindow
        if (!win || win.isDestroyed()) return
        const before = win.getBounds()
        const startX = Math.round(LAUNCHER_SIZE.width / 2)
        const startY = 20
        win.webContents.sendInputEvent({ type: 'mouseDown', x: startX, y: startY, button: 'left', clickCount: 1 })
        for (let step = 1; step <= 8; step += 1) {
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: startX + step * 10,
            y: startY + step * 5,
            button: 'left',
            modifiers: ['leftButtonDown'],
          })
        }
        win.webContents.sendInputEvent({ type: 'mouseUp', x: startX + 80, y: startY + 40, button: 'left', clickCount: 1 })
        setTimeout(() => {
          if (!launcherWindow || launcherWindow.isDestroyed()) return
          const after = launcherWindow.getBounds()
          writeDesktopLog('info', ['[launcher] drag test', JSON.stringify({ before, after })])
        }, 800)
      }, 4000)
    }
    if (process.env.EAB_LAUNCHER_EVAL && !launcherEvalState.started) {
      setTimeout(() => {
        const win = launcherWindow
        if (!win || win.isDestroyed()) return
        void win.webContents
          .executeJavaScript(process.env.EAB_LAUNCHER_EVAL)
          .then((r) => writeDesktopLog('info', ['[launcher] eval', JSON.stringify(r ?? null)]))
          .catch((error) => writeDesktopLog('warn', ['[launcher] eval failed', String(error?.message || error)]))
      }, 5000)
    }
    if (process.env.EAB_LAUNCHER_SEND) {
      setTimeout(() => {
        const win = launcherWindow
        if (!win || win.isDestroyed()) return
        const text = process.env.EAB_LAUNCHER_SEND
        void win.webContents
          .executeJavaScript(
            `(() => {
              const input = document.querySelector('#input')
              const send = document.querySelector('#send')
              if (!input || !send) return 'no-input'
              input.value = ${JSON.stringify(text)}
              input.dispatchEvent(new Event('input', { bubbles: true }))
              send.click()
              return 'sent'
            })()`,
          )
          .then((r) => writeDesktopLog('info', ['[launcher] probe send', String(r)]))
          .catch((error) => writeDesktopLog('warn', ['[launcher] probe send failed', String(error?.message || error)]))
      }, 5000)
    }
    if (process.env.EAB_LAUNCHER_SHOT) {
      setTimeout(() => {
        const win = launcherWindow
        if (!win || win.isDestroyed()) return
        void win.webContents.capturePage().then((image) => {
          try {
            writeFileSync(process.env.EAB_LAUNCHER_SHOT, image.toPNG())
            writeDesktopLog('info', ['[launcher] page shot', process.env.EAB_LAUNCHER_SHOT])
          } catch (error) {
            writeDesktopLog('warn', ['[launcher] page shot failed', String(error?.message || error)])
          }
        })
      }, Number(process.env.EAB_LAUNCHER_SHOT_DELAY || 6000))
    }
    setTimeout(() => app.quit(), Number(process.env.EAB_LAUNCHER_HOLD_MS))
    return
  }
  if (process.env.EAB_VIRTUAL_PREVIEW_PROBE === '1') {
    // P2 自检：真实走一遍 runComputerAction -> 宿主 -> PrintWindow -> 预览窗口截图。
    // 安装版在 Program Files 下没有写权限；自检产物允许用环境变量落到工作区。
    const probeDir = String(process.env.EAB_VIRTUAL_PREVIEW_DIR || '').trim()
      ? path.resolve(String(process.env.EAB_VIRTUAL_PREVIEW_DIR).trim())
      : path.join(here, '../../.eab-dev')
    const resultFile = path.join(probeDir, 'virtual-preview-probe-result.json')
    const shotFile = process.env.EAB_VIRTUAL_PREVIEW_SHOT || path.join(probeDir, 'virtual-preview-shot.png')
    if (!chatUrl) chatUrl = readConfiguredChatUrl()
    const result = { ok: false, stage: 'start' }
    try {
      const created = await runComputerAction('virtualCreate', {
        desktop: 'isolated',
        desktopName: 'EAB-Agent-VD',
        target: 'C:\\Windows\\System32\\notepad.exe',
      }, 'probe_virtual_preview', 45_000)
      result.created = {
        ok: created?.ok,
        pid: created?.pid,
        windowCount: created?.windowCount,
        jobAssigned: created?.jobAssigned,
      }
      const secondTarget = String(process.env.EAB_VIRTUAL_PREVIEW_SECOND || '').trim()
      if (secondTarget) {
        const second = await runComputerAction('virtualCreate', {
          desktop: 'isolated',
          desktopName: 'EAB-Agent-VD',
          target: secondTarget,
        }, 'probe_virtual_preview_second', 45_000)
        result.second = {
          ok: second?.ok,
          pid: second?.pid,
          windowCount: second?.windowCount,
        }
      }
      const frame = await virtualDesktops.frame('EAB-Agent-VD', { maxDimension: 1400 })
      result.frame = {
        ok: frame?.ok,
        windowId: frame?.windowId,
        title: frame?.title,
        width: frame?.width,
        height: frame?.height,
        bytes: frame?.data ? String(frame.data).length : 0,
      }
      openVirtualDesktopPreview('EAB-Agent-VD')
      virtualPreviewWindow.show()
      await new Promise((resolve) => setTimeout(resolve, 2600))
      try {
        result.page = await virtualPreviewWindow.webContents.executeJavaScript(`(() => ({
          readyState: document.readyState,
          api: typeof window.eabVirtualDesktop,
          status: String(document.querySelector('#status')?.textContent || ''),
          meta: String(document.querySelector('#meta')?.textContent || ''),
          frameDisplay: getComputedStyle(document.querySelector('#frame')).display,
          naturalWidth: document.querySelector('#frame')?.naturalWidth || 0,
          emptyHidden: document.querySelector('#empty')?.hidden,
          footerHeight: Math.round(document.querySelector('footer')?.getBoundingClientRect().height || 0),
        }))()`)
      } catch (error) {
        result.page = { error: String(error?.message || error) }
      }
      if (process.env.EAB_VIRTUAL_PREVIEW_SWITCH === '1') {
        try {
          result.windowList = await virtualPreviewWindow.webContents.executeJavaScript(`(() => {
            document.querySelector('#windows').click()
            const rows = Array.from(document.querySelectorAll('.vd-window-row'))
            return {
              panelHidden: document.querySelector('#windowsPanel').hidden,
              count: rows.length,
              labels: rows.map((row) => ({
                title: String(row.querySelector('.name')?.textContent || ''),
                active: row.classList.contains('is-active'),
              })),
              status: String(document.querySelector('#status')?.textContent || ''),
            }
          })()`)
          const windowShot = path.join(probeDir, 'virtual-preview-windows.png')
          const windowImage = await virtualPreviewWindow.webContents.capturePage()
          mkdirSync(probeDir, { recursive: true })
          writeFileSync(windowShot, windowImage.toPNG())
          result.windowListShot = windowShot
        } catch (error) {
          result.windowList = { error: String(error?.message || error) }
        }
        try {
          result.windowSwitch = await virtualPreviewWindow.webContents.executeJavaScript(`(async () => {
            const rows = Array.from(document.querySelectorAll('.vd-window-row'))
            const target = rows.find((row) => !row.classList.contains('is-active'))
            if (!target) return { ok: false, error: '没有可切换的非活动窗口' }
            const wanted = String(target.querySelector('.name')?.textContent || '')
            target.click()
            await new Promise((resolve) => setTimeout(resolve, 1800))
            const closed = document.querySelector('#windowsPanel').hidden
            if (closed) document.querySelector('#windows').click()
            await new Promise((resolve) => setTimeout(resolve, 120))
            const after = Array.from(document.querySelectorAll('.vd-window-row'))
            return {
              ok: closed,
              wanted,
              panelHidden: document.querySelector('#windowsPanel').hidden,
              status: String(document.querySelector('#status')?.textContent || ''),
              active: after.filter((row) => row.classList.contains('is-active')).map((row) => String(row.querySelector('.name')?.textContent || '')),
            }
          })()`)
          const switchShot = path.join(probeDir, 'virtual-preview-windows-switched.png')
          const switchImage = await virtualPreviewWindow.webContents.capturePage()
          writeFileSync(switchShot, switchImage.toPNG())
          result.windowSwitchShot = switchShot
        } catch (error) {
          result.windowSwitch = { error: String(error?.message || error) }
        }
      }
      if (process.env.EAB_VIRTUAL_PREVIEW_STATS === '1') {
        try {
          result.perf = await virtualPreviewWindow.webContents.executeJavaScript(`(async () => {
            document.querySelector('#perfBtn').click()
            await new Promise((resolve) => setTimeout(resolve, 1200))
            const pathOf = (id) => String(document.querySelector(id)?.getAttribute('d') || '')
            return {
              panelHidden: document.querySelector('#perfPanel').hidden,
              cpu: String(document.querySelector('#cpuNow')?.textContent || ''),
              memory: String(document.querySelector('#memNow')?.textContent || ''),
              fps: String(document.querySelector('#fpsNow')?.textContent || ''),
              foot: String(document.querySelector('#perfFoot')?.textContent || ''),
              cpuPath: pathOf('#cpuLine').length,
              memPath: pathOf('#memLine').length,
              fpsPath: pathOf('#fpsLine').length,
              chartHeight: Math.round(document.querySelector('#cpuLine')?.ownerSVGElement?.getBoundingClientRect().height || 0),
              chartWidth: Math.round(document.querySelector('#cpuLine')?.ownerSVGElement?.getBoundingClientRect().width || 0),
            }
          })()`)
          const perfShot = path.join(probeDir, 'virtual-preview-perf.png')
          const perfImage = await virtualPreviewWindow.webContents.capturePage()
          writeFileSync(perfShot, perfImage.toPNG())
          result.perfShot = perfShot
        } catch (error) {
          result.perf = { error: String(error?.message || error) }
        }
      }
      if (process.env.EAB_VIRTUAL_PREVIEW_RECENT === '1') {
        try {
          const recentFile = String(process.env.EAB_VIRTUAL_PREVIEW_RECENT_FILE || '').trim()
            || path.join(probeDir, 'virtual-matrix-fixtures', 'recent-note.txt')
          mkdirSync(path.dirname(recentFile), { recursive: true })
          if (!existsSync(recentFile)) writeFileSync(recentFile, 'EAB 最近文档验收\n', 'utf8')
          result.recent = await virtualPreviewWindow.webContents.executeJavaScript(`(() => {
            const file = ${JSON.stringify(recentFile)}
            if (typeof rememberRecentDoc !== 'function') return { ok: false, error: 'rememberRecentDoc 未定义' }
            rememberRecentDoc({ name: 'recent-note.txt', path: file })
            const stored = localStorage.getItem('eab.virtual-desktop.recent:' + desktopName)
            document.querySelector('#recent').click()
            const rows = Array.from(document.querySelectorAll('#recentItems .vd-window-row'))
            return {
              panelHidden: document.querySelector('#recentPanel').hidden,
              count: rows.length,
              names: rows.map((row) => String(row.querySelector('.name')?.textContent || '')),
              dirs: rows.map((row) => String(row.querySelector('.proc')?.textContent || '')),
              stored: Boolean(stored),
            }
          })()`)
          const recentPanelShot = path.join(probeDir, 'virtual-preview-recent-panel.png')
          const recentPanelImage = await virtualPreviewWindow.webContents.capturePage()
          writeFileSync(recentPanelShot, recentPanelImage.toPNG())
          result.recentPanelShot = recentPanelShot
          result.recentOpen = await virtualPreviewWindow.webContents.executeJavaScript(`(async () => {
            const rows = Array.from(document.querySelectorAll('#recentItems .vd-window-row'))
            rows[0]?.click()
            await new Promise((resolve) => setTimeout(resolve, 1800))
            return {
              clicked: Boolean(rows[0]),
              panelAfter: document.querySelector('#recentPanel').hidden,
              status: String(document.querySelector('#status')?.textContent || ''),
              windows: windowList.length,
              titles: windowList.map((item) => String(item.title || '')),
            }
          })()`)
          const recentShot = path.join(probeDir, 'virtual-preview-recent.png')
          const recentImage = await virtualPreviewWindow.webContents.capturePage()
          writeFileSync(recentShot, recentImage.toPNG())
          result.recentShot = recentShot
        } catch (error) {
          result.recent = { error: String(error?.message || error) }
        }
      }
      const image = await virtualPreviewWindow.webContents.capturePage()
      mkdirSync(probeDir, { recursive: true })
      writeFileSync(shotFile, image.toPNG())
      result.shot = shotFile
      const shareProbe = process.env.EAB_VIRTUAL_PREVIEW_SHARE === '1'
      if (shareProbe) {
        // 真机验收专用：先把共享开起来并落二维码，再保持预览窗和宿主不退出。
        const share = await startVirtualShare('EAB-Agent-VD')
        const qrDataUrl = String(share?.qrDataUrl || '')
        const qrFile = path.join(probeDir, 'virtual-preview-qr.png')
        if (qrDataUrl.startsWith('data:image/png;base64,')) {
          writeFileSync(qrFile, Buffer.from(qrDataUrl.slice('data:image/png;base64,'.length), 'base64'))
        }
        await virtualPreviewWindow.webContents.executeJavaScript(`setShareUi(true, ${JSON.stringify({
          viewUrl: String(share?.viewUrl || ''),
          qrDataUrl,
          controlActive: false,
        })})`)
        result.share = {
          active: Boolean(share?.active),
          viewUrl: String(share?.viewUrl || ''),
          expiresAt: String(share?.expiresAt || ''),
          qrFile,
        }
        result.stop = { skipped: true }
      } else {
        // 再点一次真实「停止并关闭」，确认预览页 IPC -> 宿主 close -> Job 收口是通的。
        await virtualPreviewWindow.webContents.executeJavaScript("document.querySelector('#stop').click(); 'clicked'")
        await new Promise((resolve) => setTimeout(resolve, 250))
        result.stop = { hostAlive: virtualDesktops.has('EAB-Agent-VD') }
      }
      const switchOk = process.env.EAB_VIRTUAL_PREVIEW_SWITCH !== '1' || Boolean(
        result.windowList
        && !result.windowList.error
        && Number(result.windowList.count) >= 2
        && result.windowSwitch
        && !result.windowSwitch.error
        && result.windowSwitch.ok
        && Array.isArray(result.windowSwitch.active)
        && result.windowSwitch.active.includes(result.windowSwitch.wanted)
      )
      const statsOk = process.env.EAB_VIRTUAL_PREVIEW_STATS !== '1' || Boolean(
        result.perf
        && !result.perf.error
        && !result.perf.panelHidden
        && result.perf.cpu !== '—'
        && Number.parseFloat(result.perf.memory) > 0
        && Number.parseFloat(result.perf.fps) > 0
        && result.perf.cpuPath > 2
        && result.perf.memPath > 2
        && result.perf.fpsPath > 2
      )
      const recentOk = process.env.EAB_VIRTUAL_PREVIEW_RECENT !== '1' || Boolean(
        result.recent
        && !result.recent.error
        && !result.recent.panelHidden
        && result.recent.count > 0
        && result.recent.stored
        && result.recentOpen
        && !result.recentOpen.error
        && result.recentOpen.clicked
        && result.recentOpen.panelAfter
        && Array.isArray(result.recentOpen.titles)
        && result.recentOpen.titles.some((title) => String(title).includes('recent-note.txt'))
      )
      result.ok = Boolean(result.created.ok && result.frame.ok && result.frame.bytes > 0 && (shareProbe ? result.share?.active : !result.stop.hostAlive) && switchOk && statsOk && recentOk)
      result.stage = 'done'
    } catch (error) {
      result.stage = 'error'
      result.error = String(error?.stack || error)
    }
    try {
      mkdirSync(probeDir, { recursive: true })
      writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
    } catch { }
    console.log(JSON.stringify(result))
    if (process.env.EAB_VIRTUAL_PREVIEW_KEEP === '1') return
    const holdMs = Number(process.env.EAB_VIRTUAL_PREVIEW_HOLD_MS || 0)
    if (holdMs > 0) await new Promise((resolve) => setTimeout(resolve, holdMs))
    setTimeout(() => app.quit(), 300)
    return
  }
  registerDesktopProtocol()
  createTray()
  const startupPrefs = desktopPreferences()
  applyLaunchAtLogin(startupPrefs.launchAtLogin)
  applyGlobalShortcut(startupPrefs.globalShortcut)
  // D15：跨应用语音输入的全局热键（默认开，设置页可关）
  applyVoiceHotkey(startupPrefs.voiceInput)
  // D18：先摸一次离线语音模型在不在，决定第一次说话走本地还是服务端
  void refreshVoiceLocalModel().then((model) => {
    writeDesktopLog('info', ['[asr] model', model.present ? `present ${model.sizeBytes}` : 'absent'])
    // D278：上次开着语音唤醒就接着听（模型不在就静默跳过，设置页会提示）
    if (startupPrefs.voiceWake && model.present) void startWakeListener()
  })
  // D9：启动器热键与选区读数的常驻助手（第一次热键前先热好，热键时才快）
  registerLauncherShortcut()
  ensureLauncherHelper()
  createWindow().catch((err) => {
    console.error('[eab-desktop] create window failed', err)
    app.quit()
  })
  app.on('activate', () => {
    showMainWindow()
  })
})

app.on('before-quit', () => {
  isQuitting = true
  // 退出前务必收掉语音悬浮窗，别把麦克风一直占着。
  try {
    cancelVoiceInput()
    if (voiceHotkeyRegistered) globalShortcut.unregister(VOICE_HOTKEY)
    voiceHotkeyRegistered = false
    // D18：识别宿主是独立进程，退出主进程时要主动收掉，别留孤儿
    stopAsrHost('quit')
    // D359：动作宿主同理，退出时立刻收，不靠空闲超时
    stopAllLiveWatches('quit')
    computerActionHost?.shutdown('主进程退出')
  } catch {
    // 退出路径上不抛错
  }
  if (consoleWindow && !consoleWindow.isDestroyed()) consoleWindow.destroy()
  shutdownDesktop()
})

app.on('session-end', () => {
  // Windows 注销/关机不能被托盘常驻拦住。
  isQuitting = true
  shutdownDesktop()
})

app.on('window-all-closed', () => {
  if (isQuitting) return
  // 有托盘时窗口全部关闭代表“收起到托盘”，进程继续运行；
  // 托盘不可用才回退到普通 Electron 的关窗退出行为。
  if (process.platform !== 'darwin' && !tray) app.quit()
})
