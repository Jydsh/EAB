import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PUB = fileURLToPath(new URL('../packages/server/public', import.meta.url))
const OUT = 'C:\\Users\\shq\\AppData\\Local\\Temp\\eab-rail-audit'
const W = Number(process.argv[2] || 1498)
const H = Number(process.argv[3] || 1305)
const N = Number(process.argv[4] || 12)

mkdirSync(OUT, { recursive: true })

// ---- 1. 抽取真实 rail 逻辑（从 THREAD_RAIL 常量到 initThreadRail() 结束） ----
const js = readFileSync(join(PUB, 'chat.js'), 'utf8').replace(/\r\n/g, '\n')
const startMark = 'const THREAD_RAIL = {'
const endMark = 'initThreadRail()\n\nboot()'
const si = js.indexOf(startMark)
const ei = js.indexOf(endMark, si)
if (si < 0 || ei < 0) throw new Error('rail block markers not found')
const railCode = js.slice(si, ei)
console.log('rail code bytes', railCode.length, 'lines', railCode.split('\n').length)

// ---- 2. 真实 HTML 去脚本 ----
let html = readFileSync(join(PUB, 'chat.html'), 'utf8')
html = html.replace(/<script[\s\S]*?<\/script>/g, '')
html = html.replace(/href="\/([^"?]+\.css)(?:\?[^"]*)?"/g, 'href="$1"')
const cssFiles = ['app.css', 'chat.css', 'theme.css', 'ui-motion.css', 'ui-overlay.css', 'boot-splash.css']
for (const f of cssFiles) {
  const src = join(PUB, f)
  if (existsSync(src)) copyFileSync(src, join(OUT, f))
}

// ---- 3. 造假消息 ----
const texts = [
  ['ai', '先把 Nginx 反向代理这一段拆开说：本地 8787 端口跑的是 Node 服务，前面挂一层 Nginx 才能在浏览器里走 https。配置里 listen 443 ssl 之后，proxy_pass 指向 http://127.0.0.1:8787，同时要转发 Upgrade 头，否则 WebSocket 的流式回复会静默断线。'],
  ['me', 'Nginx 本地端口代理配置怎么弄？我想让局域网里的同事也能访问。'],
  ['ai', '局域网访问要再补两件事：一是 listen 0.0.0.0:443 而不是 127.0.0.1，二是 Windows 防火墙放行 443。证书用自签就行，把根证书分发给同事装一次，浏览器就不会红脸了。'],
  ['ai', '再补一个容易踩的点：proxy_buffering 必须关掉，否则 SSE 的 token 会被 Nginx 攒成一批再吐，前端看起来就是一句话憋三秒突然刷一整段。'],
  ['me', '那 WebSocket 和 SSE 我该选哪个？'],
  ['ai', 'EAB 现在的对话接口是 SSE，好处是断线可重连、走 HTTP 不用额外升级。WebSocket 更适合双向的终端流。两者在 Nginx 上都要关 buffering，SSE 还要加 proxy_read_timeout 拉长到 1h。'],
  ['ai', '顺手给一份最小可用配置：server { listen 443 ssl; ssl_certificate ...; location / { proxy_pass http://127.0.0.1:8787; proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; proxy_buffering off; proxy_read_timeout 3600s; } }'],
  ['me', '这个配置能直接抄吗？我端口想换成 9443。'],
  ['ai', '可以，把 listen 443 ssl 改成 listen 9443 ssl，证书路径按你的实际位置填。注意 nginx -t 先验一遍再 reload，别 -s reload 到半截配置。'],
  ['ai', '另外局域网里如果有同名 hostname 冲突，建议直接走 IP 访问，SSL 会报证书不匹配——自签证书里把 IP 写进 SAN 就没事了。'],
  ['me', '好，先这样试试。'],
  ['ai', '试完把 nginx 的 error.log 尾巴贴给我，常见就是 502（Node 没起）和 400（Host 头不对）。'],
]
const msgs = []
for (let i = 0; i < N; i += 1) {
  const [role, text] = texts[i % texts.length]
  const inner = role === 'me'
    ? `<div class="bubble">${text}</div>`
    : `<div class="bubble"><div class="answer-text"><p>${text}</p><p>第 ${i + 1} 条，用来把对话拉长，方便看刻度的分布。</p></div></div>`
  msgs.push(`<div class="msg ${role}">${inner}<div class="msg-time">10:${String(10 + i).padStart(2, '0')}</div></div>`)
}

const payload = `
<script>
window.unpinThreadFromBottom = function () {};
(function () {
  var thread = document.getElementById('thread');
  var empty = document.getElementById('chat-empty');
  if (empty) empty.remove();
  thread.innerHTML = ${JSON.stringify(msgs.join('\n'))};
  window.__fixture = true;
})();
${railCode}
initThreadRail();
window.__railState = threadRailState;
window.__adapter = threadRailState.adapter;
window.__railReady = true;
</script>
`
html = html.replace('</body>', `${payload}</body>`)
writeFileSync(join(OUT, 'fixture.html'), html)
console.log('fixture written', join(OUT, 'fixture.html'))

// ---- 4. Chrome headless 渲染 + 量测 ----
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const profile = mkdtempSync(join(tmpdir(), 'eab-audit-'))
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
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: false }, sessionId)
await send('Page.navigate', { url: 'file:///' + join(OUT, 'fixture.html').replace(/\\/g, '/') }, sessionId)
await sleep(2400)

