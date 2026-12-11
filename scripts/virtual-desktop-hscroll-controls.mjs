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
const kinds = (process.env.EAB_VD_CONTROLS || 'listview').split(',').map((v) => v.trim()).filter(Boolean)
const result = { appRoot, fixture, cases: [], verdict: 'failed' }

for (const kind of kinds) {
  const name = `EAB-HScroll-${kind}-${Date.now()}`
  const item = { kind, steps: [] }
  try {
    await mgr.create(name, {})
    const probePath = `${outDir}/virtual-hscroll-${kind}-probe.txt`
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

    const beforePath = `${outDir}/virtual-hscroll-${kind}-before.png`
    const afterPath = `${outDir}/virtual-hscroll-${kind}-after.png`
    const before = await mgr.frame(name, { mode: 'window', windowId: win.windowId, maxDimension: 1400 })
    if (before.ok && before.data) writeFileSync(beforePath, Buffer.from(before.data, 'base64'))

    // 夹具窗口是固定客户区 780×360，控件在 (10,10) 尺寸 760×320；横向条贴控件底边。
    const left = win.clientScreenX + 10
    const top = win.clientScreenY + 10
    const y = top + 320 - 10
    const x = left + 24
    const xr = left + 760 - 24
    const down = await mgr.input(name, { kind: 'pointer', action: 'down', xRatio: x / shell.width, yRatio: y / shell.height })
    item.steps.push({ step: 'down', x, y, response: down })
    if (down.area !== 'scroll' || down.orientation !== 'horizontal') throw new Error(`没有命中横向条：${JSON.stringify(down)}`)
    if (!(down.thumbLength > 0)) throw new Error('横向拇指长度无效')
    const move = await mgr.input(name, { kind: 'pointer', action: 'move', xRatio: xr / shell.width, yRatio: y / shell.height })
    item.steps.push({ step: 'move', x: xr, y, response: move })
    if (move.area !== 'scroll' || move.orientation !== 'horizontal') throw new Error(`拖动没有保持横向：${JSON.stringify(move)}`)
    if (!(move.position > 1000)) throw new Error(`横向位置没有明显右移：${move.position}`)
    await sleep(500)
    let actualPosition = -1
    try {
      const probe = readFileSync(probePath, 'utf8')
      const match = probe.match(/pos=(-?\d+)/)
      if (match) actualPosition = Number(match[1])
    } catch {}
    item.actualPosition = actualPosition
    if (!(actualPosition > 1000)) throw new Error(`控件内容没有实际横向滚动，probe pos=${actualPosition}`)
    const up = await mgr.input(name, { kind: 'pointer', action: 'up', xRatio: xr / shell.width, yRatio: y / shell.height })
    item.steps.push({ step: 'up', x: xr, y, response: up })
    await sleep(250)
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
writeFileSync(`${outDir}/virtual-hscroll-controls.json`, JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
if (result.verdict !== 'passed') process.exitCode = 1
