/**
 * EAB 移动端 · 页面逻辑（重写版，不复用 chat.js）
 *
 * 只做三件手机该做的事：看结果、接续对话、看任务。
 * 终端、网页工作台、多标签、拖拽、右键这些桌面能力在这一层不存在。
 *
 * 依赖的服务端接口（全部已有，除 healthz）：
 *   GET  /api/chat/sessions                  会话列表
 *   GET  /api/chat/sessions/:id/messages     历史消息（分页）
 *   POST /api/chat/messages  {stream:true}   发消息 + 流式回答
 *   GET  /api/chat/runs/active               进行中的回合（后台回来续上）
 *   GET  /api/chat/events                    SSE 全局事件（跨会话）
 *   DELETE /api/chat/sessions/:id            删除会话
 *   GET  /healthz                            版本与存活
 */
'use strict'

const $ = (id) => document.getElementById(id)
/** 是否运行在 EAB 安卓壳里：UA 标记由 MainActivity 注入，Capacitor 运行时作为兜底 */
function inShell() {
  if (/EABShell/i.test(navigator.userAgent)) return true
  try { return window.Capacitor?.isNativePlatform?.() === true } catch { return false }
}

const S = {
  tab: 'chat',
  view: 'list',
  sessions: [],
  sessionId: null,
  sessionTitle: '',
  streaming: false,
  runs: [],
  liveIds: new Set(),
  pollTimer: 0,
  es: null,
  voice: null,
  listening: false,
}

/* ══════════════════════════════ 基础工具 */

/** 开发预览身份：地址上带 ?as=<userId> 时，所有接口都带上它（服务端未开 devAuth 时会忽略） */
const DEV_AS = new URLSearchParams(location.search).get('as') || ''
function withAs(url) {
  if (!DEV_AS) return url
  return url + (url.includes('?') ? '&' : '?') + 'as=' + encodeURIComponent(DEV_AS)
}

async function api(path, opts = {}) {
  const res = await fetch(withAs(path), {
    credentials: 'include',
    cache: 'no-store',
    ...opts,
    headers: { ...(opts.headers || {}) },
  })
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (!res.ok || (body && body.ok === false)) {
    const err = (body && (body.error || body)) || {}
    const message = err.message || err.msg || `请求失败（${res.status}）`
    const e = new Error(message)
    e.status = res.status
    e.code = err.code || ''
    throw e
  }
  return body && body.ok === true ? body.data : body
}

