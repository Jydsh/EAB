import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const appRoot = process.env.EAB_VD_APP_ROOT || 'D:/AI kaifa/EAB/packages/desktop'
const mod = await import(pathToFileURL(`${appRoot}/virtual-desktop-manager.mjs`).href)
const mgr = mod.createVirtualDesktopManager()
const outDir = 'D:/AI kaifa/EAB/.eab-dev'
const durationSeconds = Math.max(5, Number(process.env.EAB_VD_SOAK_SECONDS) || 600)
const sampleIntervalMs = Math.max(500, Number(process.env.EAB_VD_SOAK_INTERVAL_MS) || 1000)
const name = `EAB-Soak-${Date.now()}`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const notepad = 'C:/Windows/System32/notepad.exe'
const paint = 'C:/Windows/System32/mspaint.exe'

function mb(bytes) {
  return Number((Number(bytes || 0) / 1024 / 1024).toFixed(1))
}

const result = {
  appRoot,
  desktopName: name,
  durationSeconds,
  sampleIntervalMs,
  startedAt: new Date().toISOString(),
  samples: [],
  errors: [],
  summary: null,
  verdict: 'failed',
}

try {
  await mgr.create(name, {})
  await mgr.launch(name, { target: notepad, arguments: '' })
  await sleep(1200)
  await mgr.launch(name, { target: paint, arguments: '' })
  await sleep(2500)
  const startedAt = Date.now()
  for (let index = 0; index < durationSeconds; index += 1) {
    const tickAt = Date.now()
    const sample = {
      index,
      seconds: Number(((tickAt - startedAt) / 1000).toFixed(1)),
    }
    try {
      const stats = await mgr.stats(name)
      sample.cpuPercent = Number(stats.cpuPercent || 0)
      sample.memoryMB = mb(stats.memoryBytes)
      sample.processCount = Number(stats.processCount || 0)
      sample.windowCount = Number(stats.windowCount || 0)
    } catch (error) {
      sample.statsError = String(error?.message || error)
      result.errors.push({ at: sample.seconds, kind: 'stats', error: sample.statsError })
    }
    try {
      const frameStart = Date.now()
      const frame = await mgr.frame(name, { mode: 'desktop', maxDimension: 1400 })
      sample.frameMs = Date.now() - frameStart
      sample.frameOk = frame.ok === true
      sample.frameBytes = frame.data ? Buffer.byteLength(frame.data, 'base64') : 0
      sample.unavailableWindows = Array.isArray(frame.unavailableWindows) ? frame.unavailableWindows.length : 0
      if (!sample.frameOk) result.errors.push({ at: sample.seconds, kind: 'frame', error: frame.error || 'frame not ok' })
    } catch (error) {
      sample.frameOk = false
      sample.frameBytes = 0
      sample.frameMs = sampleIntervalMs
      result.errors.push({ at: sample.seconds, kind: 'frame', error: String(error?.message || error) })
    }
    result.samples.push(sample)
    const wait = sampleIntervalMs - (Date.now() - tickAt)
    if (wait > 0) await sleep(wait)
  }
  const samples = result.samples
  const cpu = samples.filter((item) => Number.isFinite(item.cpuPercent)).map((item) => item.cpuPercent)
  const memory = samples.filter((item) => Number.isFinite(item.memoryMB)).map((item) => item.memoryMB)
  const frames = samples.filter((item) => item.frameOk)
  const frameMs = frames.filter((item) => Number.isFinite(item.frameMs)).map((item) => item.frameMs).sort((a, b) => a - b)
  const percentile = (list, p) => (list.length ? list[Math.min(list.length - 1, Math.floor((list.length - 1) * p))] : 0)
  const firstMemory = memory[0] || 0
  const lastMemory = memory[memory.length - 1] || 0
  result.summary = {
    samples: samples.length,
    elapsedSeconds: samples.length ? samples[samples.length - 1].seconds : 0,
    cpuAvg: cpu.length ? Number((cpu.reduce((sum, value) => sum + value, 0) / cpu.length).toFixed(1)) : 0,
    cpuMax: cpu.length ? Math.max(...cpu) : 0,
    memoryStartMB: firstMemory,
    memoryEndMB: lastMemory,
    memoryMaxMB: memory.length ? Math.max(...memory) : 0,
    memoryGrowthMB: Number((lastMemory - firstMemory).toFixed(1)),
    windowCountLast: samples[samples.length - 1]?.windowCount || 0,
    frameCount: frames.length,
    frameRate: Number((frames.length / Math.max(1, result.samples.length ? result.samples[result.samples.length - 1].seconds : 1)).toFixed(2)),
    frameBytesAvg: frames.length ? Math.round(frames.reduce((sum, item) => sum + (item.frameBytes || 0), 0) / frames.length) : 0,
    frameMsAvg: frameMs.length ? Math.round(frameMs.reduce((sum, value) => sum + value, 0) / frameMs.length) : 0,
    frameMsP95: percentile(frameMs, 0.95),
    unavailableFrames: samples.filter((item) => (item.unavailableWindows || 0) > 0).length,
  }
  const failures = result.errors.length + samples.filter((item) => item.frameOk !== true || item.statsError).length
  result.verdict = failures === 0 && frames.length >= Math.floor(durationSeconds * 0.9) ? 'passed' : 'failed'
} catch (error) {
  result.errors.push({ kind: 'fatal', error: String(error?.message || error) })
} finally {
  try { await mgr.close(name) } catch {}
  result.finishedAt = new Date().toISOString()
  writeFileSync(`${outDir}/virtual-soak.json`, JSON.stringify(result, null, 2))
  console.log(JSON.stringify({
    verdict: result.verdict,
    desktopName: result.desktopName,
    durationSeconds: result.durationSeconds,
    summary: result.summary,
    errors: result.errors.slice(0, 10),
    result: `${outDir}/virtual-soak.json`,
  }, null, 2))
  if (result.verdict !== 'passed') process.exitCode = 1
}
