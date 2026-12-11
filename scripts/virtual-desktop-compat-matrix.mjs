// 虚拟桌面固定任务兼容矩阵：每个应用独立命名桌面，执行一条固定任务，
// 落 status、抓帧截图和 JSON 结果。只用于本机验收，不进入产品运行时。
//
// 运行：node scripts/virtual-desktop-compat-matrix.mjs
// 可选：--only=notepad,mspaint,edge,office,explorer,store

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const outDir = path.join(root, '.eab-dev')
const fixtureDir = path.join(outDir, 'virtual-matrix-fixtures')
const managerModule = await import(pathToFileURL(path.join(root, 'packages/desktop/virtual-desktop-manager.mjs')).href)
const manager = managerModule.createVirtualDesktopManager({
  reapStaleHosts: managerModule.reapStaleVirtualDesktopHosts,
})

const stamp = new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace('T', ' ')
const only = (process.argv.find((item) => item.startsWith('--only=')) || '').slice('--only='.length).split(',').filter(Boolean)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function existingPath(candidates) {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return ''
}

function firstWindow(status, matcher) {
  return (status.windows || [])
    .filter((item) => item.title !== 'Program Manager' && item.className !== 'Shell_TrayWnd')
    .filter((item) => (typeof matcher === 'string' ? item.process === matcher : matcher(item)))
    .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null
}

function desktopSize(status) {
  const shell = (status.windows || []).find((item) => item.title === 'Program Manager') ||
    (status.windows || []).slice().sort((a, b) => (b.width * b.height) - (a.width * a.height))[0]
  return {
    width: Math.max(2, Number(shell?.width) || 1400),
    height: Math.max(2, Number(shell?.height) || 788),
  }
}

function ratioInWindow(window, status, x = 0.5, y = 0.5) {
  const desktop = desktopSize(status)
  return {
    xRatio: Math.min(0.98, Math.max(0.02, (Number(window.x) + Number(window.width) * x) / desktop.width)),
    yRatio: Math.min(0.98, Math.max(0.02, (Number(window.y) + Number(window.height) * y) / desktop.height)),
  }
}

async function saveFrame(name, windowId = 0) {
  const frame = await manager.frame(name, { mode: windowId ? 'window' : 'desktop', windowId, maxDimension: 1400 })
  if (!frame?.ok || !frame.data) return { frame: { ok: false, error: frame?.error || '抓帧失败' }, file: '' }
  const file = path.join(outDir, `virtual-fixed-${name}.png`)
  fs.writeFileSync(file, Buffer.from(frame.data, 'base64'))
  return {
    frame: {
      ok: true,
      title: frame.title,
      width: frame.width,
      height: frame.height,
      bytes: fs.statSync(file).size,
      windowCount: frame.windowCount,
    },
    file,
  }
}

async function runFixedTask(task) {
  const name = task.desktop
  const startedAt = Date.now()
  const record = {
    key: task.key,
    label: task.label,
    target: task.target,
    appVersion: task.appVersion || '',
    fixedTask: task.fixedTask,
    desktop: name,
    mode: task.mode || 'create',
    shots: [],
  }
  try {
    const launchArguments = typeof task.getArguments === 'function' ? task.getArguments() : (task.arguments || '')
    record.arguments = launchArguments
    if (task.mode === 'openApp') {
      const apps = await manager.startApps(name)
      const list = Array.isArray(apps?.apps) ? apps.apps : []
      const app = list.find((item) => item.appId === task.target || item.name === task.appName)
      record.startApps = { ok: apps?.ok, count: list.length, found: Boolean(app) }
      record.app = app ? { name: app.name, appId: app.appId } : null
      if (!app) throw new Error(`固定任务在所有应用里找不到「${task.appName || task.target}」`)
      record.openApp = await manager.openApp(name, { appId: app.appId, name: app.name })
    } else if (task.mode === 'launch') {
      record.launch = await manager.launch(name, { target: task.target, arguments: launchArguments })
    } else {
      const created = await manager.create(name, { target: task.target, arguments: launchArguments })
      record.create = {
        ok: created.ok,
        pid: created.pid,
        windowCount: created.windowCount,
        targetWindowCount: created.targetWindowCount,
        jobAssigned: created.jobAssigned,
        hint: created.hint || null,
        error: created.error || null,
      }
    }
    await sleep(task.waitMs || 2_500)
    const before = await manager.status(name)
    record.before = { ok: before.ok, windowCount: before.windowCount, windows: before.windows }

    if (!task.act && task.expectUnsupported) {
      throw new Error(`固定任务本应被预检拦截，但 ${task.label} 没有返回不支持`)
    }
    const window = firstWindow(before, task.process)
    if (!window) throw new Error(`固定任务找不到 ${task.process} 窗口`)
    record.targetWindow = {
      title: window.title,
      pid: window.pid,
      width: window.width,
      height: window.height,
    }

    const action = await task.act({ name, status: before, window })
    record.action = action

    await sleep(task.afterMs || 900)
    const after = await manager.status(name)
    record.after = { ok: after.ok, windowCount: after.windowCount, windows: after.windows }
    const finalWindow = firstWindow(after, task.process)
    const shot = await saveFrame(name, finalWindow?.windowId || 0)
    record.frame = shot.frame
    record.frameFile = shot.file
    if (shot.file) record.shots.push(shot.file)
    record.outcome = shot.frame?.ok ? 'passed' : 'failed'
  } catch (error) {
    record.error = String(error?.message || error)
    const unsupportedError = task.expectUnsupported && (!task.unsupportedMatcher || task.unsupportedMatcher.test(record.error))
    record.outcome = unsupportedError ? 'expected-unsupported' : 'failed'
    if (task.expectUnsupported) record.unsupportedConfirmed = unsupportedError
  } finally {
    try {
      const closed = await manager.close(name)
      record.close = { ok: closed.ok, closed: closed.closed, killed: closed.killed || [] }
    } catch (error) {
      record.close = { ok: false, error: String(error?.message || error) }
    }
    if (typeof task.cleanup === 'function') {
      try { task.cleanup() } catch { /* 临时目录清理失败不影响结果 */ }
    }
    record.elapsedMs = Date.now() - startedAt
  }
  return record
}