function toast(message) {
  const el = $('toast')
  el.textContent = message
  el.hidden = false
  clearTimeout(toast._t)
  toast._t = setTimeout(() => { el.hidden = true }, 1900)
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 极简富文本：代码围栏 / 表格 / 行内代码 / 粗体 / 空行分段。流式过程中也安全。 */
function formatText(raw) {
  const parts = String(raw || '').split('```')
  let out = ''
  for (let i = 0; i < parts.length; i += 1) {
    const chunk = parts[i]
    if (i % 2 === 1) {
      const body = chunk.replace(/^[a-zA-Z0-9+#._-]*\n/, '')
      // 图表规格是给桌面端渲染器用的，手机上既画不出来也不该露成一段 JSON
      if (/^\s*\{\s*"type"\s*:\s*"(line|bar|pie|area|scatter|radar)"/.test(body)) continue
      out += `<pre><code>${esc(body)}</code></pre>`
      continue
    }
    const blocks = chunk.split(/\n{2,}/)
    for (const block of blocks) {
      const t = block.trim()
      if (!t) continue
      if (isMarkdownTable(t)) { out += renderTable(t); continue }
      const html = esc(t)
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\n/g, '<br>')
      out += `<p>${html}</p>`
    }
  }
  return out
}

/** 管道表格：首行表头、第二行分隔线。手机上横向滚动而不是压缩字号。 */
function isMarkdownTable(block) {
  const lines = block.split('\n').filter((l) => l.trim())
  if (lines.length < 2) return false
  if (!/^\|.*\|$/.test(lines[0].trim())) return false
  return /^\|[\s:\-|]+\|$/.test(lines[1].trim())
}

function renderTable(block) {
  const rows = block.split('\n').filter((l) => l.trim())
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|')
    .map((c) => c.trim())
  const head = cells(rows[0])
  const body = rows.slice(2).map(cells)
  const plain = (s) => esc(s).replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  let html = '<div class="tbl"><table><thead><tr>'
  for (const h of head) html += `<th>${plain(h)}</th>`
  html += '</tr></thead><tbody>'
  for (const row of body) {
    html += '<tr>'
    for (let i = 0; i < head.length; i += 1) html += `<td>${plain(row[i] ?? '')}</td>`
    html += '</tr>'
  }
  html += '</tbody></table></div>'
  return html
}

function relTime(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const diff = Date.now() - t
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day < 7) return `${day} 天前`
  const d = new Date(t)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

function duration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分 ${sec % 60} 秒`
  return `${Math.floor(min / 60)} 时 ${min % 60} 分`
}

/* ══════════════════════════════ 导航 */

function showScreen(name) {
  for (const el of document.querySelectorAll('[data-screen]')) {
    el.hidden = el.dataset.screen !== name
  }
  // 消息页把 Tab 栏让出去；列表页保留
  document.body.dataset.view = name === 'chat' ? 'chat' : 'list'
}

function go(tab) {
  S.tab = tab
  showScreen(tab === 'chat' ? (S.view === 'chat' ? 'chat' : 'list') : tab)
  for (const el of document.querySelectorAll('.tab')) {
    el.classList.toggle('is-on', el.dataset.go === tab)
  }
  if (tab === 'task') loadTasks()
  if (tab === 'me') renderMe()
}

function openChat(sessionId, title) {
  S.sessionId = sessionId || null
  S.sessionTitle = title || ''
  S.view = 'chat'
  $('chat-title').textContent = title || '新对话'
  $('msgs').innerHTML = ''
  go('chat')
  if (sessionId) {
    history.pushState({ t: 'chat', id: sessionId }, '', `#c=${encodeURIComponent(sessionId)}`)
    loadMessages(sessionId)
  } else {
    history.pushState({ t: 'chat', id: '' }, '', '#new')
  }
  autoGrow()
  requestAnimationFrame(() => $('input').focus({ preventScroll: true }))
}

function closeChat() {
  S.sessionId = null
  S.streaming = false
  S.view = 'list'
  resetStreamView()
  clearInterval(S.pollTimer)
  S.pollTimer = 0
  go('chat')
}

/** 从对话页回列表：不依赖 history，Android 返回键与左滑都走它 */
function backToList() {
  if (S.view === 'chat') closeChat()
}

/* ══════════════════════════════ 会话列表 */

async function loadSessions() {
  // 先知道哪些会话真的在跑，列表上的"进行中"才不会骗人
  await loadActiveRuns()
  try {
    const data = await api('/api/chat/sessions')
    S.sessions = Array.isArray(data?.sessions) ? data.sessions : []
    renderSessions()
    $('notice').hidden = true
  } catch (err) {
    const notice = $('notice')
    notice.hidden = false
    notice.innerHTML = ''
    const text = document.createElement('span')
    if (err.status === 401) {
      text.textContent = '还没有登录。先打开登录页登录一次，回来就能用。'
      const a = document.createElement('a')
      a.href = '/chat'
      a.textContent = '去登录 ›'
      notice.append(text, document.createElement('br'), a)
    } else if (err.status === 403) {
      text.textContent = '这个身份没有对话权限，换一个账号或让管理员在「角色」里授权。'
      notice.append(text)
    } else {
      text.textContent = `连不上服务：${err.message}`
      notice.append(text)
    }
  }
}

function renderSessions() {
  const list = $('session-list')
  list.innerHTML = ''
  const items = S.sessions.slice()
  $('list-empty').hidden = items.length > 0

  for (const s of items) {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'session'

    const main = document.createElement('span')
    main.className = 'session-main'

    const title = document.createElement('span')
    title.className = 'session-title'
    title.textContent = s.title || '未命名对话'

    const sub = document.createElement('span')
    sub.className = 'session-sub'
    const bits = []
    if (s.workTask?.title) bits.push(s.workTask.title)
    if (s.projectMode === 'task') bits.push('任务')
    if (s.updatedAt) bits.push(relTime(s.updatedAt))
    sub.textContent = bits.join(' · ') || relTime(s.updatedAt)

    main.append(title, sub)

    // 只有真正登记在跑的回合才标"进行中"：服务重启后残留的 running 不算
    if (S.liveIds.has(s.id)) {
      const pill = document.createElement('span')
      pill.className = 'session-flag'
      pill.textContent = '进行中'
      btn.append(main, pill)
      li.append(btn)
      list.append(li)
      continue
    }
    if (s.unread) {
      const dot = document.createElement('span')
      dot.className = 'dot'
      btn.append(main, dot)
      li.append(btn)
      list.append(li)
      continue
    }

    btn.append(main)
    btn.addEventListener('click', () => openChat(s.id, s.title))
    li.append(btn)
    list.append(li)
  }
}

/* ══════════════════════════════ 消息 */

async function loadMessages(sessionId) {
  const box = $('msgs')
  box.innerHTML = '<div class="msg ai"><div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div></div>'
  try {
    const data = await api(`/api/chat/sessions/${encodeURIComponent(sessionId)}/messages?limit=30`)
    const rows = Array.isArray(data?.messages) ? data.messages : []
    box.innerHTML = ''
    for (const row of rows) {
      if (!row || !row.role || row.role === 'system') continue
      addMessage(row.role === 'user' ? 'user' : 'ai', row.text || '', {
        meta: row.role === 'assistant' && row.model_name ? row.model_name : '',
        id: row.id,
      })
    }
    scrollBottom(true)
    // 后台还在跑的回合：用快照把正文续上
    await resumeIfRunning(sessionId)
  } catch (err) {
    box.innerHTML = ''
    const wrap = document.createElement('div')
    wrap.className = 'msg ai'
    wrap.innerHTML = `<div class="bubble"><p>消息没取到：${esc(err.message)}</p></div>`
    box.append(wrap)
  }
}

function addMessage(role, text, opts = {}) {
  const wrap = document.createElement('div')
  wrap.className = `msg ${role}`
  if (opts.id) wrap.dataset.id = opts.id

  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.innerHTML = formatText(text)

  wrap.append(bubble)

  if (role === 'ai') {
    const meta = document.createElement('div')
    meta.className = 'msg-meta'
    meta.hidden = !opts.meta
    meta.textContent = opts.meta || ''
    wrap.append(meta)
  }
  $('msgs').append(wrap)
  scrollBottom()
  return wrap
}

function scrollBottom(force) {
  const box = $('msgs')
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160
  if (!force && !near) return
  box.scrollTop = box.scrollHeight
}

/* ══════════════════════════════ 发送与流式 */

let liveBubble = null
let liveText = ''
let liveMetaText = ''

function resetStreamView() {
  liveBubble = null
  liveText = ''
  liveMetaText = ''
}

function startLiveBubble() {
  const wrap = document.createElement('div')
  wrap.className = 'msg ai'
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>'
  const meta = document.createElement('div')
  meta.className = 'msg-meta'
  meta.hidden = true
  wrap.append(bubble, meta)
  $('msgs').append(wrap)
  liveBubble = bubble
  liveText = ''
  scrollBottom(true)
  return { wrap, bubble, meta }
}

function pushDelta(text) {
  if (!liveBubble) startLiveBubble()
  liveText += text
  liveBubble.innerHTML = formatText(liveText)
  scrollBottom()
}

function setLiveMeta(text) {
  if (!liveBubble) return
  const wrap = liveBubble.parentElement
  const meta = wrap?.querySelector('.msg-meta')
  if (!meta) return
  liveMetaText = text || ''
  meta.hidden = !liveMetaText
  meta.textContent = liveMetaText
}

/** 读 fetch 的 SSE 流：按空行切帧，解析 event/data */
async function readSse(res, onEvent) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let cut = buf.indexOf('\n\n')
    while (cut >= 0) {
      const frame = buf.slice(0, cut)
      buf = buf.slice(cut + 2)
      cut = buf.indexOf('\n\n')
      let name = 'message'
      const datas = []
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) name = line.slice(6).trim()
        else if (line.startsWith('data:')) datas.push(line.slice(5).trim())
      }
      if (!datas.length) continue
      let payload = null
      try { payload = JSON.parse(datas.join('\n')) } catch { continue }
      onEvent(name, payload)
    }
  }
}