// 交互前的干净截图
const cleanShot = await send('Page.captureScreenshot', { format: 'png' }, sessionId)
writeFileSync(join(OUT, `rail-clean-${W}x${H}.png`), Buffer.from(cleanShot.data, 'base64'))
const cleanRail = (await send('Runtime.evaluate', { expression: `(() => { const r = document.getElementById('thread-rail').getBoundingClientRect(); return { left: r.left, top: r.top, height: r.height }; })()`, returnByValue: true }, sessionId)).result.value
const cleanClip = await send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, cleanRail.left - 60), y: cleanRail.top, width: 260, height: Math.max(1, Math.min(cleanRail.height, 760)), scale: 2 } }, sessionId)
writeFileSync(join(OUT, `rail-clean-crop-${W}x${H}.png`), Buffer.from(cleanClip.data, 'base64'))

// 悬停预览卡截图（用真实鼠标移动，这样 CSS :hover 才会生效）
const hoverPos = (await send('Runtime.evaluate', { expression: `(() => { const t = document.querySelectorAll('.thread-rail-tick'); const el = t[Math.min(20, t.length - 1)]; const r = el.getBoundingClientRect(); return { x: r.left + 6, y: r.top + r.height / 2 }; })()`, returnByValue: true }, sessionId)).result.value
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverPos.x, y: hoverPos.y, button: 'none' }, sessionId)
await sleep(320)
const tipShot = await send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, cleanRail.left - 30), y: Math.max(0, hoverPos.y - 150), width: 460, height: 320, scale: 2 } }, sessionId)
writeFileSync(join(OUT, `rail-tip-${W}x${H}.png`), Buffer.from(tipShot.data, 'base64'))
const hoverBar = (await send('Runtime.evaluate', { expression: `(() => { const t = Array.from(document.querySelectorAll('.thread-rail-tick')); const i = Math.min(20, t.length - 1); const around = []; for (let k = i - 4; k <= i + 4; k += 1) { if (t[k]) { const s = getComputedStyle(t[k], '::before'); around.push({ d: k - i, w: s.width, h: s.height, c: s.backgroundColor }) } } const act = t.find((x) => x.classList.contains('is-active')); const actStyle = act ? (() => { const s = getComputedStyle(act, '::before'); return s.width + '/' + s.height + '/' + s.backgroundColor })() : 'none'; return { hovered: t[i].matches(':hover'), hasSupport: CSS.supports('selector(:has(+ a))'), around, active: actStyle }; })()`, returnByValue: true }, sessionId)).result.value
console.log('hover bar:', JSON.stringify(hoverBar))
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4, button: 'none' }, sessionId)
await send('Runtime.evaluate', { expression: `(() => { document.querySelectorAll('.thread-rail-tick').forEach((el) => el.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }))); return true })()`, returnByValue: true }, sessionId)

const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId)
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text))
  return r.result.value
}

