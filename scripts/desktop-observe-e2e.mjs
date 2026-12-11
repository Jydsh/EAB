/**
 * R3-B0/B2 桌面共享端到端探针。
 *
 * 只使用开发身份模式（`?as=`）和内存会话，不触发真实桌面抓帧；
 * 用来验证：创建 → SSE ready/frame/control/closed → 接管租约 → 输入入队/领取 → 释放后拒绝。
 *
 * 运行前提：本机服务以 `EAB_DEV_AUTH=1` 启动，且存在一个可登录员工。
 *   node scripts/desktop-observe-e2e.mjs
 * 可用环境变量覆盖：
 *   EAB_OBSERVE_BASE=http://127.0.0.1:8791
 *   EAB_OBSERVE_USER=u_01...
 */
import assert from 'node:assert/strict'

const BASE = String(process.env.EAB_OBSERVE_BASE || 'http://127.0.0.1:8791').replace(/\/+$/, '')
const USER = String(process.env.EAB_OBSERVE_USER || 'u_01M8RWN85WS2CEF1K6CJJF04DW')
const DEVICE = `e2e-${Date.now()}`
const DESKTOP = `E2E-VD-${Date.now()}`
// 1×1 PNG，足够验证 base64 往返和 <img> 可解码；真实共享由桌面端回传抓帧。
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='

function url(path) {
  return `${BASE}${path}`
}

function withActor(path) {
  return `${path}${path.includes('?') ? '&' : '?'}as=${encodeURIComponent(USER)}`
}

async function req(path, options = {}) {
  const response = await fetch(url(withActor(path)), {
    method: options.method || 'GET',
    headers: {
      accept: 'application/json',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.desktop ? { 'x-eab-desktop': '1', 'x-eab-desktop-device': DEVICE } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    cache: 'no-store',
  })
  const text = await response.text()
  let payload = null
  try { payload = text ? JSON.parse(text) : null } catch { /* 非 JSON 页面 */ }
  return { response, payload, text }
}

function parseEvent(block) {
  let type = 'message'
  let data = ''
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim()
    else if (line.startsWith('data:')) data += line.slice(5).trim()
  }
  return { type, data }
}