async function sendTurn(text) {
  const payload = { text, stream: true, clientMessageId: `cmsg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }
  if (S.sessionId) payload.sessionId = S.sessionId

  addMessage('user', text)
  S.streaming = true
  const { meta } = startLiveBubble()

  try {
    const res = await fetch(withAs('/api/chat/messages'), {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    if (!res.ok || !(res.headers.get('content-type') || '').includes('text/event-stream')) {
      const raw = await res.text()
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { /* ignore */ }
      const message = body?.error?.message || body?.message || `发不出去（${res.status}）`
      throw new Error(message)
    }

    await readSse(res, (name, data) => {
      if (name === 'meta') {
        if (data.sessionId && !S.sessionId) {
          S.sessionId = data.sessionId
          history.replaceState({ t: 'chat', id: data.sessionId }, '', `#c=${encodeURIComponent(data.sessionId)}`)
        }
        if (data.modelName) setLiveMeta(data.autoSelected ? `${data.modelName} · 自动` : data.modelName)
        return
      }
      if (name === 'delta') { pushDelta(data.text || ''); return }
      if (name === 'status') { setLiveMeta(data.text || ''); return }
      if (name === 'reasoning') return
      if (name === 'tool' || name === 'tool_result' || name === 'tool_delta') {
        const label = data.name || data.toolName
        if (label) setLiveMeta(`正在用 ${label}`)
        return
      }
      if (name === 'error') {
        showTurnError(data.message || '这一轮没跑完')
        return
      }
      if (name === 'done') {
        if (data.text) { liveText = data.text; if (liveBubble) liveBubble.innerHTML = formatText(liveText) }
        const parts = []
        if (data.modelName) parts.push(data.modelName)
        if (data.timing?.totalMs) parts.push(duration(data.timing.totalMs))
        setLiveMeta(parts.join(' · '))
        return
      }
      if (name === 'approval' || name === 'clarify') {
        setLiveMeta('需要你确认一下，先到桌面端处理')
      }
    })
  } catch (err) {
    showTurnError(err.message || '发送失败')
  } finally {
    S.streaming = false
    if (!liveText && liveBubble) liveBubble.innerHTML = '<p>这一轮没有产出正文。</p>'
    liveBubble = null
    // 新会话的第一句话同时当标题用，避免一直显示"新对话"
    if (!S.sessionTitle) {
      S.sessionTitle = text.length > 18 ? `${text.slice(0, 18)}…` : text
      $('chat-title').textContent = S.sessionTitle
    }
    loadSessions()
  }
}

