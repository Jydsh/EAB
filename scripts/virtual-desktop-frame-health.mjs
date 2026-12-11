import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const projectRoot = process.env.EAB_VD_PROJECT_ROOT || 'D:/AI kaifa/EAB'
const appRoot = process.env.EAB_VD_APP_ROOT || `${projectRoot}/packages/desktop`
const outDir = `${projectRoot}/.eab-dev`
const reportPath = `${outDir}/virtual-frame-health.json`
const stateScript = `${projectRoot}/scripts/virtual-desktop-frame-health-state.ps1`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const result = { appRoot, verdict: 'failed', stateTest: null, steps: [], healthChecks: [] }

try {
  const stateRun = spawnSync('pwsh', ['-NoProfile', '-File', stateScript], { encoding: 'utf8' })
  result.stateTest = {
    status: stateRun.status,
    stdout: String(stateRun.stdout || '').trim(),
    stderr: String(stateRun.stderr || '').trim(),
  }
  if (stateRun.status !== 0) throw new Error(`状态机测试失败：${result.stateTest.stderr || result.stateTest.stdout}`)

  const mod = await import(pathToFileURL(`${appRoot}/virtual-desktop-manager.mjs`).href)
  const mgr = mod.createVirtualDesktopManager()
  const name = `EAB-FrameHealth-${Date.now()}`
  result.name = name
  try {
    const created = await mgr.create(name, {})
    result.steps.push({ step: 'create', response: created })
    await sleep(600)

    let status = await mgr.status(name)
    result.steps.push({ step: 'status-empty', response: status })
    result.healthChecks.push({
      step: 'status-empty',
      frameState: status.frameState,
      failureStreak: status.frameFailureStreak,
      threshold: status.frameFailureThreshold,
    })
    if (status.frameState !== 'ready' || Number(status.frameFailureStreak) !== 0) {
      throw new Error(`空桌面状态不是 ready/0：${JSON.stringify(status.frameState)}/${status.frameFailureStreak}`)
    }

    const emptyFrame = await mgr.frame(name, { mode: 'desktop', maxDimension: 700 })
    result.steps.push({ step: 'frame-empty', response: { ...emptyFrame, data: emptyFrame.data ? `<${emptyFrame.data.length} chars>` : '' } })
    result.healthChecks.push({
      step: 'frame-empty',
      ok: emptyFrame.ok,
      frameState: emptyFrame.frameState,
      failureStreak: emptyFrame.frameFailureStreak,
    })
    if (emptyFrame.frameState !== 'ready') throw new Error(`空桌面抓帧后状态不是 ready：${JSON.stringify(emptyFrame.frameState)}`)

    const fixture = `${outDir}/frame-health-note.txt`
    writeFileSync(fixture, 'EAB frame health\n')
    await mgr.launch(name, { target: fixture })
    await sleep(1800)
    status = await mgr.status(name)
    const notepad = status.windows.find((w) => w.className === 'Notepad')
    if (!notepad) throw new Error('没有找到记事本窗口')
    result.steps.push({ step: 'status-notepad', response: { ...status, windows: status.windows.map((w) => ({ windowId: w.windowId, className: w.className, title: w.title })) } })

    const frame = await mgr.frame(name, { mode: 'desktop', maxDimension: 700 })
    result.steps.push({ step: 'frame-notepad', response: { ...frame, data: frame.data ? `<${frame.data.length} chars>` : '' } })
    result.healthChecks.push({
      step: 'frame-notepad',
      ok: frame.ok,
      frameState: frame.frameState,
      failureStreak: frame.frameFailureStreak,
      unavailable: Array.isArray(frame.unavailableWindows) ? frame.unavailableWindows.length : 0,
    })
    if (!frame.ok || !frame.data) throw new Error(`记事本抓帧失败：${JSON.stringify(frame)}`)
    if (frame.frameState !== 'ready' && frame.frameState !== 'degraded') {
      throw new Error(`记事本抓帧状态异常：${frame.frameState}`)
    }

    status = await mgr.status(name)
    result.healthChecks.push({
      step: 'status-after-frame',
      frameState: status.frameState,
      failureStreak: status.frameFailureStreak,
    })
    result.verdict = 'passed'
  } finally {
    try { await mgr.close(name) } catch {}
  }
} catch (error) {
  result.error = String(error?.stack || error)
} finally {
  writeFileSync(reportPath, JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  if (result.verdict !== 'passed') process.exitCode = 1
}
