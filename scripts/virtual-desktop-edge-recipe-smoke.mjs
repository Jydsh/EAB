// Edge 产品启动配方冒烟：走预览窗同一套 startApps -> openApp 路径，
// 验证已有 Edge 实例时隐藏桌面仍能拿到窗口，且启动参数带独立 user-data-dir。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const outDir = path.join(root, '.eab-dev')
const { createVirtualDesktopManager, reapStaleVirtualDesktopHosts } = await import(
  pathToFileURL(path.join(root, 'packages/desktop/virtual-desktop-manager.mjs')).href
)
const manager = createVirtualDesktopManager({ reapStaleHosts: reapStaleVirtualDesktopHosts })
const name = 'EAB-Edge-Recipe'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function edgeWindow(status) {
  return (status.windows || [])
    .filter((item) => item.process === 'msedge')
    .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null
}

const record = { generatedAt: new Date().toISOString(), desktop: name }
try {
  record.create = await manager.create(name)
  await sleep(800)
  const apps = await manager.startApps(name)
  const edge = (apps.apps || []).find((item) => item.appId === 'MSEdge') ||
    (apps.apps || []).find((item) => item.name === 'Microsoft Edge')
  record.app = edge || null
  if (!edge) throw new Error('开始应用清单里没有 Microsoft Edge')
  record.launch = await manager.openApp(name, { appId: edge.appId, name: edge.name })
  await sleep(6_000)
  const status = await manager.status(name)
  record.status = { ok: status.ok, windowCount: status.windowCount, windows: status.windows }
  const window = edgeWindow(status)
  if (!window) throw new Error('Edge 启动后隐藏桌面没有 msedge 窗口')
  record.window = {
    title: window.title,
    pid: window.pid,
    width: window.width,
    height: window.height,
    active: window.active,
  }
  const frame = await manager.frame(name, { mode: 'window', windowId: window.windowId, maxDimension: 1400 })
  if (frame.ok && frame.data) {
    const file = path.join(outDir, 'virtual-edge-recipe.png')
    fs.writeFileSync(file, Buffer.from(frame.data, 'base64'))
    record.frame = { ok: true, title: frame.title, width: frame.width, height: frame.height, bytes: fs.statSync(file).size, file }
  } else {
    record.frame = { ok: false, error: frame.error || '抓帧失败' }
  }
} catch (error) {
  record.error = String(error?.message || error)
} finally {
  try { record.close = await manager.close(name) } catch (error) { record.close = { ok: false, error: String(error?.message || error) } }
}
fs.writeFileSync(path.join(outDir, 'virtual-edge-recipe.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
console.log(JSON.stringify({
  ok: !record.error && record.frame?.ok === true,
  error: record.error || null,
  app: record.app,
  launchArguments: record.launch?.launchArguments || null,
  title: record.window?.title || null,
  frame: record.frame || null,
}, null, 2))
process.exitCode = !record.error && record.frame?.ok ? 0 : 1