function showTurnError(message) {
  if (liveBubble) {
    liveBubble.innerHTML = `<p>${esc(message)}</p>`
  } else {
    addMessage('ai', message)
  }
  const wrap = liveBubble?.parentElement
  if (wrap) {
    const card = document.createElement('div')
    card.className = 'err-card'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = '再试一次'
    btn.addEventListener('click', () => {
      const lastUser = [...document.querySelectorAll('.msg.user .bubble')].pop()
      const text = lastUser?.textContent?.trim()
      if (text) { card.remove(); sendTurn(text) }
    })
    card.append(btn)
    wrap.append(card)
  }
}

/* ══════════════════════════════ 后台回来续上 */

async function loadActiveRuns() {
  try {
    const data = await api('/api/chat/runs/active')
    S.runs = Array.isArray(data?.runs) ? data.runs : []
    S.liveIds = new Set(S.runs.map((r) => r.sessionId))
    return S.runs
  } catch { S.runs = []; S.liveIds = new Set(); return [] }
}

async function resumeIfRunning(sessionId) {
  const runs = await loadActiveRuns()
  const mine = runs.find((r) => r.sessionId === sessionId)
  if (!mine) return
  startLiveBubble()
  pushDelta(mine.text || '')
  setLiveMeta(mine.modelName || '')
  S.streaming = true
  clearInterval(S.pollTimer)
  S.pollTimer = setInterval(async () => {
    const now = await loadActiveRuns()
    const cur = now.find((r) => r.sessionId === sessionId)
    if (!cur) {
      clearInterval(S.pollTimer)
      S.pollTimer = 0
      S.streaming = false
      await loadMessages(sessionId)
      loadSessions()
      return
    }
    liveText = cur.text || ''
    if (liveBubble) liveBubble.innerHTML = formatText(liveText)
    scrollBottom()
  }, 2500)
}

