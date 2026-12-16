#!/usr/bin/env node
/**
 * 构建 Windows EXE 安装包：
 * 1. 生成品牌 ico / 向导位图（缺失时）；
 * 2. 复用 build-win-app.mjs 生成完整 Electron 应用目录；
 * 3. 写 NSIS 构建配置；
 * 4. 调用本机缓存的 NSIS 编译安装包。
 *
 * 安装器默认装到 Program Files\EAB，安装向导允许用户改路径；
 * 同时生成 Uninstall.exe，并写入 Windows「应用与功能」卸载项。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { signFileIfConfigured } from './code-sign.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')
const installerDir = path.join(packageRoot, 'installer')
const generatedDir = path.join(installerDir, 'generated')
const appDir = path.join(packageRoot, 'release', 'EAB-Windows-x64-app')
const releaseDir = path.join(packageRoot, 'release')

function commandPath(name) {
  try {
    const out = execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true }).trim()
    return out.split(/\r?\n/)[0] || ''
  } catch {
    return ''
  }
}

function findMakensis() {
  const candidates = [
    process.env.EAB_NSIS_MAKENSIS,
    commandPath('makensis.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'nsis-3.0.4.1', 'nsis-3.0.4.1-w8az6', 'Bin', 'makensis.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'nsis-3.0.4.1', 'nsis-3.0.4.1-w8az6', 'makensis.exe'),
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ].filter(Boolean)
  return candidates.find((file) => existsSync(file)) || ''
}

function ensureAssets() {
  const icon = path.join(installerDir, 'assets', 'eab.ico')
  const wizard = path.join(installerDir, 'assets', 'wizard.bmp')
  if (existsSync(icon) && existsSync(wizard)) return
  const script = path.join(installerDir, 'scripts', 'make-installer-assets.ps1')
  execFileSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'inherit' })
}

function assertAppNotRunning() {
  // 中文系统下 tasklist 的空结果和错误信息都是本地化文本，不能靠“EAB.exe”字样判断。
  // CSV 输出里真正运行的一行固定以 "EAB.exe" 开头，避免把“信息: 没有运行的任务”误判成进程。
  const result = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq EAB.exe', '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (!result.stdout) return
  if (!/^"EAB\.exe"/im.test(result.stdout)) return
  // 只有跑在本次构建目录里的 EAB.exe 会锁住要覆盖的 resources，才必须退出；
  // 装在 Program Files 的旧客户端与构建目录互不干扰，允许它继续运行（用户可能正在用）。
  const appDir = path.join(packageRoot, 'release', 'EAB-Windows-x64-app')
  let runningPaths = []
  try {
    const query = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-CimInstance Win32_Process -Filter \"Name='EAB.exe'\" | Select-Object -ExpandProperty ExecutablePath) -join \"`n\"",
      ],
      { encoding: 'utf8', windowsHide: true },
    )
    runningPaths = String(query.stdout || '')
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)
  } catch {
    runningPaths = []
  }
  const blocking = runningPaths.filter((item) => item.toLowerCase().startsWith(appDir.toLowerCase()))
  if (blocking.length > 0) {
    throw new Error(`构建目录里的 EAB.exe 正在运行，请先退出：${blocking[0]}`)
  }
  if (runningPaths.length > 0) {
    console.log('[eab-installer] 检测到已安装的 EAB.exe 在运行（不在构建目录），继续打包')
  }
}

function versionParts(version) {
  const digits = String(version).match(/\d+/g) || ['0']
  while (digits.length < 4) digits.push('0')
  return digits.slice(0, 4).join('.')
}

function configuredServerUrl() {
  // 正式分发默认连正式环境；本地/测试构建可用 EAB_DESKTOP_SERVER_URL 覆盖。
  // 安装器仍会优先读取下载文件的 Zone.Identifier，从实际下载来源绑定服务器。
  const fallback = 'https://eabchat.dynv6.net:8443'
  const raw = String(process.env.EAB_DESKTOP_SERVER_URL || process.env.EAB_DESKTOP_URL || fallback).trim()
  if (!raw) return ''
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('EAB_DESKTOP_SERVER_URL 不是合法 URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('EAB_DESKTOP_SERVER_URL 只支持 http/https')
  }
  if (parsed.username || parsed.password) throw new Error('EAB_DESKTOP_SERVER_URL 不能包含账号密码')
  if (parsed.pathname === '/' || parsed.pathname === '') {
    parsed.pathname = '/chat'
    if (!parsed.searchParams.get('company')) parsed.searchParams.set('company', 'c1')
  }
  return parsed.href
}

function findOutput() {
  const files = readdirSync(releaseDir)
    .filter((name) => /^EAB-Setup-.*-x64\.exe$/i.test(name))
    .map((name) => path.join(releaseDir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return files[0] || ''
}

/**
 * 发布产物不能只留在 packages/desktop/release：
 * eab update 会整包替换 packages，安装包会被一起删掉。
 * 这里同步一份到数据目录，服务端优先从那里读，升级后仍能下载。
 */
