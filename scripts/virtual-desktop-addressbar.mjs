// 资源管理器地址栏固定任务：点地址栏 → 输入路径 → 回车，确认窗口标题变成目标目录。
// 覆盖两条键盘路径：点击后直接键入、Ctrl+A 全选后再键入。
//
// 运行：node scripts/virtual-desktop-addressbar.mjs
// 输出：.eab-dev/virtual-addressbar.json + addressbar-direct/ctrla.png

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const outDir = path.join(root, '.eab-dev')
mkdirSync(outDir, { recursive: true })

const managerModule = await import(pathToFileURL(path.join(root, 'packages/desktop/virtual-desktop-manager.mjs')).href)
const manager = managerModule.createVirtualDesktopManager({
  reapStaleHosts: managerModule.reapStaleVirtualDesktopHosts,
})

const targetPath = 'C:\\Windows'
const report = { targetPath, modes: {}, verdict: 'failed' }

async function runMode(mode) {
  const name = `EAB-Addr-${mode}-${Date.now()}`
  const entry = { desktopName: name }
  try {
    await manager.create(name, {})
    entry.open = await manager.openApp(name, { appId: 'Microsoft.Windows.Explorer', name: '文件资源管理器' })
    await new Promise((resolve) => setTimeout(resolve, 1800))
    // 地址栏在 Explorer 客户区顶部：按窗口自身定位，避免桌面分辨率变化时固定比例
    // 落到导航树或文件列表上。
    const before = await manager.status(name)
    const explorer = (before.windows || []).find((w) => w.className === 'CabinetWClass')
    const shell = (before.windows || []).find((w) => w.className === 'Progman')
    if (!explorer || !shell) throw new Error('资源管理器窗口或桌面 shell 未出现')
    const clickScreenX = explorer.x + Math.round(explorer.width * 0.62)
    const clickScreenY = explorer.y + Math.round(explorer.height * 0.10)
    entry.clickPoint = { screenX: clickScreenX, screenY: clickScreenY, windowX: explorer.x, windowY: explorer.y, windowWidth: explorer.width, windowHeight: explorer.height }
    entry.click = await manager.input(name, {
      kind: 'pointer', action: 'click',
      xRatio: clickScreenX / shell.width, yRatio: clickScreenY / shell.height, detail: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (mode === 'ctrla') entry.selectAll = await manager.input(name, { kind: 'key', key: 'A', modifiers: ['ctrl'] })
    entry.text = await manager.input(name, { kind: 'key', text: targetPath })
    entry.enter = await manager.input(name, { kind: 'key', key: 'Enter' })
    await new Promise((resolve) => setTimeout(resolve, 2200))
    const status = await manager.status(name)
    entry.windows = (status.windows || []).map((w) => ({ id: w.windowId, title: w.title, className: w.className, x: w.x, y: w.y, width: w.width, height: w.height }))
    entry.pass = entry.windows.some((w) => w.title === 'Windows' && w.className === 'CabinetWClass')
    const frame = await manager.frame(name, { mode: 'desktop', maxDimension: 1400 })
    entry.frame = { ok: frame.ok, width: frame.width, height: frame.height, bytes: frame.data ? Buffer.from(frame.data, 'base64').length : 0 }
    if (frame.ok && frame.data) writeFileSync(path.join(outDir, `addressbar-${mode}.png`), Buffer.from(frame.data, 'base64'))
  } catch (error) {
    entry.error = String(error?.stack || error)
    entry.pass = false
  } finally {
    try { entry.close = await manager.close(name) } catch (error) { entry.closeError = String(error?.message || error) }
  }
  report.modes[mode] = entry
}

try {
  for (const mode of ['direct', 'ctrla']) await runMode(mode)
  report.verdict = Object.values(report.modes).every((entry) => entry.pass) ? 'passed' : 'failed'
} catch (error) {
  report.error = String(error?.stack || error)
}

writeFileSync(path.join(outDir, 'virtual-addressbar.json'), JSON.stringify(report, null, 2))
console.log(`[addressbar] ${report.verdict}：${Object.entries(report.modes).map(([mode, entry]) => `${mode}=${entry.pass ? 'pass' : 'fail'}`).join(', ')}`)
console.log(`[addressbar] 结果 ${path.join(outDir, 'virtual-addressbar.json')}`)
process.exit(report.verdict === 'passed' ? 0 : 1)