/* ══════════════════════════════ 任务 */

const TASK_PILL = {
  running: ['进行中', ''],
  interrupted: ['已中断', 'mute'],
  waiting_approval: ['待审批', 'warn'],
  completed: ['完成', ''],
  partial: ['部分完成', 'warn'],
  failed: ['失败', 'danger'],
  cancelled: ['已取消', 'mute'],
}

async function loadTasks() {
  const runningEl = $('task-running')
  const doneEl = $('task-done')
  runningEl.innerHTML = ''
  doneEl.innerHTML = ''

  const runs = await loadActiveRuns()
  const titleMap = new Map(S.sessions.map((s) => [s.id, s.title]))
  const live = new Map()

  // 1) 正在跑的回合（有实时模型/耗时）
  for (const run of runs) {
    live.set(run.sessionId, {
      sessionId: run.sessionId,
      title: titleMap.get(run.sessionId) || '对话进行中',
      status: 'running',
      meta: `${run.modelName || ''} · 已运行 ${duration(Date.now() - (run.startedAt || Date.now()))}`,
    })
  }
  // 2) 会话上挂着的工作任务（等待审批这类不会出现在回合里）
  for (const s of S.sessions) {
    const st = s.workTask?.status
    if (!st || (st !== 'running' && st !== 'waiting_approval')) continue
    if (live.has(s.id)) continue
    // running 但没登记在跑 = 上次进程退出时留下的，标"已中断"，别假装还在跑
    const shown = st === 'running' ? 'interrupted' : st
    live.set(s.id, {
      sessionId: s.id,
      title: s.workTask.title || s.title,
      status: shown,
      meta: `上次活动 ${relTime(s.updatedAt)}`,
    })
  }

  for (const item of live.values()) {
    const [text, cls] = TASK_PILL[item.status] || ['进行中', '']
    const li = document.createElement('li')
    const card = document.createElement('button')
    card.type = 'button'
    card.className = 'task'
    card.innerHTML = `
      <div class="task-top">
        <span class="task-name">${esc(item.title)}</span>
        <span class="pill ${cls}">${text}</span>
      </div>
      <div class="task-meta">${esc(item.meta)}</div>`
    card.addEventListener('click', () => openChat(item.sessionId, titleMap.get(item.sessionId) || item.title))
    li.append(card)
    runningEl.append(li)
  }

  // 3) 最近结束的：取消掉的不占位，只留完成/部分完成/失败
  const done = S.sessions
    .filter((s) => {
      const st = s.workTask?.status
      return st === 'completed' || st === 'partial' || st === 'failed'
    })
    .slice(0, 12)
  for (const s of done) {
    const st = s.workTask.status
    const [text, cls] = TASK_PILL[st] || ['完成', '']
    const li = document.createElement('li')
    const card = document.createElement('button')
    card.type = 'button'
    card.className = 'task'
    card.innerHTML = `
      <div class="task-top">
        <span class="task-name">${esc(s.workTask.title || s.title)}</span>
        <span class="pill ${cls}">${text}</span>
      </div>
      <div class="task-meta">${esc(relTime(s.updatedAt))}</div>`
    card.addEventListener('click', () => openChat(s.id, s.title))
    li.append(card)
    doneEl.append(li)
  }

  $('task-running-title').hidden = live.size === 0
  $('task-done-title').hidden = done.length === 0
  $('task-empty').hidden = live.size > 0 || done.length > 0
}

/* ══════════════════════════════ 我的 */