function publishToReleaseCache(finalFile, manifestFile) {
  const dir = process.env.EAB_DESKTOP_RELEASE_DIR?.trim()
    ? path.resolve(process.env.EAB_DESKTOP_RELEASE_DIR.trim())
    : process.env.EAB_HOME?.trim()
      ? path.join(path.resolve(process.env.EAB_HOME.trim()), 'desktop-release')
      : path.join(path.resolve(packageRoot, '..', '..'), '.eab-dev', 'desktop-release')
  mkdirSync(dir, { recursive: true })
  copyFileSync(finalFile, path.join(dir, path.basename(finalFile)))
  copyFileSync(manifestFile, path.join(dir, 'desktop-release.json'))
  return dir
}

function main() {
  if (!existsSync(path.join(installerDir, 'eab-installer.nsi'))) {
    throw new Error('缺少 installer/eab-installer.nsi')
  }
  ensureAssets()
  assertAppNotRunning()

  // 先构建应用目录；安装包直接打包这个目录，不再产出便携 zip。
  execFileSync(process.execPath, [path.join(packageRoot, 'scripts', 'build-win-app.mjs')], {
    stdio: 'inherit',
    cwd: packageRoot,
  })

  const makensis = findMakensis()
  if (!makensis) {
    throw new Error('未找到 makensis.exe。请安装 NSIS 3，或设置 EAB_NSIS_MAKENSIS 指向 makensis.exe')
  }

  // 和网页共用项目根版本：/api/health 与本安装包必须显示同一个版本号。
  const pkg = JSON.parse(readFileSync(path.resolve(packageRoot, '..', '..', 'package.json'), 'utf8'))
  const version = String(pkg.version || '0.0.0')
  const serverUrl = configuredServerUrl()
  const output = path.join(releaseDir, `EAB-Setup-${version}-x64.exe`)
  mkdirSync(generatedDir, { recursive: true })
  rmSync(output, { force: true })

  const buildNsh = `!define APP_DIR "${appDir}"
!define OUT_FILE "${output}"
!define PRODUCT_VERSION "${version}"
!define PRODUCT_VERSION_4 "${versionParts(version)}"
!define SERVER_URL "${serverUrl}"
`
  // NSIS 读取 UTF-8 需要 BOM；这里显式加 BOM，避免中文路径或后续中文定义乱码。
  writeFileSync(path.join(generatedDir, 'build.nsh'), `\ufeff${buildNsh}`, 'utf8')

  console.log(`NSIS: ${makensis}`)
  const result = spawnSync(makensis, ['/V3', path.join(installerDir, 'eab-installer.nsi')], {
    stdio: 'inherit',
    cwd: installerDir,
    windowsHide: false,
  })
  if (result.status !== 0) throw new Error(`NSIS 编译失败，退出码 ${result.status ?? 'unknown'}`)

  const finalFile = findOutput()
  if (!finalFile) throw new Error('NSIS 编译结束但没有找到 EAB-Setup-*.exe')
  const signed = signFileIfConfigured(finalFile)
  const size = statSync(finalFile).size
  const sha256 = createHash('sha256').update(readFileSync(finalFile)).digest('hex')
  const manifest = {
    version,
    platform: 'win32',
    arch: 'x64',
    file: path.basename(finalFile),
    size,
    sha256,
    signed,
    publishedAt: new Date().toISOString(),
    notes: 'EAB Windows 桌面版安装包；默认使用桌面端本机 React 工作台（对齐网页版三区布局：导航、最近会话、可用模型、消息富文本、任务计划/摘要右栏、原生工作任务工作台（计划/事件/文件/产物/验收五页与暂停继续）、定时任务（原生新建/编辑/暂停/继续/取消，可选择投递到已有会话或钉钉）、个人插件/技能/伙伴原生页、对话附件（本地选择后上传云空间，消息内图片预览与文件卡，断网失败可重试）、应用内确认卡（会话删除/任务取消）），通过 Bearer API 与网页、手机共享同一份会话并支持跨端续跑；支持内网 HTTPS 首次连接按站点与证书指纹信任、管理后台独立窗口（工作台保留、原生窗口控制、SSO 复用、外链与非法导航拦截、加载失败重试）、内网 HTTP 语音、品牌图标、本地项目工作区（新建、绑定、重命名、移除、打开文件夹）与 HTML 标签页预览、电脑接管（多显示器、截图压缩、动作后观察、高危操作确认）、虚拟桌面（独立隐藏桌面执行 + 只读预览 + 同账号受控操作）、右侧浏览器 Agent 操作（打开、输入、按 Enter、点击搜索按钮、截图，截图自动展开工作台）、真实对话自动带桌面标记（browser / computer / terminal 直接可见，电脑接管可自主执行键盘、截图和窗口操作）、后台自动更新、深链、本地日志与崩溃诊断、分类设置页和持久登录态；代码签名按构建环境可选。',
  }
  writeFileSync(path.join(releaseDir, 'desktop-release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  const cacheDir = publishToReleaseCache(finalFile, path.join(releaseDir, 'desktop-release.json'))
  console.log(`Installer: ${finalFile}`)
  console.log(`Size: ${(size / 1024 / 1024).toFixed(1)} MB`)
  console.log(`SHA256: ${sha256}`)
  console.log(`Manifest: ${path.join(releaseDir, 'desktop-release.json')}`)
  console.log(`Server cache: ${cacheDir}`)
}

try {
  main()
} catch (err) {
  console.error(`[eab-installer] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
