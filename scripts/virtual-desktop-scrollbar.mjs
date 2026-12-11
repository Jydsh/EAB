import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const root = process.env.EAB_VD_APP_ROOT || 'D:/AI kaifa/EAB/packages/desktop'
const mod = await import(pathToFileURL(`${root}/virtual-desktop-manager.mjs`).href)
const manager = mod.createVirtualDesktopManager()
const name = `EAB-Scrollbar-Compat-${Date.now()}`
const report = { desktopName: name, managerRoot: root, steps: [], verdict: 'failed' }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const saveFrame = async (file) => {
  const frame = await manager.frame(name, { mode: 'desktop', maxDimension: 1400 })
  if (frame.ok && frame.data) writeFileSync(file, Buffer.from(frame.data, 'base64'))
  return { ok: frame.ok, width: frame.width, height: frame.height, file }
}

try {
  await manager.create(name, {})
  await manager.launch(name, { target: 'D:/AI kaifa/EAB/.eab-dev/scroll-test.txt' })
  await sleep(1800)
  const initial = await manager.status(name)
  const notepad = initial.windows.find((item) => item.className === 'Notepad')
  const shell = initial.windows.find((item) => item.className === 'Progman')
  report.steps.push({ step: 'launch-scroll-fixture', ok: Boolean(notepad && shell), window: notepad || null })
  if (!notepad || !shell) throw new Error('记事本或桌面窗口未出现')
  report.beforeFrame = await saveFrame('D:/AI kaifa/EAB/.eab-dev/virtual-scrollbar-before.png')

  const x = notepad.x + notepad.width - 16
  const yTop = notepad.clientScreenY + 30
  const yBottom = notepad.clientScreenY + notepad.clientHeight - 30
  report.dragPoint = { x, yTop, yBottom, window: notepad }

  const down = await manager.input(name, { kind: 'pointer', action: 'down', xRatio: x / shell.width, yRatio: yTop / shell.height })
  report.steps.push({ step: 'scrollbar-down', ok: down.ok && down.area === 'scroll', result: down })
  await sleep(100)

  const move = await manager.input(name, { kind: 'pointer', action: 'move', xRatio: x / shell.width, yRatio: yBottom / shell.height })
  report.steps.push({ step: 'scrollbar-move', ok: move.ok && move.area === 'scroll' && Number(move.position) > 0, result: move })
  await sleep(100)

  const up = await manager.input(name, { kind: 'pointer', action: 'up', xRatio: x / shell.width, yRatio: yBottom / shell.height })
  report.steps.push({ step: 'scrollbar-up', ok: up.ok && up.area === 'scroll', result: up })
  await sleep(500)

  const after = await manager.status(name)
  report.afterFrame = await saveFrame('D:/AI kaifa/EAB/.eab-dev/virtual-scrollbar-after.png')
  report.after = { windowCount: after.windowCount, windows: after.windows.map((item) => ({ title: item.title, className: item.className })) }

  const passed = Boolean(
    report.steps.every((item) => item.ok) &&
    Number(move.position) >= 150 &&
    after.windows.some((item) => item.className === 'Notepad'),
  )
  report.verdict = passed ? 'passed' : 'failed'
} catch (error) {
  report.error = String(error?.stack || error)
} finally {
  try { await manager.close(name) } catch (error) { report.closeError = String(error?.message || error) }
}
writeFileSync('D:/AI kaifa/EAB/.eab-dev/virtual-scrollbar.json', JSON.stringify(report, null, 2))
console.log(JSON.stringify({ verdict: report.verdict, steps: report.steps, error: report.error || null }, null, 2))
if (report.verdict !== 'passed') process.exitCode = 1
