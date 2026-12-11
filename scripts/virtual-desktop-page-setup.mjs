import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const root = process.env.EAB_VD_APP_ROOT || 'D:/AI kaifa/EAB/packages/desktop'
const mod = await import(pathToFileURL(`${root}/virtual-desktop-manager.mjs`).href)
const manager = mod.createVirtualDesktopManager()
const name = `EAB-PageSetup-Compat-${Date.now()}`
const report = { desktopName: name, managerRoot: root, steps: [], verdict: 'failed' }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const saveFrame = async (file) => {
  const frame = await manager.frame(name, { mode: 'desktop', maxDimension: 1400 })
  if (frame.ok && frame.data) writeFileSync(file, Buffer.from(frame.data, 'base64'))
  return { ok: frame.ok, width: frame.width, height: frame.height, file }
}

try {
  await manager.create(name, {})
  await manager.launch(name, { target: 'C:/Windows/System32/notepad.exe' })
  await sleep(1800)
  const initial = await manager.status(name)
  const notepad = initial.windows.find((item) => item.className === 'Notepad')
  report.steps.push({ step: 'launch-notepad', ok: Boolean(notepad), window: notepad || null })
  if (!notepad) throw new Error('记事本窗口未出现')

  const setupCommand = await manager.menuCommand(name, { windowId: notepad.windowId, commandId: 5 })
  await sleep(1000)
  const opened = await manager.status(name)
  const dialog = opened.windows.find((item) => item.className === '#32770' && item.title === '页面设置')
  report.openFrame = await saveFrame('D:/AI kaifa/EAB/.eab-dev/virtual-page-setup-open.png')
  report.steps.push({ step: 'open-page-setup', ok: Boolean(dialog), menuCommand: setupCommand, dialog: dialog || null })
  if (!dialog) throw new Error('页面设置对话框未出现')

  const text = await manager.input(name, { kind: 'key', text: '12.5' })
  await sleep(300)
  const passed = Boolean(dialog && text.ok && text.inputWindowClass === 'Edit')
  report.steps.push({ step: 'type-without-clicking', ok: passed, text })
  report.afterFrame = await saveFrame('D:/AI kaifa/EAB/.eab-dev/virtual-page-setup-after.png')
  report.verdict = passed ? 'passed' : 'failed'
} catch (error) {
  report.error = String(error?.stack || error)
} finally {
  try { await manager.close(name) } catch (error) { report.closeError = String(error?.message || error) }
}
writeFileSync('D:/AI kaifa/EAB/.eab-dev/virtual-page-setup.json', JSON.stringify(report, null, 2))
console.log(JSON.stringify({ verdict: report.verdict, steps: report.steps, error: report.error || null }, null, 2))
if (report.verdict !== 'passed') process.exitCode = 1
