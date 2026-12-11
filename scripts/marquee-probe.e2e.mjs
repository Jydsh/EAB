// 复现会话标题跑马灯：真实 CSS + 从 chat.js 抽出的同步函数，量阈值与动画状态。
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const PUB = fileURLToPath(new URL('../packages/server/public', import.meta.url))
const OUT = 'C:\\Users\\shq\\AppData\\Local\\Temp\\eab-rail-audit'
mkdirSync(OUT, { recursive: true })

const js = readFileSync(join(PUB, 'chat.js'), 'utf8').replace(/\r\n/g, '\n')
const grab = (name) => {
  const i = js.indexOf(`function ${name}(`)
  if (i < 0) throw new Error(`fn ${name} not found`)
  return js.slice(i)
}
// 抽出 titleAvailableWidth（到下一个顶层注释块前）与 syncSessionTitleMarquees（到 ensureSessionTitleViewObserver 前）
const helperSrc = (() => {
  const start = js.indexOf('function titleAvailableWidth(wrap)')
  const end = js.indexOf('/** DOM 渲染后按真实宽度', start)
  return js.slice(start, end)
})()
const syncSrc = (() => {
  const start = js.indexOf('function syncSessionTitleMarquees(')
  const end = js.indexOf('let sessionTitleMarqueeResizeFrame', start)
  return js.slice(start, end)
})()

let html = readFileSync(join(PUB, 'chat.html'), 'utf8')
html = html.replace(/<script[\s\S]*?<\/script>/g, '')
html = html.replace(/href="\/([^"?]+\.css)(?:\?[^"]*)?"/g, 'href="$1"')
for (const f of ['app.css', 'chat.css', 'theme.css', 'ui-motion.css', 'ui-overlay.css', 'boot-splash.css']) {
  const src = join(PUB, f)
  if (existsSync(src)) copyFileSync(src, join(OUT, f))
}

const row = (title, variant) => `<div class="side-session" data-session="${variant}">
  <button class="side-session-main" type="button" data-open="${variant}">
    <span class="side-session-icon side-session-drag" draggable="true" aria-hidden="true"></span>
    <span class="side-session-title-wrap" data-session-title-wrap><span class="session-title-track" data-session-title-track><span class="side-session-title session-title-copy">${title}</span><span class="side-session-title session-title-copy session-title-copy-dup" aria-hidden="true">${title}</span></span></span>
  </button>
  <div class="side-session-actions" aria-label="会话操作">
    <button class="session-row-action session-pin-action" type="button">pin</button>
    <button class="session-row-action session-more-action" type="button">more</button>
  </div>
</div>`

const fixture = `
<div id="side-sessions" class="side-sessions" style="width:260px;margin:12px">
  ${row('模式自检：只回一句「执行模式默认生效」，不要调用任何工具，只输出结论', 'a')}
  ${row('你本机装了哪些能力包？把清单和版本列出来', 'b')}
</div>
<script>
function ensureSessionTitleViewObserver() {}
${helperSrc}
${syncSrc}
syncSessionTitleMarquees(document);
window.__probe = true;
</script>`
html = html.replace('</body>', `${fixture}</body>`)
writeFileSync(join(OUT, 'marquee-fixture.html'), html)

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const profile = mkdtempSync(join(tmpdir(), 'eab-mq-'))
const port = 9400 + Math.floor(Math.random() * 300)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const child = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank'], { stdio: 'ignore' })

async function browserWs() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
      if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl
    } catch { /* 等待 */ }
    await sleep(300)
  }
  throw new Error('debug port not up')
}
const ws = new WebSocket(await browserWs())
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
const pending = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result) }
}
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  seq += 1
  const id = seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
})
const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Runtime.enable', {}, sessionId)
await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 420, deviceScaleFactor: 1, mobile: false }, sessionId)
await send('Emulation.setEmulatedMedia', { prefersReducedMotion: 'no-preference' }, sessionId)
await send('Page.navigate', { url: 'file:///' + join(OUT, 'marquee-fixture.html').replace(/\\/g, '/') }, sessionId)
await sleep(1500)

const measure = `(() => {
  const out = []
  document.querySelectorAll('[data-session-title-wrap]').forEach((wrap) => {
    const track = wrap.querySelector('[data-session-title-track]')
    const copy = wrap.querySelector('.session-title-copy:not(.session-title-copy-dup)')
    const actions = wrap.closest('.side-session').querySelector('.side-session-actions')
    const ar = actions.getBoundingClientRect()
    const rr = wrap.closest('.side-session').getBoundingClientRect()
    const reserved = ar.width + Math.max(0, rr.right - ar.right)
    const avail = Math.max(0, wrap.clientWidth - reserved)
    const cs = getComputedStyle(track)
    out.push({
      wrapW: wrap.clientWidth, reserved, avail, textW: +copy.getBoundingClientRect().width.toFixed(1),
      overflow: wrap.classList.contains('is-overflowing'),
      dur: track.style.getPropertyValue('--title-marquee-duration'),
      animName: cs.animationName, animDuration: cs.animationDuration,
    })
  })
  return out
})()`
const rest = (await send('Runtime.evaluate', { expression: measure, returnByValue: true }, sessionId)).result.value
console.log('REST', JSON.stringify(rest, null, 1))

// 真实鼠标悬停第一行
const pos = (await send('Runtime.evaluate', { expression: `(() => { const b = document.querySelector('.side-session').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } })()`, returnByValue: true }, sessionId)).result.value
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y, button: 'none' }, sessionId)
await sleep(320)
const hover = (await send('Runtime.evaluate', { expression: measure, returnByValue: true }, sessionId)).result.value
console.log('HOVER', JSON.stringify(hover, null, 1))

const diag = `(() => {
  const row = document.querySelector('.side-session')
  const track = row.querySelector('.session-title-track')
  return {
    rowHover: row.matches(':hover'),
    selectorMatch: document.querySelector('.side-session:hover .side-session-title-wrap.is-overflowing .session-title-track') === track,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    wrapClass: row.querySelector('[data-session-title-wrap]').className,
  }
})()`
const diagRest = (await send('Runtime.evaluate', { expression: diag, returnByValue: true }, sessionId)).result.value
console.log('DIAG REST', JSON.stringify(diagRest))
await sleep(120)
const diagHover = (await send('Runtime.evaluate', { expression: diag, returnByValue: true }, sessionId)).result.value
console.log('DIAG HOVER', JSON.stringify(diagHover))

child.kill()
process.exit(0)