const notepad = existingPath(['C:/Windows/System32/notepad.exe'])
const mspaint = existingPath(['C:/Windows/System32/mspaint.exe'])
const edge = existingPath([
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
])
const word = existingPath([
  'C:/Program Files/Microsoft Office/root/Office16/WINWORD.EXE',
  'C:/Program Files (x86)/Microsoft Office/root/Office16/WINWORD.EXE',
])
const wps = existingPath([
  'C:/Users/shq/AppData/Local/Kingsoft/WPS Office/12.1.0.29690/office6/wps.exe',
  'C:/Program Files/WPS Office/office6/wps.exe',
  'C:/Program Files (x86)/WPS Office/office6/wps.exe',
])
const office = word || wps
const officeArgs = `"${path.join(fixtureDir, 'EAB-虚拟桌面兼容矩阵-Office.docx')}"`
const edgeProfile = path.join(outDir, 'virtual-matrix-edge-profile')
const explorer = existingPath(['C:/Windows/explorer.exe'])
const storeAppId = 'Microsoft.WindowsAlarms_8wekyb3d8bbwe!App'
const storeAppName = '时钟'

const tasks = [
  {
    key: 'notepad',
    label: '记事本',
    process: 'notepad',
    target: notepad,
    desktop: 'EAB-Compat-Notepad',
    fixedTask: '启动 → 点击正文 → 输入固定字符串 → 抓整窗帧 → 关闭',
    act: async ({ name, status, window }) => {
      const click = await manager.input(name, { kind: 'pointer', action: 'click', ...ratioInWindow(window, status, 0.5, 0.42) })
      await sleep(250)
      const typed = await manager.input(name, { kind: 'key', text: 'EAB-VD-MATRIX 2026-12-10 记事本固定任务' })
      return {
        click: { ok: click.ok, title: click.title, screenX: click.screenX, screenY: click.screenY },
        typed: { ok: typed.ok, chars: typed.chars, title: typed.title },
      }
    },
  },
  {
    key: 'mspaint',
    label: '画图',
    process: 'mspaint',
    target: mspaint,
    desktop: 'EAB-Compat-Paint',
    fixedTask: '启动 → 在画布拖一条斜线 → 抓整窗帧 → 关闭',
    waitMs: 3_000,
    act: async ({ name, status, window }) => {
      const from = ratioInWindow(window, status, 0.30, 0.58)
      const to = ratioInWindow(window, status, 0.72, 0.76)
      const down = await manager.input(name, { kind: 'pointer', action: 'down', ...from })
      await sleep(120)
      const move = await manager.input(name, { kind: 'pointer', action: 'move', ...to })
      await sleep(120)
      const up = await manager.input(name, { kind: 'pointer', action: 'up', ...to })
      return {
        down: { ok: down.ok, x: down.clientX, y: down.clientY },
        move: { ok: move.ok, x: move.clientX, y: move.clientY, dragging: move.dragging },
        up: { ok: up.ok, x: up.clientX, y: up.clientY },
      }
    },
  },
  {
    key: 'edge',
    label: 'Edge',
    process: 'msedge',
    target: edge,
    desktop: 'EAB-Compat-Edge',
    fixedTask: '用独立 user-data-dir 打开固定本地页 → 点击页面中心 → 抓整窗帧 → 关闭',
    waitMs: 12_000,
    getArguments: () => {
      fs.rmSync(edgeProfile, { recursive: true, force: true })
      fs.mkdirSync(edgeProfile, { recursive: true })
      const url = pathToFileURL(path.join(fixtureDir, 'edge-fixture.html')).href
      return `--no-first-run --disable-extensions --user-data-dir="${edgeProfile}" "${url}"`
    },
    cleanup: () => fs.rmSync(edgeProfile, { recursive: true, force: true }),
    act: async ({ name, status, window }) => {
      const click = await manager.input(name, { kind: 'pointer', action: 'click', ...ratioInWindow(window, status, 0.5, 0.5) })
      return { click: { ok: click.ok, title: click.title, screenX: click.screenX, screenY: click.screenY } }
    },
  },
  {
    key: 'office',
    label: word ? 'Microsoft Word' : 'WPS Office',
    process: word ? 'WINWORD' : 'wps',
    target: office,
    appVersion: word ? 'Microsoft Word' : 'WPS Office 12.1.0.29690',
    desktop: 'EAB-Compat-Office',
    fixedTask: '用固定 docx 夹具走文件打开 → 点击正文 → 抓整窗帧 → 关闭',
    arguments: officeArgs,
    waitMs: 8_000,
    afterMs: 10_000,
    act: async ({ name, status, window }) => {
      const click = await manager.input(name, { kind: 'pointer', action: 'click', ...ratioInWindow(window, status, 0.5, 0.5) })
      return { click: { ok: click.ok, title: click.title, screenX: click.screenX, screenY: click.screenY } }
    },
  },
  {
    key: 'explorer',
    label: '文件资源管理器',
    process: (item) => item.className === 'CabinetWClass',
    target: explorer ? 'Microsoft.Windows.Explorer' : '',
    appVersion: explorer ? 'Windows Explorer 10.0.18362.1' : '',
    desktop: 'EAB-Compat-Explorer',
    mode: 'openApp',
    appName: '文件资源管理器',
    fixedTask: '从所有应用启动资源管理器并落 C: 根 → 双击 Windows 文件夹 → 抓整窗帧 → 关闭',
    waitMs: 4_000,
    afterMs: 2_500,
    act: async ({ name, status, window }) => {
      const open = await manager.input(name, {
        kind: 'pointer', action: 'click', detail: 2, ...ratioInWindow(window, status, 0.224, 0.491),
      })
      return {
        open: {
          ok: open.ok, title: open.title, openedItem: open.openedItem,
          screenX: open.screenX, screenY: open.screenY,
        },
      }
    },
  },
  {
    key: 'store',
    label: 'Store 应用（时钟）',
    process: 'ApplicationFrameHost',
    target: storeAppId,
    appVersion: 'Microsoft.WindowsAlarms 11.2607.20.0',
    desktop: 'EAB-Compat-Store',
    mode: 'openApp',
    appName: storeAppName,
    fixedTask: '从所有应用加载时钟 → 预检拒绝 Store/UWP 并说明窗口托管在用户桌面 → 确认未误启 → 关闭',
    expectUnsupported: true,
    unsupportedMatcher: /Store\/UWP/,
    waitMs: 0,
  },
]