function renderMe() {
  $('me-identity').textContent = location.host
  const rows = $('me-rows')
  rows.innerHTML = ''

  const add = (label, value, onClick, opts = {}) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'row' + (opts.danger ? ' danger' : '')
    if (opts.hidden) btn.hidden = true
    const l = document.createElement('span')
    l.className = 'row-label'
    l.textContent = label
    btn.append(l)
    if (value) {
      const v = document.createElement('span')
      v.className = 'row-value'
      v.textContent = value
      btn.append(v)
    }
    const chev = document.createElement('span')
    chev.className = 'row-chev'
    chev.textContent = '›'
    btn.append(chev)
    btn.addEventListener('click', onClick)
    rows.append(btn)
    return btn
  }

  // 只在原生壳里出现：浏览器打开时没有"换地址"这回事
  add('服务环境', '', () => {
    location.href = 'https://localhost/index.html?manage=1'
  }, { hidden: !inShell() })

  add('连接诊断', '', async () => {
    try {
      const res = await fetch('/healthz', { cache: 'no-store' })
      const body = await res.json().catch(() => null)
      toast(body?.version ? `服务正常 · ${body.version}` : `服务正常 · ${res.status}`)
    } catch {
      toast('连不上服务，检查网络或服务地址')
    }
  })

  add('清除本地缓存', '', () => {
    try { localStorage.clear(); sessionStorage.clear() } catch { /* ignore */ }
    toast('已清除，正在刷新')
    setTimeout(() => location.reload(), 600)
  })

  add('关于', '', () => {
    toast('EAB 企业智能体基座 · 移动端')
  })

  loadVersion()
}

async function loadVersion() {
  try {
    const res = await fetch('/healthz', { cache: 'no-store' })
    const body = await res.json().catch(() => null)
    $('me-version').textContent = body?.version ? `版本 ${body.version}` : ''
  } catch { /* 忽略 */ }
}

/* ══════════════════════════════ 弹层 */

function openSheet(items) {
  const sheet = $('sheet')
  sheet.innerHTML = ''
  for (const item of items) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sheet-item' + (item.danger ? ' danger' : '') + (item.cancel ? ' cancel' : '')
    btn.textContent = item.label
    btn.addEventListener('click', () => {
      closeSheet()
      item.onClick?.()
    })
    sheet.append(btn)
  }
  $('sheet-mask').hidden = false
}

function closeSheet() { $('sheet-mask').hidden = true }

$('sheet-mask').addEventListener('click', (e) => {
  if (e.target === $('sheet-mask')) closeSheet()
})

/* ══════════════════════════════ 输入与语音 */

function autoGrow() {
  const el = $('input')
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 132)}px`
  $('btn-send').disabled = !el.value.trim() || S.streaming
}

function setupVoice() {
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition
  const mic = $('btn-mic')
  if (!Rec) { mic.hidden = true; return }
  const rec = new Rec()
  rec.lang = 'zh-CN'
  rec.continuous = true
  rec.interimResults = true
  let base = ''
  rec.onstart = () => {
    S.listening = true
    mic.classList.add('is-live')
    base = $('input').value
  }
  rec.onresult = (event) => {
    let text = ''
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      text += event.results[i][0].transcript
    }
    $('input').value = (base ? `${base} ` : '') + text
    autoGrow()
  }
  rec.onerror = () => {
    S.listening = false
    mic.classList.remove('is-live')
  }
  rec.onend = () => {
    S.listening = false
    mic.classList.remove('is-live')
    autoGrow()
  }
  mic.addEventListener('click', () => {
    if (S.listening) { rec.stop(); return }
    try { rec.start() } catch { toast('语音暂时用不了') }
  })
}

/* ══════════════════════════════ 事件绑定 */

$('btn-new').addEventListener('click', () => openChat(null, ''))
$('btn-new-empty').addEventListener('click', () => openChat(null, ''))
$('btn-back').addEventListener('click', () => {
  if (history.state?.t === 'chat') history.back()
  else backToList()
})
$('btn-task-refresh').addEventListener('click', () => { loadTasks(); toast('已刷新') })

$('btn-chat-more').addEventListener('click', () => {
  const items = []
  if (S.sessionId) {
    items.push({
      label: '删除这个对话',
      danger: true,
      onClick: async () => {
        const id = S.sessionId
        try {
          await api(`/api/chat/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
          S.sessionId = null
          history.replaceState({ t: 'list' }, '', location.pathname)
          backToList()
          await loadSessions()
          toast('已删除')
        } catch (err) { toast(err.message || '删除失败') }
      },
    })
  }
  items.push({ label: '取消', cancel: true, onClick: () => {} })
  openSheet(items)
})