async function main() {
  const trace = (step) => console.error(`[e2e] ${step}`)
  trace('create')
  const created = await req('/api/desktop/observe/sessions', {
    method: 'POST',
    desktop: true,
    body: { desktopName: DESKTOP, ttlSec: 600 },
  })
  assert.equal(created.response.status, 200, `创建会话失败: ${created.text}`)
  const session = created.payload?.data?.session
  assert.ok(session?.id, '创建响应缺少 session.id')
  assert.equal(session.status, 'active')
  assert.match(session.viewerPath, /^\/observe\.html\?session=/)
  assert.equal(session.hasFrame, false)

  const page = await fetch(url(session.viewerPath))
  assert.equal(page.status, 200, '查看页应可公开打开')
  const pageText = await page.text()
  trace('page ok')
  assert.match(pageText, /EAB 共享桌面/)
  assert.match(pageText, /同账号可操作/)
  assert.match(pageText, /接管操作/)

  const sseController = new AbortController()
  const stream = await fetch(url(withActor(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/stream`)), {
    headers: { accept: 'text/event-stream' },
    signal: sseController.signal,
  })
  trace(`sse status=${stream.status}`)
  assert.equal(stream.status, 200, 'SSE 连接失败')
  assert.match(String(stream.headers.get('content-type')), /text\/event-stream/)

  const seen = []
  let pending = []
  const reader = stream.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  const readLoop = (async () => {
    while (!done) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      let idx = 0
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const event = parseEvent(block)
        if (!event.data) continue
        seen.push(event)
        for (const waiter of pending.splice(0)) waiter(event)
      }
    }
  })().catch(() => {})

  function waitFor(type, timeoutMs = 5_000) {
    const existing = seen.find((event) => event.type === type)
    if (existing) return existing
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 SSE ${type} 超时，已收到 ${seen.map((e) => e.type).join(',')}`)), timeoutMs)
      const waiter = (event) => {
        if (event.type !== type) return pending.push(waiter)
        clearTimeout(timer)
        resolve(event)
      }
      pending.push(waiter)
    })
  }

  const ready = await waitFor('ready')
  trace('ready')
  assert.equal(JSON.parse(ready.data).type, 'ready')

  const pushed = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/frame`, {
    method: 'POST',
    desktop: true,
    body: { data: PIXEL_PNG, mime: 'image/png', width: 1, height: 1 },
  })
  trace('frame pushed')
  assert.equal(pushed.response.status, 200, `推帧失败: ${pushed.text}`)
  assert.equal(pushed.payload?.data?.session?.frameCount, 1)

  const frameEvent = await waitFor('frame')
  trace('frame event')
  const framePayload = JSON.parse(frameEvent.data)
  assert.equal(framePayload.frame.mime, 'image/png')
  assert.equal(framePayload.frame.width, 1)
  assert.equal(framePayload.frame.data, PIXEL_PNG)

  const meta = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}`)
  assert.equal(meta.response.status, 200, `读取会话失败: ${meta.text}`)
  assert.equal(meta.payload?.data?.session?.frameCount, 1)
  assert.equal(meta.payload?.data?.session?.viewerCount, 1)
  assert.equal(meta.payload?.data?.session?.viewerPeak, 1)

  // B2 受控操作：单租约 -> 输入入队 -> 桌面设备领取 -> 释放后拒绝。
  const acquired = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/control`, {
    method: 'POST',
    body: { action: 'acquire', leaseMs: 60_000 },
  })
  trace('control acquired')
  assert.equal(acquired.response.status, 200, `接管操作失败: ${acquired.text}`)
  const token = String(acquired.payload?.data?.token || '')
  assert.ok(token.length > 20, '接管响应缺少操作 token')
  const controlEvent = await waitFor('control')
  assert.equal(JSON.parse(controlEvent.data).reason, 'acquired')

  const input = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/input`, {
    method: 'POST',
    headers: { 'x-eab-observe-control': token },
    body: { kind: 'pointer', action: 'move', xRatio: 0.5, yRatio: 0.5 },
  })
  trace('input queued')
  assert.equal(input.response.status, 200, `提交输入失败: ${input.text}`)

  const pulled = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/input/pull`, {
    method: 'POST',
    desktop: true,
  })
  trace('input pulled')
  assert.equal(pulled.response.status, 200, `领取输入失败: ${pulled.text}`)
  assert.equal(pulled.payload?.data?.inputs?.[0]?.action, 'move')
  assert.equal(pulled.payload?.data?.inputs?.[0]?.xRatio, 0.5)

  const released = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/control`, {
    method: 'POST',
    headers: { 'x-eab-observe-control': token },
    body: { action: 'release' },
  })
  trace('control released')
  assert.equal(released.response.status, 200, `释放操作失败: ${released.text}`)

  const inputAfter = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/input`, {
    method: 'POST',
    headers: { 'x-eab-observe-control': token },
    body: { kind: 'pointer', action: 'down' },
  })
  assert.equal(inputAfter.response.status, 409, '释放后输入应返回 409')

  const closed = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/close`, {
    method: 'POST',
    desktop: true,
    body: { reason: 'e2e' },
  })
  trace('close posted')
  assert.equal(closed.response.status, 200, `关闭会话失败: ${closed.text}`)
  const closedEvent = await waitFor('closed')
  trace('closed event')
  assert.ok(['e2e', 'closed'].includes(JSON.parse(closedEvent.data).reason))

  const after = await req(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}`)
  assert.equal(after.response.status, 200)
  assert.equal(after.payload?.data?.session?.status, 'closed')

  const streamAgain = await fetch(url(withActor(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}/stream`)), {
    headers: { accept: 'text/event-stream' },
  })
  assert.equal(streamAgain.status, 409, '已关闭会话的 SSE 应返回 409')

  // 另一个账号不能读取同一会话。
  const other = 'u_dingtalk_065925562420023596'
  const foreign = await fetch(url(`/api/desktop/observe/sessions/${encodeURIComponent(session.id)}?as=${encodeURIComponent(other)}`), {
    headers: { accept: 'application/json' },
  })
  assert.equal(foreign.status, 403, '跨账号读取应返回 403')

  done = true
  sseController.abort()
  await readLoop

  return {
    ok: true,
    sessionId: session.id,
    viewerPath: session.viewerPath,
    events: seen.map((event) => event.type),
    frameBytes: PIXEL_PNG.length,
    closedStatus: after.payload.data.session.status,
    foreignStatus: foreign.status,
  }
}

main()
  .then((result) => {
    console.log(JSON.stringify(result))
    process.exit(0)
  })
  .catch((error) => {
    console.error(JSON.stringify({ ok: false, error: String(error?.message || error) }))
    process.exit(1)
  })
