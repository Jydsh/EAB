import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const root = process.env.EAB_VD_APP_ROOT || 'D:/AI kaifa/EAB'
const appRoot = process.env.EAB_VD_APP_ROOT || `${root}/packages/desktop`
const mod = await import(pathToFileURL(`${appRoot}/virtual-desktop-manager.mjs`).href)
const mgr = mod.createVirtualDesktopManager()
const name = `EAB-HScroll-${Date.now()}`
const outDir = 'D:/AI kaifa/EAB/.eab-dev'
const reportPath = `${outDir}/virtual-hscroll.json`
const fixture = `${outDir}/scroll-horizontal.txt`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const saveFrame = async (file, windowId) => {
  const r = await mgr.frame(name, { mode: 'window', windowId, maxDimension: 1400 })
  if (r.ok && r.data) writeFileSync(file, Buffer.from(r.data, 'base64'))
  return r
}
const result = { name, appRoot, fixture, steps: [], verdict: 'failed' }
try {
  await mgr.create(name, {})
  await mgr.launch(name, { target: fixture })
  await sleep(1800)
  const status = await mgr.status(name)
  const win = status.windows.find((w) => w.className === 'Notepad')
  const shell = status.windows.find((w) => w.className === 'Progman')
  if (!win || !shell) throw new Error('没有找到记事本或桌面窗口')
  result.window = win
  result.desktop = { width: shell.width, height: shell.height }
  await saveFrame(`${outDir}/virtual-hscroll-before.png`, win.windowId)

  // 记事本底部横向条：客户区底部，x 取靠近左端；横向条由 Edit 子控件持有。
  const x = win.clientScreenX + 20
  const y = win.clientScreenY + win.clientHeight - 6
  const xr = win.clientScreenX + win.clientWidth - 20
  const down = await mgr.input(name, { kind: 'pointer', action: 'down', xRatio: x / shell.width, yRatio: y / shell.height })
  result.steps.push({ step: 'down', x, y, response: down })
  if (down.area !== 'scroll' || down.orientation !== 'horizontal') throw new Error(`没有命中横向条：${JSON.stringify(down)}`)
  if (!(down.thumbLength > 0)) throw new Error('横向拇指长度无效')
  const move = await mgr.input(name, { kind: 'pointer', action: 'move', xRatio: xr / shell.width, yRatio: y / shell.height })
  result.steps.push({ step: 'move', x: xr, y, response: move })
  if (move.area !== 'scroll' || move.orientation !== 'horizontal') throw new Error(`拖动没有保持横向：${JSON.stringify(move)}`)
  if (!(move.position > 1000)) throw new Error(`横向位置没有明显右移：${move.position}`)
  const up = await mgr.input(name, { kind: 'pointer', action: 'up', xRatio: xr / shell.width, yRatio: y / shell.height })
  result.steps.push({ step: 'up', x: xr, y, response: up })
  await sleep(300)
  await saveFrame(`${outDir}/virtual-hscroll-after.png`, win.windowId)
  result.verdict = 'passed'
} catch (error) {
  result.error = String(error?.stack || error)
  throw error
} finally {
  try { await mgr.close(name) } catch {}
  writeFileSync(reportPath, JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
}
