import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const root = process.env.EAB_VD_APP_ROOT || 'D:/AI kaifa/EAB'
const appRoot = process.env.EAB_VD_APP_ROOT || `${root}/packages/desktop`
const fixtureRoot = process.env.EAB_VD_FIXTURE_ROOT || (existsSync(`${root}/scripts/fixtures/virtual-hscroll-controls.ps1`) ? root : 'D:/AI kaifa/EAB')
const mod = await import(pathToFileURL(`${appRoot}/virtual-desktop-manager.mjs`).href)
const mgr = mod.createVirtualDesktopManager()
const outDir = 'D:/AI kaifa/EAB/.eab-dev'
const fixture = `${fixtureRoot}/scripts/fixtures/virtual-hscroll-controls.ps1`
const powershell = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const kinds = (process.env.EAB_VD_CONTROLS || 'listbox').split(',').map((v) => v.trim()).filter(Boolean)
const result = { appRoot, fixture, cases: [], verdict: 'failed' }

for (const kind of kinds) {
  const name = `EAB-HWheel-${kind}-${Date.now()}`
  const item = { kind, steps: [] }
  try {
    await mgr.create(name, {})
    const probePath = `${outDir}/virtual-hwheel-${kind}-probe.txt`
    await mgr.launch(name, {
      target: powershell,
      arguments: `-NoProfile -STA -ExecutionPolicy Bypass -File "${fixture}" -Kind ${kind} -Report "${probePath}"`
    })
    await sleep(2500)
    const status = await mgr.status(name)
    const win = status.windows.find((w) => String(w.title || '').includes(`EAB HScroll ${kind}`))
    const shell = status.windows.find((w) => w.className === 'Progman')
    if (!win || !shell) throw new Error(`没有找到 ${kind} 窗口或桌面`)
    item.window = win
    item.desktop = { width: shell.width, height: shell.height }

    const beforePath = `${outDir}/virtual-hwheel-${kind}-before.png`
    const afterPath = `${outDir}/virtual-hwheel-${kind}-after.png`
    const before = await mgr.frame(name, { mode: 'window', windowId: win.windowId, maxDimension: 1400 })
    if (before.ok && before.data) writeFileSync(beforePath, Buffer.from(before.data, 'base64'))

    // 控件固定在客户区 (10,10) 760×320；指针落在控件正文中心即可命中子控件。
    const x = win.clientScreenX + 10 + 380
    const y = win.clientScreenY + 10 + 160
    const xr = x / shell.width
    const yr = y / shell.height
    const readPos = () => {
      try {
        const probe = readFileSync(probePath, 'utf8')
        const match = probe.match(/pos=(-?\d+)/)
        return match ? Number(match[1]) : -1
      } catch { return -1 }
    }
    const beforePos = readPos()
    item.beforePos = beforePos
    const right = await mgr.input(name, { kind: 'pointer', action: 'wheel', axis: 'horizontal', delta: 360, xRatio: xr, yRatio: yr })
    item.steps.push({ step: 'wheel+360', response: right })
    await sleep(500)
    const afterPos = readPos()
    item.afterPos = afterPos
    if (!(afterPos > beforePos + 20)) throw new Error(`横向滚轮没有让内容右移：${beforePos} -> ${afterPos}`)
    const leftWheel = await mgr.input(name, { kind: 'pointer', action: 'wheel', axis: 'horizontal', delta: -360, xRatio: xr, yRatio: yr })
    item.steps.push({ step: 'wheel-360', response: leftWheel })
    await sleep(500)
    const restoredPos = readPos()
    item.restoredPos = restoredPos
    if (!(restoredPos < afterPos)) throw new Error(`反向横向滚轮没有把内容拉回：${afterPos} -> ${restoredPos}`)
    const after = await mgr.frame(name, { mode: 'window', windowId: win.windowId, maxDimension: 1400 })
    if (after.ok && after.data) writeFileSync(afterPath, Buffer.from(after.data, 'base64'))
    item.verdict = 'passed'
    item.evidence = { before: beforePath, after: afterPath }
  } catch (error) {
    item.verdict = 'failed'
    item.error = String(error?.message || error)
  } finally {
    try { await mgr.close(name) } catch {}
  }
  result.cases.push(item)
}

if (result.cases.length > 0 && result.cases.every((c) => c.verdict === 'passed')) result.verdict = 'passed'
writeFileSync(`${outDir}/virtual-hwheel-controls.json`, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
if (result.verdict !== 'passed') process.exitCode = 1