const report = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const rail = q('#thread-rail');
  const stage = q('#chat-stage');
  const thread = q('#thread');
  const track = q('#thread-rail-track');
  const state = window.__railState;
  const adapter = window.__adapter;
  const res = { viewport: [innerWidth, innerHeight], railReady: !!window.__railReady, messages: adapter.getMessageCount() };
  // 测试用：把正文的 scroll-behavior 改成 auto，让程序化赋值立即生效，
  // 否则 CSS 的 smooth 会让每次 scrollTop 赋值都变成动画，量不准。
  thread.style.scrollBehavior = 'auto';

  const rr = rail.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  const tr = thread.getBoundingClientRect();
  res.railVisible = rail.classList.contains('is-visible');
  res.railBox = { left: +rr.left.toFixed(1), top: +rr.top.toFixed(1), width: +rr.width.toFixed(1), height: +rr.height.toFixed(1) };
  res.railLeftMinusStageLeft = +(rr.left - sr.left).toFixed(2);

  // ---- 刻度几何（只看当前窗口里的刻度） ----
  const ticks = qa('.thread-rail-tick');
  res.tickDom = { rendered: ticks.length, pool: state.pool.length, messages: adapter.getMessageCount(), modelCount: state.model.count };
  if (!ticks.length) return res;
  const geom = ticks.map((t) => {
    const p = getComputedStyle(t, '::before');
    const b = t.getBoundingClientRect();
    return { i: Number(t.dataset.index), cy: +(b.top + b.height / 2).toFixed(2), hitW: +b.width.toFixed(1), hitH: +b.height.toFixed(1), tickW: parseFloat(p.width), tickH: parseFloat(p.height), color: p.backgroundColor, active: t.classList.contains('is-active') };
  });
  res.firstTick = geom[0];
  res.lastTick = geom[geom.length - 1];
  res.activeTick = geom.find((g) => g.active) || null;
  res.spacing = +(geom[1].cy - geom[0].cy).toFixed(2);
  const spacings = [];
  for (let i = 1; i < geom.length; i += 1) spacings.push(+(geom[i].cy - geom[i - 1].cy).toFixed(2));
  res.spacingUniform = Math.max(...spacings) - Math.min(...spacings) < 0.6;
  res.tickSizeNormal = [geom[0].tickW, geom[0].tickH];
  res.tickSizeActive = res.activeTick ? [res.activeTick.tickW, res.activeTick.tickH] : null;
  res.activeColor = res.activeTick ? res.activeTick.color : null;
  res.normalColor = geom[0].color;
  // 整列几何（不受窗口影响）：首条 cy / 末条 cy / 列中心 与 轨道中心
  const model = state.model;
  res.column = {
    step: model.step, offset: model.offset, count: model.count, listHeight: Math.round(model.listHeight),
    firstCy: +(rr.top + model.offset).toFixed(1),
    lastCy: +(rr.top + model.offset + (model.count - 1) * model.step).toFixed(1),
  };
  res.columnCenter = +((res.column.firstCy + res.column.lastCy) / 2).toFixed(2);
  res.railCenter = +(rr.top + rr.height / 2).toFixed(2);
  res.scroll = { scrollTop: +thread.scrollTop.toFixed(1), scrollHeight: thread.scrollHeight, clientHeight: thread.clientHeight };

  // ---- 悬停预览：延迟出卡 + 不溢出 ----
  const tip = q('#thread-rail-tip');
  const target = ticks[Math.min(6, ticks.length - 1)];
  target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  await sleep(70);
  res.tipDelay = { hiddenAt70ms: tip.hidden };
  await sleep(160);
  const tipRect = tip.getBoundingClientRect();
  res.tip = {
    visibleAt230ms: !tip.hidden,
    text: (tip.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 90),
    box: { left: +tipRect.left.toFixed(1), top: +tipRect.top.toFixed(1), width: +tipRect.width.toFixed(1), height: +tipRect.height.toFixed(1) },
    inViewport: tipRect.left >= 0 && tipRect.top >= 0 && tipRect.right <= innerWidth && tipRect.bottom <= innerHeight,
  };
  // Esc 关闭
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(40);
  res.escClosesTip = tip.hidden;
  target.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));

  // ---- 点击跳转精度 ----
  const jumpTick = ticks[Math.min(9, ticks.length - 1)];
  const jumpIndex = Number(jumpTick.dataset.index);
  const msgIndex = state.indices[jumpIndex];
  const before = thread.scrollTop;
  jumpTick.click();
  await sleep(1400);
  const wantTop = Math.max(0, Math.min(thread.scrollHeight - thread.clientHeight, adapter.getItemOffset(msgIndex) - 14))
  res.jump = {
    tick: jumpIndex,
    msgIndex,
    before: +before.toFixed(1),
    after: +thread.scrollTop.toFixed(1),
    targetOffset: +adapter.getItemOffset(msgIndex).toFixed(1),
    wantTop: +wantTop.toFixed(1),
    errorVsStart: +(thread.scrollTop - wantTop).toFixed(1),
    msgCenterY: +(((adapter.getItemOffset(msgIndex) + adapter.getItemHeight(msgIndex) / 2) - thread.scrollTop)).toFixed(1),
    activeNow: state.active,
  };

  // ---- 滚轮：先滚刻度条再接力正文 ----
  const beforeWheel = thread.scrollTop;
  track.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true }));
  await sleep(180);
  res.wheel = { before: +beforeWheel.toFixed(1), after: +thread.scrollTop.toFixed(1) };

  // ---- 滚动路径零量测 + rAF 合并 ----
  {
    const orig = Element.prototype.getBoundingClientRect;
    let msgRectReads = 0;
    Element.prototype.getBoundingClientRect = function () {
      if (this.classList && this.classList.contains('msg')) msgRectReads += 1;
      return orig.call(this);
    };
    const max = thread.scrollHeight - thread.clientHeight;
    const t0 = performance.now();
    // 模拟 120 次连续滚动事件（真实滚轮一帧可能派发多次）
    for (let k = 0; k < 120; k += 1) {
      thread.scrollTop = Math.round(max * (k / 120));
      thread.dispatchEvent(new Event('scroll'));
    }
    const tDispatch = performance.now() - t0;
    await sleep(60);
    Element.prototype.getBoundingClientRect = orig;
    res.perf = {
      msgRectReadsDuringScroll: msgRectReads,
      dispatchMs: +tDispatch.toFixed(2),
    };
  }

  // ---- 1000 条级别的窗口化证据已经在 tickDom 里；这里再验回收 ----
  if (track.scrollHeight - track.clientHeight > 1) {
    const countBefore = qa('.thread-rail-tick').length;
    const firstEl = qa('.thread-rail-tick')[0];
    const firstIndex = Number(firstEl.dataset.index);
    // 模拟指针停在刻度条上：暂停“跟随”，否则当前刻度会把刻度条拉回去
    state.hovering = true;
    track.scrollTop = Math.min(track.scrollHeight - track.clientHeight, 900);
    await sleep(150);
    const countAfter = qa('.thread-rail-tick').length;
    state.hovering = false;
    res.recycle = {
      countBefore, countAfter,
      firstIndex,
      firstElStillInDom: firstEl.isConnected,
      bounded: countAfter <= countBefore + 10,
      rangeAfter: [Math.min(...qa('.thread-rail-tick').map((el) => Number(el.dataset.index))), Math.max(...qa('.thread-rail-tick').map((el) => Number(el.dataset.index)))],
    };
  }

  // ---- 刻度条滚动 vs 正文：不该带动正文 ----
  if (track.scrollHeight - track.clientHeight > 1) {
    track.scrollTop = 300;
    await sleep(80);
    const railBefore = track.scrollTop;
    const threadTop = thread.scrollTop;
    track.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true }));
    const midFrame = [];
    for (let i = 0; i < 4; i += 1) {
      await sleep(24);
      midFrame.push(+track.scrollTop.toFixed(1));
    }
    await sleep(220);
    res.railWheel = {
      railBefore: +railBefore.toFixed(1),
      railAfter: +track.scrollTop.toFixed(1),
      threadBefore: +threadTop.toFixed(1),
      threadAfter: +thread.scrollTop.toFixed(1),
      smoothFrames: midFrame,
      firstFrameJumped: Math.abs(midFrame[0] - railBefore) > 6,
    };
    track.scrollTop = track.scrollHeight - track.clientHeight;
    await sleep(80);
    const t2 = thread.scrollTop;
    track.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true }));
    await sleep(200);
    res.railWheelHandoff = { threadBefore: +t2.toFixed(1), threadAfter: +thread.scrollTop.toFixed(1), threadBlocked: Math.abs(thread.scrollTop - t2) < 1 };
    track.scrollTop = 0;
  }

  // ---- 滚刻度：尺子滑动期间收卡、正文不动、停稳后悬停照常出卡 ----
  {
    await sleep(700);
    track.scrollTop = 300;
    await sleep(80);
    const ticksNow = qa('.thread-rail-tick');
    const mid = ticksNow[Math.floor(ticksNow.length / 2)];
    const r = mid.getBoundingClientRect();
    const cx = Math.round(r.right - 4);
    const cy = Math.round(r.top + r.height / 2);
    mid.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: cx, clientY: cy }));
    await sleep(260);
    const hoverBeforeWheel = !state.tip.hidden;
    const railStart = +track.scrollTop.toFixed(1);
    const threadStart = +thread.scrollTop.toFixed(1);
    track.dispatchEvent(new WheelEvent('wheel', { deltaY: 160, bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
    await sleep(80);
    const hiddenDuringPan = state.tip.hidden;
    const railMid = +track.scrollTop.toFixed(1);
    for (let i = 0; i < 30 && state.panTo != null; i += 1) await sleep(40);
    await sleep(60);
    const tickAfter = document.elementFromPoint(cx, cy)?.closest?.('.thread-rail-tick');
    if (tickAfter) tickAfter.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: cx, clientY: cy }));
    await sleep(240);
    res.railPanTip = {
      hoverBeforeWheel,
      hiddenDuringPan,
      railStart,
      railMid,
      railEnd: +track.scrollTop.toFixed(1),
      railMoved: Math.abs(track.scrollTop - railStart) > 40,
      threadStart,
      threadEnd: +thread.scrollTop.toFixed(1),
      threadStill: Math.abs(thread.scrollTop - threadStart) < 1,
      hoverAfterPan: !state.tip.hidden,
    };
  }
  // ---- 推完刻度把指针移开：深色条要回到刻度条中间（不留在手动推开的位置） ----
  {
    const before = +track.scrollTop.toFixed(1);
    track.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true }));
    for (let i = 0; i < 40 && state.panTo != null; i += 1) await sleep(40);
    await sleep(60);
    const pushed = +track.scrollTop.toFixed(1);
    track.dispatchEvent(new PointerEvent('pointerleave'));
    for (let i = 0; i < 40 && state.panTo != null; i += 1) await sleep(40);
    await sleep(80);
    const y = state.model.offset + state.active * state.model.step;
    res.railRestore = {
      scrollBefore: before,
      afterPush: pushed,
      afterLeave: +track.scrollTop.toFixed(1),
      active: state.active,
      activePosAfterLeave: +(y - track.scrollTop).toFixed(1),
      viewportH: track.clientHeight,
      movedBack: Math.abs(track.scrollTop - pushed) > 20,
      restored: Math.abs(track.scrollTop - before) < 2,
      activeVisible: y - track.scrollTop >= 0 && y - track.scrollTop <= track.clientHeight,
    };
  }
  // ---- 刻度整列已经全露出来（没有可滚空间）时，滚轮不能变成死区，应交给正文 ----
  if (track.scrollHeight - track.clientHeight <= 1) {
    const b = thread.scrollTop;
    track.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true }));
    await sleep(150);
    res.railWheelFull = { threadBefore: +b.toFixed(1), threadAfter: +thread.scrollTop.toFixed(1), passthrough: Math.abs(thread.scrollTop - b) > 1 };
  }

  // ---- 跟随：正文滚到中段，当前刻度应被带进视野并居中 ----
  {
    thread.scrollTop = Math.round((thread.scrollHeight - thread.clientHeight) / 2);
    thread.dispatchEvent(new Event('scroll'));
    await sleep(500);
    const y = state.model.offset + state.active * state.model.step;
    res.follow = {
      active: state.active,
      railScrollTop: +track.scrollTop.toFixed(1),
      railMax: track.scrollHeight - track.clientHeight,
      activeYInRail: +y.toFixed(1),
      activePosInViewport: +(y - track.scrollTop).toFixed(1),
      railViewportH: track.clientHeight,
    };
  }

  // ---- 消息增删后刻度重算 ----
  const mk = (txt) => {
    const d = document.createElement('div');
    d.className = 'msg ai';
    d.innerHTML = '<div class="bubble"><div class="answer-text"><p>' + txt + '</p></div></div>';
    return d;
  };
  const first = thread.firstElementChild;
  thread.insertBefore(mk('prepend 历史消息测试'), first);
  await sleep(500);
  res.mutationPrepended = { messages: adapter.getMessageCount(), modelCount: state.model.count, rendered: qa('.thread-rail-tick').length };
  thread.appendChild(mk('append 流式消息测试'));
  await sleep(500);
  res.mutationAppended = { messages: adapter.getMessageCount(), modelCount: state.model.count, active: state.active };

  // ---- 键盘：焦点 → 方向键 → Enter ----
  {
    const act = qa('.thread-rail-tick').find((el) => el.classList.contains('is-active'));
    if (act) {
      const focusable = act.tabIndex === 0;
      act.focus();
      const focusLanded = document.activeElement === act;
      const startIndex = Number(act.dataset.index);
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await sleep(80);
      const afterKey = document.activeElement?.dataset?.index;
      const t0 = thread.scrollTop;
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await sleep(900);
      res.keyboard = {
        focusable,
        focusLanded,
        startIndex,
        afterArrowDown: afterKey == null ? null : Number(afterKey),
        entered: +t0.toFixed(1) + '->' + +thread.scrollTop.toFixed(1),
      };
    } else {
      res.keyboard = { error: 'no active tick' };
    }
  }

  // 一次完整量测的耗时（只在数据变化时发生，不在滚动路径上）
  {
    const t0 = performance.now();
    adapter.measure();
    res.perf.measureMs = +(performance.now() - t0).toFixed(2);
  }

  return res;
})()`)

writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2))

// ---- 4.5 真实滚轮（CDP 输入才会触发浏览器默认滚动）：验刻度上滚轮的归属 ----
{
  const box = await evaluate(`(() => { const t = document.getElementById('thread-rail-track'); const r = t.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), max: Math.round(t.scrollHeight - t.clientHeight), rail: +t.scrollTop.toFixed(1) }; })()`)
  const readScroll = () => evaluate('JSON.stringify({ rail: +document.getElementById("thread-rail-track").scrollTop.toFixed(1), thread: +document.querySelector(".chat-thread").scrollTop.toFixed(1) })')
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none' }, sessionId)
  // 正文先放到中段，否则滚到底以后向下滚当然不动，验不出归属
  await evaluate(`(() => { const th = document.getElementById('thread'); th.style.scrollBehavior = 'auto'; th.scrollTop = Math.round((th.scrollHeight - th.clientHeight) / 3); return true })()`)
  await sleep(200)
  const before = JSON.parse(await readScroll())
  for (let i = 0; i < 3; i += 1) {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: 120, button: 'none' }, sessionId)
    await sleep(70)
  }
  await sleep(700)
  const after = JSON.parse(await readScroll())
  report.realWheel = {
    railMax: box.max,
    railBefore: before.rail,
    railAfter: after.rail,
    threadBefore: before.thread,
    threadAfter: after.thread,
    railMoved: Math.abs(after.rail - before.rail) > 1,
    threadMoved: Math.abs(after.thread - before.thread) > 1,
    mode: box.max > 1 ? 'rail-only' : 'passthrough',
  }
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2))
  console.log('realWheel:', JSON.stringify(report.realWheel))
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4, button: 'none' }, sessionId)
  await sleep(100)
}

console.log(JSON.stringify(report, null, 2))

// ---- 5. 截图 ----
const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId)
writeFileSync(join(OUT, 'rail-live.png'), Buffer.from(shot.data, 'base64'))
const clipX = Math.max(0, report.railBox.left - 40)
const clip = await send('Page.captureScreenshot', { format: 'png', clip: { x: clipX, y: report.railBox.top, width: 220, height: Math.min(report.railBox.height, 700), scale: 2 } }, sessionId)
writeFileSync(join(OUT, 'rail-live-crop.png'), Buffer.from(clip.data, 'base64'))
console.log('shots saved')

ws.close()
child.kill()
await sleep(300)
try { rmSync(profile, { recursive: true, force: true }) } catch { /* 交给系统 */ }