const allowed = new Set(only)
const selected = tasks.filter((task) => !only.length || allowed.has(task.key)).filter((task) => task.target)
const skipped = tasks.filter((task) => (!only.length || allowed.has(task.key)) && !task.target).map((task) => task.key)

fs.mkdirSync(outDir, { recursive: true })
const results = []
for (const task of selected) {
  console.log(`[compat] ${task.key} → ${task.target}`)
  const result = await runFixedTask(task)
  const detail = result.outcome === 'expected-unsupported'
    ? `按预期不支持：${result.error || '已登记边界'}`
    : result.error
      ? `失败：${result.error}`
      : `完成：${result.frame?.title || '无标题'} ${result.frame?.width || 0}×${result.frame?.height || 0}`
  console.log(`[compat] ${task.key} ${detail}`)
  results.push(result)
}

const summary = {
  generatedAt: new Date().toISOString(),
  localTime: stamp,
  platform: process.platform,
  missing: skipped,
  verdict: results.some((item) => item.outcome === 'failed') ? 'failed' : 'passed',
  counts: {
    total: results.length,
    passed: results.filter((item) => item.outcome === 'passed').length,
    expectedUnsupported: results.filter((item) => item.outcome === 'expected-unsupported').length,
    failed: results.filter((item) => item.outcome === 'failed').length,
  },
  results,
}
const outputFile = path.join(outDir, 'virtual-compat-matrix-fixed.json')
fs.writeFileSync(outputFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
console.log(`[compat] 结论 ${summary.verdict}：总计 ${summary.counts.total}，通过 ${summary.counts.passed}，按预期不支持 ${summary.counts.expectedUnsupported}，失败 ${summary.counts.failed}`)
console.log(`[compat] 结果 ${outputFile}`)
if (summary.verdict !== 'passed') process.exitCode = 1