for (const el of document.querySelectorAll('.tab')) {
  el.addEventListener('click', () => {
    if (S.view === 'chat') { history.replaceState({ t: 'list' }, '', location.pathname); backToList() }
    go(el.dataset.go)
  })
}

$('composer').addEventListener('submit', (e) => {
  e.preventDefault()
  const input = $('input')
  const text = input.value.trim()
  if (!text || S.streaming) return
  input.value = ''
  autoGrow()
  sendTurn(text)
})

$('input').addEventListener('input', autoGrow)
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    $('composer').requestSubmit()
  }
})

window.addEventListener('popstate', (e) => {
  const st = e.state || { t: 'list' }
  if (st.t === 'chat') {
    S.view = 'chat'
    S.sessionId = st.id || null
    if (st.id) {
      const hit = S.sessions.find((s) => s.id === st.id)
      $('chat-title').textContent = hit?.title || '对话'
      $('msgs').innerHTML = ''
      go('chat')
      loadMessages(st.id)
    } else {
      go('chat')
    }
    return
  }
  closeChat()
})

/* Android 返回键：先关弹层，再回列表，最后交给系统 */
window.eabNativeBack = function eabNativeBack() {
  if (!$('sheet-mask').hidden) { closeSheet(); return true }
  if (S.view === 'chat') {
    if (history.state?.t === 'chat') history.back()
    else backToList()
    return true
  }
  return false
}

/* 前后台切换：回来时补一次数据，SSE 断了就重连 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  openEvents()
  loadSessions()
  if (S.tab === 'task') loadTasks()
  if (S.view === 'chat' && S.sessionId && !S.streaming) resumeIfRunning(S.sessionId)
})

/* ══════════════════════════════ 全局 SSE */

function openEvents() {
  if (S.es) { try { S.es.close() } catch { /* ignore */ } }
  try {
    const es = new EventSource(withAs('/api/chat/events'))
    S.es = es
    es.addEventListener('chat', (e) => {
      let data = null
      try { data = JSON.parse(e.data) } catch { return }
      if (!data) return
      // 只关心"列表要变"这件事，正文仍以当前会话的流为准
      if (data.type === 'session' || data.type === 'message') {
        if (data.sessionId && data.sessionId !== S.sessionId) {
          clearTimeout(openEvents._t)
          openEvents._t = setTimeout(loadSessions, 400)
        }
      }
    })
    es.onerror = () => {
      try { es.close() } catch { /* ignore */ }
      S.es = null
      setTimeout(() => {
        if (document.visibilityState === 'visible') openEvents()
      }, 4000)
    }
  } catch { /* EventSource 不可用就算了 */ }
}

/* ══════════════════════════════ 启动 */

function applyTheme() {
  const dark = localStorage.getItem('eab-m-theme') === 'dark'
    || (!localStorage.getItem('eab-m-theme') && window.matchMedia('(prefers-color-scheme: dark)').matches)
  if (dark) document.documentElement.dataset.theme = 'dark'
}

async function boot() {
  applyTheme()
  go('chat')
  setupVoice()
  autoGrow()
  await loadSessions()

  // 深链：/m#c=<sessionId>
  const m = /^#c=(.+)$/.exec(location.hash)
  if (m) {
    const id = decodeURIComponent(m[1])
    const hit = S.sessions.find((s) => s.id === id)
    openChat(id, hit?.title || '')
    history.replaceState({ t: 'chat', id }, '', `#c=${encodeURIComponent(id)}`)
  } else {
    history.replaceState({ t: 'list' }, '', location.pathname)
  }

  openEvents()
  loadActiveRuns().then(() => { if (S.tab === 'task') loadTasks() })
}

boot()